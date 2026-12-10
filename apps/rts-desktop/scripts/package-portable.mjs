import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditPortableZipEntries } from "./zip-audit.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");
const desktopPkg = JSON.parse(
	await import("node:fs/promises").then((m) => m.readFile(join(appRoot, "package.json"), "utf8")),
);
const version = typeof desktopPkg.version === "string" ? desktopPkg.version.trim() : "";
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
	throw new Error(`Invalid package.json version: ${version}`);
}

const suppliedStageDir = process.argv[2]?.trim();
const stageDir = suppliedStageDir
	? resolve(suppliedStageDir)
	: resolve(appRoot, "dist", "beta", `RTS-Agent-OS-v${version}-win-x64`);

if (!existsSync(join(stageDir, "Start-RTS-Agent-OS.cmd")) || !existsSync(join(stageDir, "release-manifest.json"))) {
	throw new Error(`Staged portable folder missing or incomplete at ${stageDir}. Run: npm run stage:beta`);
}

const betaParentDir = dirname(stageDir);
const folderName = basename(stageDir);
const zipFileName = `${folderName}.zip`;
const zipPath = join(betaParentDir, zipFileName);
const sha256Path = `${zipPath}.sha256`;

rmSync(zipPath, { force: true });
rmSync(sha256Path, { force: true });

if (process.platform !== "win32") {
	throw new Error(`package-portable.mjs requires Windows tar.exe or zip support (got ${process.platform})`);
}

const tarRes = spawnSync("tar.exe", ["-a", "-cf", zipFileName, folderName], {
	cwd: betaParentDir,
	encoding: "utf8",
	windowsHide: true,
	maxBuffer: 16 * 1024 * 1024,
});
if (tarRes.status !== 0 || !existsSync(zipPath)) {
	throw new Error(`Failed to create portable zip (exit ${tarRes.status}): ${tarRes.stderr || tarRes.stdout}`);
}

const listRes = spawnSync("tar.exe", ["-tf", zipFileName], {
	cwd: betaParentDir,
	encoding: "utf8",
	windowsHide: true,
	maxBuffer: 32 * 1024 * 1024,
});
if (listRes.status !== 0) {
	rmSync(zipPath, { force: true });
	throw new Error(`Failed to audit portable zip contents (exit ${listRes.status}): ${listRes.stderr || listRes.stdout}`);
}
const zipAudit = auditPortableZipEntries((listRes.stdout || "").split(/\r?\n/));
if (!zipAudit.ok) {
	rmSync(zipPath, { force: true });
	throw new Error(`Portable ZIP privacy audit failed:\n${zipAudit.violations.join("\n")}`);
}

const hash = createHash("sha256");
await new Promise((resolveHash, rejectHash) => {
	const rs = createReadStream(zipPath);
	rs.on("data", (chunk) => hash.update(chunk));
	rs.on("end", resolveHash);
	rs.on("error", rejectHash);
});
const sha256 = hash.digest("hex");
writeFileSync(sha256Path, `${sha256}  ${zipFileName}\n`, "utf8");

const sizeBytes = statSync(zipPath).size;
console.log(
	JSON.stringify(
		{
			ok: true,
			version,
			stageDir,
			zipPath,
			sha256Path,
			sizeBytes,
			sha256,
			zipEntryCount: zipAudit.checkedCount,
			zipAuditPassed: true,
		},
		null,
		2,
	),
);
