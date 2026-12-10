import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildStaticSystemPrompt,
	createRtsKernelRuntime,
	getPermissionTools,
	type RtsKernelRuntime,
	startControlPlaneServer,
	type ThreadEventEnvelope,
	type ThreadPlanState,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeClosers.length > 0) {
		const fn = activeClosers.pop()!;
		try {
			await fn();
		} catch {
			// Best-effort cleanup
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

interface MockToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

function createScriptedServer(
	handler: (ctx: {
		requestIndex: number;
		hasToolResult: boolean;
		systemPrompt: string;
		latestUserPrompt: string;
	}) => Promise<{ toolCalls?: MockToolCall[]; text?: string }> | { toolCalls?: MockToolCall[]; text?: string },
) {
	let requestIndex = 0;
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		requestIndex += 1;
		const msgs = body.messages ?? [];
		const lastMsg = msgs[msgs.length - 1];
		const hasToolResult = lastMsg?.role === "tool";
		const sysMsg = msgs.find((m) => m.role === "system");
		const systemPrompt = sysMsg
			? typeof sysMsg.content === "string"
				? sysMsg.content
				: JSON.stringify(sysMsg.content)
			: "";
		const userMsgs = msgs
			.filter((m) => m.role === "user")
			.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
		const latestUserPrompt = userMsgs[userMsgs.length - 1] ?? "";

		const step = await handler({ requestIndex, hasToolResult, systemPrompt, latestUserPrompt });
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const send = (obj: unknown) => {
			if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
		};

		if (step.toolCalls && step.toolCalls.length > 0) {
			send({
				id: `chatcmpl-${requestIndex}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							...(step.text ? { content: step.text } : {}),
							tool_calls: step.toolCalls.map((tc, index) => ({
								index,
								id: tc.id,
								type: "function",
								function: {
									name: tc.name,
									arguments: JSON.stringify(tc.arguments),
								},
							})),
						},
						finish_reason: null,
					},
				],
			});
			send({
				id: `chatcmpl-${requestIndex}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 },
			});
		} else {
			send({
				id: `chatcmpl-${requestIndex}`,
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [
					{
						index: 0,
						delta: { role: "assistant", content: step.text ?? "" },
						finish_reason: null,
					},
				],
			});
			send({
				id: `chatcmpl-${requestIndex}`,
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});

	activeClosers.push(async () => {
		server.closeAllConnections?.();
		await new Promise<void>((r) => server.close(() => r()));
	});
	return server;
}

async function listenServer(server: http.Server): Promise<string> {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const addr = server.address() as { port: number };
	return `http://127.0.0.1:${addr.port}/v1`;
}

function registerProvider(rt: RtsKernelRuntime, providerId: string, baseUrl: string): void {
	rt.keyStore.registerCustomProvider({
		providerId,
		name: providerId,
		baseUrl,
		modelId: "mock-model",
		modelName: "Mock Model",
		reasoning: false,
		supportsImages: false,
	});
	rt.keyStore.setApiKey(providerId, "sk-test");
}

async function waitForThreadIdle(rt: RtsKernelRuntime, threadId: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const t = rt.store.getThread(threadId);
		if (t && t.status !== "running" && t.status !== "waiting_approval" && !t.ownerId) {
			return;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for thread ${threadId} idle`);
}

describe("Prompt Interaction Style & Live Plan Lifecycle", () => {
	it("builds static KV-cache-safe prompts with explicit non-roleplay warm & concise separation", () => {
		const warm1 = buildStaticSystemPrompt({
			strategy: "auto",
			permissionLevel: "read-write",
			interactionStyle: "warm",
		});
		const warm2 = buildStaticSystemPrompt({
			strategy: "auto",
			permissionLevel: "read-write",
		});
		expect(warm1).toBe(warm2);
		expect(warm1).toContain("## Interaction & Collaboration Style (Non-Roleplay)");
		expect(warm1).toContain("strictly separate from roleplay");
		expect(warm1).toContain("Never invent a fictional character");
		expect(warm1).toContain("Speak Plain Human Language (Anti-AI-Slop)");
		expect(warm1).toContain("sycophantic praise");
		expect(warm1).toContain("Natural Live Thinking & Progress Narration");
		expect(warm1).toContain("update_plan");
		expect(warm1).toContain("Warm Opening & Genuine Care");
		expect(warm1).not.toContain("2026-");
		expect(warm1).not.toContain("E:\\");

		const concise = buildStaticSystemPrompt({
			strategy: "auto",
			permissionLevel: "read-write",
			interactionStyle: "concise",
		});
		expect(concise).toContain("## Interaction & Collaboration Style (Non-Roleplay)");
		expect(concise).toContain("AI clichés");
		expect(concise).toContain("update_plan");
		expect(concise).not.toContain("Warm Opening & Genuine Care");
		expect(concise).not.toBe(warm1);

		const unboundPrompt = buildStaticSystemPrompt({
			strategy: "auto",
			permissionLevel: "none",
			interactionStyle: "warm",
		});
		expect(unboundPrompt).not.toContain("update_plan");

		const subWarm = buildStaticSystemPrompt({
			strategy: "only",
			permissionLevel: "read-only",
			interactionStyle: "warm",
			isSubagent: true,
		});
		const subConcise = buildStaticSystemPrompt({
			strategy: "only",
			permissionLevel: "read-only",
			interactionStyle: "concise",
			isSubagent: true,
		});
		expect(subWarm).toBe(subConcise);
		expect(subWarm).not.toContain("Interaction & Collaboration Style");

		// Permission matrix: primary threads get update_plan, subagents do not
		expect(getPermissionTools("none", true)).toEqual([]);
		expect(getPermissionTools("write-only", true)).toEqual(["write"]);
		expect(getPermissionTools("read-only", false)).toEqual(["find", "grep", "ls", "read"]);
		expect(getPermissionTools("read-only", true)).toContain("update_plan");
		expect(getPermissionTools("read-write", true)).toContain("update_plan");
	});

	it("streams update_plan live, persists mid-turn, archives to delivery.plan cleanly without tainting checkpoints or triggering false Red-Blue", async () => {
		const root = makeTempDir("rts-ux-plan-");
		const dataDir = join(root, "data");
		const wsDir = join(root, "ws");
		mkdirSync(join(wsDir, "src"), { recursive: true });
		writeFileSync(join(wsDir, "src", "demo.js"), "export const val = 1;\n", "utf8");

		let observedMidTurnPlan: ThreadPlanState | null = null;
		let turnMode: "qa_plan" | "edit_plan" = "qa_plan";
		let phaseStep = 0;

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir, enableLlmRedCritic: false });
		activeClosers.push(() => rt.close());

		let threadIdRef = "";
		const server = createScriptedServer(({ hasToolResult }) => {
			phaseStep += 1;
			if (turnMode === "qa_plan") {
				if (!hasToolResult) {
					return {
						text: "我先帮你梳理下排查步骤，目前还不会修改任何文件。",
						toolCalls: [
							{
								id: "tc_qa_p1",
								name: "update_plan",
								arguments: {
									title: "纯分析步骤清单",
									note: "仅做梳理，不改代码",
									steps: [
										{ id: "a", title: "确认问题范围", status: "in_progress" },
										{ id: "b", title: "给出排查建议", status: "pending" },
									],
								},
							},
						],
					};
				}
				return { text: "已完成思路梳理，暂时不需要修改代码。" };
			}

			// edit_plan turn
			if (phaseStep === 1) {
				return {
					text: "先定好这两步计划，接着开始改动 src/demo.js。",
					toolCalls: [
						{
							id: "tc_ed_p1",
							name: "update_plan",
							arguments: {
								title: "调整 demo 常量",
								steps: [
									{ id: "s1", title: "修改 src/demo.js 数值", status: "in_progress" },
									{ id: "s2", title: "整理交付确认", status: "pending" },
								],
							},
						},
					],
				};
			}
			if (phaseStep === 2) {
				// Capture activePlan persisted mid-turn before turn finishes
				observedMidTurnPlan = rt.store.getThreadActivePlan(threadIdRef);
				return {
					toolCalls: [
						{
							id: "tc_ed_patch",
							name: "patch_files",
							arguments: {
								operations: [
									{
										kind: "replace",
										path: "src/demo.js",
										oldText: "export const val = 1;",
										newText: "export const val = 2;",
									},
								],
							},
						},
					],
				};
			}
			if (phaseStep === 3) {
				return {
					toolCalls: [
						{
							id: "tc_ed_p2",
							name: "update_plan",
							arguments: {
								title: "调整 demo 常量",
								note: "已完成修改",
								steps: [
									{ id: "s1", title: "修改 src/demo.js 数值", status: "done" },
									{ id: "s2", title: "整理交付确认", status: "done" },
								],
							},
						},
					],
				};
			}
			return { text: "已经把 `src/demo.js` 里的 `val` 更新为 `2`。" };
		});
		const baseUrl = await listenServer(server);
		registerProvider(rt, "mock-ux", baseUrl);

		const ws = rt.threadRuntime.mountWorkspace(wsDir);
		const thread = rt.threadRuntime.createThread({
			workspaceId: ws.workspaceId,
			mainProviderId: "mock-ux",
			mainModelId: "mock-model",
			subProviderId: "mock-ux",
			subModelId: "mock-model",
		});
		threadIdRef = thread.threadId;

		const planEvents: Array<ThreadPlanState | null> = [];
		const unsub = rt.threadRuntime.subscribeEvents((evt: ThreadEventEnvelope) => {
			if (evt.threadId === thread.threadId && evt.kind === "thread.plan.updated") {
				planEvents.push((evt.data as { plan: ThreadPlanState | null }).plan ?? null);
			}
		});
		activeClosers.push(() => unsub());

		const srv = await startControlPlaneServer(
			{
				store: rt.store,
				publisher: rt.publisher,
				barracks: rt.barracks,
				keyStore: rt.keyStore,
				coordinator: rt.coordinator,
				campaignEventLog: rt.campaignEventLog,
				conversationEventLog: rt.conversationEventLog,
				threadRuntime: rt.threadRuntime,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok-ux" },
		);
		activeClosers.push(() => srv.close());

		// Enable Red-Blue before Turn 1 to ensure pure update_plan does NOT spuriously trigger Red-Blue
		const toggleRes = await fetch(`${srv.baseUrl}/v1/conversations/${thread.threadId}/red-blue/toggle`, {
			method: "POST",
			headers: { Authorization: "Bearer tok-ux", "Content-Type": "application/json" },
			body: JSON.stringify({ enabled: true }),
		});
		expect(toggleRes.status).toBe(200);

		// Turn 1: pure update_plan without file edits
		turnMode = "qa_plan";
		phaseStep = 0;
		await rt.threadRuntime.sendTurn(thread.threadId, { text: "PLAN_PURE_QA" });
		await waitForThreadIdle(rt, thread.threadId);

		const snapAfterT1 = rt.threadRuntime.getThreadSnapshot(thread.threadId)!;
		expect(snapAfterT1.activePlan).toBeNull();
		expect(snapAfterT1.redBlue?.status).toBe("waiting_changes");
		expect(snapAfterT1.redBlue?.currentRevision).toBe(0);
		expect(snapAfterT1.redBlue?.checkRuns).toHaveLength(0);
		const lastMsgT1 = snapAfterT1.messages[snapAfterT1.messages.length - 1]!;
		expect(lastMsgT1.delivery?.plan?.steps).toHaveLength(2);

		// Turn 2: update_plan + patch_files + update_plan done
		turnMode = "edit_plan";
		phaseStep = 0;
		await rt.threadRuntime.sendTurn(thread.threadId, { text: "PLAN_AND_EDIT" });
		await waitForThreadIdle(rt, thread.threadId);

		expect(observedMidTurnPlan).not.toBeNull();
		expect(observedMidTurnPlan!.steps[0]?.status).toBe("in_progress");

		const snapAfterT2 = rt.threadRuntime.getThreadSnapshot(thread.threadId)!;
		expect(snapAfterT2.activePlan).toBeNull();
		const lastMsgT2 = snapAfterT2.messages[snapAfterT2.messages.length - 1]!;
		expect(lastMsgT2.delivery?.plan?.title).toBe("调整 demo 常量");
		expect(lastMsgT2.delivery?.plan?.steps.every((s) => s.status === "done")).toBe(true);
		expect(planEvents.some((p) => p !== null && p.steps.length === 2)).toBe(true);
		expect(readFileSync(join(wsDir, "src", "demo.js"), "utf8")).toContain("val = 2");

		// Ensure update_plan NEVER marked checkpoint incomplete!
		const cp2 = snapAfterT2.checkpoints?.find((c) => c.turnId === lastMsgT2.turnId);
		expect(cp2?.coverage).toBe("complete");

		// Rewind cleanly clears residual activePlan and restores src/demo.js
		rt.store.setThreadActivePlan(thread.threadId, {
			planId: "plan_stale",
			steps: [{ id: "s", title: "残余", status: "in_progress" }],
			updatedAt: new Date().toISOString(),
		});
		const rewound = await rt.threadRuntime.rewindThreadToTurn(thread.threadId, cp2!.turnId);
		expect(rewound.snapshot.activePlan).toBeNull();
		expect(readFileSync(join(wsDir, "src", "demo.js"), "utf8")).toContain("val = 1");
	});

	it("updates interactionStyle via /v1/runtime/settings and applies to subsequent turns after idle invalidation", async () => {
		const root = makeTempDir("rts-ux-style-");
		const dataDir = join(root, "data");
		const wsDir = join(root, "ws");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(join(wsDir, "a.txt"), "hello\n", "utf8");

		const capturedSysPrompts: string[] = [];
		const server = createScriptedServer(({ systemPrompt }) => {
			capturedSysPrompts.push(systemPrompt);
			return { text: "收到。" };
		});
		const baseUrl = await listenServer(server);

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir, enableLlmRedCritic: false });
		activeClosers.push(() => rt.close());
		registerProvider(rt, "mock-style", baseUrl);

		const srv = await startControlPlaneServer(
			{
				store: rt.store,
				publisher: rt.publisher,
				barracks: rt.barracks,
				keyStore: rt.keyStore,
				coordinator: rt.coordinator,
				campaignEventLog: rt.campaignEventLog,
				conversationEventLog: rt.conversationEventLog,
				threadRuntime: rt.threadRuntime,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok-style" },
		);
		activeClosers.push(() => srv.close());

		const ws = rt.threadRuntime.mountWorkspace(wsDir);
		const thread = rt.threadRuntime.createThread({
			workspaceId: ws.workspaceId,
			mainProviderId: "mock-style",
			mainModelId: "mock-model",
			subProviderId: "mock-style",
			subModelId: "mock-model",
		});

		// Turn 1 with default warm style
		await rt.threadRuntime.sendTurn(thread.threadId, { text: "你好" });
		await waitForThreadIdle(rt, thread.threadId);
		expect(capturedSysPrompts[0]).toContain("Warm Opening & Genuine Care");
		expect(rt.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(1);

		const getRes1 = await fetch(`${srv.baseUrl}/v1/runtime/settings`, {
			headers: { Authorization: "Bearer tok-style" },
		});
		expect(getRes1.status).toBe(200);
		expect(await getRes1.json()).toMatchObject({ interactionStyle: "warm" });

		// Switch runtime interactionStyle to concise via HTTP
		const postRes = await fetch(`${srv.baseUrl}/v1/runtime/settings`, {
			method: "POST",
			headers: { Authorization: "Bearer tok-style", "Content-Type": "application/json" },
			body: JSON.stringify({ interactionStyle: "concise" }),
		});
		expect(postRes.status).toBe(200);
		expect(await postRes.json()).toMatchObject({ interactionStyle: "concise" });

		// Turn 2 rebuilds idle session cleanly with concise system prompt
		await rt.threadRuntime.sendTurn(thread.threadId, { text: "继续" });
		await waitForThreadIdle(rt, thread.threadId);
		expect(rt.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(2);
		expect(capturedSysPrompts[1]).not.toContain("Warm Opening & Genuine Care");
		expect(capturedSysPrompts[1]).toContain("## Interaction & Collaboration Style (Non-Roleplay)");
	});
});
