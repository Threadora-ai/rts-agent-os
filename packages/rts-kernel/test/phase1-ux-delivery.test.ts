import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BarracksRegistry,
	CampaignCoordinator,
	CommanderDecisionGate,
	createDefaultSquadPreset,
	createRtsKernelRuntime,
	EconomyPowerGovernor,
	MineLeaseStore,
	type RtsKernelRuntime,
	SqliteStore,
	startControlPlaneServer,
	UNBOUND_WORKSPACE_ID,
	type WorkerAssignment,
	type WorkerRunner,
	WorkspacePublisher,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeRuntimes: RtsKernelRuntime[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function initGitRepo(dir: string): void {
	execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.email", "test@rts.local"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.name", "RTS Tester"], { cwd: dir, windowsHide: true });
	writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });
}

afterEach(async () => {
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

interface MockStepToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

type MockTurnResult = {
	toolCalls?: MockStepToolCall[];
	text?: string;
	status?: number;
	holdUntilClosed?: boolean;
};

function createScriptedServer(
	handler: (info: { requestIndex: number; hasToolResult: boolean; userPromptTexts: string[] }) => MockTurnResult,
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

		if (step.status && step.status >= 400) {
			res.writeHead(step.status, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Simulated upstream failure" } }));
			return;
		}

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const send = (obj: unknown) => {
			res.write(`data: ${JSON.stringify(obj)}\n\n`);
		};

		if (step.holdUntilClosed) {
			send({
				id: `chatcmpl-${requestIndex}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [{ index: 0, delta: { role: "assistant", content: "Streaming part..." }, finish_reason: null }],
			});
			await new Promise<void>((resolve) => {
				const finish = () => resolve();
				req.on("close", finish);
				res.on("close", finish);
				setTimeout(finish, 4_000);
			});
			return;
		}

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

describe("Phase 1 UX & Delivery Architecture", () => {
	it("supports unbound launch Q&A, sentinel isolation, and in-place bind-workspace preserving history", async () => {
		const root = makeTempDir("rts-p1-unbound-");
		const dataDir = join(root, "data");
		const projectDir = join(root, "project");
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(projectDir, "main.ts"), "export const x = 1;\n", "utf8");

		const server = createScriptedServer(({ userPromptTexts }) => {
			const latest = userPromptTexts[userPromptTexts.length - 1] ?? "";
			if (latest.includes("UNBOUND_QUESTION")) {
				return { text: "这是未绑定项目时的直接回答。" };
			}
			return { text: "绑定后的后续回复。" };
		});
		const baseUrl = await listenServer(server);
		try {
			const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt);
			registerProvider(rt, "mock-p1", baseUrl);

			// Create thread without workspaceId
			const unboundThr = rt.threadRuntime.createThread({
				mainProviderId: "mock-p1",
				mainModelId: "mock-model",
				subProviderId: "mock-p1",
				subModelId: "mock-model",
			});
			expect(unboundThr.workspaceId).toBe(UNBOUND_WORKSPACE_ID);
			expect(unboundThr.permissionLevel).toBe("none");

			// Sentinel workspace stays invisible & undeletable
			expect(rt.store.listWorkspaces().some((w) => w.workspaceId === UNBOUND_WORKSPACE_ID)).toBe(false);
			expect(rt.store.deleteWorkspace(UNBOUND_WORKSPACE_ID)).toBe(false);
			expect(rt.store.getWorkspace(UNBOUND_WORKSPACE_ID)).toBeTruthy();
			expect(() =>
				rt.threadRuntime.updateThreadConfig(unboundThr.threadId, { permissionLevel: "read-write" }),
			).toThrow();

			await rt.threadRuntime.sendTurn(unboundThr.threadId, { text: "UNBOUND_QUESTION" });
			await waitForThreadIdle(rt, unboundThr.threadId);

			const unboundSnap = rt.threadRuntime.getThreadSnapshot(unboundThr.threadId)!;
			expect(unboundSnap.workspace.kind).toBe("unbound");
			expect(unboundSnap.messages).toHaveLength(2);
			expect(unboundSnap.messages[1]!.content).toBe("这是未绑定项目时的直接回答。");
			expect(unboundSnap.messages[1]!.delivery?.outcome).toBe("completed");
			expect(unboundSnap.messages[1]!.delivery?.writeState).toBe("no_changes");
			expect(unboundSnap.messages[1]!.delivery?.changedFiles).toEqual([]);

			// Bind folder in-place via HTTP route
			const ws = rt.threadRuntime.mountWorkspace(projectDir);
			const httpServer = await startControlPlaneServer(
				{
					store: rt.store,
					publisher: rt.publisher,
					barracks: rt.barracks,
					keyStore: rt.keyStore,
					coordinator: rt.coordinator,
					threadRuntime: rt.threadRuntime,
					decisionGate: rt.decisionGate,
					previewManager: rt.previewManager,
				},
				{ host: "127.0.0.1", port: 0, authToken: "tok-p1" },
			);
			try {
				const bindRes = await fetch(`${httpServer.baseUrl}/v1/threads/${unboundThr.threadId}/bind-workspace`, {
					method: "POST",
					headers: { Authorization: "Bearer tok-p1", "Content-Type": "application/json" },
					body: JSON.stringify({ workspaceId: ws.workspaceId }),
				});
				expect(bindRes.status).toBe(200);
				const bindBody = (await bindRes.json()) as {
					thread: { workspaceId: string; sandboxMode: string; permissionLevel: string; workingDir: string };
					snapshot: { messages: Array<{ content: string }> };
				};
				expect(bindBody.thread.workspaceId).toBe(ws.workspaceId);
				expect(bindBody.thread.sandboxMode).toBe("direct");
				expect(bindBody.thread.permissionLevel).toBe("read-write");
				expect(bindBody.thread.workingDir).toBe(ws.rootPath);
				// History preserved across bind
				expect(bindBody.snapshot.messages).toHaveLength(2);
				expect(bindBody.snapshot.messages[0]!.content).toBe("UNBOUND_QUESTION");
				expect(bindBody.snapshot.messages[1]!.content).toBe("这是未绑定项目时的直接回答。");
			} finally {
				await httpServer.close();
			}
		} finally {
			server.close();
		}
	});

	it("defaults project threads to direct edit mode on git and folder mounts while honoring explicit worktree", () => {
		const root = makeTempDir("rts-p1-direct-");
		const dataDir = join(root, "data");
		const gitDir = join(root, "git-repo");
		const folderDir = join(root, "plain-folder");
		mkdirSync(gitDir, { recursive: true });
		mkdirSync(folderDir, { recursive: true });
		initGitRepo(gitDir);
		writeFileSync(join(folderDir, "note.txt"), "hi\n", "utf8");

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);

		const gitWs = rt.threadRuntime.mountWorkspace(gitDir);
		const folderWs = rt.threadRuntime.mountWorkspace(folderDir);

		const directGitThread = rt.threadRuntime.createThread({ workspaceId: gitWs.workspaceId });
		expect(directGitThread.sandboxMode).toBe("direct");
		expect(directGitThread.workingDir).toBe(gitWs.rootPath);

		const directFolderThread = rt.threadRuntime.createThread({ workspaceId: folderWs.workspaceId });
		expect(directFolderThread.sandboxMode).toBe("direct");
		expect(directFolderThread.workingDir).toBe(folderWs.rootPath);

		const isolatedThread = rt.threadRuntime.createThread({
			workspaceId: gitWs.workspaceId,
			sandboxMode: "worktree",
		});
		expect(isolatedThread.sandboxMode).toBe("worktree");
		expect(isolatedThread.workingDir).not.toBe(gitWs.rootPath);
	});

	it("guarantees non-empty closing answers and accurate TurnDeliverySummary for tool-only, preamble-then-tool, empty QA, cancel, and error turns", async () => {
		const root = makeTempDir("rts-p1-delivery-");
		const dataDir = join(root, "data");
		const wsDir = join(root, "ws");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(join(wsDir, "a.js"), "const a = 1;\nconsole.log(a);\n", "utf8");
		writeFileSync(join(wsDir, "b.txt"), "old-b\n", "utf8");

		const shellToolName = process.platform === "win32" ? "powershell" : "bash";
		const shellCmd =
			process.platform === "win32"
				? "'updated-from-shell' | Out-File -FilePath b.txt -Encoding utf8; node --check a.js"
				: "printf 'updated-from-shell\n' > b.txt && node --check a.js";

		let mode: "tool_only" | "preamble_then_tool" | "empty_qa" | "hold_abort" | "fail_500" = "tool_only";
		let preambleStep = 0;

		const server = createScriptedServer(({ hasToolResult }) => {
			if (mode === "hold_abort") {
				return { holdUntilClosed: true };
			}
			if (mode === "fail_500") {
				return { status: 500 };
			}
			if (mode === "empty_qa") {
				return { text: "" };
			}
			if (mode === "tool_only") {
				if (!hasToolResult) {
					return {
						toolCalls: [
							{
								id: "tc_patch",
								name: "patch_files",
								arguments: {
									operations: [
										{
											kind: "replace",
											path: "a.js",
											oldText: "const a = 1;",
											newText: "const a = 2;",
										},
									],
								},
							},
							{
								id: "tc_shell",
								name: shellToolName,
								arguments: { command: shellCmd },
							},
						],
					};
				}
				return { text: "" };
			}
			// preamble_then_tool
			preambleStep += 1;
			if (preambleStep === 1) {
				return {
					text: "我先读一下文件",
					toolCalls: [{ id: "tc_read", name: "read", arguments: { path: "a.js" } }],
				};
			}
			if (preambleStep === 2) {
				return {
					toolCalls: [{ id: "tc_write_c", name: "write", arguments: { path: "c.txt", content: "c-v1\n" } }],
				};
			}
			return { text: "" };
		});

		const baseUrl = await listenServer(server);
		try {
			const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt);
			registerProvider(rt, "mock-deliv", baseUrl);

			const ws = rt.threadRuntime.mountWorkspace(wsDir);
			const thr = rt.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-deliv",
				mainModelId: "mock-model",
				subProviderId: "mock-deliv",
				subModelId: "mock-model",
			});

			// Case 1: tool-only turn via patch_files + shell + check command with empty final text
			mode = "tool_only";
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "修改 a.js 和 b.txt 并检查" });
			await waitForThreadIdle(rt, thr.threadId);
			let snap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
			let lastMsg = snap.messages[snap.messages.length - 1]!;
			expect(lastMsg.role).toBe("assistant");
			expect(lastMsg.content.trim().length).toBeGreaterThan(0);
			expect(lastMsg.delivery?.outcome).toBe("completed");
			expect(lastMsg.delivery?.writeState).toBe("written_to_workspace");
			expect(lastMsg.delivery?.generatedFallbackAnswer).toBe(true);
			const changedPaths1 = lastMsg.delivery?.changedFiles.map((f) => f.path) ?? [];
			expect(changedPaths1).toContain("a.js");
			expect(changedPaths1).toContain("b.txt");
			expect(
				lastMsg.delivery?.checks.some((c) => c.status === "passed" && c.command?.includes("node --check")),
			).toBe(true);
			expect(readFileSync(join(wsDir, "a.js"), "utf8")).toContain("const a = 2;");
			expect(readFileSync(join(wsDir, "b.txt"), "utf8")).toContain("updated-from-shell");

			// Case 2: multi-step turn with preamble on step 1 ("我先读一下文件"), tool-only write on step 2, empty text at end
			mode = "preamble_then_tool";
			preambleStep = 0;
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "读一下然后写 c.txt" });
			await waitForThreadIdle(rt, thr.threadId);
			snap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
			lastMsg = snap.messages[snap.messages.length - 1]!;
			expect(lastMsg.content).not.toBe("我先读一下文件");
			expect(lastMsg.content).toContain("c.txt");
			expect(lastMsg.delivery?.changedFiles.some((f) => f.path === "c.txt")).toBe(true);
			expect(lastMsg.delivery?.generatedFallbackAnswer).toBe(true);

			// Case 3: pure Q&A returning empty string
			mode = "empty_qa";
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "今天天气如何？" });
			await waitForThreadIdle(rt, thr.threadId);
			snap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
			lastMsg = snap.messages[snap.messages.length - 1]!;
			expect(lastMsg.content).toContain("本轮未生成回答");
			expect(lastMsg.delivery?.outcome).toBe("completed");
			expect(lastMsg.delivery?.writeState).toBe("no_changes");
			expect(lastMsg.delivery?.generatedFallbackAnswer).toBe(true);

			// Case 4: aborted turn
			mode = "hold_abort";
			const beforeAbortCount = snap.messages.length;
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "长任务" });
			await new Promise((r) => setTimeout(r, 120));
			await rt.threadRuntime.abortThread(thr.threadId);
			await waitForThreadIdle(rt, thr.threadId);
			snap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
			expect(snap.thread.status).toBe("interrupted");
			expect(snap.messages.length).toBeGreaterThan(beforeAbortCount);
			lastMsg = snap.messages[snap.messages.length - 1]!;
			expect(lastMsg.role).toBe("assistant");
			expect(lastMsg.delivery?.outcome).toBe("cancelled");

			// Case 5: failed upstream 500 turn
			mode = "fail_500";
			const beforeFailCount = snap.messages.length;
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "触发错误" });
			await waitForThreadIdle(rt, thr.threadId);
			snap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
			expect(snap.thread.status).toBe("error");
			expect(snap.messages.length).toBeGreaterThan(beforeFailCount);
			lastMsg = snap.messages[snap.messages.length - 1]!;
			expect(lastMsg.role).toBe("assistant");
			expect(lastMsg.delivery?.outcome).toBe("failed");
			expect(lastMsg.delivery?.nextAction?.kind).toBe("retry");
		} finally {
			server.close();
		}
	});

	it("persists non-empty assistantResponse and delivery on campaign initial turn", async () => {
		const root = makeTempDir("rts-p1-cmp-");
		const store = new SqliteStore(join(root, "db.sqlite"));
		const keyStore = new (await import("../src/index.ts")).RuntimeKeyStore();
		const barracks = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"), store);
		const leaseStore = new MineLeaseStore(store);
		const publisher = new WorkspacePublisher(store, leaseStore);
		const governor = new EconomyPowerGovernor(store);
		const decisionGate = new CommanderDecisionGate(store);

		const worker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-demo",
									name: "Demo",
									role: "builder",
									objective: "Create index.html",
									dependsOn: [],
									readRoots: ["index.html"],
									writeRoots: ["index.html"],
								},
							],
						}),
						totalTokens: 50,
						totalCostUsd: 0.0001,
					};
				}
				if (assignment.phase === "build") {
					mkdirSync(assignment.stagingDir, { recursive: true });
					writeFileSync(join(assignment.stagingDir, "index.html"), "<h1>OK</h1>", "utf8");
					return { status: "completed", assistantText: "Built index.html", totalTokens: 60, totalCostUsd: 0.0001 };
				}
				return { status: "completed", assistantText: "QA passed", totalTokens: 30, totalCostUsd: 0.0001 };
			},
		};

		const coord = new CampaignCoordinator({
			campaignsRoot: join(root, "campaigns"),
			store,
			leaseStore,
			publisher,
			governor,
			barracks,
			keyStore,
			decisionGate,
			enableLlmRedCritic: false,
			workerFactory: () => worker,
		});

		try {
			const cmp = coord.createCampaign({ goal: "Build demo page", enableLlmRedCritic: false });
			const finished = await coord.startCampaign(cmp.id);
			expect(finished.status).toBe("completed");
			const turns = store.listCampaignTurns(cmp.id);
			expect(turns.length).toBeGreaterThanOrEqual(1);
			const initialTurn = turns[0]!;
			expect(initialTurn.assistantResponse?.trim().length).toBeGreaterThan(0);
			expect(initialTurn.delivery?.outcome).toBe("completed");
			expect(initialTurn.delivery?.changedFiles.some((f) => f.path === "index.html")).toBe(true);
		} finally {
			store.close();
		}
	});
});
