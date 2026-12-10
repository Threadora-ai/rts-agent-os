import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, "..");
const repoRoot = resolve(desktopRoot, "..", "..");

const electronExe = [
	join(desktopRoot, "node_modules", "electron", "dist", "electron.exe"),
	join(repoRoot, "node_modules", "electron", "dist", "electron.exe"),
].find((p) => existsSync(p));

if (!electronExe) {
	throw new Error("Electron executable not found under apps/rts-desktop/node_modules or repo root");
}

const tempRoot = mkdtempSync(join(tmpdir(), "rts-verify-phase1-"));
const smokeDir = join(tempRoot, "smoke");
const dataDir = join(tempRoot, "data");
const userDataDir = join(tempRoot, "userdata");
const cdpScratchDir = join(tempRoot, "cdp");
for (const dir of [smokeDir, dataDir, userDataDir, cdpScratchDir]) {
	mkdirSync(dir, { recursive: true });
}

try {
	console.log("[verify:phase1] Running Electron --smoke-capture...");
	const smokeRes = spawnSync(
		electronExe,
		[
			join(desktopRoot, "electron", "main.cjs"),
			"--smoke-capture",
			smokeDir,
			"--data-dir",
			dataDir,
			`--user-data-dir=${userDataDir}`,
		],
		{
			cwd: desktopRoot,
			stdio: "inherit",
			windowsHide: true,
		},
	);
	if (smokeRes.status !== 0) {
		throw new Error(`Electron --smoke-capture failed with exit code ${smokeRes.status}`);
	}

	const smokeReportPath = join(smokeDir, "smoke-report.json");
	const smokeReport = JSON.parse(readFileSync(smokeReportPath, "utf8"));
	if (!smokeReport.ok || (smokeReport.consoleErrors?.length ?? 0) > 0) {
		throw new Error(`Smoke report failed: ${JSON.stringify(smokeReport)}`);
	}
	console.log(`[verify:phase1] --smoke-capture passed (${smokeReport.screenshots?.length ?? 0} screenshots)`);

	console.log("[verify:phase1] Running Phase 1 CDP rewind & replay smoke...");
	const cdpRes = spawnSync(
		process.execPath,
		[join(here, "phase1-rewind-replay-smoke.mjs"), cdpScratchDir],
		{
			cwd: desktopRoot,
			stdio: "inherit",
			windowsHide: true,
		},
	);
	if (cdpRes.status !== 0) {
		throw new Error(`phase1-rewind-replay-smoke.mjs failed with exit code ${cdpRes.status}`);
	}

	const cdpReportPath = join(cdpScratchDir, "t1c5-e2e", "t1c5-smoke-report.json");
	const cdpReport = JSON.parse(readFileSync(cdpReportPath, "utf8"));
	if (!cdpReport.ok || (cdpReport.consoleErrors?.length ?? 0) > 0) {
		throw new Error(`CDP rewind/replay smoke report failed: ${JSON.stringify(cdpReport)}`);
	}
	console.log("[verify:phase1] Phase 1 Electron regression suite passed.");
} finally {
	rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
