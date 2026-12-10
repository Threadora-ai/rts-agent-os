import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BarracksRegistry,
	type CodeEvidenceRef,
	createDefaultSquadPreset,
	createRtsKernelRuntime,
	EconomyPowerGovernor,
	type RedBlueCheckRun,
	type RtsKernelRuntime,
	RuntimeKeyStore,
	SqliteStore,
	startControlPlaneServer,
	type ThreadRedBlueState,
	ThreadRuntime,
	type WorkerRunner,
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
		const closeFn = activeClosers.pop()!;
		try {
			await closeFn();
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

function createDirectThreadRuntime(
	dataRoot: string,
	workerFactory: WorkerRunner["run"],
): { store: SqliteStore; keyStore: RuntimeKeyStore; runtime: ThreadRuntime } {
	mkdirSync(dataRoot, { recursive: true });
	const store = new SqliteStore(join(dataRoot, "rts.sqlite"));
	const keyStore = new RuntimeKeyStore();
	const barracks = new BarracksRegistry(createDefaultSquadPreset("mock-rb", "mock-model"), store);
	const governor = new EconomyPowerGovernor(store, () => {});
	const runtime = new ThreadRuntime({
		dataRoot,
		store,
		keyStore,
		barracks,
		governor,
		enableLlmRedCritic: true,
		redBlueWorkerFactory: () => ({ run: workerFactory }),
	});
	activeClosers.push(async () => {
		await runtime.closeAll();
		store.close();
	});
	return { store, keyStore, runtime };
}

interface MockToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

function createScriptedLlmServer(
	handler: (ctx: { requestIndex: number; hasToolResult: boolean; userPromptTexts: string[] }) => {
		toolCalls?: MockToolCall[];
		text?: string;
	},
) {
	let requestIndex = 0;
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		requestIndex += 1;
		const lastMsg = body.messages?.[body.messages.length - 1];
		const hasToolResult = lastMsg?.role === "tool";
		const userPromptTexts = (body.messages ?? [])
			.filter((m) => m.role === "user")
			.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));

		const step = handler({ requestIndex, hasToolResult, userPromptTexts });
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
				usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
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
				usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 },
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

async function waitForRedBlueDone(
	rt: RtsKernelRuntime,
	threadId: string,
	timeoutMs = 15_000,
): Promise<ThreadRedBlueState> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const st = rt.threadRuntime.getThreadRedBlueState(threadId);
		if (st && st.status !== "running" && !st.activeReviewRunId && st.checkRuns.length > 0) {
			return st;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for Red-Blue review on thread ${threadId}`);
}

describe("Phase 3 Evidence-Grounded Red-Blue Arena", () => {
	it("streams Wave 1 and Wave 2A results incrementally BEFORE a delayed Wave 2B LLM finishes", async () => {
		const root = makeTempDir("rts-p3-stream-");
		const wsDir = join(root, "ws");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(join(wsDir, "math.mjs"), "export function add(a, b) { return a + b; }\n", "utf8");
		writeFileSync(
			join(wsDir, "math.test.mjs"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "./math.mjs";\ntest("add works", () => assert.equal(add(2, 3), 5));\n',
			"utf8",
		);

		let releaseWave2b!: () => void;
		let resolveEntered!: () => void;
		const wave2bEntered = new Promise<void>((r) => {
			resolveEntered = r;
		});
		const wave2bHold = new Promise<void>((r) => {
			releaseWave2b = r;
		});
		const { store, runtime } = createDirectThreadRuntime(join(root, "data"), async (_assignment, signal) => {
			resolveEntered();
			await new Promise<void>((resolve) => {
				if (signal.aborted) return resolve();
				signal.addEventListener("abort", () => resolve(), { once: true });
				void wave2bHold.then(() => resolve());
			});
			return {
				status: signal.aborted ? "cancelled" : "completed",
				assistantText: JSON.stringify({ findings: [] }),
				totalTokens: 10,
				totalCostUsd: 0.001,
			};
		});

		const ws = runtime.mountWorkspace(wsDir);
		const thread = runtime.createThread({ workspaceId: ws.workspaceId });
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 1 });

		const streamedCheckEvents: RedBlueCheckRun[] = [];
		const sub = runtime.subscribeThreadEvents(thread.threadId, 0, {
			onBatch(batch) {
				for (const ev of batch.events) {
					if (ev.kind === "thread.redblue.check") {
						streamedCheckEvents.push((ev.data as { checkRun: RedBlueCheckRun }).checkRun);
					}
				}
			},
			onSnapshotRequired() {},
		});

		const triggerRes = runtime.triggerThreadRedBlueReview(thread.threadId, { trigger: "manual" });
		expect(triggerRes.started).toBe(true);
		expect(triggerRes.redBlue.status).toBe("running");

		await wave2bEntered;
		await new Promise((r) => setTimeout(r, 30));

		const persistedChecks = store.listRedBlueCheckRuns(thread.threadId);
		const syntaxCheck = persistedChecks.find((c) => c.checkKey === "wave1:syntax-static-markup");
		const unitCheck = persistedChecks.find((c) => c.checkKey === "wave1:unit-tests");
		const wave2bRunning = persistedChecks.find((c) => c.checkKey === "wave2b:llm-critic");

		expect(syntaxCheck?.status).toBe("passed");
		expect(unitCheck?.status).toBe("passed");
		expect(wave2bRunning?.status).toBe("running");
		expect(streamedCheckEvents.some((c) => c.checkKey === "wave1:unit-tests" && c.status === "passed")).toBe(true);

		releaseWave2b();
		const doneState = await triggerRes.done!;
		expect(doneState.status).toBe("passed");
		expect(store.listRedBlueCheckRuns(thread.threadId).find((c) => c.checkKey === "wave2b:llm-critic")?.status).toBe(
			"passed",
		);
		sub.unsubscribe();
	});

	it("enforces Wave 2B evidence gate: drops missing evidence, ghost path, out-of-range line, wrong-line quote, and isolates suggestedVerifierCmd", async () => {
		const root = makeTempDir("rts-p3-gate-");
		const wsDir = join(root, "ws");
		mkdirSync(join(wsDir, "src"), { recursive: true });
		writeFileSync(
			join(wsDir, "src", "auth.js"),
			[
				"export function checkAuth(req) {",
				'  const role = req?.headers?.["x-role"] ?? "guest";',
				"  // line 3 comment",
				"  // line 4 comment",
				"  // line 5 comment",
				"  if (req?.bypass) {",
				"    return allowAdmin(req);",
				"  }",
				"  return role === 'admin';",
				"}",
			].join("\n"),
			"utf8",
		);

		const { store, runtime } = createDirectThreadRuntime(join(root, "data"), async () => ({
			status: "completed",
			assistantText: JSON.stringify({
				findings: [
					{
						severity: "P0",
						filePath: "src/auth.js",
						lineStart: 7,
						summary: "Missing evidence summary fallback exploit",
						evidence: "   ",
					},
					{
						severity: "P0",
						filePath: "src/ghost.js",
						lineStart: 1,
						summary: "Hallucinated file",
						evidence: "nonexistent code",
					},
					{
						severity: "P1",
						filePath: "src/auth.js",
						lineStart: 999,
						summary: "Out of range line",
						evidence: "return allowAdmin(req);",
					},
					{
						severity: "P1",
						filePath: "src/auth.js",
						lineStart: 1,
						summary: "Wrong line quote mismatch",
						evidence: "return allowAdmin(req);",
					},
					{
						severity: "P0",
						filePath: "src/auth.js",
						lineStart: 7,
						summary: "Unchecked bypass flag grants admin privilege",
						evidence: "return allowAdmin(req);",
						verifierCmd: "node --test test/auth.test.js",
					},
				],
			}),
			totalTokens: 20,
			totalCostUsd: 0.002,
		}));

		const ws = runtime.mountWorkspace(wsDir);
		const thread = runtime.createThread({ workspaceId: ws.workspaceId });
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 1 });

		const state = await runtime.startThreadRedBlueReview(thread.threadId, { trigger: "manual" });
		expect(state.status).toBe("issues_found");
		expect(state.findings).toHaveLength(1);

		const verified = state.findings[0]!;
		expect(verified.filePath).toBe("src/auth.js");
		expect(verified.lineStart).toBe(7);
		expect(verified.suggestedVerifierCmd).toBe("node --test test/auth.test.js");
		expect(verified.verifierCmd).toBeUndefined();
		const codeRef = verified.evidenceRefs?.find((r): r is CodeEvidenceRef => r.kind === "code");
		expect(codeRef).toBeDefined();
		expect(codeRef?.quote).toContain("allowAdmin");
		expect(verified.evidenceRefs?.some((r) => r.kind === "command")).toBe(false);
	});

	it("preserves issueKey across line shifts and severity drift and marks rechecked_still_failing without duplicating rows", async () => {
		const root = makeTempDir("rts-p3-shift-");
		const wsDir = join(root, "ws");
		mkdirSync(join(wsDir, "src"), { recursive: true });
		writeFileSync(
			join(wsDir, "src", "calc.js"),
			["export function calc(x) {", "  // header", "  return unsafeEval(x);", "}"].join("\n"),
			"utf8",
		);

		let callNo = 0;
		const { store, runtime } = createDirectThreadRuntime(join(root, "data"), async () => {
			callNo += 1;
			if (callNo === 1) {
				return {
					status: "completed",
					assistantText: JSON.stringify({
						findings: [
							{
								severity: "P0",
								filePath: "src/calc.js",
								lineStart: 3,
								summary: "Unsafe execution",
								evidence: "return unsafeEval(x);",
							},
						],
					}),
					totalTokens: 10,
					totalCostUsd: 0.001,
				};
			}
			return {
				status: "completed",
				assistantText: JSON.stringify({
					findings: [
						{
							severity: "P1",
							filePath: "src/calc.js",
							lineStart: 7,
							summary: "Unsafe execution drifted to P1",
							evidence: "return unsafeEval(x);",
						},
					],
				}),
				totalTokens: 10,
				totalCostUsd: 0.001,
			};
		});

		const ws = runtime.mountWorkspace(wsDir);
		const thread = runtime.createThread({ workspaceId: ws.workspaceId });
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 1 });

		const r1 = await runtime.startThreadRedBlueReview(thread.threadId, { trigger: "manual" });
		expect(r1.findings).toHaveLength(1);
		const firstKey = r1.findings[0]!.issueKey;
		const firstId = r1.findings[0]!.findingId;

		// Shift lines down by adding header lines and modifying line immediately below defect too
		writeFileSync(
			join(wsDir, "src", "calc.js"),
			[
				"// comment 1",
				"// comment 2",
				"// comment 3",
				"// comment 4",
				"export function calc(x) {",
				"  // header",
				"  return unsafeEval(x);",
				"  // trailing edit",
				"}",
			].join("\n"),
			"utf8",
		);
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 2 });

		const r2 = await runtime.startThreadRedBlueReview(thread.threadId, { trigger: "recheck" });
		expect(r2.findings).toHaveLength(1);
		expect(r2.findings[0]!.findingId).toBe(firstId);
		expect(r2.findings[0]!.issueKey).toBe(firstKey);
		expect(r2.findings[0]!.lineStart).toBe(7);
		expect(r2.findings[0]!.status).toBe("open");
		expect(r2.findings[0]!.clearanceStatus).toBe("rechecked_still_failing");
	});

	it("never clears open Wave 2B findings when subsequent Wave 2B is skipped or returns parse_error", async () => {
		const root = makeTempDir("rts-p3-antifalsepass-");
		const wsDir = join(root, "ws");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(
			join(wsDir, "app.js"),
			["export function run(x) {", "  return riskyCall(x);", "}"].join("\n"),
			"utf8",
		);

		let mode: "report_p0" | "parse_error" = "report_p0";
		const { store, runtime } = createDirectThreadRuntime(join(root, "data"), async () => {
			if (mode === "report_p0") {
				return {
					status: "completed",
					assistantText: JSON.stringify({
						findings: [
							{
								severity: "P0",
								filePath: "app.js",
								lineStart: 2,
								summary: "Confirmed risky call",
								evidence: "return riskyCall(x);",
							},
						],
					}),
					totalTokens: 10,
					totalCostUsd: 0.001,
				};
			}
			return {
				status: "completed",
				assistantText: "Sorry I cannot format JSON right now, looks fine to me!",
				totalTokens: 10,
				totalCostUsd: 0.001,
			};
		});

		const ws = runtime.mountWorkspace(wsDir);
		const thread = runtime.createThread({ workspaceId: ws.workspaceId });
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 1 });

		const r1 = await runtime.startThreadRedBlueReview(thread.threadId, { trigger: "manual" });
		expect(r1.findings).toHaveLength(1);
		expect(r1.findings[0]!.status).toBe("open");

		// Round 2: Wave 2B disabled (skipped) -> MUST stay open / not_rechecked
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 2 });
		const r2 = await runtime.startThreadRedBlueReview(thread.threadId, {
			trigger: "recheck",
			enableLlmRedCritic: false,
		});
		expect(r2.status).toBe("issues_found");
		expect(r2.findings[0]!.status).toBe("open");
		expect(r2.findings[0]!.clearanceStatus).toBe("not_rechecked");

		// Round 3: Wave 2B returns non-JSON prose (parse_error) -> MUST stay open / not_rechecked
		mode = "parse_error";
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 3 });
		const r3 = await runtime.startThreadRedBlueReview(thread.threadId, { trigger: "recheck" });
		expect(r3.checkRuns.find((c) => c.round === 3 && c.checkKey === "wave2b:llm-critic")?.status).toBe("parse_error");
		expect(r3.findings[0]!.status).toBe("open");
		expect(r3.findings[0]!.clearanceStatus).toBe("not_rechecked");
		expect(r3.status).toBe("issues_found");
	});

	it("runs full replyToFindingId context injection, Blue fix positive clearance, accept-with-warnings, HTTP routes, and persistence replay", async () => {
		const root = makeTempDir("rts-p3-e2e-");
		const dataDir = join(root, "data");
		const wsDir = join(root, "ws");
		mkdirSync(join(wsDir, "src"), { recursive: true });
		writeFileSync(join(wsDir, "src", "bug.js"), "export const v = 1;\n", "utf8");

		const capturedPrompts: string[] = [];
		const server = createScriptedLlmServer(({ hasToolResult, userPromptTexts }) => {
			const latestPrompt = userPromptTexts[userPromptTexts.length - 1] ?? "";
			capturedPrompts.push(latestPrompt);
			if (hasToolResult) {
				return { text: "蓝方已处理本轮修改。" };
			}
			if (latestPrompt.includes("INTRODUCE_EVAL")) {
				return {
					toolCalls: [
						{
							id: "tc_bad",
							name: "patch_files",
							arguments: {
								operations: [
									{
										kind: "replace",
										path: "src/bug.js",
										oldText: "export const v = 1;",
										newText: "export function run(code) { return eval(code); }",
									},
								],
							},
						},
					],
				};
			}
			if (latestPrompt.includes("[Red-Blue Finding Context]")) {
				return {
					toolCalls: [
						{
							id: "tc_fix",
							name: "patch_files",
							arguments: {
								operations: [
									{
										kind: "replace",
										path: "src/bug.js",
										oldText: "export function run(code) { return eval(code); }",
										newText: "export function run(code) { return String(code).trim(); }",
									},
								],
							},
						},
					],
				};
			}
			if (latestPrompt.includes("INTRODUCE_TODO")) {
				return {
					toolCalls: [
						{
							id: "tc_todo",
							name: "patch_files",
							arguments: {
								operations: [
									{
										kind: "replace",
										path: "src/bug.js",
										oldText: "export function run(code) { return String(code).trim(); }",
										newText:
											"// TODO: add strict validator\nexport function run(code) { return String(code).trim(); }",
									},
								],
							},
						},
					],
				};
			}
			return { text: "纯问答回复。" };
		});
		const baseUrl = await listenServer(server);

		const rt1 = createRtsKernelRuntime({ campaignsRoot: dataDir, enableLlmRedCritic: false });
		registerProvider(rt1, "mock-e2e", baseUrl);
		const ws = rt1.threadRuntime.mountWorkspace(wsDir);
		const thread = rt1.threadRuntime.createThread({
			workspaceId: ws.workspaceId,
			mainProviderId: "mock-e2e",
			mainModelId: "mock-model",
			subProviderId: "mock-e2e",
			subModelId: "mock-model",
		});

		const httpSrv = await startControlPlaneServer(
			{
				store: rt1.store,
				publisher: rt1.publisher,
				barracks: rt1.barracks,
				keyStore: rt1.keyStore,
				coordinator: rt1.coordinator,
				campaignEventLog: rt1.campaignEventLog,
				conversationEventLog: rt1.conversationEventLog,
				threadRuntime: rt1.threadRuntime,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok-p3" },
		);

		try {
			// Enable Red-Blue via conversation HTTP API
			const toggleRes = await fetch(`${httpSrv.baseUrl}/v1/conversations/${thread.threadId}/red-blue/toggle`, {
				method: "POST",
				headers: { Authorization: "Bearer tok-p3", "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: true }),
			});
			expect(toggleRes.status).toBe(200);
			const toggleJson = (await toggleRes.json()) as { redBlue: ThreadRedBlueState };
			expect(toggleJson.redBlue.enabled).toBe(true);
			expect(toggleJson.redBlue.status).toBe("waiting_changes");

			// Turn 1: introduce eval -> auto-triggers Red-Blue -> Wave 2A finds P1
			await fetch(`${httpSrv.baseUrl}/v1/conversations/${thread.threadId}/turns`, {
				method: "POST",
				headers: { Authorization: "Bearer tok-p3", "Content-Type": "application/json" },
				body: JSON.stringify({ text: "INTRODUCE_EVAL", clientTurnId: "t1" }),
			});
			await waitForThreadIdle(rt1, thread.threadId);
			const afterTurn1 = await waitForRedBlueDone(rt1, thread.threadId);
			expect(afterTurn1.currentRevision).toBe(1);
			expect(afterTurn1.status).toBe("issues_found");
			const evalFinding = afterTurn1.findings.find((f) => f.ruleId === "wave2-dynamic-eval");
			expect(evalFinding?.status).toBe("open");

			// Turn 2: replyToFindingId fixes eval -> bumps revision -> positively clears finding!
			await fetch(`${httpSrv.baseUrl}/v1/conversations/${thread.threadId}/turns`, {
				method: "POST",
				headers: { Authorization: "Bearer tok-p3", "Content-Type": "application/json" },
				body: JSON.stringify({
					text: "请说明并修复这个问题",
					clientTurnId: "t2",
					replyToFindingId: evalFinding!.findingId,
				}),
			});
			await waitForThreadIdle(rt1, thread.threadId);
			const afterTurn2 = await waitForRedBlueDone(rt1, thread.threadId);
			expect(
				capturedPrompts.some((p) => p.includes("[Red-Blue Finding Context]") && p.includes(evalFinding!.findingId)),
			).toBe(true);
			expect(afterTurn2.currentRevision).toBe(2);
			const fixedFinding = afterTurn2.findings.find((f) => f.findingId === evalFinding!.findingId);
			expect(fixedFinding?.status).toBe("repaired");
			expect(fixedFinding?.clearanceStatus).toBe("rechecked_passed");
			expect(
				afterTurn2.messages.some(
					(m) => m.side === "blue" && m.replyToFindingId === evalFinding!.findingId && m.diffRef,
				),
			).toBe(true);

			// Turn 3: introduce placeholder P1 and accept with warnings via HTTP
			await fetch(`${httpSrv.baseUrl}/v1/conversations/${thread.threadId}/turns`, {
				method: "POST",
				headers: { Authorization: "Bearer tok-p3", "Content-Type": "application/json" },
				body: JSON.stringify({ text: "INTRODUCE_TODO", clientTurnId: "t3" }),
			});
			await waitForThreadIdle(rt1, thread.threadId);
			const afterTurn3 = await waitForRedBlueDone(rt1, thread.threadId);
			expect(afterTurn3.status).toBe("issues_found");

			const acceptRes = await fetch(`${httpSrv.baseUrl}/v1/conversations/${thread.threadId}/red-blue/accept`, {
				method: "POST",
				headers: { Authorization: "Bearer tok-p3", "Content-Type": "application/json" },
				body: JSON.stringify({ reason: "临时允许 TODO 继续" }),
			});
			expect(acceptRes.status).toBe(200);
			const acceptedJson = (await acceptRes.json()) as { redBlue: ThreadRedBlueState };
			expect(acceptedJson.redBlue.status).toBe("accepted_with_warnings");
		} finally {
			await httpSrv.close();
			await rt1.close();
		}

		// Reopen fresh runtime and assert persistence replay
		const rt2 = createRtsKernelRuntime({ campaignsRoot: dataDir, enableLlmRedCritic: false });
		activeClosers.push(() => rt2.close());
		const replayed = rt2.threadRuntime.getThreadSnapshot(thread.threadId);
		expect(replayed?.redBlue).toBeDefined();
		expect(replayed?.redBlue?.status).toBe("accepted_with_warnings");
		expect(replayed?.redBlue?.findings.some((f) => f.clearanceStatus === "accepted_exception")).toBe(true);
		expect(replayed?.redBlue?.findings.some((f) => f.clearanceStatus === "rechecked_passed")).toBe(true);
		expect(replayed?.messages.some((m) => Boolean(m.replyToFindingId))).toBe(true);
	});

	it("incurs zero Red-Blue overhead when off or on pure Q&A and preserves live cached session across toggles", async () => {
		const root = makeTempDir("rts-p3-cache-");
		const dataDir = join(root, "data");
		const wsDir = join(root, "ws");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(join(wsDir, "index.js"), "export const a = 1;\n", "utf8");

		const server = createScriptedLlmServer(({ hasToolResult, userPromptTexts }) => {
			const latest = userPromptTexts[userPromptTexts.length - 1] ?? "";
			if (hasToolResult) return { text: "修改完成" };
			if (latest.includes("EDIT_NO_RB")) {
				return {
					toolCalls: [
						{
							id: "tc_e",
							name: "patch_files",
							arguments: {
								operations: [
									{
										kind: "replace",
										path: "index.js",
										oldText: "export const a = 1;",
										newText: "export const a = 2;",
									},
								],
							},
						},
					],
				};
			}
			return { text: "这是一个纯问答回复，不改动文件。" };
		});
		const baseUrl = await listenServer(server);

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir, enableLlmRedCritic: false });
		activeClosers.push(() => rt.close());
		registerProvider(rt, "mock-cache", baseUrl);
		const ws = rt.threadRuntime.mountWorkspace(wsDir);
		const thread = rt.threadRuntime.createThread({
			workspaceId: ws.workspaceId,
			mainProviderId: "mock-cache",
			mainModelId: "mock-model",
			subProviderId: "mock-cache",
			subModelId: "mock-model",
		});

		// Edit while Red-Blue is OFF -> zero checkRuns
		await rt.threadRuntime.sendTurn(thread.threadId, { text: "EDIT_NO_RB", clientTurnId: "c1" });
		await waitForThreadIdle(rt, thread.threadId);
		await new Promise((r) => setTimeout(r, 80));
		expect(rt.store.listRedBlueCheckRuns(thread.threadId)).toHaveLength(0);
		expect(rt.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(1);

		// Toggle Red-Blue ON -> pure Q&A does not spawn checks AND keeps session cached!
		rt.threadRuntime.setThreadRedBlueEnabled(thread.threadId, true);
		await rt.threadRuntime.sendTurn(thread.threadId, { text: "解释一下 index.js", clientTurnId: "c2" });
		await waitForThreadIdle(rt, thread.threadId);
		await new Promise((r) => setTimeout(r, 80));
		expect(rt.store.listRedBlueCheckRuns(thread.threadId)).toHaveLength(0);

		// Toggle OFF then ON -> still same cached live session
		rt.threadRuntime.setThreadRedBlueEnabled(thread.threadId, false);
		rt.threadRuntime.setThreadRedBlueEnabled(thread.threadId, true);
		await rt.threadRuntime.sendTurn(thread.threadId, { text: "再确认一个问题", clientTurnId: "c3" });
		await waitForThreadIdle(rt, thread.threadId);
		expect(rt.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(1);
	});

	it("aborts in-flight Red-Blue verification cleanly on explicit cancellation", async () => {
		const root = makeTempDir("rts-p3-cancel-");
		const wsDir = join(root, "ws");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(join(wsDir, "app.js"), "export const x = 1;\n", "utf8");

		let observedAbort = false;
		let notifyStarted!: () => void;
		const workerStarted = new Promise<void>((r) => {
			notifyStarted = r;
		});

		const { store, runtime } = createDirectThreadRuntime(join(root, "data"), async (_assignment, signal) => {
			notifyStarted();
			await new Promise<void>((resolve) => {
				if (signal.aborted) {
					observedAbort = true;
					return resolve();
				}
				signal.addEventListener(
					"abort",
					() => {
						observedAbort = true;
						resolve();
					},
					{ once: true },
				);
			});
			return {
				status: "cancelled",
				assistantText: "",
				totalTokens: 0,
				totalCostUsd: 0,
			};
		});

		const ws = runtime.mountWorkspace(wsDir);
		const thread = runtime.createThread({ workspaceId: ws.workspaceId });
		store.updateThreadRedBlueMeta(thread.threadId, { revision: 1 });

		const triggered = runtime.triggerThreadRedBlueReview(thread.threadId, { trigger: "manual" });
		expect(triggered.started).toBe(true);
		await workerStarted;

		const cancelledState = await runtime.cancelThreadRedBlueReview(thread.threadId);
		const finalState = await triggered.done!;
		expect(observedAbort).toBe(true);
		expect(cancelledState.status).toBe("cancelled");
		expect(finalState.status).toBe("cancelled");
	});
});
