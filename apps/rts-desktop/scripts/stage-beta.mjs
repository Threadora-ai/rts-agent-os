import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRenderer } from "./build.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");
const repoRoot = resolve(appRoot, "..", "..");
const kernelRoot = resolve(repoRoot, "packages", "rts-kernel");
const packagesRoot = resolve(repoRoot, "packages");
const rootNodeModules = resolve(repoRoot, "node_modules");
const desktopNodeModules = resolve(appRoot, "node_modules");

const desktopPkg = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8"));
const version = typeof desktopPkg.version === "string" ? desktopPkg.version.trim() : "";
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
	throw new Error(`Expected valid semver version in @rts/desktop package.json, found "${version}"`);
}

if (!existsSync(join(kernelRoot, "dist", "index.js"))) {
	throw new Error(`Compiled kernel missing at ${join(kernelRoot, "dist", "index.js")}. Run: npm run build -w @rts/kernel`);
}

const electronDistDir = [
	join(desktopNodeModules, "electron", "dist"),
	join(rootNodeModules, "electron", "dist"),
].find((dir) => existsSync(join(dir, "electron.exe")));
if (!electronDistDir) {
	throw new Error("Packaged Electron 45 binary directory not found under node_modules/electron/dist");
}

const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
if (!/^[0-9a-f]{40}$/i.test(commit)) {
	throw new Error(`Unexpected git HEAD commit hash: ${commit}`);
}

const suppliedOutDir = process.argv[2]?.trim();
const stageDir = suppliedOutDir
	? resolve(suppliedOutDir)
	: resolve(appRoot, "dist", "beta", `RTS-Agent-OS-v${version}-win-x64`);

rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
mkdirSync(stageDir, { recursive: true });

function copyDereferencedTree(srcDir, destDir, filterFn) {
	const realSrc = realpathSync(srcDir);
	mkdirSync(destDir, { recursive: true });
	for (const entry of readdirSync(realSrc)) {
		const srcChild = join(realSrc, entry);
		const destChild = join(destDir, entry);
		const st = statSync(srcChild);
		if (filterFn && !filterFn(srcChild, entry, st)) {
			continue;
		}
		if (st.isDirectory()) {
			copyDereferencedTree(srcChild, destChild, filterFn);
		} else if (st.isFile()) {
			mkdirSync(dirname(destChild), { recursive: true });
			copyFileSync(srcChild, destChild);
		}
	}
}

// 1. Stage Electron runtime (omit default_app.asar)
copyDereferencedTree(electronDistDir, stageDir, (srcChild, entry) => {
	const relFromElectron = relative(electronDistDir, srcChild).replace(/\\/g, "/");
	if (relFromElectron === "resources/default_app.asar") return false;
	if (entry === ".git") return false;
	return true;
});

const stagedElectronExe = join(stageDir, "electron.exe");
if (!existsSync(stagedElectronExe)) {
	throw new Error(`Staged electron.exe missing at ${stagedElectronExe}`);
}

// Probe staged Electron runtime under ELECTRON_RUN_AS_NODE=1 to verify Electron 45 + Node 24 + node:sqlite
const probeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
const probe = spawnSync(
	stagedElectronExe,
	[
		"-e",
		"const {DatabaseSync}=require('node:sqlite'); console.log(JSON.stringify({node:process.versions.node,electron:process.versions.electron,sqlite:typeof DatabaseSync}))",
	],
	{ env: probeEnv, encoding: "utf8", timeout: 10_000, windowsHide: true },
);
if (probe.status !== 0) {
	throw new Error(`Electron runtime probe failed (${probe.status}): ${probe.stderr || probe.stdout}`);
}
const runtimeProbe = JSON.parse(probe.stdout.trim());
const electronMajor = Number.parseInt(String(runtimeProbe.electron || "0").split(".")[0], 10);
const kernelNodeMajor = Number.parseInt(String(runtimeProbe.node || "0").split(".")[0], 10);
if (electronMajor !== 45 || kernelNodeMajor !== 24 || runtimeProbe.sqlite !== "function") {
	throw new Error(`Runtime probe mismatch: ${JSON.stringify(runtimeProbe)}`);
}

// 2. Stage desktop application shell + production renderer bundle into resources/app
const appStageDir = join(stageDir, "resources", "app");
const appNodeModulesStageDir = join(appStageDir, "node_modules");
mkdirSync(join(appStageDir, "electron"), { recursive: true });
mkdirSync(join(appStageDir, "server"), { recursive: true });
mkdirSync(appNodeModulesStageDir, { recursive: true });

writeFileSync(
	join(appStageDir, "package.json"),
	`${JSON.stringify(
		{
			name: "rts-agent-os",
			version,
			private: true,
			type: "module",
			main: "electron/main.cjs",
		},
		null,
		"\t",
	)}\n`,
	"utf8",
);

for (const file of ["main.cjs", "kernel-host.cjs", "kernel-routes.cjs", "runtime-probe.cjs", "model-discovery.cjs", "preload.cjs", "vault.cjs"]) {
	copyFileSync(join(appRoot, "electron", file), join(appStageDir, "electron", file));
}
copyFileSync(join(appRoot, "server", "kernel-entry.mjs"), join(appStageDir, "server", "kernel-entry.mjs"));

await buildRenderer({
	outDir: join(appStageDir, "dist", "renderer"),
	production: true,
});

// 3. Stage explicit transitive production node_modules closure starting from @rts/kernel
function resolvePackageDir(fromDir, depName) {
	let cur = fromDir;
	while (true) {
		const candidate = join(cur, "node_modules", depName);
		if (existsSync(join(candidate, "package.json"))) {
			return realpathSync(candidate);
		}
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return null;
}

function resolveStageDestForPackage(realSrcDir, pkgName) {
	const relFromPackages = relative(packagesRoot, realSrcDir);
	if (!relFromPackages.startsWith("..") && !relFromPackages.includes(":") && relFromPackages !== "") {
		const segments = relFromPackages.split(/[\\/]/);
		const wsPkgDir = join(packagesRoot, segments[0]);
		const wsPkg = JSON.parse(readFileSync(join(wsPkgDir, "package.json"), "utf8"));
		const nmIdx = segments.indexOf("node_modules");
		if (nmIdx === -1) {
			return {
				isWorkspace: true,
				destDir: join(appNodeModulesStageDir, ...(pkgName || wsPkg.name).split("/")),
			};
		}
		const nestedTail = segments.slice(nmIdx + 1);
		return {
			isWorkspace: false,
			destDir: join(appNodeModulesStageDir, ...wsPkg.name.split("/"), "node_modules", ...nestedTail),
		};
	}

	const relFromRootNm = relative(rootNodeModules, realSrcDir);
	if (!relFromRootNm.startsWith("..") && !relFromRootNm.includes(":")) {
		return {
			isWorkspace: false,
			destDir: join(appNodeModulesStageDir, relFromRootNm),
		};
	}

	const relFromDesktopNm = relative(desktopNodeModules, realSrcDir);
	if (!relFromDesktopNm.startsWith("..") && !relFromDesktopNm.includes(":")) {
		return {
			isWorkspace: false,
			destDir: join(appNodeModulesStageDir, relFromDesktopNm),
		};
	}

	throw new Error(`Cannot map runtime package outside workspace/root node_modules: ${realSrcDir}`);
}

function copyWorkspaceRuntimePackage(srcDir, destDir) {
	mkdirSync(destDir, { recursive: true });
	copyFileSync(join(srcDir, "package.json"), join(destDir, "package.json"));

	const distDir = join(srcDir, "dist");
	if (existsSync(distDir)) {
		copyDereferencedTree(distDir, join(destDir, "dist"), (_child, entry, st) => {
			if (st.isDirectory()) {
				return entry !== "test" && entry !== "tests" && entry !== "__tests__";
			}
			if (
				entry.endsWith(".d.ts") ||
				entry.endsWith(".d.ts.map") ||
				entry.endsWith(".js.map") ||
				entry.endsWith(".mjs.map") ||
				entry.endsWith(".cjs.map") ||
				entry.endsWith(".tsbuildinfo")
			) {
				return false;
			}
			return true;
		});
	}

	for (const assetDir of ["schemas", "catalog", "builtin-ecosystem"]) {
		const candidate = join(srcDir, assetDir);
		if (existsSync(candidate) && statSync(candidate).isDirectory()) {
			copyDereferencedTree(candidate, join(destDir, assetDir));
		}
	}

	const winPrebuilds = join(srcDir, "native", "win32", "prebuilds");
	if (existsSync(winPrebuilds) && statSync(winPrebuilds).isDirectory()) {
		copyDereferencedTree(winPrebuilds, join(destDir, "native", "win32", "prebuilds"));
	}
}

function copyExternalRuntimePackage(srcDir, destDir) {
	copyDereferencedTree(srcDir, destDir, (child, entry, st) => {
		const relFromPkg = relative(srcDir, child).replace(/\\/g, "/");
		if (relFromPkg === "node_modules" || relFromPkg.endsWith("/node_modules")) {
			// Nested dependencies are resolved explicitly via the closure walk.
			return false;
		}
		if (st.isDirectory()) {
			return entry !== ".git" && entry !== "test" && entry !== "tests" && entry !== "__tests__" && entry !== ".github";
		}
		if (entry.endsWith(".map") || entry.endsWith(".tsbuildinfo")) {
			return false;
		}
		return true;
	});
}

const stagedKeys = new Set();
const queue = [realpathSync(kernelRoot)];
while (queue.length > 0) {
	const srcDir = queue.shift();
	const pkg = JSON.parse(readFileSync(join(srcDir, "package.json"), "utf8"));
	const { isWorkspace, destDir } = resolveStageDestForPackage(srcDir, pkg.name);
	const key = `${srcDir}::${destDir}`;
	if (stagedKeys.has(key)) continue;
	stagedKeys.add(key);

	if (isWorkspace) {
		copyWorkspaceRuntimePackage(srcDir, destDir);
	} else {
		copyExternalRuntimePackage(srcDir, destDir);
	}

	for (const depName of Object.keys(pkg.dependencies || {})) {
		const resolved = resolvePackageDir(srcDir, depName);
		if (!resolved) {
			throw new Error(`Missing runtime dependency "${depName}" required by "${pkg.name}" (${srcDir})`);
		}
		queue.push(resolved);
	}
	for (const optDepName of Object.keys(pkg.optionalDependencies || {})) {
		const resolved = resolvePackageDir(srcDir, optDepName);
		if (resolved) {
			queue.push(resolved);
		}
	}
}

// 4. Write packaged artifact-local launcher
const launcherContent = [
	"@echo off",
	"setlocal",
	'set "APP_DIR=%~dp0"',
	'if not exist "%APP_DIR%electron.exe" (',
	'	echo [RTS-Agent OS] Packaged Electron runtime not found at "%APP_DIR%electron.exe"',
	"	exit /b 1",
	")",
	'if not exist "%APP_DIR%resources\\app\\dist\\renderer\\app.js" (',
	'	echo [RTS-Agent OS] Packaged renderer bundle missing at "%APP_DIR%resources\\app\\dist\\renderer\\app.js"',
	"	exit /b 1",
	")",
	'if /i "%RTS_LAUNCH_WAIT%"=="1" (',
	'	"%APP_DIR%electron.exe" "%APP_DIR%resources\\app" %*',
	"	exit /b %ERRORLEVEL%",
	")",
	'start "" "%APP_DIR%electron.exe" "%APP_DIR%resources\\app" %*',
	"endlocal",
	"",
].join("\r\n");
writeFileSync(join(stageDir, "Start-RTS-Agent-OS.cmd"), launcherContent, "utf8");
chmodSync(join(stageDir, "Start-RTS-Agent-OS.cmd"), 0o755);

// 5. Walk and self-audit staged artifact, then write release-manifest.json
const forbiddenPathPatterns = [
	/(?:^|\/)default_app\.asar$/i,
	/\.map$/i,
	/\.tsbuildinfo$/i,
	/(?:^|\/)node_modules\/(?:vitest|typescript|esbuild|@biomejs|playwright|electron)(?:\/|$)/i,
	/(?:^|\/)resources\/app\/(?:src|scripts)(?:\/|$)/i,
	/vault\.v1\.json|prefs\.v1\.json|\.sqlite(?:-wal|-shm)?$|(?:^|\/)\.env(?:\.|$)|(?:^|\/)\.(?:claude|codex|cursor|gemini)(?:\/|$)/i,
];

function collectFilesWithHashes(rootDir) {
	const results = [];
	function walk(dir) {
		const entries = readdirSync(dir).sort((a, b) => a.localeCompare(b));
		for (const entry of entries) {
			const full = join(dir, entry);
			const lst = lstatSync(full);
			if (lst.isSymbolicLink()) {
				throw new Error(`Forbidden symlink inside staged Beta artifact: ${full}`);
			}
			const relPosix = relative(rootDir, full).replace(/\\/g, "/");
			if (lst.isDirectory()) {
				walk(full);
			} else if (lst.isFile()) {
				if (forbiddenPathPatterns.some((pat) => pat.test(relPosix))) {
					throw new Error(`Forbidden dev artifact inside staged Beta output: ${relPosix}`);
				}
				const bytes = readFileSync(full);
				const digest = createHash("sha256").update(bytes).digest("hex");
				results.push({ path: relPosix, size: bytes.length, sha256: digest });
			}
		}
	}
	walk(rootDir);
	results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return results;
}

const stagedFiles = collectFilesWithHashes(stageDir);
const artifactDigest = createHash("sha256")
	.update(stagedFiles.map((f) => `${f.path}\t${f.size}\t${f.sha256}`).join("\n"), "utf8")
	.digest("hex");

const releaseManifest = {
	name: "RTS-Agent OS",
	version,
	commit,
	builtAt: new Date().toISOString(),
	platform: "win32",
	arch: process.arch,
	electronVersion: String(runtimeProbe.electron),
	electronMajor,
	kernelNodeVersion: String(runtimeProbe.node),
	kernelNodeMajor,
	entrypoint: "Start-RTS-Agent-OS.cmd",
	fileCount: stagedFiles.length,
	artifactDigest,
	files: stagedFiles,
};

writeFileSync(join(stageDir, "release-manifest.json"), `${JSON.stringify(releaseManifest, null, 2)}\n`, "utf8");

const summary = {
	ok: true,
	stageDir,
	name: releaseManifest.name,
	version: releaseManifest.version,
	commit: releaseManifest.commit,
	electronVersion: releaseManifest.electronVersion,
	electronMajor: releaseManifest.electronMajor,
	kernelNodeVersion: releaseManifest.kernelNodeVersion,
	kernelNodeMajor: releaseManifest.kernelNodeMajor,
	fileCount: releaseManifest.fileCount,
	artifactDigest: releaseManifest.artifactDigest,
};
console.log(JSON.stringify(summary, null, 2));
