import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	throw new Error("Electron executable not found");
}

const workDir = mkdtempSync(join(tmpdir(), "rts-probe-selftest-"));
const siteDir = join(workDir, "site");
mkdirSync(siteDir, { recursive: true });

try {
	writeFileSync(
		join(siteDir, "hidden-blank.html"),
		`<!doctype html><html><body style="margin:0;background:#fff"><main hidden><h1>Hidden App</h1></main></body></html>`,
		"utf8",
	);

	writeFileSync(
		join(siteDir, "dead-save-btn.html"),
		`<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h1>Settings</h1><button id="save">保存设置</button></body></html>`,
		"utf8",
	);

	writeFileSync(
		join(siteDir, "valid-circle.svg"),
		`<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#ea580c"/></svg>`,
		"utf8",
	);

	writeFileSync(
		join(siteDir, "stationary-bike.html"),
		`<!doctype html><html><head><style>
@keyframes spinWheel { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
#wheel { transform-box: fill-box; transform-origin: center; animation: spinWheel 0.5s linear infinite; }
</style></head><body style="margin:0;padding:24px">
<svg width="260" height="140" viewBox="0 0 260 140">
  <g id="bike">
    <line x1="60" y1="90" x2="170" y2="90" stroke="#1e293b" stroke-width="5"/>
    <g id="wheel">
      <circle cx="120" cy="90" r="28" fill="none" stroke="#ea580c" stroke-width="4"/>
      <rect x="116" y="64" width="8" height="52" fill="#0f172a"/>
    </g>
  </g>
</svg></body></html>`,
		"utf8",
	);

	writeFileSync(
		join(siteDir, "moving-bike.html"),
		`<!doctype html><html><head><style>
@keyframes rideAcross { from { transform: translateX(0px); } to { transform: translateX(140px); } }
#bike { animation: rideAcross 0.7s linear infinite; }
</style></head><body style="margin:0;padding:24px">
<svg width="320" height="140" viewBox="0 0 320 140">
  <g id="bike">
    <circle cx="50" cy="90" r="24" fill="#ea580c"/>
    <rect x="40" y="60" width="40" height="16" fill="#0f172a"/>
  </g>
</svg></body></html>`,
		"utf8",
	);

	writeFileSync(
		join(siteDir, "mobile-overflow-working.html"),
		`<!doctype html><html><body style="font-family:sans-serif;padding:16px">
<div style="width:760px;background:#f1f5f9;padding:12px">Wide Block</div>
<button id="toggle">切换</button><span id="status">off</span>
<script>document.getElementById('toggle').addEventListener('click',()=>{document.getElementById('status').textContent='on';});</script>
</body></html>`,
		"utf8",
	);

	writeFileSync(
		join(siteDir, "theme-toggle.html"),
		`<!doctype html><html><body style="padding:16px"><button id="theme" onclick="document.body.style.background='blue'">Theme</button></body></html>`,
		"utf8",
	);

	const cases = [
		{ id: "hidden-blank", entryFile: "hidden-blank.html", probeInteractions: false, probeMotion: false },
		{ id: "dead-save-btn", entryFile: "dead-save-btn.html", probeInteractions: true, probeMotion: false },
		{ id: "valid-circle", entryFile: "valid-circle.svg", probeInteractions: false, probeMotion: true, motionDelayMs: 220 },
		{ id: "stationary-bike", entryFile: "stationary-bike.html", probeInteractions: false, probeMotion: true, motionDelayMs: 320 },
		{ id: "moving-bike", entryFile: "moving-bike.html", probeInteractions: false, probeMotion: true, motionDelayMs: 320 },
		{ id: "mobile-overflow-working", entryFile: "mobile-overflow-working.html", probeInteractions: true, probeMotion: false },
		{ id: "theme-toggle", entryFile: "theme-toggle.html", probeInteractions: true, probeMotion: false },
	];
	writeFileSync(join(workDir, "cases.json"), JSON.stringify(cases, null, 2), "utf8");

	const res = spawnSync(
		electronExe,
		[join(desktopRoot, "electron", "main.cjs"), "--probe-selftest", workDir],
		{
			cwd: desktopRoot,
			stdio: "inherit",
			windowsHide: true,
		},
	);
	assert.equal(res.status, 0, `Electron --probe-selftest failed with exit code ${res.status}`);

	const report = JSON.parse(readFileSync(join(workDir, "probe-selftest-report.json"), "utf8"));
	assert.equal(report.ok, true);
	const byId = new Map(report.results.map((r) => [r.id, r]));
	for (const r of report.results) {
		console.log(
			`[probe-selftest] ${r.id}: blank=${r.viewports?.[0]?.blankFrame} overflowMobile=${r.viewports?.[1]?.horizontalOverflowPx ?? 0} interactions=${JSON.stringify(r.interactions)} motion=${JSON.stringify(r.motion)}`,
		);
	}

	// 1. Hidden blank page
	const hidden = byId.get("hidden-blank");
	assert.equal(hidden.loadStatus, "loaded");
	assert.equal(hidden.viewports[0].rootHidden, true);
	assert.equal(hidden.viewports[0].visibleElementCount, 0);
	assert.equal(hidden.viewports[0].blankFrame, true);

	// 2. Dead Save button
	const deadBtn = byId.get("dead-save-btn");
	assert.equal(deadBtn.interactions.length, 1);
	assert.equal(deadBtn.interactions[0].selector, "#save");
	assert.equal(deadBtn.interactions[0].noOp, true);

	// 3. Valid single-circle SVG passes clean
	const circle = byId.get("valid-circle");
	assert.equal(circle.loadStatus, "loaded");
	assert.equal(circle.viewports[0].blankFrame, false);
	assert.equal(circle.viewports[0].rootHidden, false);
	assert.ok(circle.viewports[0].visibleElementCount >= 1);
	assert.equal(circle.motion.stationarySpinDetected, false);

	// 4. Stationary spinning wheel caught
	const stationary = byId.get("stationary-bike");
	assert.equal(stationary.motion.checked, true);
	assert.equal(stationary.motion.primaryTargetDisplaced, false);
	assert.equal(stationary.motion.stationarySpinDetected, true);

	// 5. Actually moving bike clears stationary check
	const moving = byId.get("moving-bike");
	assert.equal(moving.motion.checked, true);
	assert.equal(moving.motion.primaryTargetDisplaced, true);
	assert.equal(moving.motion.stationarySpinDetected, false);

	// 6. Mobile overflow + working button
	const mobile = byId.get("mobile-overflow-working");
	assert.equal(mobile.interactions[0].selector, "#toggle");
	assert.equal(mobile.interactions[0].domMutated, true);
	assert.equal(mobile.interactions[0].noOp, false);
	assert.ok(mobile.viewports[1].horizontalOverflowPx > 100);

	// 7. Pure style/theme toggle (a34)
	const theme = byId.get("theme-toggle");
	assert.equal(theme.interactions[0].selector, "#theme");
	assert.equal(theme.interactions[0].stateChanged, true);
	assert.equal(theme.interactions[0].noOp, false);

	console.log("[verify:runtime-probe] All 7 Chromium runtime probe selftest assertions passed!");
} finally {
	rmSync(workDir, { recursive: true, force: true });
}
