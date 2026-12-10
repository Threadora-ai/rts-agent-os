import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
	type ConversationEventEnvelope,
	type ConversationRecord,
	type ConversationSnapshotRequiredFrame,
	type ConversationStreamFrame,
	createRtsKernelRuntime,
	type RtsKernelRuntime,
	startControlPlaneServer,
	type ThreadParallelPlanPayload,
	type ThreadParallelSectorPayload,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeRuntimes: RtsKernelRuntime[] = [];
const activeHttpServers: Array<{ close: () => Promise<void> | void }> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function initGitRepo(dir: string, files: Record<string, string>): void {
	mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.email", "test@rts.local"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.name", "RTS Tester"], { cwd: dir, windowsHide: true });
	for (const [rel, content] of Object.entries(files)) {
		const full = join(dir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
	execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });
}

afterEach(async () => {
	while (activeHttpServers.length > 0) {
		const srv = activeHttpServers.pop()!;
		try {
			await srv.close();
		} catch {
			// Ignore already-closed servers.
		}
	}
	while (activeRuntimes.length > 0) {
		const rt = activeRuntimes.pop()!;
		try {
			await rt.close();
		} catch {
			// Ignore already-closed test runtimes.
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

interface MockTurnResult {
	toolCalls?: MockToolCall[];
	text?: string;
}

interface MockRequestContext {
	requestIndex: number;
	firstUserText: string;
	latestNonSectorUserText: string;
	sectorId?: string;
	toolResultsSinceUser: Array<{ toolCallId?: string; content: string }>;
}

function extractMsgText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : "",
			)
			.join("\n");
	}
	return content ? JSON.stringify(content) : "";
}

function createAsyncMockServer(handler: (ctx: MockRequestContext) => Promise<MockTurnResult> | MockTurnResult) {
	let requestIndex = 0;
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>;
		};
		const reqNum = ++requestIndex;
		const msgs = body.messages ?? [];
		const userTexts = msgs.filter((m) => m.role === "user").map((m) => extractMsgText(m.content));
		const firstUserText = userTexts[0] ?? "";
		const sectorMatch = firstUserText.match(/Execute your assigned sector "[^"]*" \(([^)]+)\)/);
		const sectorId = sectorMatch?.[1];
		const nonSectorUsers = userTexts.filter((t) => !t.includes("<sector_assignment>"));
		const latestNonSectorUserText = nonSectorUsers[nonSectorUsers.length - 1] ?? "";
		const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
		const sinceUser = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : [];
		const toolResultsSinceUser = sinceUser
			.filter((m) => m.role === "tool")
			.map((m) => ({ toolCallId: m.tool_call_id, content: extractMsgText(m.content) }));

		const step = await handler({
			requestIndex: reqNum,
			firstUserText,
			latestNonSectorUserText,
			sectorId,
			toolResultsSinceUser,
		});

		if (res.writableEnded) return;

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			// Each simulated SSE response finishes here. Start the next sector request on a fresh socket.
			connection: "close",
		});
		const send = (obj: unknown) => {
			res.write(`data: ${JSON.stringify(obj)}\n\n`);
		};

		if (step.toolCalls && step.toolCalls.length > 0) {
			send({
				id: `chatcmpl-${reqNum}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							...(step.text ? { content: step.text } : {}),
							tool_calls: step.toolCalls.map((tc, idx) => ({
								index: idx,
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
				id: `chatcmpl-${reqNum}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 },
			});
		} else {
			send({
				id: `chatcmpl-${reqNum}`,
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
				id: `chatcmpl-${reqNum}`,
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
	activeHttpServers.push({
		close: () =>
			new Promise<void>((r) => {
				server.closeAllConnections?.();
				server.close(() => r());
			}),
	});
	return server;
}

async function listenHttpServer(server: http.Server): Promise<string> {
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
	rt.keyStore.setApiKey(providerId, "sk-test-phase2");
}

function startApiServer(rt: RtsKernelRuntime, authToken = "tok-p2") {
	return startControlPlaneServer(
		{
			store: rt.store,
			publisher: rt.publisher,
			barracks: rt.barracks,
			keyStore: rt.keyStore,
			coordinator: rt.coordinator,
			campaignEventLog: rt.campaignEventLog,
			conversationEventLog: rt.conversationEventLog,
			threadRuntime: rt.threadRuntime,
			decisionGate: rt.decisionGate,
			previewManager: rt.previewManager,
		},
		{ host: "127.0.0.1", port: 0, authToken },
	).then((handle) => {
		activeHttpServers.push(handle);
		return handle;
	});
}

async function waitForThreadIdle(rt: RtsKernelRuntime, threadId: string, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastThread: ReturnType<RtsKernelRuntime["store"]["getThread"]>;
	while (Date.now() < deadline) {
		const t = rt.store.getThread(threadId);
		lastThread = t;
		if (t && t.status !== "running" && t.status !== "waiting_approval" && !t.ownerId) {
			return;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(
		`Timed out waiting for thread ${threadId} idle (status=${lastThread?.status}, runPhase=${lastThread?.runPhase}, ownerId=${lastThread?.ownerId}, lastError=${lastThread?.lastError}, lastFinalization=${rt.threadRuntime.getLastFinalizationError() ?? "none"})`,
	);
}

async function openConversationWs(url: string): Promise<{
	ws: WebSocket;
	frames: ConversationStreamFrame[];
	closedPromise: Promise<{ code: number; reason: string }>;
}> {
	const ws = new WebSocket(url);
	const frames: ConversationStreamFrame[] = [];
	const closedPromise = new Promise<{ code: number; reason: string }>((resolveClose) => {
		ws.on("close", (code, reasonBuf) => {
			resolveClose({ code, reason: reasonBuf.toString("utf8") });
		});
	});
	ws.on("message", (data) => {
		frames.push(JSON.parse(data.toString("utf8")) as ConversationStreamFrame);
	});
	await new Promise<void>((resolveOpen, rejectOpen) => {
		ws.once("open", () => resolveOpen());
		ws.once("error", rejectOpen);
	});
	return { ws, frames, closedPromise };
}

describe("Phase 2: Unified Conversation, Working Copy & Parallel Scheduling", () => {
	it("preserves cross-executor working-copy continuity in worktree mode and idempotently persists apply across restart", async () => {
		const root = makeTempDir("rts-p2-wt-");
		const dataDir = join(root, "data");
		const projectDir = join(root, "project");
		initGitRepo(projectDir, {
			"src/a.ts": 'export const a = "v0";\n',
		});

		const enteredSectors = new Set<string>();
		let activeSectorInitCount = 0;
		let maxConcurrentSectorCount = 0;
		let resolveBothSectors: (() => void) | undefined;
		const bothSectorsReady = new Promise<void>((r) => {
			resolveBothSectors = r;
		});

		const llmServer = createAsyncMockServer(async (ctx) => {
			// Parallel Sector B
			if (ctx.sectorId === "sec-b") {
				if (ctx.toolResultsSinceUser.length === 0) {
					enteredSectors.add("sec-b");
					activeSectorInitCount += 1;
					maxConcurrentSectorCount = Math.max(maxConcurrentSectorCount, activeSectorInitCount);
					if (enteredSectors.has("sec-c")) {
						resolveBothSectors?.();
					} else {
						await Promise.race([bothSectorsReady, new Promise<void>((r) => setTimeout(r, 2_000))]);
					}
					await new Promise((r) => setTimeout(r, 60));
					activeSectorInitCount -= 1;
					return {
						toolCalls: [
							{
								id: "tc_b_write",
								name: "write",
								arguments: { path: "src/b.ts", content: 'export const b = "parallel-b";\n' },
							},
						],
					};
				}
				return { text: "Sector B wrote src/b.ts cleanly." };
			}

			// Parallel Sector C (reads uncommitted direct-edit v1 of src/a.ts from working copy)
			if (ctx.sectorId === "sec-c") {
				if (ctx.toolResultsSinceUser.length === 0) {
					enteredSectors.add("sec-c");
					activeSectorInitCount += 1;
					maxConcurrentSectorCount = Math.max(maxConcurrentSectorCount, activeSectorInitCount);
					if (enteredSectors.has("sec-b")) {
						resolveBothSectors?.();
					} else {
						await Promise.race([bothSectorsReady, new Promise<void>((r) => setTimeout(r, 2_000))]);
					}
					await new Promise((r) => setTimeout(r, 60));
					activeSectorInitCount -= 1;
					return {
						toolCalls: [{ id: "tc_c_read", name: "read", arguments: { path: "src/a.ts" } }],
					};
				}
				if (ctx.toolResultsSinceUser.length === 1) {
					const readOut = ctx.toolResultsSinceUser[0]!.content;
					const observedVersion = readOut.includes('"v1"') ? "v1" : readOut.includes('"v0"') ? "v0" : "unknown";
					return {
						toolCalls: [
							{
								id: "tc_c_write",
								name: "write",
								arguments: {
									path: "src/c.ts",
									content: `export const c = "derived-from-${observedVersion}";\n`,
								},
							},
						],
					};
				}
				return { text: "Sector C derived src/c.ts from src/a.ts." };
			}

			// Parent Turn 1: direct edit a.ts -> v1
			if (ctx.latestNonSectorUserText.includes("TURN1_EDIT_A")) {
				if (ctx.toolResultsSinceUser.length === 0) {
					return {
						toolCalls: [
							{
								id: "tc_t1_patch",
								name: "patch_files",
								arguments: {
									operations: [
										{
											kind: "replace",
											path: "src/a.ts",
											oldText: 'export const a = "v0";',
											newText: 'export const a = "v1";',
										},
									],
								},
							},
						],
					};
				}
				return { text: "已完成 Turn 1：已将 src/a.ts 更新为 v1。" };
			}

			// Parent Turn 2: call run_parallel_sectors
			if (ctx.latestNonSectorUserText.includes("TURN2_PARALLEL")) {
				if (ctx.toolResultsSinceUser.length === 0) {
					return {
						toolCalls: [
							{
								id: "tc_t2_parallel",
								name: "run_parallel_sectors",
								arguments: {
									goal: "并发构建模块 B 与依赖 A 的模块 C",
									sectors: [
										{
											sectorId: "sec-b",
											name: "模块 B",
											objective: "创建 src/b.ts",
											readRoots: [],
											writeRoots: ["src/b.ts"],
										},
										{
											sectorId: "sec-c",
											name: "模块 C",
											objective: "读取 src/a.ts 并在 src/c.ts 派生对应版本",
											readRoots: ["src/a.ts"],
											writeRoots: ["src/c.ts"],
										},
									],
								},
							},
						],
					};
				}
				return { text: "已完成 Turn 2：模块 B 与模块 C 已并发完成并合并到当前工作副本。" };
			}

			// Parent Turn 3: read src/b.ts & src/c.ts and quote them
			if (ctx.latestNonSectorUserText.includes("TURN3_READ_BC")) {
				if (ctx.toolResultsSinceUser.length === 0) {
					return {
						toolCalls: [
							{ id: "tc_t3_rb", name: "read", arguments: { path: "src/b.ts" } },
							{ id: "tc_t3_rc", name: "read", arguments: { path: "src/c.ts" } },
						],
					};
				}
				const combined = ctx.toolResultsSinceUser.map((r) => r.content.trim()).join(" | ");
				return { text: `Turn 3 读取结果：${combined}` };
			}

			return { text: "已收到。" };
		});

		const baseUrl = await listenHttpServer(llmServer);
		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		registerProvider(rt, "mock-p2", baseUrl);

		const parallelPlanEvents: ThreadParallelPlanPayload[] = [];
		const parallelSectorEvents: ThreadParallelSectorPayload[] = [];
		rt.threadRuntime.subscribeEvents((evt) => {
			if (evt.kind === "thread.parallel.plan") {
				parallelPlanEvents.push(evt.data as ThreadParallelPlanPayload);
			} else if (evt.kind === "thread.parallel.sector") {
				parallelSectorEvents.push(evt.data as ThreadParallelSectorPayload);
			}
		});

		const ws = rt.threadRuntime.mountWorkspace(projectDir);
		const thr = rt.threadRuntime.createThread({
			workspaceId: ws.workspaceId,
			sandboxMode: "worktree",
			permissionLevel: "read-write",
			mainProviderId: "mock-p2",
			mainModelId: "mock-model",
			subProviderId: "mock-p2",
			subModelId: "mock-model",
		});

		const apiServer = await startApiServer(rt, "tok-wt");

		// Turn 1: direct edit updates src/a.ts to v1 in worktree only
		await rt.threadRuntime.sendTurn(thr.threadId, { text: "TURN1_EDIT_A" });
		await waitForThreadIdle(rt, thr.threadId);
		expect(readFileSync(join(thr.workingDir, "src/a.ts"), "utf8")).toContain('"v1"');
		expect(readFileSync(join(projectDir, "src/a.ts"), "utf8")).toContain('"v0"');

		// Turn 2: parallel sectors B and C run concurrently on live workingDir
		await rt.threadRuntime.sendTurn(thr.threadId, { text: "TURN2_PARALLEL" });
		await waitForThreadIdle(rt, thr.threadId);

		expect(maxConcurrentSectorCount).toBeGreaterThanOrEqual(2);
		expect(parallelPlanEvents.length).toBeGreaterThanOrEqual(1);
		expect(parallelPlanEvents[0]!.sectors.map((s) => s.sectorId)).toEqual(["sec-b", "sec-c"]);
		expect(parallelSectorEvents.some((s) => s.sector.sectorId === "sec-b" && s.sector.status === "completed")).toBe(
			true,
		);
		expect(parallelSectorEvents.some((s) => s.sector.sectorId === "sec-c" && s.sector.status === "completed")).toBe(
			true,
		);

		// Hidden internal parallel campaign must stay hidden in HTTP list endpoints
		const cmpListRes = await fetch(`${apiServer.baseUrl}/v1/campaigns`, {
			headers: { Authorization: "Bearer tok-wt" },
		});
		const cmpListJson = (await cmpListRes.json()) as { campaigns: unknown[] };
		expect(cmpListJson.campaigns).toHaveLength(0);

		const convListRes = await fetch(`${apiServer.baseUrl}/v1/conversations`, {
			headers: { Authorization: "Bearer tok-wt" },
		});
		const convListJson = (await convListRes.json()) as { conversations: ConversationRecord[] };
		expect(convListJson.conversations.every((c) => c.originKind === "thread")).toBe(true);

		// Working copy has all 3 files (and C observed v1 of a.ts!), while original project is STILL untouched
		expect(readFileSync(join(thr.workingDir, "src/a.ts"), "utf8")).toContain('"v1"');
		expect(readFileSync(join(thr.workingDir, "src/b.ts"), "utf8")).toContain("parallel-b");
		expect(readFileSync(join(thr.workingDir, "src/c.ts"), "utf8")).toContain("derived-from-v1");
		expect(readFileSync(join(projectDir, "src/a.ts"), "utf8")).toContain('"v0"');
		expect(existsSync(join(projectDir, "src/b.ts"))).toBe(false);
		expect(existsSync(join(projectDir, "src/c.ts"))).toBe(false);

		// Turn 3: follow-up turn reads src/b.ts and src/c.ts and quotes them
		await rt.threadRuntime.sendTurn(thr.threadId, { text: "TURN3_READ_BC" });
		await waitForThreadIdle(rt, thr.threadId);
		const snap3 = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
		const lastReply3 = snap3.messages[snap3.messages.length - 1]!.content;
		expect(lastReply3).toContain("parallel-b");
		expect(lastReply3).toContain("derived-from-v1");

		// Apply via unified /v1/conversations/:id/apply with persistent operationId
		const applyRes1 = await fetch(`${apiServer.baseUrl}/v1/conversations/${thr.threadId}/apply`, {
			method: "POST",
			headers: { Authorization: "Bearer tok-wt", "Content-Type": "application/json" },
			body: JSON.stringify({ operationId: "op-apply-1" }),
		});
		expect(applyRes1.status).toBe(200);
		const applyBody1 = (await applyRes1.json()) as { appliedPaths: string[]; idempotentReplay?: boolean };
		expect(applyBody1.idempotentReplay).toBeUndefined();
		expect(applyBody1.appliedPaths).toEqual(expect.arrayContaining(["src/a.ts", "src/b.ts", "src/c.ts"]));

		expect(readFileSync(join(projectDir, "src/a.ts"), "utf8")).toContain('"v1"');
		expect(readFileSync(join(projectDir, "src/b.ts"), "utf8")).toContain("parallel-b");
		expect(readFileSync(join(projectDir, "src/c.ts"), "utf8")).toContain("derived-from-v1");

		// Simulate a local post-apply modification in the original repo, then restart runtime and replay op-apply-1
		const postApplyMarker = 'export const b = "post-apply-local-edit";\n';
		writeFileSync(join(projectDir, "src/b.ts"), postApplyMarker, "utf8");

		await apiServer.close();
		await rt.close();

		const rt2 = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt2);
		const apiServer2 = await startApiServer(rt2, "tok-wt-2");

		const applyRes2 = await fetch(`${apiServer2.baseUrl}/v1/conversations/${thr.threadId}/apply`, {
			method: "POST",
			headers: { Authorization: "Bearer tok-wt-2", "Content-Type": "application/json" },
			body: JSON.stringify({ operationId: "op-apply-1" }),
		});
		expect(applyRes2.status).toBe(200);
		const applyBody2 = (await applyRes2.json()) as { appliedPaths: string[]; idempotentReplay?: boolean };
		expect(applyBody2.idempotentReplay).toBe(true);
		expect(applyBody2.appliedPaths).toEqual(expect.arrayContaining(["src/a.ts", "src/b.ts", "src/c.ts"]));
		// Must not clobber post-apply local edits when replaying same operationId
		expect(readFileSync(join(projectDir, "src/b.ts"), "utf8")).toBe(postApplyMarker);
	});

	it("supports direct-mode run_parallel_sectors with complete checkpoint coverage and clean 1-click rewind", async () => {
		const root = makeTempDir("rts-p2-direct-");
		const dataDir = join(root, "data");
		const repoDir = join(root, "repo");
		initGitRepo(repoDir, {
			"src/base.ts": "export const base = 1;\n",
		});

		const llmServer = createAsyncMockServer((ctx) => {
			if (ctx.sectorId === "sec-p1") {
				if (ctx.toolResultsSinceUser.length === 0) {
					return {
						toolCalls: [
							{
								id: "tc_p1",
								name: "write",
								arguments: { path: "src/p1.ts", content: "export const p1 = true;\n" },
							},
						],
					};
				}
				return { text: "p1 done" };
			}
			if (ctx.sectorId === "sec-p2") {
				if (ctx.toolResultsSinceUser.length === 0) {
					return {
						toolCalls: [
							{
								id: "tc_p2",
								name: "write",
								arguments: { path: "src/p2.ts", content: "export const p2 = true;\n" },
							},
						],
					};
				}
				return { text: "p2 done" };
			}
			if (ctx.toolResultsSinceUser.length === 0) {
				return {
					toolCalls: [
						{
							id: "tc_direct_par",
							name: "run_parallel_sectors",
							arguments: {
								goal: "并发新增 p1 与 p2 模块",
								sectors: [
									{
										sectorId: "sec-p1",
										name: "P1",
										objective: "写入 src/p1.ts",
										writeRoots: ["src/p1.ts"],
									},
									{
										sectorId: "sec-p2",
										name: "P2",
										objective: "写入 src/p2.ts",
										writeRoots: ["src/p2.ts"],
									},
								],
							},
						},
					],
				};
			}
			return { text: "已完成 direct 模式下的并行创建。" };
		});

		const baseUrl = await listenHttpServer(llmServer);
		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		registerProvider(rt, "mock-direct-p2", baseUrl);

		const ws = rt.threadRuntime.mountWorkspace(repoDir);
		const thr = rt.threadRuntime.createThread({
			workspaceId: ws.workspaceId,
			sandboxMode: "direct",
			permissionLevel: "read-write",
			mainProviderId: "mock-direct-p2",
			mainModelId: "mock-model",
			subProviderId: "mock-direct-p2",
			subModelId: "mock-model",
		});

		await rt.threadRuntime.sendTurn(thr.threadId, { text: "创建 p1 和 p2" });
		await waitForThreadIdle(rt, thr.threadId);

		expect(readFileSync(join(repoDir, "src/p1.ts"), "utf8")).toContain("p1 = true");
		expect(readFileSync(join(repoDir, "src/p2.ts"), "utf8")).toContain("p2 = true");

		const snap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
		const lastMsg = snap.messages[snap.messages.length - 1]!;
		const deliveredPaths = lastMsg.delivery?.changedFiles.map((f) => f.path) ?? [];
		expect(deliveredPaths).toEqual(expect.arrayContaining(["src/p1.ts", "src/p2.ts"]));

		const cpList = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
		expect(cpList).toHaveLength(1);
		const cp = cpList[0]!;
		expect(cp.coverage).toBe("complete");
		expect(cp.changedPaths).toEqual(expect.arrayContaining(["src/p1.ts", "src/p2.ts"]));

		// 1-click safe rewind removes parallel-created files and restores pre-turn repo state
		const rewindRes = await rt.threadRuntime.rewindThreadToTurn(thr.threadId, cp.turnId);
		expect(rewindRes.restoredPaths).toEqual(expect.arrayContaining(["src/p1.ts", "src/p2.ts"]));
		expect(existsSync(join(repoDir, "src/p1.ts"))).toBe(false);
		expect(existsSync(join(repoDir, "src/p2.ts"))).toBe(false);
		expect(readFileSync(join(repoDir, "src/base.ts"), "utf8")).toBe("export const base = 1;\n");
	});

	it("serializes overlapping writeRoots without lease conflict and isolates adjacent mounted projects", async () => {
		const root = makeTempDir("rts-p2-overlap-");
		const dataDir = join(root, "data");
		const projA = join(root, "proj-a");
		const projB = join(root, "proj-b");
		initGitRepo(projA, {
			"src/index.ts": 'export const proj = "A";\n',
			"src/shared.ts": "export const shared = 0;\n",
		});
		initGitRepo(projB, {
			"src/index.ts": 'export const proj = "B";\n',
		});

		let activeOverlapCount = 0;
		let maxOverlapCount = 0;

		const llmServer = createAsyncMockServer(async (ctx) => {
			if (ctx.sectorId === "sec-x") {
				if (ctx.toolResultsSinceUser.length === 0) {
					activeOverlapCount += 1;
					maxOverlapCount = Math.max(maxOverlapCount, activeOverlapCount);
					await new Promise((r) => setTimeout(r, 120));
					activeOverlapCount -= 1;
					return {
						toolCalls: [
							{
								id: "tc_x",
								name: "write",
								arguments: { path: "src/shared.ts", content: "export const shared = 1;\n" },
							},
						],
					};
				}
				return { text: "sec-x ok" };
			}
			if (ctx.sectorId === "sec-y") {
				if (ctx.toolResultsSinceUser.length === 0) {
					activeOverlapCount += 1;
					maxOverlapCount = Math.max(maxOverlapCount, activeOverlapCount);
					await new Promise((r) => setTimeout(r, 120));
					activeOverlapCount -= 1;
					return {
						toolCalls: [
							{
								id: "tc_y",
								name: "write",
								arguments: { path: "src/other.ts", content: "export const other = 2;\n" },
							},
						],
					};
				}
				return { text: "sec-y ok" };
			}
			if (ctx.sectorId === "sec-iso") {
				if (ctx.toolResultsSinceUser.length === 0) {
					return {
						toolCalls: [
							{
								id: "tc_iso",
								name: "write",
								arguments: { path: "src/index.ts", content: 'export const proj = "A-updated";\n' },
							},
						],
					};
				}
				return { text: "sec-iso ok" };
			}

			if (ctx.latestNonSectorUserText.includes("OVERLAP_TEST") && ctx.toolResultsSinceUser.length === 0) {
				return {
					toolCalls: [
						{
							id: "tc_par_overlap",
							name: "run_parallel_sectors",
							arguments: {
								goal: "重叠 writeRoots 测试",
								sectors: [
									{
										sectorId: "sec-x",
										name: "Shared Writer",
										objective: "写 src/shared.ts",
										writeRoots: ["src/shared.ts"],
									},
									{
										sectorId: "sec-y",
										name: "Dir Writer",
										objective: "写 src/other.ts",
										writeRoots: ["src"],
									},
								],
							},
						},
					],
				};
			}

			if (ctx.latestNonSectorUserText.includes("ISOLATION_TEST") && ctx.toolResultsSinceUser.length === 0) {
				return {
					toolCalls: [
						{
							id: "tc_par_iso",
							name: "run_parallel_sectors",
							arguments: {
								goal: "项目隔离测试",
								sectors: [
									{
										sectorId: "sec-iso",
										name: "ProjA Index",
										objective: "修改 src/index.ts",
										writeRoots: ["src/index.ts"],
									},
								],
							},
						},
					],
				};
			}

			return { text: "完成。" };
		});

		const baseUrl = await listenHttpServer(llmServer);
		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		registerProvider(rt, "mock-iso", baseUrl);

		const wsA = rt.threadRuntime.mountWorkspace(projA);
		rt.threadRuntime.mountWorkspace(projB);
		const thrA = rt.threadRuntime.createThread({
			workspaceId: wsA.workspaceId,
			sandboxMode: "direct",
			permissionLevel: "read-write",
			mainProviderId: "mock-iso",
			mainModelId: "mock-model",
			subProviderId: "mock-iso",
			subModelId: "mock-model",
		});

		// Turn 1: overlapping writeRoots serialized cleanly
		await rt.threadRuntime.sendTurn(thrA.threadId, { text: "OVERLAP_TEST" });
		await waitForThreadIdle(rt, thrA.threadId);
		expect(maxOverlapCount).toBe(1);
		expect(readFileSync(join(projA, "src/shared.ts"), "utf8")).toContain("shared = 1");
		expect(readFileSync(join(projA, "src/other.ts"), "utf8")).toContain("other = 2");

		// Turn 2: parallel edit to src/index.ts on projA leaves projB/src/index.ts untouched
		await rt.threadRuntime.sendTurn(thrA.threadId, { text: "ISOLATION_TEST" });
		await waitForThreadIdle(rt, thrA.threadId);
		expect(readFileSync(join(projA, "src/index.ts"), "utf8")).toContain("A-updated");
		expect(readFileSync(join(projB, "src/index.ts"), "utf8")).toBe('export const proj = "B";\n');
	});

	it("serves unified /v1/conversations list, dedupes concurrent & restarted clientTurnId, and streams monotonic events with retention_gap resync", async () => {
		const root = makeTempDir("rts-p2-conv-");
		const dataDir = join(root, "data");
		const repoDir = join(root, "repo");
		initGitRepo(repoDir, { "app.ts": "export const x = 1;\n" });

		const llmServer = createAsyncMockServer(async (ctx) => {
			if (ctx.toolResultsSinceUser.length === 0 && ctx.latestNonSectorUserText.includes("CONV_TURN")) {
				return {
					toolCalls: [
						{
							id: "tc_conv_w",
							name: "write",
							arguments: { path: "note.txt", content: "conv-ok\n" },
						},
					],
				};
			}
			return { text: "统一对话流响应已完成。" };
		});

		const baseUrl = await listenHttpServer(llmServer);
		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		registerProvider(rt, "mock-conv", baseUrl);

		const ws = rt.threadRuntime.mountWorkspace(repoDir);
		const createThrRes = await (async () => {
			const apiServer = await startApiServer(rt, "tok-conv");
			// Create a thread conversation AND a legacy campaign separately
			const createConvHttp = await fetch(`${apiServer.baseUrl}/v1/conversations`, {
				method: "POST",
				headers: { Authorization: "Bearer tok-conv", "Content-Type": "application/json" },
				body: JSON.stringify({
					workspaceId: ws.workspaceId,
					sandboxMode: "direct",
					permissionLevel: "read-write",
					mainProviderId: "mock-conv",
					mainModelId: "mock-model",
					subProviderId: "mock-conv",
					subModelId: "mock-model",
				}),
			});
			expect(createConvHttp.status).toBe(201);
			const createdBody = (await createConvHttp.json()) as {
				conversation: ConversationRecord;
				thread: { threadId: string };
			};
			const legacyCampaign = rt.coordinator.createCampaign({
				goal: "Legacy standalone RTS campaign",
				workspaceId: ws.workspaceId,
			});

			const listRes = await fetch(`${apiServer.baseUrl}/v1/conversations`, {
				headers: { Authorization: "Bearer tok-conv" },
			});
			expect(listRes.status).toBe(200);
			const listJson = (await listRes.json()) as { conversations: ConversationRecord[] };
			const threadEntry = listJson.conversations.find((c) => c.conversationId === createdBody.thread.threadId);
			const campEntry = listJson.conversations.find((c) => c.conversationId === legacyCampaign.id);
			expect(threadEntry?.originKind).toBe("thread");
			expect(campEntry?.originKind).toBe("campaign");
			expect(listJson.conversations.filter((c) => c.originKind === "campaign")).toHaveLength(1);

			// Open WS /v1/conversations/:id/events?after=0 before sending concurrent turns
			const wsConn = await openConversationWs(
				`${apiServer.wsBaseUrl}/v1/conversations/${createdBody.thread.threadId}/events?token=tok-conv&after=0`,
			);

			// Two concurrent POST /v1/conversations/:id/turns with identical clientTurnId
			const [turnRes1, turnRes2] = await Promise.all([
				fetch(`${apiServer.baseUrl}/v1/conversations/${createdBody.thread.threadId}/turns`, {
					method: "POST",
					headers: { Authorization: "Bearer tok-conv", "Content-Type": "application/json" },
					body: JSON.stringify({ text: "CONV_TURN", clientTurnId: "cid-conc-1" }),
				}),
				fetch(`${apiServer.baseUrl}/v1/conversations/${createdBody.thread.threadId}/turns`, {
					method: "POST",
					headers: { Authorization: "Bearer tok-conv", "Content-Type": "application/json" },
					body: JSON.stringify({ text: "CONV_TURN", clientTurnId: "cid-conc-1" }),
				}),
			]);
			const statuses = [turnRes1.status, turnRes2.status].sort();
			expect(statuses).toEqual([200, 202]);
			const bodies = (await Promise.all([turnRes1.json(), turnRes2.json()])) as Array<{ status: string }>;
			expect(bodies.map((b) => b.status).sort()).toEqual(["duplicate", "started"]);

			await waitForThreadIdle(rt, createdBody.thread.threadId);
			// Allow WS frames to flush
			await new Promise((r) => setTimeout(r, 120));
			wsConn.ws.close();
			await wsConn.closedPromise;

			const snapRes = await fetch(`${apiServer.baseUrl}/v1/conversations/${createdBody.thread.threadId}`, {
				headers: { Authorization: "Bearer tok-conv" },
			});
			const snapBody = (await snapRes.json()) as {
				conversation: ConversationRecord;
				messages: Array<{ role: string; turnId?: string }>;
				lastSeq: number;
			};
			expect(snapBody.messages.filter((m) => m.role === "user")).toHaveLength(1);
			const assistantBefore = snapBody.messages.filter((m) => m.role === "assistant");
			expect(assistantBefore.length).toBeGreaterThanOrEqual(1);
			expect(new Set(assistantBefore.map((m) => m.turnId).filter(Boolean)).size).toBe(1);

			const convEvents = wsConn.frames.filter((f): f is ConversationEventEnvelope => "seq" in f && "eventId" in f);
			expect(convEvents.length).toBeGreaterThanOrEqual(4);
			const seenIds = new Set<string>();
			for (let i = 0; i < convEvents.length; i += 1) {
				const ev = convEvents[i]!;
				expect(ev.seq).toBe(i + 1);
				expect(ev.conversationId).toBe(createdBody.thread.threadId);
				expect(ev.origin.kind).toBe("thread");
				expect(ev.origin.id).toBe(createdBody.thread.threadId);
				expect(seenIds.has(ev.eventId)).toBe(false);
				seenIds.add(ev.eventId);
			}

			// Retention pruning + retention_gap snapshot_required verification
			rt.store.pruneThreadEvents(createdBody.thread.threadId, 2);
			const cur = rt.store.getConversationEventCursor(createdBody.thread.threadId);
			expect(cur.minRetainedSeq).toBeGreaterThan(2);

			const gapConn = await openConversationWs(
				`${apiServer.wsBaseUrl}/v1/conversations/${createdBody.thread.threadId}/events?token=tok-conv&after=0`,
			);
			const gapClose = await gapConn.closedPromise;
			expect(gapClose.code).toBe(1000);
			const gapFrame = gapConn.frames[0] as ConversationSnapshotRequiredFrame | undefined;
			expect(gapFrame?.kind).toBe("conversation.snapshot.required");
			expect(gapFrame?.reason).toBe("retention_gap");

			await apiServer.close();
			return { threadId: createdBody.thread.threadId, assistantCount: assistantBefore.length };
		})();

		const { threadId, assistantCount } = createThrRes;
		await rt.close();

		// Restart runtime and verify same clientTurnId replays idempotently as duplicate
		const rt2 = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt2);
		const apiServer2 = await startApiServer(rt2, "tok-conv-2");

		const replayRes = await fetch(`${apiServer2.baseUrl}/v1/conversations/${threadId}/turns`, {
			method: "POST",
			headers: { Authorization: "Bearer tok-conv-2", "Content-Type": "application/json" },
			body: JSON.stringify({ text: "CONV_TURN", clientTurnId: "cid-conc-1" }),
		});
		expect(replayRes.status).toBe(200);
		const replayJson = (await replayRes.json()) as { status: string };
		expect(replayJson.status).toBe("duplicate");
		expect(rt2.store.listThreadMessages(threadId).filter((m) => m.role === "assistant")).toHaveLength(assistantCount);
	});

	it("keeps simple Q&A and single-file direct edits on fast path with zero campaign overhead and session cache reuse", async () => {
		const root = makeTempDir("rts-p2-fast-");
		const dataDir = join(root, "data");
		const repoDir = join(root, "repo");
		initGitRepo(repoDir, { "README.md": "# Fast Path\n" });

		const llmServer = createAsyncMockServer((ctx) => {
			if (ctx.latestNonSectorUserText.includes("FAST_QA")) {
				return { text: "这是普通问答的快速直接回复。" };
			}
			if (ctx.latestNonSectorUserText.includes("FAST_EDIT")) {
				if (ctx.toolResultsSinceUser.length === 0) {
					return {
						toolCalls: [
							{
								id: "tc_fast_w",
								name: "write",
								arguments: { path: "quick.txt", content: "fast-edit\n" },
							},
						],
					};
				}
				return { text: "已完成单文件快速修改。" };
			}
			return { text: "ok" };
		});

		const baseUrl = await listenHttpServer(llmServer);
		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		registerProvider(rt, "mock-fast", baseUrl);

		const ws = rt.threadRuntime.mountWorkspace(repoDir);
		const thr = rt.threadRuntime.createThread({
			workspaceId: ws.workspaceId,
			sandboxMode: "direct",
			permissionLevel: "read-write",
			mainProviderId: "mock-fast",
			mainModelId: "mock-model",
			subProviderId: "mock-fast",
			subModelId: "mock-model",
		});

		await rt.threadRuntime.sendTurn(thr.threadId, { text: "FAST_QA" });
		await waitForThreadIdle(rt, thr.threadId);
		await rt.threadRuntime.sendTurn(thr.threadId, { text: "FAST_EDIT" });
		await waitForThreadIdle(rt, thr.threadId);

		expect(readFileSync(join(repoDir, "quick.txt"), "utf8")).toBe("fast-edit\n");
		expect(rt.store.listCampaigns()).toHaveLength(0);
		expect(readdirSync(dataDir).filter((n) => n.startsWith("cmp_"))).toHaveLength(0);

		const roDb = new DatabaseSync(join(dataDir, "rts-kernel.sqlite"), { readOnly: true });
		try {
			const cmpCountRow = roDb.prepare("SELECT COUNT(*) AS cnt FROM campaigns").get() as { cnt: number };
			const findingsCountRow = roDb.prepare("SELECT COUNT(*) AS cnt FROM findings").get() as { cnt: number };
			expect(Number(cmpCountRow.cnt)).toBe(0);
			expect(Number(findingsCountRow.cnt)).toBe(0);
		} finally {
			roDb.close();
		}

		// Same cached live AgentSession reused across both turns
		expect(rt.threadRuntime.getSessionConstructionCount(thr.threadId)).toBe(1);
	});
});
