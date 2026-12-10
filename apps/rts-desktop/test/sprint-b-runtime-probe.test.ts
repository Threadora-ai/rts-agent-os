import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	analyzeBitmapBlankness,
	computeBitmapDiffRatio,
	isAllowedLoopbackProbeUrl,
	isPathInsideDir,
	startRuntimeProbeBridge,
} from "../electron/runtime-probe.cjs";

function makeSolidBgra(width: number, height: number, b: number, g: number, r: number): Buffer {
	const buf = Buffer.alloc(width * height * 4);
	for (let i = 0; i < width * height; i += 1) {
		const idx = i * 4;
		buf[idx] = b;
		buf[idx + 1] = g;
		buf[idx + 2] = r;
		buf[idx + 3] = 255;
	}
	return buf;
}

describe("electron runtime-probe helpers & bridge", () => {
	it("allows only loopback http URLs and enforces evidence root containment", () => {
		assert.equal(isAllowedLoopbackProbeUrl("http://127.0.0.1:41234/index.html"), true);
		assert.equal(isAllowedLoopbackProbeUrl("http://localhost:8080/a.svg"), true);
		assert.equal(isAllowedLoopbackProbeUrl("https://127.0.0.1:41234/index.html"), false);
		assert.equal(isAllowedLoopbackProbeUrl("http://example.com:80/index.html"), false);
		assert.equal(isAllowedLoopbackProbeUrl("file:///E:/secret.html"), false);
		assert.equal(isAllowedLoopbackProbeUrl("http://127.0.0.1/no-port"), false);

		const root = join(tmpdir(), "rts-evidence-root-test");
		assert.equal(isPathInsideDir(join(root, "run-1", "desktop.png"), root), true);
		assert.equal(isPathInsideDir(join(root, "..", "outside"), root), false);
	});

	it("detects blank monochrome bitmaps vs visible graphic content and frame pixel diff", () => {
		const blankWhite = makeSolidBgra(80, 80, 255, 255, 255);
		const blankRes = analyzeBitmapBlankness(blankWhite, 80, 80);
		assert.equal(blankRes.blankFrame, true);
		assert.equal(blankRes.monochromeRatio, 1);

		const withCircle = Buffer.from(blankWhite);
		for (let y = 20; y < 60; y += 1) {
			for (let x = 20; x < 60; x += 1) {
				const idx = (y * 80 + x) * 4;
				withCircle[idx] = 20;
				withCircle[idx + 1] = 100;
				withCircle[idx + 2] = 240;
			}
		}
		const nonBlankRes = analyzeBitmapBlankness(withCircle, 80, 80);
		assert.equal(nonBlankRes.blankFrame, false);
		assert.ok(nonBlankRes.monochromeRatio < 0.85);

		assert.equal(computeBitmapDiffRatio(blankWhite, blankWhite, 80, 80), 0);
		const diffRatio = computeBitmapDiffRatio(blankWhite, withCircle, 80, 80);
		assert.ok(diffRatio > 0.15);
	});

	it("requires bearer auth, validates payloads, and invokes injected probe runner", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "rts-probe-bridge-"));
		let calledWithUrl = "";
		const bridge = await startRuntimeProbeBridge({
			dataDir,
			probeRunner: async (spec) => {
				calledWithUrl = spec.url;
				return {
					ok: true,
					url: spec.url,
					probeVersion: "electron-probe-v1",
					loadStatus: "loaded",
					blockedExternalRequests: [],
					consoleErrors: [],
					pageErrors: [],
					failedLocalRequests: [],
					viewports: [],
					interactions: [],
					motion: {
						checked: false,
						animatedElementCount: 0,
						delayMs: 320,
						framePixelDiffRatio: 0,
						maxTranslationPx: 0,
						maxRotationDeg: 0,
						primaryTargetDisplaced: false,
						stationarySpinDetected: false,
					},
					durationMs: 12,
				};
			},
		});

		try {
			const unauth = await fetch(bridge.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url: "http://127.0.0.1:41234/index.html" }),
			});
			assert.equal(unauth.status, 401);

			const badUrl = await fetch(bridge.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${bridge.token}`,
				},
				body: JSON.stringify({ url: "https://example.com/evil.html" }),
			});
			assert.equal(badUrl.status, 400);

			const escapeDir = await fetch(bridge.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${bridge.token}`,
				},
				body: JSON.stringify({
					url: "http://127.0.0.1:41234/index.html",
					outputDir: join(dataDir, "outside"),
				}),
			});
			assert.equal(escapeDir.status, 400);

			const okRes = await fetch(bridge.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${bridge.token}`,
				},
				body: JSON.stringify({ url: "http://127.0.0.1:41234/index.html" }),
			});
			assert.equal(okRes.status, 200);
			const payload = (await okRes.json()) as { ok: boolean; probeVersion: string; loadStatus: string };
			assert.equal(payload.ok, true);
			assert.equal(payload.probeVersion, "electron-probe-v1");
			assert.equal(payload.loadStatus, "loaded");
			assert.equal(calledWithUrl, "http://127.0.0.1:41234/index.html");
		} finally {
			await bridge.close();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
