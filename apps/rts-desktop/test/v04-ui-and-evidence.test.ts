import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildRenderer } from "../scripts/build.mjs";
import type { RedBlueCheckRun, ThreadToolCallRecord, TurnDeliverySummary } from "../src/renderer/types.ts";
import { extractTurnToolFallbackFiles } from "../src/renderer/utils/artifact-scope.ts";
import {
	extractBrowserVerifyToolEvidence,
	extractDeliveryBrowserVerifyEvidence,
	extractRuntimeVisualEvidence,
} from "../src/renderer/utils/runtime-evidence.ts";

const require = createRequire(import.meta.url);
const appRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

const FONT_FILES = [
	"Geist-latin-wght.woff2",
	"GeistMono-latin-wght.woff2",
	"OFL-Geist.txt",
	"OFL-GeistMono.txt",
] as const;

function makeCheckRun(overrides: Partial<RedBlueCheckRun> = {}): RedBlueCheckRun {
	return {
		checkRunId: "chk_1",
		conversationId: "conv_1",
		reviewRunId: "rev_1",
		round: 1,
		revision: 1,
		source: "wave1",
		checkKey: "wave1:runtime-browser",
		title: "Runtime Browser Probe",
		status: "passed",
		summary: "ok",
		findingIds: [],
		startedAt: "2026-12-10T10:00:00.000Z",
		...overrides,
	};
}

describe("Track 1 runtime visual evidence parser", () => {
	it("extracts viewports, motion, interactions, errors and prefers the highest round", () => {
		const round1 = makeCheckRun({
			checkRunId: "chk_r1",
			round: 1,
			runtimeEvidence: {
				artifactHash: "hash_r1",
				entryPath: "old.html",
				probeVersion: "v1",
				reused: false,
				evidenceRefs: [],
			},
			outputExcerpt: JSON.stringify({
				loadStatus: "loaded",
				viewports: [{ name: "desktop", width: 1280, height: 800, screenshotPath: "r1-desktop.png" }],
			}),
		});

		const round2 = makeCheckRun({
			checkRunId: "chk_r2",
			round: 2,
			status: "failed",
			durationMs: 420,
			runtimeEvidence: {
				artifactHash: "hash_r2",
				entryPath: "dist/index.html",
				probeVersion: "v1",
				reused: true,
				evidenceRefs: [],
			},
			outputExcerpt: JSON.stringify({
				loadStatus: "loaded",
				viewports: [
					{
						name: "desktop",
						width: 1280,
						height: 800,
						screenshotPath: "r2-desktop.png",
						blankFrame: false,
						horizontalOverflowPx: 0,
						occludedTargetCount: 1,
					},
					{
						name: "mobile",
						width: 390,
						height: 844,
						screenshotPath: "r2-mobile.png",
						blankFrame: true,
						horizontalOverflowPx: 24,
						occludedTargetCount: 0,
					},
				],
				motion: {
					checked: true,
					animatedElementCount: 2,
					delayMs: 320,
					framePixelDiffRatio: 0.14,
					maxTranslationPx: 18,
					maxRotationDeg: 90,
					primaryTargetDisplaced: false,
					stationarySpinDetected: true,
					frame0Path: "frame0.png",
					frame1Path: "frame1.png",
				},
				interactions: [{ target: "btn-go", noOp: false }, { target: "btn-dead", noOp: true }],
				pageErrors: ["ReferenceError: foo"],
				consoleErrors: ["err1", "err2"],
				failedLocalRequests: ["/missing.css"],
			}),
		});

		const parsed = extractRuntimeVisualEvidence([round1, round2]);
		assert.ok(parsed);
		assert.equal(parsed.sourceKind, "redblue");
		assert.equal(parsed.entryPath, "dist/index.html");
		assert.equal(parsed.status, "failed");
		assert.equal(parsed.reused, true);
		assert.equal(parsed.durationMs, 420);
		assert.equal(parsed.viewports.length, 2);
		assert.equal(parsed.viewports[0].label, "桌面 1280×800");
		assert.equal(parsed.viewports[0].occludedTargetCount, 1);
		assert.equal(parsed.viewports[1].label, "窄屏 390×844");
		assert.equal(parsed.viewports[1].blankFrame, true);
		assert.equal(parsed.viewports[1].horizontalOverflowPx, 24);
		assert.ok(parsed.motion);
		assert.equal(parsed.motion.stationarySpinDetected, true);
		assert.equal(parsed.motion.frame0Path, "frame0.png");
		assert.equal(parsed.motion.frame1Path, "frame1.png");
		assert.equal(parsed.interactionTotal, 2);
		assert.equal(parsed.interactionNoOp, 1);
		assert.equal(parsed.pageErrorCount, 1);
		assert.equal(parsed.consoleErrorCount, 2);
		assert.equal(parsed.failedRequestCount, 1);
	});

	it("falls back to runtimeEvidence command excerpt when outputExcerpt is absent", () => {
		const run = makeCheckRun({
			outputExcerpt: undefined,
			runtimeEvidence: {
				artifactHash: "hash_cmd",
				entryPath: "app.html",
				probeVersion: "v1",
				reused: false,
				evidenceRefs: [
					{
						kind: "command",
						checkRunId: "chk_cmd",
						command: "probe",
						args: [],
						cwdLabel: "workspace",
						exitCode: 0,
						excerpt: JSON.stringify({
							loadStatus: "loaded",
							viewports: [{ name: "desktop", width: 1280, height: 800, screenshotPath: "cmd-desktop.png" }],
						}),
					},
				],
			},
		});

		const parsed = extractRuntimeVisualEvidence([run]);
		assert.ok(parsed);
		assert.equal(parsed.entryPath, "app.html");
		assert.equal(parsed.viewports[0].screenshotPath, "cmd-desktop.png");
	});

	it("returns null for malformed JSON or empty viewports without motion frames", () => {
		const malformed = makeCheckRun({ outputExcerpt: "{not-json" });
		const emptyFrames = makeCheckRun({
			outputExcerpt: JSON.stringify({ loadStatus: "loaded", viewports: [], motion: { checked: true } }),
		});
		assert.equal(extractRuntimeVisualEvidence([malformed, emptyFrames]), null);
		assert.equal(extractRuntimeVisualEvidence([]), null);
	});
});

describe("Track 1 browser_verify tool evidence parser", () => {
	it("parses full viewports payload and derives status from issues", () => {
		const records: ThreadToolCallRecord[] = [
			{
				toolCallId: "tc_other",
				toolName: "read",
				args: {},
				outputText: JSON.stringify({ viewports: [{ name: "desktop", screenshotPath: "ignore.png" }] }),
				status: "completed",
			},
			{
				toolCallId: "tc_err",
				toolName: "browser_verify",
				args: {},
				outputText: JSON.stringify({ viewports: [{ name: "desktop", screenshotPath: "errored.png" }] }),
				isError: true,
				status: "error",
			},
			{
				toolCallId: "tc_ok",
				toolName: "browser_verify",
				args: { entryPath: "scene.html" },
				outputText: JSON.stringify({
					entryPath: "scene.html",
					loadStatus: "loaded",
					reused: false,
					viewports: [{ name: "desktop", width: 1280, height: 800, screenshotPath: "scene-desktop.png" }],
					issues: [{ severity: "P1", summary: "Overflow" }],
					interactions: [{ target: "btn", noOp: true }],
				}),
				status: "completed",
			},
		];

		const ev = extractBrowserVerifyToolEvidence(records);
		assert.ok(ev);
		assert.equal(ev.sourceKind, "browser_verify");
		assert.equal(ev.entryPath, "scene.html");
		assert.equal(ev.status, "failed");
		assert.equal(ev.viewports.length, 1);
		assert.equal(ev.viewports[0].screenshotPath, "scene-desktop.png");
		assert.equal(ev.interactionTotal, 1);
		assert.equal(ev.interactionNoOp, 1);
	});

	it("supports shorthand desktop/mobile/motion screenshot paths and passed status when issues empty", () => {
		const records: ThreadToolCallRecord[] = [
			{
				toolCallId: "tc_short",
				toolName: "browser_verify",
				args: {},
				outputText: JSON.stringify({
					desktopScreenshotPath: "short-desktop.png",
					mobileScreenshotPath: "short-mobile.png",
					motionFrame0Path: "m0.png",
					motionFrame1Path: "m1.png",
					issues: [],
				}),
				status: "completed",
			},
		];

		const ev = extractBrowserVerifyToolEvidence(records);
		assert.ok(ev);
		assert.equal(ev.entryPath, "index.html");
		assert.equal(ev.status, "passed");
		assert.equal(ev.viewports.length, 2);
		assert.equal(ev.viewports[0].label, "桌面 1280×800");
		assert.equal(ev.viewports[1].label, "窄屏 390×844");
		assert.equal(ev.motion?.frame0Path, "m0.png");
		assert.equal(ev.motion?.frame1Path, "m1.png");
	});

	it("parses zero-LLM delivery.browserVerify preflight object", () => {
		const delivery: TurnDeliverySummary = {
			turnId: "turn_preflight",
			outcome: "completed",
			directAnswer: "ok",
			changedFiles: [],
			totalPendingFilesCount: 0,
			checks: [],
			writeState: "written_to_workspace",
			completedAt: "2026-12-10T15:00:00.000Z",
			browserVerify: {
				entryPath: "app/index.html",
				loadStatus: "loaded",
				reused: true,
				viewports: [{ name: "desktop", width: 1280, height: 800, screenshotPath: "pf-desktop.png" }],
				motion: {
					checked: true,
					animatedElementCount: 1,
					delayMs: 320,
					framePixelDiffRatio: 0.08,
					maxTranslationPx: 20,
					maxRotationDeg: 0,
					primaryTargetDisplaced: true,
					stationarySpinDetected: false,
					frame0Path: "pf-t0.png",
					frame1Path: "pf-t1.png",
				},
				interactions: [],
				pageErrors: [],
				consoleErrors: [],
				failedLocalRequests: [],
				issues: [],
			},
		};

		const ev = extractDeliveryBrowserVerifyEvidence(delivery);
		assert.ok(ev);
		assert.equal(ev.sourceKind, "browser_verify");
		assert.equal(ev.entryPath, "app/index.html");
		assert.equal(ev.reused, true);
		assert.equal(ev.status, "passed");
		assert.equal(ev.viewports.length, 1);
		assert.equal(ev.viewports[0].screenshotPath, "pf-desktop.png");
		assert.equal(ev.motion?.frame0Path, "pf-t0.png");
		assert.equal(ev.motion?.frame1Path, "pf-t1.png");
	});

	it("returns null when browser_verify or delivery.browserVerify reports unavailable", () => {
		const unavailablePayload = {
			unavailable: true,
			entryPath: "index.html",
			reason: "Desktop browser probe unavailable",
			issues: [],
		};
		const records: ThreadToolCallRecord[] = [
			{
				toolCallId: "tc_unavail",
				toolName: "browser_verify",
				args: {},
				outputText: JSON.stringify(unavailablePayload),
				status: "completed",
			},
		];
		const delivery: TurnDeliverySummary = {
			turnId: "turn_unavail",
			outcome: "completed",
			directAnswer: "ok",
			changedFiles: [],
			totalPendingFilesCount: 0,
			checks: [],
			writeState: "written_to_workspace",
			completedAt: "2026-12-10T15:00:00.000Z",
			browserVerify: unavailablePayload,
		};

		assert.equal(extractBrowserVerifyToolEvidence(records), null);
		assert.equal(extractDeliveryBrowserVerifyEvidence(delivery), null);
	});
});

describe("vault.cjs reducedMotion preference & font asset bundling", () => {
	it("defaults, persists, and sanitizes reducedMotion in temporary preferences file", () => {
		const { readPreferences, writePreferences } = require("../electron/vault.cjs") as {
			readPreferences: (file: string) => Record<string, unknown>;
			writePreferences: (file: string, patch: Record<string, unknown>) => Record<string, unknown>;
		};

		const tmpDir = mkdtempSync(join(tmpdir(), "rts-v04-prefs-"));
		const prefsFile = join(tmpDir, "preferences.json");
		try {
			const initial = readPreferences(prefsFile);
			assert.equal(initial.prefsVersion, 6);
			assert.equal(initial.defaultWorkbenchOpen, false);
			assert.equal(initial.defaultPermissionLevel, "full-access");
			assert.equal(initial.interactionStyle, "claude");
			assert.equal(initial.reducedMotion, false);

			const updated = writePreferences(prefsFile, { reducedMotion: true });
			assert.equal(updated.reducedMotion, true);

			const reloaded = readPreferences(prefsFile);
			assert.equal(reloaded.reducedMotion, true);

			const sanitized = writePreferences(prefsFile, { reducedMotion: "yes-please" });
			assert.equal(sanitized.reducedMotion, false);

			// Migrating from v5 preserves explicit user preferences for workbench & permissions.
			writeFileSync(
				prefsFile,
				JSON.stringify({ prefsVersion: 5, defaultWorkbenchOpen: true, defaultPermissionLevel: "read-only" }),
				"utf8",
			);
			const migrated = readPreferences(prefsFile);
			assert.equal(migrated.prefsVersion, 6);
			assert.equal(migrated.defaultWorkbenchOpen, true);
			assert.equal(migrated.defaultPermissionLevel, "read-only");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("contains valid non-empty Geist OFL fonts in public/fonts and copies them in buildRenderer", async () => {
		const publicFontsDir = resolve(appRoot, "public/fonts");
		for (const file of FONT_FILES) {
			const full = join(publicFontsDir, file);
			assert.equal(existsSync(full), true, `Missing public font asset: ${file}`);
			assert.ok(statSync(full).size > 0, `Empty public font asset: ${file}`);
		}
		assert.match(readFileSync(join(publicFontsDir, "Geist-latin-wght.woff2")).subarray(0, 4).toString("ascii"), /^wOF2$/);
		assert.match(readFileSync(join(publicFontsDir, "GeistMono-latin-wght.woff2")).subarray(0, 4).toString("ascii"), /^wOF2$/);

		const tmpOut = mkdtempSync(join(tmpdir(), "rts-v04-build-"));
		try {
			await buildRenderer({ outDir: tmpOut, production: false });
			for (const file of FONT_FILES) {
				const built = join(tmpOut, "fonts", file);
				assert.equal(existsSync(built), true, `Missing staged build font: ${file}`);
				assert.ok(statSync(built).size > 0, `Empty staged build font: ${file}`);
			}
		} finally {
			rmSync(tmpOut, { recursive: true, force: true });
		}
	});
});

describe("extractTurnToolFallbackFiles delete_file and move_file support", () => {
	it("maps completed delete_file and move_file calls cleanly and ignores errors", () => {
		const calls: ThreadToolCallRecord[] = [
			{
				toolCallId: "tc_del",
				toolName: "delete_file",
				args: { path: "old.ts" },
				status: "completed",
			},
			{
				toolCallId: "tc_mv",
				toolName: "move_file",
				args: { fromPath: "a.ts", toPath: "src/b.ts" },
				status: "completed",
			},
			{
				toolCallId: "tc_err",
				toolName: "delete_file",
				args: { path: "keep.ts" },
				isError: true,
				status: "error",
			},
		];

		const files = extractTurnToolFallbackFiles(calls);
		assert.deepEqual(
			files.map((f) => ({ path: f.path, action: f.action })),
			[
				{ path: "old.ts", action: "deleted" },
				{ path: "a.ts", action: "deleted" },
				{ path: "src/b.ts", action: "modified" },
			],
		);
	});
});
