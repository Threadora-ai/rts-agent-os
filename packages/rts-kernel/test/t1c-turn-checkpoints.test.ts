import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createRtsKernelRuntime,
	DEFAULT_MAX_RETAINED_CHECKPOINTS,
	type RtsKernelRuntime,
	SimulatedRewindCrashError,
	TurnRewindConflictError,
	TurnRewindError,
	withWorkspaceWriterLock,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeRuntimes: RtsKernelRuntime[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const VALID_PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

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

type MockTurnHandler = (info: {
	requestIndex: number;
	hasToolResult: boolean;
	userPromptTexts: string[];
	body: { messages?: Array<{ role?: string; content?: unknown }> };
}) => {
	toolCalls?: MockStepToolCall[];
	text?: string;
};

function createScriptedOpenAiMockServer(handler: MockTurnHandler) {
	const seenRequests: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> = [];
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		seenRequests.push(body);
		const lastMsg = body.messages?.[body.messages.length - 1];
		const hasToolResult = lastMsg?.role === "tool";
		const userPromptTexts = (body.messages ?? [])
			.filter((m) => m.role === "user")
			.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
		const step = handler({
			requestIndex: seenRequests.length,
			hasToolResult,
			userPromptTexts,
			body,
		});

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const send = (obj: unknown) => {
			res.write(`data: ${JSON.stringify(obj)}\n\n`);
		};
		if (step.toolCalls && step.toolCalls.length > 0) {
			send({
				id: `chatcmpl-${seenRequests.length}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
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
				id: `chatcmpl-${seenRequests.length}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
			});
		} else {
			send({
				id: `chatcmpl-${seenRequests.length}`,
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [
					{
						index: 0,
						delta: { role: "assistant", content: step.text ?? "DONE" },
						finish_reason: null,
					},
				],
			});
			send({
				id: `chatcmpl-${seenRequests.length}`,
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
	return { server, seenRequests };
}

async function listenHttpServer(server: http.Server): Promise<string> {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const addr = server.address() as { port: number };
	return `http://127.0.0.1:${addr.port}/v1`;
}

async function waitForThreadIdle(rt: RtsKernelRuntime, threadId: string, timeoutMs = 12_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const t = rt.store.getThread(threadId);
		if (t && t.status !== "running" && t.status !== "waiting_approval" && !t.ownerId) {
			return;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for thread ${threadId} to become idle`);
}

function registerMockProvider(rt: RtsKernelRuntime, providerId: string, baseUrl: string, supportsImages = false): void {
	rt.keyStore.registerCustomProvider({
		providerId,
		name: providerId,
		baseUrl,
		modelId: "mock-model",
		modelName: "Mock Model",
		reasoning: false,
		supportsImages,
	});
	rt.keyStore.setApiKey(providerId, "sk-mock-test");
}

function sha256(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

describe("T1-C.5: Durable Turn Checkpoints & Safe Workspace Rewind", () => {
	it("rewinds Turn 1 back to empty root with dirty/untracked files and preserves abandoned branch across reload", async () => {
		const root = makeTempDir("rts-cp-root-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "dirty.txt"), "dirty-preimage-v0\n", "utf8");
		writeFileSync(join(repoDir, "untracked.txt"), "untracked-v0\n", "utf8");
		writeFileSync(join(repoDir, "todelete.txt"), "delete-me-exact\n", "utf8");

		let turnPhase = 0;
		const { server, seenRequests } = createScriptedOpenAiMockServer(({ hasToolResult, userPromptTexts }) => {
			const latestPrompt = userPromptTexts[userPromptTexts.length - 1] ?? "";
			if (latestPrompt.includes("SECOND_BRANCH_PROMPT")) {
				return { text: "FRESH_BRANCH_OK" };
			}
			if (hasToolResult) {
				return { text: "TURN1_APPLIED" };
			}
			turnPhase += 1;
			if (turnPhase === 1) {
				return {
					toolCalls: [
						{ id: "c_w1", name: "write", arguments: { path: "dirty.txt", content: "dirty-after-turn1\n" } },
						{ id: "c_w2", name: "write", arguments: { path: "untracked.txt", content: "untracked-after-t1\n" } },
						{ id: "c_w3", name: "write", arguments: { path: "created.txt", content: "created-in-t1\n" } },
						{
							id: "c_p1",
							name: "patch_files",
							arguments: {
								operations: [{ kind: "delete", path: "todelete.txt", oldText: "delete-me-exact\n" }],
							},
						},
					],
				};
			}
			return { text: "UNEXPECTED" };
		});

		const baseUrl = await listenHttpServer(server);
		try {
			const rt1 = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt1);
			registerMockProvider(rt1, "mock-cp", baseUrl, true);
			const ws = rt1.threadRuntime.mountWorkspace(repoDir);
			const thr = rt1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-cp",
				mainModelId: "mock-model",
				subProviderId: "mock-cp",
				subModelId: "mock-model",
			});

			// Approve patch_files delete automatically when prompted.
			rt1.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId === thr.threadId && evt.kind === "thread.approval.requested") {
					const apr = (evt.data as { approval: { decisionId: string } }).approval;
					rt1.threadRuntime.resolveApproval(thr.threadId, apr.decisionId, "allow_once");
				}
			});

			await rt1.threadRuntime.sendTurn(thr.threadId, { text: "FIRST_TURN_PROMPT" });
			await waitForThreadIdle(rt1, thr.threadId);

			expect(readFileSync(join(repoDir, "dirty.txt"), "utf8")).toBe("dirty-after-turn1\n");
			expect(readFileSync(join(repoDir, "created.txt"), "utf8")).toBe("created-in-t1\n");
			expect(existsSync(join(repoDir, "todelete.txt"))).toBe(false);

			const cps = rt1.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
			expect(cps).toHaveLength(1);
			const initialParentEntryId = cps[0]!.parentEntryId;
			expect(cps[0]!.coverage).toBe("complete");
			expect(cps[0]!.changedPaths.sort()).toEqual(["created.txt", "dirty.txt", "todelete.txt", "untracked.txt"]);

			const preview = rt1.threadRuntime.previewThreadRewind(thr.threadId, cps[0]!.turnId);
			expect(preview.canRewind).toBe(true);
			expect(preview.affectedFiles).toHaveLength(4);

			const rewindRes = await rt1.threadRuntime.rewindThreadToTurn(thr.threadId, cps[0]!.turnId);
			expect(rewindRes.activeLeafId).toBe(initialParentEntryId);
			expect(readFileSync(join(repoDir, "dirty.txt"), "utf8")).toBe("dirty-preimage-v0\n");
			expect(readFileSync(join(repoDir, "untracked.txt"), "utf8")).toBe("untracked-v0\n");
			expect(readFileSync(join(repoDir, "todelete.txt"), "utf8")).toBe("delete-me-exact\n");
			expect(existsSync(join(repoDir, "created.txt"))).toBe(false);
			expect(rewindRes.snapshot.messages).toEqual([]);
			expect(rewindRes.snapshot.thread.activeLeafId).toBe(initialParentEntryId);
			expect(rewindRes.snapshot.thread.activeLeafPinned).toBe(true);
			// Abandoned SQLite messages are preserved (archived, not deleted).
			expect(rt1.store.listThreadMessages(thr.threadId, true).length).toBeGreaterThanOrEqual(2);
			const actualSessionFile = rewindRes.snapshot.thread.sessionFile;
			const jsonlBeforeReload = readFileSync(actualSessionFile, "utf8");
			expect(jsonlBeforeReload).toContain("FIRST_TURN_PROMPT");

			await rt1.close();
			activeRuntimes.pop();

			// Reopen runtime fresh from disk/SQLite and verify abandoned branch is NOT resurrected.
			const rt2 = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt2);
			registerMockProvider(rt2, "mock-cp", baseUrl, true);
			const snapAfterReload = rt2.threadRuntime.getThreadSnapshot(thr.threadId)!;
			expect(snapAfterReload.messages).toEqual([]);
			expect(snapAfterReload.thread.activeLeafPinned).toBe(true);
			expect(snapAfterReload.thread.activeLeafId).toBe(initialParentEntryId);

			await rt2.threadRuntime.sendTurn(thr.threadId, { text: "SECOND_BRANCH_PROMPT" });
			await waitForThreadIdle(rt2, thr.threadId);
			const lastReq = seenRequests[seenRequests.length - 1]!;
			const lastReqUserTexts = (lastReq.messages ?? [])
				.filter((m) => m.role === "user")
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
			expect(lastReqUserTexts).toHaveLength(1);
			expect(lastReqUserTexts[0]).toContain("SECOND_BRANCH_PROMPT");
			expect(lastReqUserTexts[0]).not.toContain("FIRST_TURN_PROMPT");
			// Old abandoned session entries remain in session.jsonl on separate branch.
			expect(readFileSync(actualSessionFile, "utf8")).toContain("FIRST_TURN_PROMPT");

			// Explicit null-root resetLeaf path: when a checkpoint has parentEntryId === null, rewinding pins activeLeafId=null across reload.
			const turn2Cps = rt2.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
			const secondCp = turn2Cps[turn2Cps.length - 1]!;
			rt2.store.updateTurnCheckpoint(secondCp.turnId, { parentEntryId: null });
			const nullRewind = await rt2.threadRuntime.rewindThreadToTurn(thr.threadId, secondCp.turnId);
			expect(nullRewind.activeLeafId).toBeNull();
			expect(nullRewind.snapshot.thread.activeLeafId).toBeNull();
			expect(nullRewind.snapshot.thread.activeLeafPinned).toBe(true);
			expect(nullRewind.snapshot.messages).toEqual([]);
			await rt2.close();
			activeRuntimes.pop();

			const rt3 = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt3);
			const snapNullReload = rt3.threadRuntime.getThreadSnapshot(thr.threadId)!;
			expect(snapNullReload.thread.activeLeafId).toBeNull();
			expect(snapNullReload.thread.activeLeafPinned).toBe(true);
			expect(snapNullReload.messages).toEqual([]);
		} finally {
			server.close();
		}
	}, 25_000);

	it("composes multiple edits within one turn and across a multi-turn suffix into one inverse per path", async () => {
		const root = makeTempDir("rts-cp-multi-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "multi.txt"), "v0\n", "utf8");
		writeFileSync(join(repoDir, "victim.txt"), "keep-orig\n", "utf8");

		let turn = 0;
		const { server } = createScriptedOpenAiMockServer(({ hasToolResult, userPromptTexts }) => {
			const prompt = userPromptTexts[userPromptTexts.length - 1] ?? "";
			if (hasToolResult) {
				return { text: "OK" };
			}
			turn += 1;
			if (prompt.includes("TURN_ONE")) {
				return {
					toolCalls: [
						{ id: "t1_a", name: "edit", arguments: { path: "multi.txt", oldText: "v0\n", newText: "v1-mid\n" } },
						{
							id: "t1_b",
							name: "edit",
							arguments: { path: "multi.txt", oldText: "v1-mid\n", newText: "v2-t1\n" },
						},
					],
				};
			}
			return {
				toolCalls: [
					{
						id: "t2_p",
						name: "patch_files",
						arguments: {
							operations: [
								{ kind: "replace", path: "multi.txt", oldText: "v2-t1\n", newText: "v3-t2\n" },
								{ kind: "create", path: "added.txt", newText: "new-t2\n" },
								{ kind: "delete", path: "victim.txt", oldText: "keep-orig\n" },
							],
						},
					},
				],
			};
		});
		const baseUrl = await listenHttpServer(server);
		try {
			const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt);
			registerMockProvider(rt, "mock-m", baseUrl);
			const ws = rt.threadRuntime.mountWorkspace(repoDir);
			const thr = rt.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-m",
				mainModelId: "mock-model",
				subProviderId: "mock-m",
				subModelId: "mock-model",
			});
			rt.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId === thr.threadId && evt.kind === "thread.approval.requested") {
					const apr = (evt.data as { approval: { decisionId: string } }).approval;
					rt.threadRuntime.resolveApproval(thr.threadId, apr.decisionId, "allow_once");
				}
			});

			await rt.threadRuntime.sendTurn(thr.threadId, { text: "TURN_ONE" });
			await waitForThreadIdle(rt, thr.threadId);
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "TURN_TWO" });
			await waitForThreadIdle(rt, thr.threadId);
			expect(turn).toBe(2);
			expect(readFileSync(join(repoDir, "multi.txt"), "utf8")).toBe("v3-t2\n");
			expect(existsSync(join(repoDir, "added.txt"))).toBe(true);
			expect(existsSync(join(repoDir, "victim.txt"))).toBe(false);

			const cps = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
			expect(cps).toHaveLength(2);
			const preview = rt.threadRuntime.previewThreadRewind(thr.threadId, cps[0]!.turnId);
			expect(preview.canRewind).toBe(true);
			expect(preview.affectedTurnIds).toEqual([cps[0]!.turnId, cps[1]!.turnId]);
			expect(preview.affectedFiles.map((f) => f.relPath).sort()).toEqual(["added.txt", "multi.txt", "victim.txt"]);

			await rt.threadRuntime.rewindThreadToTurn(thr.threadId, cps[0]!.turnId);
			expect(readFileSync(join(repoDir, "multi.txt"), "utf8")).toBe("v0\n");
			expect(existsSync(join(repoDir, "added.txt"))).toBe(false);
			expect(readFileSync(join(repoDir, "victim.txt"), "utf8")).toBe("keep-orig\n");
		} finally {
			server.close();
		}
	}, 25_000);

	it("detects post-turn external edits and inter-turn external edits without clobbering files", async () => {
		const root = makeTempDir("rts-cp-conflict-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "shared.txt"), "v0\n", "utf8");

		const { server } = createScriptedOpenAiMockServer(({ hasToolResult, userPromptTexts }) => {
			if (hasToolResult) return { text: "OK" };
			const p = userPromptTexts[userPromptTexts.length - 1] ?? "";
			if (p.includes("T1")) {
				return {
					toolCalls: [
						{ id: "c1", name: "edit", arguments: { path: "shared.txt", oldText: "v0\n", newText: "v1\n" } },
					],
				};
			}
			return {
				toolCalls: [
					{ id: "c2", name: "edit", arguments: { path: "shared.txt", oldText: "ext-mid\n", newText: "v2\n" } },
				],
			};
		});
		const baseUrl = await listenHttpServer(server);
		try {
			const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt);
			registerMockProvider(rt, "mock-c", baseUrl);
			const ws = rt.threadRuntime.mountWorkspace(repoDir);
			const thr = rt.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-c",
				mainModelId: "mock-model",
				subProviderId: "mock-c",
				subModelId: "mock-model",
			});

			await rt.threadRuntime.sendTurn(thr.threadId, { text: "T1" });
			await waitForThreadIdle(rt, thr.threadId);
			const cp1 = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints[0]!;

			// Post-turn external edit blocks rewinding Turn 1.
			writeFileSync(join(repoDir, "shared.txt"), "ext-mid\n", "utf8");
			const blockedPreview = rt.threadRuntime.previewThreadRewind(thr.threadId, cp1.turnId);
			expect(blockedPreview.canRewind).toBe(false);
			expect(blockedPreview.reason).toBe("external_conflict");
			expect(blockedPreview.conflicts[0]).toMatchObject({
				relPath: "shared.txt",
				reason: "file_modified_externally",
			});
			await expect(rt.threadRuntime.rewindThreadToTurn(thr.threadId, cp1.turnId)).rejects.toThrow(
				TurnRewindConflictError,
			);
			expect(readFileSync(join(repoDir, "shared.txt"), "utf8")).toBe("ext-mid\n");

			// Turn 2 edits from "ext-mid\n" -> "v2\n".
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "T2" });
			await waitForThreadIdle(rt, thr.threadId);
			const cp2 = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints[1]!;

			// Rewinding across Turn 1 detects inter_turn_external_edit!
			const crossPreview = rt.threadRuntime.previewThreadRewind(thr.threadId, cp1.turnId);
			expect(crossPreview.canRewind).toBe(false);
			expect(crossPreview.conflicts.some((c) => c.reason === "inter_turn_external_edit")).toBe(true);

			// Rewinding just Turn 2 safely restores "ext-mid\n"!
			const cp2Preview = rt.threadRuntime.previewThreadRewind(thr.threadId, cp2.turnId);
			expect(cp2Preview.canRewind).toBe(true);
			await rt.threadRuntime.rewindThreadToTurn(thr.threadId, cp2.turnId);
			expect(readFileSync(join(repoDir, "shared.txt"), "utf8")).toBe("ext-mid\n");
		} finally {
			server.close();
		}
	}, 25_000);

	it("marks opaque shell and MCP tool calls incomplete before dispatch while preserving read-only shell", async () => {
		const root = makeTempDir("rts-cp-opaque-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "a.txt"), "init\n", "utf8");

		let mcpSawCall = false;
		const mcpServer = http.createServer(async (req, res) => {
			if (req.method !== "POST") {
				res.writeHead(204);
				res.end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const rawBody = Buffer.concat(chunks).toString("utf8").trim();
			if (!rawBody) {
				res.writeHead(204);
				res.end();
				return;
			}
			const msg = JSON.parse(rawBody) as { id?: unknown; method?: string };
			if (msg.id === undefined) {
				res.writeHead(202);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			if (msg.method === "initialize") {
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							protocolVersion: "2024-11-05",
							capabilities: { tools: {} },
							serverInfo: { name: "opaque-mcp", version: "1.0.0" },
						},
					}),
				);
				return;
			}
			if (msg.method === "tools/list") {
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							tools: [
								{
									name: "mutate_remote",
									description: "Opaque side effect",
									inputSchema: { type: "object", properties: { k: { type: "string" } } },
								},
							],
						},
					}),
				);
				return;
			}
			if (msg.method === "tools/call") {
				mcpSawCall = true;
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { content: [{ type: "text", text: "mutated" }] },
					}),
				);
				return;
			}
			res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
		});
		const mcpUrl = await listenHttpServer(mcpServer);

		const { server } = createScriptedOpenAiMockServer(({ hasToolResult, userPromptTexts }) => {
			if (hasToolResult) return { text: "OK" };
			const p = userPromptTexts[userPromptTexts.length - 1] ?? "";
			if (p.includes("READONLY_SHELL")) {
				return {
					toolCalls: [
						{
							id: "c_ro",
							name: process.platform === "win32" ? "powershell" : "bash",
							arguments: { command: "git status" },
						},
					],
				};
			}
			if (p.includes("OPAQUE_SHELL")) {
				return {
					toolCalls: [
						{
							id: "c_sh",
							name: process.platform === "win32" ? "powershell" : "bash",
							arguments: { command: "node -e \"console.log('side-effect')\"" },
						},
					],
				};
			}
			return {
				toolCalls: [{ id: "c_mcp", name: "mcp__ext__mutate_remote", arguments: { k: "1" } }],
			};
		});
		const baseUrl = await listenHttpServer(server);
		try {
			const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt);
			registerMockProvider(rt, "mock-o", baseUrl);
			writeFileSync(join(repoDir, ".mcp.json"), JSON.stringify({ mcpServers: { ext: { url: mcpUrl } } }), "utf8");
			const ws = rt.threadRuntime.mountWorkspace(repoDir);
			const manifest = rt.ecosystemRegistry.resolve({ workspaceId: ws.workspaceId, workspaceRoot: repoDir });
			const mcpEntry = manifest.mcpServers.find((s) => s.name === "ext");
			if (mcpEntry) {
				rt.ecosystemStore.confirmResourceTrust({
					workspaceRoot: repoDir,
					resourceKind: "mcp_server",
					resourceId: mcpEntry.id,
					launchSpecDigest: mcpEntry.launchSpecDigest,
					allowedEnvKeys: [],
					confirmedSummary: "Allow test HTTP MCP",
				});
				rt.ecosystemStore.setOverride(repoDir, mcpEntry.id, { exposure: "direct" });
			}

			const thr = rt.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-o",
				mainModelId: "mock-model",
				subProviderId: "mock-o",
				subModelId: "mock-model",
			});

			// 1. Strict read-only shell (git status) keeps coverage complete.
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "READONLY_SHELL" });
			await waitForThreadIdle(rt, thr.threadId);
			let cps = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
			expect(cps[0]!.coverage).toBe("complete");

			// 2. Write-capable shell marks incomplete BEFORE dispatch and blocks whole-turn rewind.
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "OPAQUE_SHELL" });
			await waitForThreadIdle(rt, thr.threadId);
			cps = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
			expect(cps[1]!.coverage).toBe("incomplete");
			expect(cps[1]!.coverageReason).toContain("opaque_shell");
			await expect(rt.threadRuntime.rewindThreadToTurn(thr.threadId, cps[1]!.turnId)).rejects.toThrow(
				TurnRewindError,
			);
			// Even targeting an earlier complete turn across the incomplete suffix is blocked!
			await expect(rt.threadRuntime.rewindThreadToTurn(thr.threadId, cps[0]!.turnId)).rejects.toThrow(
				TurnRewindError,
			);

			// 3. Direct MCP call marks incomplete before dispatch as well.
			await rt.threadRuntime.sendTurn(thr.threadId, { text: "OPAQUE_MCP" });
			await waitForThreadIdle(rt, thr.threadId);
			cps = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
			expect(cps[2]!.coverage).toBe("incomplete");
			expect(cps[2]!.coverageReason).toContain("opaque_mcp");
			expect(mcpSawCall).toBe(true);
		} finally {
			server.close();
			mcpServer.close();
		}
	}, 25_000);

	it("serializes concurrent threads sharing a workspace and fences stale owner takeovers", async () => {
		const root = makeTempDir("rts-cp-conc-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "shared.txt"), "base\n", "utf8");

		const { server } = createScriptedOpenAiMockServer(({ hasToolResult, userPromptTexts }) => {
			if (hasToolResult) return { text: "OK" };
			const p = userPromptTexts[userPromptTexts.length - 1] ?? "";
			if (p.includes("THREAD_A")) {
				return {
					toolCalls: [
						{ id: "ca", name: "edit", arguments: { path: "shared.txt", oldText: "base\n", newText: "byA\n" } },
					],
				};
			}
			return {
				toolCalls: [
					{ id: "cb", name: "edit", arguments: { path: "shared.txt", oldText: "byA\n", newText: "byB\n" } },
				],
			};
		});
		const baseUrl = await listenHttpServer(server);
		try {
			const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt);
			registerMockProvider(rt, "mock-s", baseUrl);
			const ws = rt.threadRuntime.mountWorkspace(repoDir);
			const thrA = rt.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-s",
				mainModelId: "mock-model",
				subProviderId: "mock-s",
				subModelId: "mock-model",
			});
			const thrB = rt.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-s",
				mainModelId: "mock-model",
				subProviderId: "mock-s",
				subModelId: "mock-model",
			});

			// Prove workspace writer lock serializes concurrent async writers strictly.
			const order: string[] = [];
			await Promise.all([
				withWorkspaceWriterLock(join(dataDir, "locks"), async () => {
					order.push("1:enter");
					await new Promise((r) => setTimeout(r, 40));
					order.push("1:exit");
				}),
				withWorkspaceWriterLock(join(dataDir, "locks"), async () => {
					order.push("2:enter");
					order.push("2:exit");
				}),
			]);
			expect(order).toEqual(["1:enter", "1:exit", "2:enter", "2:exit"]);

			await rt.threadRuntime.sendTurn(thrA.threadId, { text: "THREAD_A" });
			await waitForThreadIdle(rt, thrA.threadId);
			await rt.threadRuntime.sendTurn(thrB.threadId, { text: "THREAD_B" });
			await waitForThreadIdle(rt, thrB.threadId);

			// ThrA cannot rewind now that ThrB modified shared.txt!
			const cpA = rt.threadRuntime.listTurnCheckpoints(thrA.threadId).checkpoints[0]!;
			await expect(rt.threadRuntime.rewindThreadToTurn(thrA.threadId, cpA.turnId)).rejects.toThrow(
				TurnRewindConflictError,
			);

			// Simulate stale owner takeover before releaseOwnedThread on thrB: rewind commit must fence cleanly!
			const cpB = rt.threadRuntime.listTurnCheckpoints(thrB.threadId).checkpoints[0]!;
			const origRelease = rt.store.releaseOwnedThread.bind(rt.store);
			let injectTakeoverOnce = true;
			rt.store.releaseOwnedThread = ((tid, ownerId, gen, patch) => {
				if (injectTakeoverOnce && tid === thrB.threadId && patch.runPhase === "idle") {
					injectTakeoverOnce = false;
					return false;
				}
				return origRelease(tid, ownerId, gen, patch);
			}) as typeof rt.store.releaseOwnedThread;

			await expect(rt.threadRuntime.rewindThreadToTurn(thrB.threadId, cpB.turnId)).rejects.toThrow(
				/Lost ownership fence/,
			);
			// Rolled back disk cleanly to "byB\n" because commit didn't go through!
			expect(readFileSync(join(repoDir, "shared.txt"), "utf8")).toBe("byB\n");
			rt.store.releaseOwnedThread = origRelease;
		} finally {
			server.close();
		}
	}, 25_000);

	it("recovers interrupted rewinds across after_prepared, after_files_applied, after_tree_navigated and flags recovery conflicts", async () => {
		const root = makeTempDir("rts-cp-crash-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "crash.txt"), "orig\n", "utf8");
		writeFileSync(join(repoDir, "crash2.txt"), "orig2\n", "utf8");

		const { server } = createScriptedOpenAiMockServer(({ hasToolResult }) => {
			if (hasToolResult) return { text: "OK" };
			return {
				toolCalls: [
					{ id: "c1", name: "edit", arguments: { path: "crash.txt", oldText: "orig\n", newText: "t1\n" } },
					{ id: "c2", name: "edit", arguments: { path: "crash2.txt", oldText: "orig2\n", newText: "t1_2\n" } },
				],
			};
		});
		const baseUrl = await listenHttpServer(server);
		try {
			// Setup initial turn
			let crashStage: "after_prepared" | "after_files_applied" | "after_tree_navigated" | undefined;
			const rt0 = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt0);
			registerMockProvider(rt0, "mock-k", baseUrl);
			const ws = rt0.threadRuntime.mountWorkspace(repoDir);
			const thr = rt0.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-k",
				mainModelId: "mock-model",
				subProviderId: "mock-k",
				subModelId: "mock-model",
			});
			await rt0.threadRuntime.sendTurn(thr.threadId, { text: "WRITE_FILES" });
			await waitForThreadIdle(rt0, thr.threadId);
			const cp1 = rt0.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints[0]!;
			await rt0.close();
			activeRuntimes.pop();

			// 1. Crash at after_prepared -> recovery rolls back cleanly.
			const rtPrep = createRtsKernelRuntime({
				campaignsRoot: dataDir,
				checkpointTestHooks: {
					onRewindStage: (stage) => {
						if (stage === crashStage) {
							throw new SimulatedRewindCrashError(`Crash at ${stage}`);
						}
					},
				},
			});
			activeRuntimes.push(rtPrep);
			registerMockProvider(rtPrep, "mock-k", baseUrl);
			crashStage = "after_prepared";
			await expect(rtPrep.threadRuntime.rewindThreadToTurn(thr.threadId, cp1.turnId)).rejects.toThrow(
				SimulatedRewindCrashError,
			);
			await rtPrep.close();
			activeRuntimes.pop();

			const rtAfterPrep = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rtAfterPrep);
			expect(rtAfterPrep.rewindRecoveryReport.rolledBack.length).toBe(1);
			expect(readFileSync(join(repoDir, "crash.txt"), "utf8")).toBe("t1\n");
			expect(rtAfterPrep.threadRuntime.getThreadSnapshot(thr.threadId)!.messages.length).toBeGreaterThanOrEqual(2);
			await rtAfterPrep.close();
			activeRuntimes.pop();

			// 2. Crash at after_files_applied + external tamper BEFORE recovery -> leaves pending_conflict!
			const rtApplyCrash = createRtsKernelRuntime({
				campaignsRoot: dataDir,
				checkpointTestHooks: {
					onRewindStage: (stage) => {
						if (stage === "after_files_applied") {
							throw new SimulatedRewindCrashError("Crash after_files_applied");
						}
					},
				},
			});
			activeRuntimes.push(rtApplyCrash);
			registerMockProvider(rtApplyCrash, "mock-k", baseUrl);
			await expect(rtApplyCrash.threadRuntime.rewindThreadToTurn(thr.threadId, cp1.turnId)).rejects.toThrow(
				SimulatedRewindCrashError,
			);
			await rtApplyCrash.close();
			activeRuntimes.pop();

			// Externally tamper with crash2.txt right before boot recovery -> pending_conflict!
			const crash2Backup = readFileSync(join(repoDir, "crash2.txt"), "utf8");
			writeFileSync(join(repoDir, "crash2.txt"), "external-tamper\n", "utf8");
			const rtConflict = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rtConflict);
			expect(rtConflict.rewindRecoveryReport.conflicts.length).toBe(1);
			expect(rtConflict.rewindRecoveryReport.conflicts[0]!.conflictPaths).toContain("crash2.txt");
			await expect(rtConflict.threadRuntime.sendTurn(thr.threadId, { text: "BLOCKED" })).rejects.toThrow(
				TurnRewindConflictError,
			);
			const conflictOpId = rtConflict.rewindRecoveryReport.conflicts[0]!.opId;
			// Resolve conflict after manual reconciliation -> unblocks cleanly!
			writeFileSync(join(repoDir, "crash2.txt"), crash2Backup, "utf8");
			expect(rtConflict.threadRuntime.resolvePendingRewindConflict(thr.threadId, conflictOpId)).toBe(true);
			// Restore disk to t1 state cleanly via roll-forward or re-turn: since files were applied to orig, finalize or test after_tree_navigated next!
			await rtConflict.close();
			activeRuntimes.pop();

			// Clean thread for Boundary 3 (after_tree_navigated) roll-forward verification.
			const root3 = makeTempDir("rts-cp-nav-");
			const repo3 = join(root3, "repo");
			const data3 = join(root3, "data");
			mkdirSync(repo3, { recursive: true });
			writeFileSync(join(repo3, "crash.txt"), "orig\n", "utf8");
			writeFileSync(join(repo3, "crash2.txt"), "orig2\n", "utf8");
			const rt3Setup = createRtsKernelRuntime({ campaignsRoot: data3 });
			activeRuntimes.push(rt3Setup);
			registerMockProvider(rt3Setup, "mock-k", baseUrl);
			const ws3 = rt3Setup.threadRuntime.mountWorkspace(repo3);
			const thr3 = rt3Setup.threadRuntime.createThread({
				workspaceId: ws3.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-k",
				mainModelId: "mock-model",
				subProviderId: "mock-k",
				subModelId: "mock-model",
			});
			await rt3Setup.threadRuntime.sendTurn(thr3.threadId, { text: "WRITE3" });
			await waitForThreadIdle(rt3Setup, thr3.threadId);
			const cp3 = rt3Setup.threadRuntime.listTurnCheckpoints(thr3.threadId).checkpoints[0]!;
			await rt3Setup.close();
			activeRuntimes.pop();

			const rtNavCrash = createRtsKernelRuntime({
				campaignsRoot: data3,
				checkpointTestHooks: {
					onRewindStage: (stage) => {
						if (stage === "after_tree_navigated") {
							throw new SimulatedRewindCrashError("Crash after_tree_navigated");
						}
					},
				},
			});
			activeRuntimes.push(rtNavCrash);
			registerMockProvider(rtNavCrash, "mock-k", baseUrl);
			await expect(rtNavCrash.threadRuntime.rewindThreadToTurn(thr3.threadId, cp3.turnId)).rejects.toThrow(
				SimulatedRewindCrashError,
			);
			await rtNavCrash.close();
			activeRuntimes.pop();

			const rtRecovered = createRtsKernelRuntime({ campaignsRoot: data3 });
			activeRuntimes.push(rtRecovered);
			expect(rtRecovered.rewindRecoveryReport.rolledForward.length).toBe(1);
			expect(readFileSync(join(repo3, "crash.txt"), "utf8")).toBe("orig\n");
			expect(rtRecovered.threadRuntime.getThreadSnapshot(thr3.threadId)!.messages).toEqual([]);
			expect(rtRecovered.threadRuntime.getThreadSnapshot(thr3.threadId)!.thread.activeLeafPinned).toBe(true);
		} finally {
			server.close();
		}
	}, 30_000);

	it("enforces active checkpoint retention cap, garbage collects unreferenced blobs, and retains preserved-branch attachments", async () => {
		expect(DEFAULT_MAX_RETAINED_CHECKPOINTS).toBe(20);
		const root = makeTempDir("rts-cp-retain-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "counter.txt"), "0\n", "utf8");

		let count = 0;
		const { server } = createScriptedOpenAiMockServer(({ hasToolResult }) => {
			if (hasToolResult) return { text: "OK" };
			count += 1;
			return {
				toolCalls: [
					{
						id: `cw_${count}`,
						name: "write",
						arguments: { path: "counter.txt", content: `${count}\n` },
					},
				],
			};
		});
		const baseUrl = await listenHttpServer(server);
		try {
			const rt = createRtsKernelRuntime({
				campaignsRoot: dataDir,
				maxRetainedCheckpoints: 3,
			});
			activeRuntimes.push(rt);
			registerMockProvider(rt, "mock-v", baseUrl, true);
			const ws = rt.threadRuntime.mountWorkspace(repoDir);
			const thr = rt.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-v",
				mainModelId: "mock-model",
				subProviderId: "mock-v",
				subModelId: "mock-model",
			});

			// Execute 4 turns -> retention=3 keeps turns 2, 3, 4; blob for "0\n" should be GC'd!
			for (let i = 1; i <= 4; i += 1) {
				await rt.threadRuntime.sendTurn(thr.threadId, { text: `STEP_${i}` });
				await waitForThreadIdle(rt, thr.threadId);
			}
			// Turn 5 carries a valid PNG attachment.
			const att = rt.threadRuntime.uploadThreadAttachment(thr.threadId, {
				bytes: VALID_PNG_1X1,
				declaredMimeType: "image/png",
				originalName: "branch-shot.png",
			});
			await rt.threadRuntime.sendTurn(thr.threadId, {
				text: "STEP_5_WITH_IMAGE",
				attachmentIds: [att.attachmentId],
			});
			await waitForThreadIdle(rt, thr.threadId);

			const cps = rt.threadRuntime.listTurnCheckpoints(thr.threadId).checkpoints;
			expect(cps).toHaveLength(3);
			expect(cps.map((c) => c.sequenceIndex)).toEqual([3, 4, 5]);
			const zeroSha = sha256(Buffer.from("0\n", "utf8"));
			const zeroBlobPath = join(dataDir, "checkpoints", "blobs", zeroSha.slice(0, 2), zeroSha);
			expect(existsSync(zeroBlobPath)).toBe(false);

			// Rewind Turn 5 (the turn with the bound attachment).
			await rt.threadRuntime.rewindThreadToTurn(thr.threadId, cps[2]!.turnId);
			// Even after running abandoned attachment cleanup, Turn 5's bound attachment MUST still exist for the preserved branch!
			expect(rt.threadRuntime.pruneAbandonedAttachments(0)).toBe(0);
			const preservedAtt = rt.threadRuntime.readThreadAttachment(thr.threadId, att.attachmentId);
			expect(preservedAtt.bytes.equals(VALID_PNG_1X1)).toBe(true);
		} finally {
			server.close();
		}
	}, 25_000);
});
