import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isAllowedKernelRoute } from "../electron/kernel-routes.cjs";
import type { ThreadToolCallRecord, TurnDeliverySummary } from "../src/renderer/types.ts";
import {
	extractBrowserVerifyToolEvidence,
	extractDeliveryBrowserVerifyEvidence,
} from "../src/renderer/utils/runtime-evidence.ts";

describe("v0.5.0 Track 2 runtime visual evidence normalization", () => {
	it("preserves partial verificationStatus, timeoutPhase, and skipped interaction coverage", () => {
		const records: ThreadToolCallRecord[] = [
			{
				toolCallId: "tc_partial",
				toolName: "browser_verify",
				args: { entryPath: "lantern.html" },
				outputText: JSON.stringify({
					entryPath: "lantern.html",
					loadStatus: "loaded",
					verificationStatus: "partial",
					timeoutPhase: "interactions",
					probeRunId: "run_partial_1",
					reused: false,
					viewports: [{ name: "desktop", width: 1280, height: 800, screenshotPath: "desktop.png" }],
					interactionCoverage: {
						candidateCount: 2,
						clickedCount: 1,
						skipped: [{ selector: "#resetBtn", label: "重置计数", reason: "destructive_label_filtered" }],
					},
					issues: [{ ruleId: "runtime-interactions-incomplete", severity: "P1", summary: "页面的点击检查未完成" }],
					interactions: [{ selector: "#countBtn", noOp: false }],
				}),
				status: "completed",
			},
		];

		const ev = extractBrowserVerifyToolEvidence(records);
		assert.ok(ev);
		assert.equal(ev.status, "partial");
		assert.equal(ev.verificationStatus, "partial");
		assert.equal(ev.timeoutPhase, "interactions");
		assert.equal(ev.probeRunId, "run_partial_1");
		assert.equal(ev.interactionCoverage?.candidateCount, 2);
		assert.equal(ev.interactionCoverage?.clickedCount, 1);
		assert.equal(ev.interactionCoverage?.skipped[0]?.reason, "destructive_label_filtered");
	});

	it("marks delivery.browserVerify failed when explicit verificationStatus is failed", () => {
		const delivery: TurnDeliverySummary = {
			turnId: "turn_fail",
			outcome: "needs_attention",
			executionStatus: "completed",
			verificationStatus: "failed",
			blockingIssues: [
				{
					ruleId: "runtime-page-error",
					severity: "P0",
					summary: "浏览器执行页面脚本时出错",
					probeRunId: "run_fail_1",
				},
			],
			directAnswer: "已写出页面，但实测有运行时脚本报错。",
			changedFiles: [],
			totalPendingFilesCount: 0,
			checks: [],
			writeState: "written_to_workspace",
			completedAt: "2026-12-10T18:00:00.000Z",
			browserVerify: {
				entryPath: "broken.html",
				loadStatus: "loaded",
				verificationStatus: "failed",
				probeRunId: "run_fail_1",
				reused: false,
				viewports: [{ name: "desktop", width: 1280, height: 800, screenshotPath: "broken.png" }],
				issues: [{ ruleId: "runtime-page-error", severity: "P0", summary: "浏览器执行页面脚本时出错" }],
			},
		};

		const ev = extractDeliveryBrowserVerifyEvidence(delivery);
		assert.ok(ev);
		assert.equal(ev.status, "failed");
		assert.equal(ev.verificationStatus, "failed");
		assert.equal(ev.issueSummaries?.length, 1);
		assert.equal(ev.issueSummaries?.[0]?.severity, "P0");
	});
});

describe("v0.5.0 Track 2 IPC kernel route allowlist", () => {
	it("allows new archive, trash, batch-delete, audit, and temp-artifact routes", () => {
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads?includeArchived=1"), true);
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads?workspaceId=ws_abc123&includeArchived=1"), true);
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads?includeArchived=1&workspaceId=ws_abc123"), true);
		assert.equal(isAllowedKernelRoute("POST", "/v1/threads/thr_123/archive"), true);
		assert.equal(isAllowedKernelRoute("POST", "/v1/threads/thr_123/unarchive"), true);
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads/trash"), true);
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads/trash?workspaceId=ws_abc123"), true);
		assert.equal(isAllowedKernelRoute("POST", "/v1/threads/trash/thr_123/restore"), true);
		assert.equal(isAllowedKernelRoute("POST", "/v1/threads/batch-delete"), true);
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads/audit?workspaceId=ws_abc123&limit=50"), true);
		assert.equal(isAllowedKernelRoute("GET", "/v1/workspaces/ws_abc123/temp-artifacts"), true);
		assert.equal(isAllowedKernelRoute("POST", "/v1/workspaces/ws_abc123/temp-artifacts/clean"), true);
	});

	it("blocks path traversal, disallowed methods, and provider keys route", () => {
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads/../providers/keys"), false);
		assert.equal(isAllowedKernelRoute("POST", "/v1/providers/keys"), false);
		assert.equal(isAllowedKernelRoute("GET", "/v1/threads?includeArchived=2"), false);
		assert.equal(isAllowedKernelRoute("DELETE", "/v1/threads/thr_123/archive"), false);
		assert.equal(isAllowedKernelRoute("GET", "/v1/workspaces/ws_abc/temp-artifacts/clean"), false);
	});
});
