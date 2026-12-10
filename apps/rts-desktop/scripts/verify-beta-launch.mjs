import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function getFreePort() {
	return new Promise((resolvePort, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			srv.close(() => resolvePort(addr.port));
		});
		srv.on("error", reject);
	});
}

class CdpClient {
	constructor(wsUrl) {
		this.ws = new WebSocket(wsUrl);
		this.nextId = 1;
		this.pending = new Map();
		this.readyPromise = new Promise((resolveReady, reject) => {
			this.ws.addEventListener("open", () => resolveReady());
			this.ws.addEventListener("error", (err) => reject(err));
		});
		this.ws.addEventListener("message", (evt) => {
			const msg = JSON.parse(String(evt.data));
			if (msg.id && this.pending.has(msg.id)) {
				const { resolve: resFn, reject: rejFn } = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				if (msg.error) rejFn(new Error(msg.error.message || JSON.stringify(msg.error)));
				else resFn(msg.result);
			}
		});
	}
	async connect() {
		await this.readyPromise;
	}
	call(method, params = {}) {
		const id = this.nextId++;
		return new Promise((resolveCall, reject) => {
			this.pending.set(id, { resolve: resolveCall, reject });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}
	async eval(expression) {
		const res = await this.call("Runtime.evaluate", {
			expression: `(async () => { ${expression} })()`,
			awaitPromise: true,
			returnByValue: true,
		});
		if (res.exceptionDetails) {
			throw new Error(
				res.exceptionDetails.exception?.description ||
					res.exceptionDetails.text ||
					JSON.stringify(res.exceptionDetails),
			);
		}
		return res.result?.value;
	}
	close() {
		this.ws.close();
	}
}

async function waitUntil(fn, label, timeoutMs = 25_000) {
	const deadline = Date.now() + timeoutMs;
	let lastErr;
	while (Date.now() < deadline) {
		try {
			const v = await fn();
			if (v) return v;
		} catch (err) {
			lastErr = err;
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

function copyTreeReal(srcDir, dstDir) {
	mkdirSync(dstDir, { recursive: true });
	for (const entry of readdirSync(srcDir)) {
		const srcChild = join(srcDir, entry);
		const dstChild = join(dstDir, entry);
		const lst = lstatSync(srcChild);
		if (lst.isSymbolicLink()) {
			throw new Error(`Unexpected symlink in staged Beta artifact: ${srcChild}`);
		}
		if (lst.isDirectory()) {
			copyTreeReal(srcChild, dstChild);
		} else if (lst.isFile()) {
			copyFileSync(srcChild, dstChild);
		}
	}
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");
const desktopPkg = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8"));
const expectedVersion = typeof desktopPkg.version === "string" ? desktopPkg.version.trim() : "";
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(expectedVersion)) {
	throw new Error(`Invalid package.json version: ${expectedVersion}`);
}
const suppliedStageDir = process.argv[2]?.trim();
const stageDir = suppliedStageDir
	? resolve(suppliedStageDir)
	: resolve(appRoot, "dist", "beta", `RTS-Agent-OS-v${expectedVersion}-win-x64`);

const manifestPath = join(stageDir, "release-manifest.json");
if (!existsSync(manifestPath)) {
	throw new Error(`release-manifest.json missing at ${manifestPath}. Run: npm run stage:beta -w @rts/desktop`);
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (manifest.version !== expectedVersion || manifest.electronMajor !== 45 || manifest.kernelNodeMajor !== 24) {
	throw new Error(`Manifest runtime identity mismatch: ${JSON.stringify(manifest)}`);
}
if (!manifest.commit || !manifest.artifactDigest || !Array.isArray(manifest.files)) {
	throw new Error("Manifest missing required commit, artifactDigest, or files inventory");
}

// 1. Audit staged artifact integrity & zero unlisted/dev files
const actualFiles = [];
function walkStaged(dir) {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const lst = lstatSync(full);
		if (lst.isSymbolicLink()) {
			throw new Error(`Forbidden symlink found: ${full}`);
		}
		const relPosix = relative(stageDir, full).replace(/\\/g, "/");
		if (relPosix === "release-manifest.json") continue;
		if (lst.isDirectory()) {
			walkStaged(full);
		} else if (lst.isFile()) {
			if (
				/(?:^|\/)default_app\.asar$|\.map$|\.tsbuildinfo$/i.test(relPosix) ||
				/(?:^|\/)node_modules\/(?:vitest|typescript|esbuild|@biomejs|playwright|electron)(?:\/|$)/i.test(relPosix) ||
				/(?:^|\/)resources\/app\/(?:src|scripts)(?:\/|$)/i.test(relPosix)
			) {
				throw new Error(`Forbidden dev artifact found in staged output: ${relPosix}`);
			}
			const buf = readFileSync(full);
			actualFiles.push({
				path: relPosix,
				size: buf.length,
				sha256: createHash("sha256").update(buf).digest("hex"),
			});
		}
	}
}
walkStaged(stageDir);
actualFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
if (actualFiles.length !== manifest.files.length) {
	throw new Error(`File count mismatch: actual=${actualFiles.length} manifest=${manifest.files.length}`);
}
for (let i = 0; i < actualFiles.length; i += 1) {
	const a = actualFiles[i];
	const m = manifest.files[i];
	if (a.path !== m.path || a.size !== m.size || a.sha256 !== m.sha256) {
		throw new Error(`Manifest mismatch on entry ${i}: actual=${JSON.stringify(a)} manifest=${JSON.stringify(m)}`);
	}
}
const recomputedDigest = createHash("sha256")
	.update(actualFiles.map((f) => `${f.path}\t${f.size}\t${f.sha256}`).join("\n"), "utf8")
	.digest("hex");
if (recomputedDigest !== manifest.artifactDigest) {
	throw new Error(`artifactDigest mismatch: recomputed=${recomputedDigest} manifest=${manifest.artifactDigest}`);
}

const stagedLauncherText = readFileSync(join(stageDir, "Start-RTS-Agent-OS.cmd"), "utf8");
const stagedKernelEntryText = readFileSync(join(stageDir, "resources", "app", "server", "kernel-entry.mjs"), "utf8");
const sourceTreePattern = /[A-Za-z]:[\\/]rts-agent-os|packages[\\/]rts-kernel|\.\.\/\.\.\/\.\.\/packages|node_modules[\\/]electron/i;
if (sourceTreePattern.test(stagedLauncherText) || sourceTreePattern.test(stagedKernelEntryText)) {
	throw new Error("Packaged launcher or kernel-entry.mjs still references checkout source tree");
}

// 2. Copy staged Beta artifact outside checkout into a path containing spaces & prepare isolated profile
const tempBase = mkdtempSync(join(tmpdir(), "RTS Beta Launch "));
const copiedBetaDir = join(tempBase, `RTS Agent OS v${expectedVersion}`);
const copiedLauncher = join(copiedBetaDir, "Start-RTS-Agent-OS.cmd");
const dataDir = join(tempBase, "Fresh Data Dir");
const userDataDir = join(tempBase, "Fresh User Profile");
const emptyHomeDir = join(tempBase, "Fresh Home Dir");
const workspaceDir = join(tempBase, "Smoke Workspace Dir");
const bundleDir = join(tempBase, "Smoke Bundle Dir");

mkdirSync(dataDir, { recursive: true });
mkdirSync(userDataDir, { recursive: true });
mkdirSync(emptyHomeDir, { recursive: true });
mkdirSync(workspaceDir, { recursive: true });
mkdirSync(join(bundleDir, ".claude-plugin"), { recursive: true });
mkdirSync(join(bundleDir, "skills", "beta-skill"), { recursive: true });

writeFileSync(join(workspaceDir, "README.md"), "# Packaged Beta Smoke Workspace\n", "utf8");
writeFileSync(
	join(bundleDir, ".claude-plugin", "plugin.json"),
	JSON.stringify({ name: "beta-smoke-plugin", version: "0.1.0", description: "Standalone Beta launch bundle test" }),
	"utf8",
);
writeFileSync(
	join(bundleDir, "skills", "beta-skill", "SKILL.md"),
	"---\nname: beta-skill\ndescription: Verify packaged ecosystem import\n---\nCheck output.\n",
	"utf8",
);

copyTreeReal(stageDir, copiedBetaDir);

// 3. Build stripped standard-user environment without dev Node / npm on PATH
const systemRoot = process.env.SystemRoot || "C:\\Windows";
const strippedPath = [
	join(systemRoot, "System32"),
	systemRoot,
	join(systemRoot, "System32", "Wbem"),
	join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
].join(";");

const cleanEnv = { ...process.env, PATH: strippedPath, Path: strippedPath };
for (const keyName of [
	"OPENAI_API_KEY",
	"DEEPSEEK_API_KEY",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"OPENROUTER_API_KEY",
	"MOONSHOT_API_KEY",
	"ZHIPU_API_KEY",
	"DASHSCOPE_API_KEY",
]) {
	delete cleanEnv[keyName];
}
cleanEnv.RTS_ECOSYSTEM_USER_HOME = emptyHomeDir;
cleanEnv.RTS_LAUNCH_WAIT = "1";

const whereNode = spawnSync("where.exe", ["node"], { env: cleanEnv, encoding: "utf8", windowsHide: true });
const whereNpm = spawnSync("where.exe", ["npm"], { env: cleanEnv, encoding: "utf8", windowsHide: true });
if (whereNode.status === 0 || whereNpm.status === 0) {
	throw new Error(
		`Expected stripped PATH without dev node/npm: node=${whereNode.status} (${whereNode.stdout.trim()}), npm=${whereNpm.status} (${whereNpm.stdout.trim()})`,
	);
}

const comspec = process.env.ComSpec || join(systemRoot, "System32", "cmd.exe");
const activeChildren = new Set();

async function launchPackagedInstance(launchLabel) {
	const cdpPort = await getFreePort();
	const cmdArgsLine = [
		`"${copiedLauncher}"`,
		"--data-dir",
		`"${dataDir}"`,
		`"--user-data-dir=${userDataDir}"`,
		`--remote-debugging-port=${cdpPort}`,
		"--disable-gpu",
	].join(" ");
	const child = spawn(comspec, ["/d", "/s", "/c", `"${cmdArgsLine}"`], {
		cwd: copiedBetaDir,
		env: cleanEnv,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		windowsVerbatimArguments: true,
	});
	activeChildren.add(child);
	let stdoutBuf = "";
	let stderrBuf = "";
	child.stdout.on("data", (d) => {
		stdoutBuf += String(d);
	});
	child.stderr.on("data", (d) => {
		stderrBuf += String(d);
	});
	const exitPromise = new Promise((resolveExit) => {
		child.once("exit", (code, signal) => {
			activeChildren.delete(child);
			resolveExit({ code, signal, stdout: stdoutBuf, stderr: stderrBuf });
		});
	});

	const pageTarget = await waitUntil(async () => {
		if (child.exitCode !== null) {
			throw new Error(`${launchLabel} exited prematurely (${child.exitCode}): ${stderrBuf || stdoutBuf}`);
		}
		const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
		const targets = await r.json();
		return targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
	}, `${launchLabel} CDP target`);

	const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
	await cdp.connect();
	await cdp.call("Runtime.enable");
	const launchConsoleErrors = [];
	cdp.ws.addEventListener("message", (evt) => {
		const m = JSON.parse(String(evt.data));
		if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
			launchConsoleErrors.push(JSON.stringify(m.params.args));
		}
		if (m.method === "Runtime.exceptionThrown") {
			launchConsoleErrors.push(JSON.stringify(m.params.exceptionDetails));
		}
	});
	await cdp.call("Page.enable").catch(() => {});
	await cdp.call("Page.bringToFront").catch(() => {});
	await waitUntil(
		() =>
			cdp.eval(`
				const st = window.__RTS_DESKTOP_STATUS__;
				if (!st?.ready) return null;
				if (!st.ok) throw new Error(st.error || "Desktop startup error");
				return st;
			`),
		`${launchLabel} renderer ready`,
	);

	return {
		child,
		cdp,
		launchConsoleErrors,
		async closeCleanly() {
			try {
				await cdp.eval("window.close();").catch(() => {});
			} catch {
				// Window closing tears down WebSocket.
			}
			cdp.close();
			const result = await Promise.race([
				exitPromise,
				new Promise((_, reject) => setTimeout(() => reject(new Error(`${launchLabel} clean exit timed out`)), 15_000)),
			]);
			if (result.code !== 0) {
				throw new Error(`${launchLabel} exited with non-zero code ${result.code}: ${result.stderr || result.stdout}`);
			}
			return result;
		},
	};
}

const allConsoleErrors = [];
try {
	// 4. First launch in clean profile off-checkout
	const launch1 = await launchPackagedInstance("Launch 1");
	const appInfo1 = await launch1.cdp.eval("return await window.rtsDesktop.getAppInfo();");
	const health1 = await launch1.cdp.eval("return await window.rtsDesktop.api('GET', '/v1/health');");
	const badge1 = await launch1.cdp.eval("return document.querySelector('[data-testid=\"app-version-badge\"]')?.innerText || '';");
	const onboarding1 = await launch1.cdp.eval(`
		const box = document.querySelector('[data-testid="empty-provider-onboarding"]');
		const btn = document.querySelector('[data-testid="onboarding-open-models"]');
		return box && btn ? { visible: true, text: box.innerText } : null;
	`);

	if (
		appInfo1.version !== expectedVersion ||
		appInfo1.packaged !== true ||
		appInfo1.electronMajor !== 45 ||
		appInfo1.kernelNodeMajor !== 24 ||
		appInfo1.commit !== manifest.commit ||
		health1.version !== expectedVersion ||
		health1.packaged !== true ||
		health1.electronMajor !== 45 ||
		health1.kernelNodeMajor !== 24 ||
		health1.commit !== manifest.commit ||
		badge1 !== `v${expectedVersion}` ||
		!onboarding1?.visible
	) {
		throw new Error(
			`Identity or onboarding check failed: appInfo=${JSON.stringify(appInfo1)} health=${JSON.stringify(health1)} badge=${badge1} onboarding=${JSON.stringify(onboarding1)}`,
		);
	}

	// Open Settings -> About via UI & check About version identity
	await launch1.cdp.eval("document.querySelector('[data-testid=\"onboarding-open-models\"]').click();");
	await waitUntil(
		() => launch1.cdp.eval("return document.body.innerText.includes('模型与密钥库');"),
		"Models tab via onboarding",
	);
	await launch1.cdp.eval(`
		const aboutBtn = [...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('关于'));
		aboutBtn.click();
	`);
	const aboutVersion1 = await waitUntil(
		() => launch1.cdp.eval("return document.querySelector('[data-testid=\"about-app-version\"]')?.innerText || '';"),
		"About version display",
	);
	if (!aboutVersion1.includes(`v${expectedVersion}`)) {
		throw new Error(`About tab version mismatch: ${aboutVersion1}`);
	}

	// Mount workspace + import ecosystem bundle via EcosystemTab UI
	const mountRes = await launch1.cdp.eval(
		`return await window.rtsDesktop.api("POST", "/v1/workspaces", { rootPath: ${JSON.stringify(workspaceDir)} });`,
	);
	const mountedWsId = mountRes.workspace.workspaceId;

	await launch1.cdp.eval("location.reload();");
	await waitUntil(() => launch1.cdp.eval("return Boolean(window.__RTS_DESKTOP_STATUS__?.ready);"), "post-mount reload");
	await launch1.cdp.eval(`
		const settingsBtn = [...document.querySelectorAll('.sidebar button, .conv-welcome button')].find(b => b.textContent.includes('模型与密钥设置') || b.getAttribute('title')?.includes('设置'));
		settingsBtn.click();
	`);
	await waitUntil(
		() => launch1.cdp.eval("return Boolean([...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('插件与生态')));"),
		"settings nav ready",
	);
	await launch1.cdp.eval(`
		const ecoBtn = [...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('插件与生态'));
		ecoBtn.click();
	`);
	await waitUntil(
		() => launch1.cdp.eval("return Boolean(document.querySelector('[data-testid=\"eco-path-import-input\"]'));"),
		"EcosystemTab import input ready",
	);
	await launch1.cdp.eval(`
		const inp = document.querySelector('[data-testid="eco-path-import-input"]');
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
		setter.call(inp, ${JSON.stringify(bundleDir)});
		inp.dispatchEvent(new Event("input", { bubbles: true }));
	`);
	await waitUntil(
		() => launch1.cdp.eval("return !document.querySelector('[data-testid=\"eco-path-import-submit\"]').disabled;"),
		"EcosystemTab import submit enabled",
	);
	await launch1.cdp.eval("document.querySelector('[data-testid=\"eco-path-import-submit\"]').click();");
	await waitUntil(
		() => launch1.cdp.eval("return document.body.innerText.includes('beta-smoke-plugin');"),
		"beta-smoke-plugin rendered in EcosystemTab",
	);

	// Verify real node:sqlite file created under dataDir
	const sqlitePath = join(dataDir, "rts-kernel.sqlite");
	if (!existsSync(sqlitePath)) {
		throw new Error(`Expected SQLite database file missing: ${sqlitePath}`);
	}
	const sqliteHeader = readFileSync(sqlitePath).subarray(0, 16).toString("utf8");
	if (sqliteHeader !== "SQLite format 3\0") {
		throw new Error(`Invalid SQLite header at ${sqlitePath}: ${JSON.stringify(sqliteHeader)}`);
	}

	allConsoleErrors.push(...launch1.launchConsoleErrors);
	const exit1 = await launch1.closeCleanly();

	// 5. Second launch against same profile & SQLite DB -> verify restart persistence
	const launch2 = await launchPackagedInstance("Launch 2");
	const health2 = await launch2.cdp.eval("return await window.rtsDesktop.api('GET', '/v1/health');");
	const persistedState = await launch2.cdp.eval(`
		const ws = await window.rtsDesktop.api("GET", "/v1/workspaces");
		const eco = await window.rtsDesktop.api("GET", "/v1/workspaces/${mountedWsId}/ecosystem");
		return {
			workspaces: ws.workspaces,
			bundles: eco.manifest.bundles,
			badge: document.querySelector('[data-testid="app-version-badge"]')?.innerText || '',
		};
	`);
	if (
		health2.version !== expectedVersion ||
		health2.kernelNodeMajor !== 24 ||
		!persistedState.workspaces.some((w) => w.workspaceId === mountedWsId) ||
		!persistedState.bundles.some((b) => b.name === "beta-smoke-plugin") ||
		persistedState.badge !== `v${expectedVersion}`
	) {
		throw new Error(`Restart persistence mismatch: health2=${JSON.stringify(health2)} persisted=${JSON.stringify(persistedState)}`);
	}
	allConsoleErrors.push(...launch2.launchConsoleErrors);
	const exit2 = await launch2.closeCleanly();

	const report = {
		ok: allConsoleErrors.length === 0,
		stageDir,
		copiedBetaDir,
		strippedPathVerified: { whereNodeCode: whereNode.status, whereNpmCode: whereNpm.status },
		manifestIdentity: {
			version: manifest.version,
			commit: manifest.commit,
			electronMajor: manifest.electronMajor,
			kernelNodeMajor: manifest.kernelNodeMajor,
			fileCount: manifest.fileCount,
			artifactDigest: manifest.artifactDigest,
		},
		launch1: {
			exitCode: exit1.code,
			version: health1.version,
			electronMajor: health1.electronMajor,
			kernelNodeMajor: health1.kernelNodeMajor,
			aboutVersion1,
			sqliteHeaderValid: true,
			onboardingVisible: onboarding1.visible,
		},
		launch2: {
			exitCode: exit2.code,
			version: health2.version,
			kernelNodeMajor: health2.kernelNodeMajor,
			persistedWorkspaceCount: persistedState.workspaces.length,
			persistedBundleNames: persistedState.bundles.map((b) => b.name),
		},
		consoleErrors: allConsoleErrors,
	};
	console.log(JSON.stringify(report, null, 2));
	if (!report.ok) {
		process.exitCode = 1;
	}
} finally {
	for (const child of activeChildren) {
		if (child.pid && process.platform === "win32") {
			try {
				execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
			} catch {
				// Already exited.
			}
		} else {
			child.kill("SIGTERM");
		}
	}
	rmSync(tempBase, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
}
