import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fixture, truncatedStream } from "./helpers/thread-review-fixture.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAALSURBVBhXY2BABwAAEgABp3qZbgAAAABJRU5ErkJggg==",
	"base64",
);
describe("Round 9 review policy and billing", () => {
	it("applies runtime and per-review lenses, persists evidence-backed P2s and passes the repaired round", async () => {
		let review = 0;
		const f = await fixture(() => {
			review++;
			const finding = {
				severity: review === 1 ? "P1" : "P2",
				category: review === 1 ? "bug" : "architecture_perf",
				filePath: "app.js",
				lineStart: 1,
				summary: review === 1 ? "显示的值不正确" : "重复计算让页面变慢",
				evidence: review === 1 ? "export const value = 1;" : "export const value = [2].map(x => x)[0];",
			};
			return JSON.stringify({ findings: [finding, { ...finding, filePath: "phantom.js" }] });
		});
		const { threadId, workingDir } = f.create();
		const path = "/v1/conversations/" + threadId + "/red-blue/";
		expect(f.rt.threadRuntime.getThreadRedBlueState(threadId)?.autoConvergeMaxRounds).toBe(0);
		expect(await f.request("/v1/runtime/settings")).toMatchObject({
			redBlueAutoConverge: false,
			redBlueFocusAreas: ["bug", "motion_physics", "visual_craft", "interaction_ux"],
		});
		await f.request("/v1/runtime/settings", {
			redBlueAutoConverge: true,
			redBlueFocusAreas: ["bug", "INVALID", "bug"],
		});
		expect(await f.request("/v1/runtime/settings")).toMatchObject({
			redBlueAutoConverge: true,
			redBlueFocusAreas: ["bug"],
		});
		const input = { includeOptimizations: true, wait: true, changedPaths: ["app.js"], enableLlmRedCritic: true };
		f.rt.store.updateThreadRedBlueMeta(threadId, { revision: 1 });
		const first = (await f.request(path + "start", input)).redBlue;
		expect(first.findings).toEqual(
			expect.arrayContaining([expect.objectContaining({ severity: "P1", category: "bug" })]),
		);
		expect(first.status).not.toBe("passed");
		expect(JSON.stringify(f.requests.at(-1)?.messages)).toMatch(/forensic detective.*bug: /s);
		writeFileSync(join(workingDir, "app.js"), "export const value = [2].map(x => x)[0];\n");
		f.rt.store.updateThreadRedBlueMeta(threadId, { revision: 2 });
		const second = (await f.request(path + "recheck", { ...input, auditFocusAreas: ["architecture_perf", 12] }))
			.redBlue;
		const prompt = JSON.stringify(f.requests.at(-1)?.messages);
		expect(prompt).toContain("architecture_perf: ");
		expect(prompt).not.toContain("bug: ");
		expect(prompt).toContain("up to 3");
		expect(prompt).toContain("显示的值不正确");
		expect(second).toMatchObject({ round: 2, status: "passed", autoConvergeMaxRounds: 2 });
		const findings = f.rt.threadRuntime.getThreadRedBlueState(threadId)!.findings;
		expect(findings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ severity: "P2", category: "architecture_perf", filePath: "app.js" }),
			]),
		);
		expect(findings.some((finding) => finding.filePath === "phantom.js")).toBe(false);
		await f.request("/v1/runtime/settings", { redBlueAutoConverge: false });
		expect(f.rt.threadRuntime.getThreadRedBlueState(threadId)?.autoConvergeMaxRounds).toBe(0);
	});

	it("caps verified suggestions, ignores invalid categories, and keeps late blockers", async () => {
		const lines = Array.from({ length: 6 }, (_, i) => `export const n${i} = ${i};`);
		const f = await fixture(() =>
			JSON.stringify({
				findings: lines.map((evidence, i) => ({
					evidence,
					lineStart: i + 1,
					filePath: "app.js",
					summary: `第 ${i + 1} 行重复计算`,
					severity: i === 5 ? "P0" : "P2",
					category: i === 0 ? "unknown" : "architecture_perf",
				})),
			}),
		);
		const { threadId, workingDir } = f.create();
		writeFileSync(join(workingDir, "app.js"), lines.join("\n"));
		f.rt.store.updateThreadRedBlueMeta(threadId, { revision: 2, redBlueRound: 1 });
		const state = await f.rt.threadRuntime.recheckThreadRedBlue(threadId, {
			includeOptimizations: true,
			changedPaths: ["app.js"],
			enableLlmRedCritic: true,
		});
		const findings = state.findings.filter((finding) => finding.source === "wave2b");
		expect(findings.filter((finding) => finding.severity === "P2")).toHaveLength(3);
		expect(findings.find((finding) => finding.lineStart === 1)?.category).toBeUndefined();
		expect(findings.find((finding) => finding.severity === "P0")?.lineStart).toBe(6);
		expect(state.status).toBe("issues_found");
		await f.rt.threadRuntime.recheckThreadRedBlue(threadId, {
			changedPaths: ["app.js"],
			enableLlmRedCritic: true,
			includeOptimizations: false,
		});
		expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("omit optional optimization suggestions");
	});

	it("charges vision, child, critic and main receipts exactly once without adding secondary turns", async () => {
		const f = await fixture((req) => {
			if (req.model === "red") return '{"findings":[]}';
			if (req.model === "main" && req.messages.at(-1)?.role !== "tool")
				return { name: "delegate_subagent", args: { role: "review", objective: "核对文件" } };
			return "已核对";
		});
		for (const id of ["vision", "red", "child"]) f.provider(id, id, false, id === "vision");
		await f.request("/v1/runtime/settings", {
			visionBridgeEnabled: true,
			visionProviderId: "vision",
			visionModelId: "vision",
		});
		const { threadId } = f.create({
			strategy: "auto",
			subProviderId: "child",
			subModelId: "child",
			redProviderId: "red",
			redModelId: "red",
		});
		const attachment = f.rt.threadRuntime.uploadThreadAttachment(threadId, { bytes: png, originalName: "ui.png" });
		await f.rt.threadRuntime.sendTurn(threadId, { text: "检查附件", attachmentIds: [attachment.attachmentId] });
		await f.wait(threadId);
		f.rt.store.updateThreadRedBlueMeta(threadId, { revision: 1 });
		await f.request("/v1/conversations/" + threadId + "/red-blue/start", {
			wait: true,
			enableLlmRedCritic: true,
			changedPaths: ["app.js"],
		});
		expect(f.requests.map((req) => req.model)).toEqual(["vision", "main", "child", "main", "red"]);
		const receipt = {
			inputTokens: 12,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			outputTokens: 3,
			totalTokens: 15,
			costUsd: 18,
		};
		expect(f.rt.store.getThread(threadId)?.usage).toMatchObject({
			userTurns: 1,
			assistantSteps: 2,
			totalTokens: 75,
			totalCostUsd: 90,
			usageBreakdown: {
				main: { ...receipt, inputTokens: 24, outputTokens: 6, totalTokens: 30, costUsd: 36 },
				subagents: receipt,
				visionBridge: receipt,
				redCritic: receipt,
			},
		});
	});
});

describe("Round 9 bounded provider retries", () => {
	it("reconnects twice after 429 with one user message and one successful delivery", async () => {
		let tries = 0;
		const f = await fixture(() => (++tries < 3 ? 429 : "已完成"));
		const { threadId } = f.create();
		await f.rt.threadRuntime.sendTurn(threadId, { text: "请继续" });
		await f.wait(threadId);
		expect(tries).toBe(3);
		expect(
			f.rt.store.listThreadEventsAfter(threadId, 0).filter((e) => e.kind === "thread.turn.narration"),
		).toHaveLength(2);
		expect(f.rt.store.listThreadMessages(threadId).filter((m) => m.role === "user")).toHaveLength(1);
		for (const req of f.requests) expect(req.messages.filter((m) => m.role === "user")).toHaveLength(1);
		expect(f.rt.store.listThreadMessages(threadId).at(-1)?.content).toBe("已完成");
	}, 20000);

	it("retries a response that ends before the provider sends a finish reason", async () => {
		let attempts = 0;
		const f = await fixture(() => (++attempts === 1 ? truncatedStream : "恢复成功"));
		const { threadId } = f.create();
		await f.rt.threadRuntime.sendTurn(threadId, { text: "核对" });
		await f.wait(threadId);
		expect(attempts).toBe(2);
		expect(f.rt.store.listThreadMessages(threadId).at(-1)?.content).toBe("恢复成功");
	});

	it.each([
		[401, 1],
		[503, 3],
	])(
		"stops after the permitted attempts for HTTP %i",
		async (status, count) => {
			const f = await fixture(() => status);
			const { threadId } = f.create();
			await f.rt.threadRuntime.sendTurn(threadId, { text: "核对" });
			await vi.waitFor(() => expect(f.rt.store.getThread(threadId)?.status).toBe("error"), { timeout: 12000 });
			expect(f.requests).toHaveLength(count);
			expect(f.rt.store.getThread(threadId)?.lastError).toContain(String(status));
		},
		20000,
	);

	it("cancels the backoff without sending another provider request", async () => {
		const f = await fixture(() => 429);
		const { threadId } = f.create();
		await f.rt.threadRuntime.sendTurn(threadId, { text: "核对" });
		await vi.waitFor(() =>
			expect(f.rt.store.listThreadEventsAfter(threadId, 0).some((e) => e.kind === "thread.turn.narration")).toBe(
				true,
			),
		);
		const started = performance.now();
		await f.rt.threadRuntime.abortThread(threadId);
		expect(f.rt.store.getThread(threadId)?.status).toBe("interrupted");
		expect(performance.now() - started).toBeLessThan(1100);
		expect(f.requests).toHaveLength(1);
	});

	it("surfaces a transient error after a tool executes without replaying the tool", async () => {
		const f = await fixture((req) =>
			req.messages.at(-1)?.role === "tool" ? 503 : { name: "write", args: { path: "marker.txt", content: "once" } },
		);
		const { threadId } = f.create({ permissionLevel: "full-access" });
		await f.rt.threadRuntime.sendTurn(threadId, { text: "写入 marker.txt" });
		await vi.waitFor(() => expect(f.rt.store.getThread(threadId)?.status).toBe("error"), { timeout: 8000 });
		expect(f.requests).toHaveLength(2);
		expect(f.rt.store.listThreadEventsAfter(threadId, 0).filter((e) => e.kind === "thread.tool.start")).toHaveLength(
			1,
		);
	});
});
