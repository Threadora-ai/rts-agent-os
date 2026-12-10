import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	createRtsKernelRuntime,
	probeOwnerLockForTakeover,
	type RtsKernelRuntime,
	RuntimeKeyStore,
	RuntimeOwnerLock,
	SqliteStore,
	startControlPlaneServer,
	ThreadBusyError,
	type ThreadEventEnvelope,
	ThreadRuntime,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

interface RecordedRequest {
	model?: string;
	reasoning_effort?: string;
	stream?: boolean;
	messages: Array<{ role?: string; content?: unknown }>;
	rawBody: string;
	isCompaction: boolean;
}

interface Deferred {
	promise: Promise<void>;
	resolve: () => void;
}

function createDeferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : "",
			)
			.join("\n");
	}
	return "";
}

function createLifecycleMockServer(options?: {
	responseChunkSize?: number;
	onRequest?: (req: RecordedRequest) => {
		failStatus?: number;
		gate?: Promise<void>;
		assistantText?: string;
		toolCall?: { id: string; name: string; argumentsObj: Record<string, unknown> };
	};
}) {
	const recorded: RecordedRequest[] = [];
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		const parsed = JSON.parse(rawBody) as {
			model?: string;
			reasoning_effort?: string;
			stream?: boolean;
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		const messages = parsed.messages ?? [];
		const joinedTexts = messages.map((m) => messageText(m.content)).join("\n");
		const isCompaction =
			joinedTexts.includes("<conversation>") &&
			(joinedTexts.toLowerCase().includes("summar") ||
				joinedTexts.includes("The messages above are a conversation"));

		const entry: RecordedRequest = {
			model: parsed.model,
			reasoning_effort: parsed.reasoning_effort,
			stream: parsed.stream,
			messages,
			rawBody,
			isCompaction,
		};
		recorded.push(entry);

		const plan = options?.onRequest?.(entry);
		if (plan?.gate) {
			await plan.gate;
		}
		if (res.writableEnded || res.destroyed) return;

		if (plan?.failStatus && plan.failStatus >= 400) {
			res.writeHead(plan.failStatus, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `Injected HTTP ${plan.failStatus}` } }));
			return;
		}

		const replyText =
			plan?.assistantText ??
			(isCompaction
				? "## Goal\nCOMPACT_SUMMARY_TOKEN: Verified context summary preserved.\n## Constraints\n- Preserve API behavior"
				: "ACK_TURN_OK");

		if (parsed.stream === false) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "chatcmpl-nonstream",
					object: "chat.completion",
					created: 1700000000,
					model: parsed.model ?? "mock-model",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: replyText },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
				}),
			);
			return;
		}

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const sendEvent = (obj: unknown) => {
			if (!res.writableEnded && !res.destroyed) {
				res.write(`data: ${JSON.stringify(obj)}\n\n`);
			}
		};

		if (plan?.toolCall) {
			sendEvent({
				id: "chatcmpl-tool",
				object: "chat.completion.chunk",
				created: 1700000000,
				model: parsed.model ?? "mock-model",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: plan.toolCall.id,
									type: "function",
									function: {
										name: plan.toolCall.name,
										arguments: JSON.stringify(plan.toolCall.argumentsObj),
									},
								},
							],
						},
						finish_reason: null,
					},
				],
			});
			sendEvent({
				id: "chatcmpl-tool",
				object: "chat.completion.chunk",
				created: 1700000000,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
			});
		} else {
			const chunkSize = options?.responseChunkSize ?? 4096;
			let first = true;
			for (let offset = 0; offset < replyText.length; offset += chunkSize) {
				const slice = replyText.slice(offset, offset + chunkSize);
				sendEvent({
					id: "chatcmpl-text",
					object: "chat.completion.chunk",
					created: 1700000001,
					model: parsed.model ?? "mock-model",
					choices: [
						{
							index: 0,
							delta: first ? { role: "assistant", content: slice } : { content: slice },
							finish_reason: null,
						},
					],
				});
				first = false;
			}
			sendEvent({
				id: "chatcmpl-text",
				object: "chat.completion.chunk",
				created: 1700000001,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 200, completion_tokens: 60, total_tokens: 260 },
			});
		}
		if (!res.writableEnded && !res.destroyed) {
			res.write("data: [DONE]\n\n");
			res.end();
		}
	});
	return { server, recorded };
}

async function waitForThreadStatus(
	runtime: RtsKernelRuntime,
	threadId: string,
	targets: Array<"idle" | "interrupted" | "error" | "waiting_approval">,
	timeoutMs = 15_000,
) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const t = runtime.store.getThread(threadId);
		if (t && targets.includes(t.status as (typeof targets)[number])) {
			return t;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for thread ${threadId} status ${targets.join("|")}`);
}

describe("T1-B-05: Reasoning Effort, Context Compaction & Smart Session Lifecycle", () => {
	it("preserves live AgentSession across no-op/sub/thinking config changes and re-injects workspace_context only after rebuild", async () => {
		const root = makeTempDir("rts-life-rebuild-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "README.md"), "# Test Repo\n", "utf8");

		const { server, recorded } = createLifecycleMockServer();
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		try {
			const registerProviders = (rt: RtsKernelRuntime) => {
				rt.keyStore.registerCustomProvider({
					providerId: "mock-reason",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					modelId: "reason-v1",
					reasoning: true,
					contextWindow: 128_000,
				});
				rt.keyStore.setApiKey("mock-reason", "sk-mock-reason");
				rt.keyStore.registerCustomProvider({
					providerId: "mock-alt",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					modelId: "alt-v2",
					reasoning: false,
					contextWindow: 64_000,
				});
				rt.keyStore.setApiKey("mock-alt", "sk-mock-alt");
			};
			registerProviders(runtime);

			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thread = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-reason",
				mainModelId: "reason-v1",
			});

			// Turn 1 builds session #1 and includes <workspace_context>.
			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "turn one check" });
			await waitForThreadStatus(runtime, thread.threadId, ["idle"]);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(1);
			expect(messageText(recorded[0].messages.at(-1)?.content)).toContain("<workspace_context>");

			// Turn 2 reuses session #1 and omits <workspace_context>.
			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "turn two check" });
			await waitForThreadStatus(runtime, thread.threadId, ["idle"]);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(1);
			expect(messageText(recorded[1].messages.at(-1)?.content)).not.toContain("<workspace_context>");

			// No-op update does not increment version or dispose session.
			const beforeNoop = runtime.store.getThread(thread.threadId)!;
			const afterNoop = runtime.threadRuntime.updateThreadConfig(thread.threadId, {
				permissionLevel: "read-only",
				thinkingLevel: "medium",
			});
			expect(afterNoop.version).toBe(beforeNoop.version);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(1);

			// Non-signature changes (title, sub*, thinkingLevel, subThinkingLevel) reuse session #1.
			const updatedMeta = runtime.threadRuntime.updateThreadConfig(thread.threadId, {
				title: "Renamed Thread",
				subProviderId: "mock-alt",
				subModelId: "alt-v2",
				thinkingLevel: "high",
				subThinkingLevel: "low",
			});
			expect(updatedMeta.version).toBe(beforeNoop.version + 1);
			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "turn three check" });
			await waitForThreadStatus(runtime, thread.threadId, ["idle"]);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(1);
			expect(messageText(recorded[2].messages.at(-1)?.content)).not.toContain("<workspace_context>");

			// Signature changes rebuild session once per change and re-inject <workspace_context> on first post-rebuild turn.
			runtime.threadRuntime.updateThreadConfig(thread.threadId, { strategy: "only" });
			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "turn four post-strategy" });
			await waitForThreadStatus(runtime, thread.threadId, ["idle"]);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(2);
			expect(messageText(recorded[3].messages.at(-1)?.content)).toContain("<workspace_context>");

			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "turn five follow-up" });
			await waitForThreadStatus(runtime, thread.threadId, ["idle"]);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(2);
			expect(messageText(recorded[4].messages.at(-1)?.content)).not.toContain("<workspace_context>");

			runtime.threadRuntime.updateThreadConfig(thread.threadId, { permissionLevel: "read-write" });
			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "turn six post-perm" });
			await waitForThreadStatus(runtime, thread.threadId, ["idle"]);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(3);
			expect(messageText(recorded[5].messages.at(-1)?.content)).toContain("<workspace_context>");

			runtime.threadRuntime.updateThreadConfig(thread.threadId, {
				mainProviderId: "mock-alt",
				mainModelId: "alt-v2",
			});
			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "turn seven post-model" });
			await waitForThreadStatus(runtime, thread.threadId, ["idle"]);
			expect(runtime.threadRuntime.getSessionConstructionCount(thread.threadId)).toBe(4);
			expect(messageText(recorded[6].messages.at(-1)?.content)).toContain("<workspace_context>");
		} finally {
			await runtime.close();
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("clamps unsupported reasoning levels and restores baseline thinkingLevel after completion, abort, failure, and restart", async () => {
		const root = makeTempDir("rts-life-think-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "a.txt"), "hello", "utf8");

		let activeGate: Deferred | undefined;
		let failNextStatus = 0;

		const { server, recorded } = createLifecycleMockServer({
			onRequest: () => {
				if (failNextStatus > 0) {
					const s = failNextStatus;
					failNextStatus = 0;
					return { failStatus: s };
				}
				if (activeGate) {
					const g = activeGate.promise;
					activeGate = undefined;
					return { gate: g };
				}
				return {};
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const dataDir = join(root, "data");
		const runtime1 = createRtsKernelRuntime({ campaignsRoot: dataDir });
		let reasonThreadId = "";
		let reasonSessionFile = "";
		try {
			const setupProviders = (rt: RtsKernelRuntime) => {
				rt.keyStore.registerCustomProvider({
					providerId: "mock-nonreason",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					modelId: "nonreason-v1",
					reasoning: false,
					contextWindow: 128_000,
				});
				rt.keyStore.setApiKey("mock-nonreason", "sk-nonreason");
				rt.keyStore.registerCustomProvider({
					providerId: "mock-reason",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					modelId: "reason-v1",
					reasoning: true,
					contextWindow: 128_000,
				});
				rt.keyStore.setApiKey("mock-reason", "sk-reason");
			};
			setupProviders(runtime1);

			const ws = runtime1.threadRuntime.mountWorkspace(repoDir);

			// Non-reasoning model clamps "high" down to "off" and exposes only ["off"].
			const thrNon = runtime1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-nonreason",
				mainModelId: "nonreason-v1",
				thinkingLevel: "high",
			});
			const snapNon = runtime1.threadRuntime.getThreadSnapshot(thrNon.threadId)!;
			expect(snapNon.availableThinkingLevels).toEqual(["off"]);
			expect(snapNon.effectiveThinkingLevel).toBe("off");
			await runtime1.threadRuntime.sendTurn(thrNon.threadId, { text: "hi nonreason", thinkingLevel: "high" });
			await waitForThreadStatus(runtime1, thrNon.threadId, ["idle"]);
			expect(runtime1.threadRuntime.getThreadSnapshot(thrNon.threadId)?.effectiveThinkingLevel).toBe("off");

			// Reasoning model supports full levels and restores persisted baseline ("medium") after override.
			const thrReason = runtime1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-reason",
				mainModelId: "reason-v1",
				thinkingLevel: "medium",
			});
			reasonThreadId = thrReason.threadId;
			reasonSessionFile = thrReason.sessionFile;

			const snapReason = runtime1.threadRuntime.getThreadSnapshot(reasonThreadId)!;
			expect(snapReason.availableThinkingLevels).toEqual(["off", "minimal", "low", "medium", "high"]);
			expect(snapReason.effectiveThinkingLevel).toBe("medium");

			// 1) Normal completion after per-turn override ("high").
			const gate1 = createDeferred();
			activeGate = gate1;
			const reqCountBefore = recorded.length;
			await runtime1.threadRuntime.sendTurn(reasonThreadId, { text: "override high turn", thinkingLevel: "high" });
			while (recorded.length === reqCountBefore) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(runtime1.threadRuntime.getThreadSnapshot(reasonThreadId)?.effectiveThinkingLevel).toBe("high");
			expect(recorded.at(-1)?.reasoning_effort).toBe("high");
			gate1.resolve();
			await waitForThreadStatus(runtime1, reasonThreadId, ["idle"]);
			expect(runtime1.threadRuntime.getThreadSnapshot(reasonThreadId)?.effectiveThinkingLevel).toBe("medium");
			expect(runtime1.store.getThread(reasonThreadId)?.thinkingLevel).toBe("medium");

			// 2) Aborted turn with per-turn override ("low").
			const gate2 = createDeferred();
			activeGate = gate2;
			const reqCountAbort = recorded.length;
			await runtime1.threadRuntime.sendTurn(reasonThreadId, { text: "abort override turn", thinkingLevel: "low" });
			while (recorded.length === reqCountAbort) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(recorded.at(-1)?.reasoning_effort).toBe("low");
			await runtime1.threadRuntime.abortThread(reasonThreadId);
			gate2.resolve();
			await waitForThreadStatus(runtime1, reasonThreadId, ["interrupted"]);
			expect(runtime1.threadRuntime.getThreadSnapshot(reasonThreadId)?.effectiveThinkingLevel).toBe("medium");

			// 3) Provider HTTP 500 failure during per-turn override ("high").
			failNextStatus = 500;
			await runtime1.threadRuntime.sendTurn(reasonThreadId, { text: "error override turn", thinkingLevel: "high" });
			await waitForThreadStatus(runtime1, reasonThreadId, ["error"]);
			expect(runtime1.threadRuntime.getThreadSnapshot(reasonThreadId)?.effectiveThinkingLevel).toBe("medium");
			reasonSessionFile = runtime1.store.getThread(reasonThreadId)!.sessionFile;
			expect(existsSync(reasonSessionFile)).toBe(true);
		} finally {
			await runtime1.close();
		}

		// 4) Simulate stale thinking_level_change: "high" in session.jsonl before restart; kernel must reconcile back to persisted "medium".
		appendFileSync(
			reasonSessionFile,
			`${JSON.stringify({
				type: "thinking_level_change",
				id: "stale-lvl-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				thinkingLevel: "high",
			})}\n`,
			"utf8",
		);

		const runtime2 = createRtsKernelRuntime({ campaignsRoot: dataDir });
		try {
			runtime2.keyStore.registerCustomProvider({
				providerId: "mock-reason",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "reason-v1",
				reasoning: true,
				contextWindow: 128_000,
			});
			runtime2.keyStore.setApiKey("mock-reason", "sk-reason");

			expect(runtime2.threadRuntime.getThreadSnapshot(reasonThreadId)?.effectiveThinkingLevel).toBe("medium");
			await runtime2.threadRuntime.sendTurn(reasonThreadId, { text: "post-restart turn" });
			await waitForThreadStatus(runtime2, reasonThreadId, ["idle"]);
			expect(recorded.at(-1)?.reasoning_effort).toBe("medium");
			expect(runtime2.threadRuntime.getThreadSnapshot(reasonThreadId)?.effectiveThinkingLevel).toBe("medium");
		} finally {
			await runtime2.close();
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("handles manual compaction, /compact command routing, HTTP 409 concurrency locks, and restart summary persistence", async () => {
		const root = makeTempDir("rts-life-compact-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");

		let compactGate: Deferred | undefined;
		let compactStarted: Deferred | undefined;

		const bigChunk = "PAYLOAD_SEGMENT_".repeat(2200); // ~35 KB per reply -> >120 KB across 4 turns
		const { server, recorded } = createLifecycleMockServer({
			onRequest: (req) => {
				if (req.isCompaction) {
					compactStarted?.resolve();
					return {
						...(compactGate ? { gate: compactGate.promise } : {}),
						assistantText:
							"## Goal\nCOMPACT_SUMMARY_TOKEN: Retain API routes & locks.\n## Progress\n- Compacted.",
					};
				}
				return {
					assistantText: `${bigChunk} :: REPLY_OK`,
				};
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const dataDir = join(root, "data");
		const runtime1 = createRtsKernelRuntime({ campaignsRoot: dataDir });
		const httpServer1 = await startControlPlaneServer(
			{
				store: runtime1.store,
				publisher: runtime1.publisher,
				barracks: runtime1.barracks,
				keyStore: runtime1.keyStore,
				coordinator: runtime1.coordinator,
				threadRuntime: runtime1.threadRuntime,
				decisionGate: runtime1.decisionGate,
				previewManager: runtime1.previewManager,
			},
			{ port: 0 },
		);

		let thr1Id = "";
		let compactedSummary = "";
		let compactedAt = "";
		try {
			const registerMock = (rt: RtsKernelRuntime) => {
				rt.keyStore.registerCustomProvider({
					providerId: "mock-compact",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					modelId: "compact-v1",
					reasoning: false,
					contextWindow: 128_000,
				});
				rt.keyStore.setApiKey("mock-compact", "sk-compact");
			};
			registerMock(runtime1);

			const contextEvents: ThreadEventEnvelope[] = [];
			runtime1.threadRuntime.subscribeEvents((evt) => {
				if (evt.kind === "thread.context.changed") {
					contextEvents.push(evt);
				}
			});

			const ws = runtime1.threadRuntime.mountWorkspace(repoDir);
			const thr1 = runtime1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-compact",
				mainModelId: "compact-v1",
			});
			thr1Id = thr1.threadId;

			// Build 4 turns (>120 KB total) so prepareCompaction finds a real cut point.
			for (let i = 1; i <= 4; i += 1) {
				await runtime1.threadRuntime.sendTurn(thr1Id, { text: `History message #${i}: ${"DETAIL_".repeat(120)}` });
				await waitForThreadStatus(runtime1, thr1Id, ["idle"]);
			}

			// Verify `/compactfoo` is NOT intercepted as compaction command.
			const nonCmdRes = await fetch(`${httpServer1.baseUrl}/v1/threads/${thr1Id}/turns`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: "/compactfoo check regular turn" }),
			});
			expect(nonCmdRes.status).toBe(202);
			await waitForThreadStatus(runtime1, thr1Id, ["idle"]);

			// Trigger manual compaction with delayed response to test 409 concurrency rejection.
			compactGate = createDeferred();
			compactStarted = createDeferred();

			const compactPromise = fetch(`${httpServer1.baseUrl}/v1/threads/${thr1Id}/compact`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ customInstructions: "Keep API notes" }),
			});

			await compactStarted.promise;

			// Concurrent turn, config update, and duplicate compact must fail with 409!
			const raceTurnRes = await fetch(`${httpServer1.baseUrl}/v1/threads/${thr1Id}/turns`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: "should be rejected 409" }),
			});
			expect(raceTurnRes.status).toBe(409);

			const raceCfgRes = await fetch(`${httpServer1.baseUrl}/v1/threads/${thr1Id}/config`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "Blocked Title" }),
			});
			expect(raceCfgRes.status).toBe(409);

			const raceCompactRes = await fetch(`${httpServer1.baseUrl}/v1/threads/${thr1Id}/compact`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			});
			expect(raceCompactRes.status).toBe(409);

			// Durable DB lock must also block cross-runtime claim attempts while compacting.
			const inflightThread = runtime1.store.getThread(thr1Id)!;
			expect(inflightThread.ownerId).toBe(runtime1.ownerId);
			expect(inflightThread.runPhase).toBe("compacting");
			expect(() =>
				runtime1.store.claimThreadOwnership(thr1Id, {
					ownerId: "external_runtime_2",
					ownerPid: 999999,
					status: "running",
					runPhase: "running",
				}),
			).toThrow();

			compactGate.resolve();
			const compactRes = await compactPromise;
			expect(compactRes.status).toBe(200);
			const compactJson = (await compactRes.json()) as {
				snapshot: {
					thread: { status: string; ownerId?: string };
					contextUsage?: { tokens: number | null; percent: number | null };
					lastCompaction?: { at: string; summary: string; count: number };
				};
			};
			expect(compactJson.snapshot.thread.status).toBe("idle");
			expect(compactJson.snapshot.thread.ownerId).toBeUndefined();

			expect(compactJson.snapshot.lastCompaction?.count).toBe(1);
			expect(compactJson.snapshot.lastCompaction?.summary).toContain("COMPACT_SUMMARY_TOKEN");
			// After compaction and before next assistant response, SDK tokens/percent are null (not coerced to 0).
			expect(compactJson.snapshot.contextUsage?.tokens).toBeNull();
			expect(compactJson.snapshot.contextUsage?.percent).toBeNull();
			compactedSummary = compactJson.snapshot.lastCompaction!.summary;
			compactedAt = compactJson.snapshot.lastCompaction!.at;

			const compactPrompt = recorded.find((r) => r.isCompaction);
			expect(compactPrompt?.rawBody).toContain("Keep API notes");
			expect(contextEvents.some((e) => e.threadId === thr1Id)).toBe(true);

			// Verify only 1 compaction entry written in session.jsonl.
			const actualSessionFile = runtime1.store.getThread(thr1Id)!.sessionFile;
			expect(existsSync(actualSessionFile)).toBe(true);
			const entries = readFileSync(actualSessionFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { type?: string });
			expect(entries.filter((e) => e.type === "compaction").length).toBe(1);

			// Repeating compaction immediately when nothing new to compact returns HTTP 422.
			const repeatCompactRes = await fetch(`${httpServer1.baseUrl}/v1/threads/${thr1Id}/compact`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			});
			expect(repeatCompactRes.status).toBe(422);

			// Verify exact `/compact <instructions>` turn routing on a second thread.
			const thr2 = runtime1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-compact",
				mainModelId: "compact-v1",
			});
			for (let i = 1; i <= 4; i += 1) {
				await runtime1.threadRuntime.sendTurn(thr2.threadId, {
					text: `Thread2 batch ${i}: ${"DATA_".repeat(120)}`,
				});
				await waitForThreadStatus(runtime1, thr2.threadId, ["idle"]);
			}
			const slashRes = await fetch(`${httpServer1.baseUrl}/v1/threads/${thr2.threadId}/turns`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: "/compact   preserve auth details" }),
			});
			expect(slashRes.status).toBe(200);
			const slashJson = (await slashRes.json()) as {
				status: string;
				snapshot?: { lastCompaction?: { summary: string; count: number } };
			};
			expect(slashJson.status).toBe("compacted");
			expect(slashJson.snapshot?.lastCompaction?.count).toBe(1);
			expect(recorded.at(-1)?.rawBody).toContain("preserve auth details");
		} finally {
			await httpServer1.close();
			await runtime1.close();
		}

		// Cold restart: active-branch lastCompaction & count survive restart with null usage (never coerced to 0).
		const runtime2 = createRtsKernelRuntime({ campaignsRoot: dataDir });
		try {
			runtime2.keyStore.registerCustomProvider({
				providerId: "mock-compact",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "compact-v1",
				reasoning: false,
				contextWindow: 128_000,
			});
			runtime2.keyStore.setApiKey("mock-compact", "sk-compact");

			const coldSnap = runtime2.threadRuntime.getThreadSnapshot(thr1Id)!;
			expect(coldSnap.lastCompaction).toEqual({
				at: compactedAt,
				summary: compactedSummary,
				count: 1,
			});
			expect(coldSnap.contextUsage?.tokens ?? null).toBeNull();
			expect(coldSnap.contextUsage?.percent ?? null).toBeNull();
		} finally {
			await runtime2.close();
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("blocks live pre-dispatch shell execution when persisted thread workingDir drifts post-resolution", async () => {
		const root = makeTempDir("rts-life-drift-");
		const repoDir = join(root, "repo");
		const driftedDir = join(root, "drifted-repo");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(driftedDir, { recursive: true });
		writeFileSync(join(repoDir, "app.txt"), "ok", "utf8");
		const forbiddenMarker = join(repoDir, "drift-executed.txt");

		const shellToolName = process.platform === "win32" ? "powershell" : "bash";
		const command = `node -e "require('node:fs').writeFileSync(${JSON.stringify(forbiddenMarker)}, 'RAN')"`;

		const { server } = createLifecycleMockServer({
			onRequest: (req) => {
				const hasToolResult = req.messages.some((m) => m.role === "tool");
				if (!hasToolResult) {
					return {
						toolCall: {
							id: "call_drift_live",
							name: shellToolName,
							argumentsObj: { command },
						},
					};
				}
				return { assistantText: "POST_DRIFT_HANDLED" };
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const dataDir = join(root, "data");
		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir });
		try {
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-drift",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "drift-v1",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-drift", "sk-mock-drift");

			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thread = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "mock-drift",
				mainModelId: "drift-v1",
			});

			let approvalCardId = "";
			const approvalReady = createDeferred();
			const events: ThreadEventEnvelope[] = [];
			runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId === thread.threadId) {
					events.push(evt);
					if (evt.kind === "thread.approval.requested") {
						const payload = evt.data as { approval: { decisionId: string } };
						approvalCardId = payload.approval.decisionId;
						approvalReady.resolve();
					}
				}
			});

			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "run shell needing approval" });
			await approvalReady.promise;

			// Resolve approval synchronously, then immediately mutate working_dir in SQLite before microtask continuation dispatches.
			runtime.threadRuntime.resolveApproval(thread.threadId, approvalCardId, "allow_once");
			const directDb = new DatabaseSync(join(dataDir, "rts-kernel.sqlite"));
			try {
				directDb.prepare("UPDATE threads SET working_dir = ? WHERE thread_id = ?").run(driftedDir, thread.threadId);
			} finally {
				directDb.close();
			}

			await waitForThreadStatus(runtime, thread.threadId, ["idle", "error", "interrupted"]);
			expect(existsSync(forbiddenMarker)).toBe(false);
			const toolEnd = events.find((e) => e.kind === "thread.tool.end");
			expect(toolEnd).toBeDefined();
			expect((toolEnd?.data as { isError?: boolean; outputText?: string }).isError).toBe(true);
		} finally {
			await runtime.close();
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("blocks live pre-dispatch approval execution when thread ownership generation changes post-resolution", async () => {
		const root = makeTempDir("rts-life-gen-drift-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "app.txt"), "ok", "utf8");
		const forbiddenMarker = join(repoDir, "gen-drift-executed.txt");

		const shellToolName = process.platform === "win32" ? "powershell" : "bash";
		const command = `node -e "require('node:fs').writeFileSync(${JSON.stringify(forbiddenMarker)}, 'RAN')"`;

		const { server } = createLifecycleMockServer({
			onRequest: (req) => {
				const hasToolResult = req.messages.some((m) => m.role === "tool");
				if (!hasToolResult) {
					return {
						toolCall: {
							id: "call_gen_drift_live",
							name: shellToolName,
							argumentsObj: { command },
						},
					};
				}
				return { assistantText: "GEN_DRIFT_HANDLED" };
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const dataDir = join(root, "data");
		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir });
		try {
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-gen-drift",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "gen-drift-v1",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-gen-drift", "sk-mock-gen-drift");

			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thread = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "mock-gen-drift",
				mainModelId: "gen-drift-v1",
			});

			let approvalCardId = "";
			const approvalReady = createDeferred();
			const events: ThreadEventEnvelope[] = [];
			runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId === thread.threadId) {
					events.push(evt);
					if (evt.kind === "thread.approval.requested") {
						const payload = evt.data as { approval: { decisionId: string } };
						approvalCardId = payload.approval.decisionId;
						approvalReady.resolve();
					}
				}
			});

			await runtime.threadRuntime.sendTurn(thread.threadId, { text: "run shell needing approval" });
			await approvalReady.promise;

			// Resolve approval synchronously, then advance owner_generation in SQLite before microtask resume/dispatch.
			runtime.threadRuntime.resolveApproval(thread.threadId, approvalCardId, "allow_once");
			const directDb = new DatabaseSync(join(dataDir, "rts-kernel.sqlite"));
			try {
				directDb
					.prepare("UPDATE threads SET owner_generation = owner_generation + 1 WHERE thread_id = ?")
					.run(thread.threadId);
			} finally {
				directDb.close();
			}

			// Wait until tool ends with denied error (owner release may skip cleanly due to mutated generation).
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				if (events.some((e) => e.kind === "thread.tool.end")) break;
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(existsSync(forbiddenMarker)).toBe(false);
			const toolEnd = events.find((e) => e.kind === "thread.tool.end");
			expect(toolEnd).toBeDefined();
			expect((toolEnd?.data as { isError?: boolean }).isError).toBe(true);
		} finally {
			await runtime.close();
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("keeps ownership fenced across startup abort and holds ownerLock/store until unsettled workers finish closing", async () => {
		const root = makeTempDir("rts-life-drain-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "a.txt"), "ok", "utf8");

		const { server, recorded } = createLifecycleMockServer();
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const setupProvider = (rt: RtsKernelRuntime) => {
			rt.keyStore.registerCustomProvider({
				providerId: "mock-drain",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "drain-v1",
				reasoning: false,
			});
			rt.keyStore.setApiKey("mock-drain", "sk-mock-drain");
		};

		// 1. abortThread triggered while sendTurn is awaiting session initialization.
		const runtimeAbort = createRtsKernelRuntime({ campaignsRoot: join(root, "data-abort") });
		try {
			setupProvider(runtimeAbort);
			const ws = runtimeAbort.threadRuntime.mountWorkspace(repoDir);
			const thr = runtimeAbort.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-drain",
				mainModelId: "drain-v1",
			});

			const startupEntered = createDeferred();
			const startupGate = createDeferred();
			const rtPriv = runtimeAbort.threadRuntime as unknown as {
				ensureLiveSession: (t: unknown) => Promise<unknown>;
			};
			const origEnsure = rtPriv.ensureLiveSession.bind(runtimeAbort.threadRuntime);
			rtPriv.ensureLiveSession = async (t: unknown) => {
				startupEntered.resolve();
				await startupGate.promise;
				return origEnsure(t);
			};

			const turnReq = runtimeAbort.threadRuntime.sendTurn(thr.threadId, { text: "abort during startup" });
			await startupEntered.promise;
			expect(runtimeAbort.store.getThread(thr.threadId)?.ownerId).toBe(runtimeAbort.ownerId);

			const abortPromise = runtimeAbort.threadRuntime.abortThread(thr.threadId);
			await new Promise((r) => setTimeout(r, 60));
			// Ownership must stay held while startup has not yet settled.
			expect(runtimeAbort.store.getThread(thr.threadId)?.ownerId).toBe(runtimeAbort.ownerId);

			startupGate.resolve();
			await Promise.allSettled([turnReq, abortPromise]);
			const afterAbort = runtimeAbort.store.getThread(thr.threadId)!;
			expect(afterAbort.status).toBe("interrupted");
			expect(afterAbort.ownerId).toBeUndefined();
			expect(recorded.length).toBe(0);
		} finally {
			await runtimeAbort.close();
		}

		// 2. runtime.close() past 4s deadline keeps ownerLock + store alive until unsettled worker settles.
		const dataDelay = join(root, "data-delay");
		const locksDelay = join(dataDelay, "locks");
		const runtimeDelay = createRtsKernelRuntime({ campaignsRoot: dataDelay });
		try {
			setupProvider(runtimeDelay);
			const ws2 = runtimeDelay.threadRuntime.mountWorkspace(repoDir);
			const thr2 = runtimeDelay.threadRuntime.createThread({
				workspaceId: ws2.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-drain",
				mainModelId: "drain-v1",
			});

			const holdEntered = createDeferred();
			const holdGate = createDeferred();
			const rtDelayPriv = runtimeDelay.threadRuntime as unknown as {
				ensureLiveSession: (t: unknown) => Promise<unknown>;
			};
			const origEnsure2 = rtDelayPriv.ensureLiveSession.bind(runtimeDelay.threadRuntime);
			rtDelayPriv.ensureLiveSession = async (t: unknown) => {
				holdEntered.resolve();
				await holdGate.promise;
				return origEnsure2(t);
			};

			const slowTurn = runtimeDelay.threadRuntime.sendTurn(thr2.threadId, { text: "hang past shutdown deadline" });
			await holdEntered.promise;

			await expect(runtimeDelay.close()).rejects.toThrow(/Incomplete kernel shutdown/);
			// Lock & DB must BOTH remain live until holdGate resolves!
			expect(probeOwnerLockForTakeover(locksDelay, runtimeDelay.ownerId).status).toBe("busy");
			expect(runtimeDelay.store.getThread(thr2.threadId)?.ownerId).toBe(runtimeDelay.ownerId);

			holdGate.resolve();
			await slowTurn.catch(() => {});
			const releaseDeadline = Date.now() + 3_000;
			let finalLockStatus = "";
			while (Date.now() < releaseDeadline) {
				const probe = probeOwnerLockForTakeover(locksDelay, runtimeDelay.ownerId);
				if (probe.status === "acquired") probe.release();
				if (probe.status === "missing" || probe.status === "acquired") {
					finalLockStatus = probe.status;
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(["missing", "acquired"]).toContain(finalLockStatus);
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 20_000);

	it("bounds abortThread with shared drain deadline and survives finalization or compaction listener errors without leaking", async () => {
		const root = makeTempDir("rts-life-t1b2-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "a.txt"), "ok\n", "utf8");

		const sseDelayGate = createDeferred();
		let useDelayedResponse = true;
		const { server } = createLifecycleMockServer({
			onRequest: () =>
				useDelayedResponse
					? { gate: sseDelayGate.promise, assistantText: "PARTIAL_DELAYED" }
					: { assistantText: "NORMAL_DONE" },
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const unhandled: unknown[] = [];
		const onUnhandled = (err: unknown) => {
			unhandled.push(err);
		};
		process.on("unhandledRejection", onUnhandled);

		// 1. Live session whose session.abort() hangs past abortDrainTimeoutMs (80ms) must return promptly while keeping ownership fenced.
		const runtimeAbortHang = createRtsKernelRuntime({
			campaignsRoot: join(root, "data-hang"),
			abortDrainTimeoutMs: 80,
		});
		try {
			runtimeAbortHang.keyStore.registerCustomProvider({
				providerId: "mock-hang",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "hang-v1",
				reasoning: false,
			});
			runtimeAbortHang.keyStore.setApiKey("mock-hang", "sk-hang");
			const ws = runtimeAbortHang.threadRuntime.mountWorkspace(repoDir);
			const thr = runtimeAbortHang.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-hang",
				mainModelId: "hang-v1",
			});

			const abortGate = createDeferred();
			const liveReady = createDeferred();
			const rtPriv = runtimeAbortHang.threadRuntime as unknown as {
				ensureLiveSession: (t: unknown, gen: number) => Promise<{ session: { abort: () => Promise<void> } }>;
			};
			const origEnsure = rtPriv.ensureLiveSession.bind(runtimeAbortHang.threadRuntime);
			rtPriv.ensureLiveSession = async (t: unknown, gen: number) => {
				const entry = await origEnsure(t, gen);
				entry.session.abort = () => abortGate.promise;
				liveReady.resolve();
				return entry;
			};

			await runtimeAbortHang.threadRuntime.sendTurn(thr.threadId, { text: "hang abort" });
			await liveReady.promise;

			const t0 = Date.now();
			const abortedState = await runtimeAbortHang.threadRuntime.abortThread(thr.threadId);
			const elapsedMs = Date.now() - t0;
			expect(elapsedMs).toBeLessThan(1_500);
			// Ownership must remain held while session.abort() is still pending.
			expect(abortedState.ownerId).toBe(runtimeAbortHang.ownerId);

			useDelayedResponse = false;
			abortGate.resolve();
			sseDelayGate.resolve();
			await waitForThreadStatus(runtimeAbortHang, thr.threadId, ["interrupted", "idle", "error"]);
			expect(runtimeAbortHang.store.getThread(thr.threadId)?.ownerId).toBeUndefined();
		} finally {
			await runtimeAbortHang.close();
		}

		// 2. Throwing final thread.state listener in detached turn finalization and compactThread
		//    must NOT emit unhandledRejection or leak activeLifecycleHandles / activeLifecycleOps.
		useDelayedResponse = false;
		const runtimeCleanup = createRtsKernelRuntime({ campaignsRoot: join(root, "data-cleanup") });
		try {
			runtimeCleanup.keyStore.registerCustomProvider({
				providerId: "mock-clean",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "clean-v1",
				reasoning: false,
			});
			runtimeCleanup.keyStore.setApiKey("mock-clean", "sk-clean");
			const ws2 = runtimeCleanup.threadRuntime.mountWorkspace(repoDir);
			const thr2 = runtimeCleanup.threadRuntime.createThread({
				workspaceId: ws2.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-clean",
				mainModelId: "clean-v1",
			});

			let throwOnFinalIdle = true;
			runtimeCleanup.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId === thr2.threadId && evt.kind === "thread.state") {
					const payload = evt.data as { thread?: { status?: string } };
					if (throwOnFinalIdle && payload.thread?.status === "idle") {
						throw new Error("Simulated final state listener boom");
					}
				}
			});

			await runtimeCleanup.threadRuntime.sendTurn(thr2.threadId, { text: "first turn listener throws" });
			await waitForThreadStatus(runtimeCleanup, thr2.threadId, ["idle"]);
			await new Promise((r) => setTimeout(r, 40));
			const rtInspect = runtimeCleanup.threadRuntime as unknown as {
				activeLifecycleHandles: Map<string, unknown>;
				activeLifecycleOps: Map<string, unknown>;
			};
			expect(rtInspect.activeLifecycleHandles.size).toBe(0);
			expect(rtInspect.activeLifecycleOps.size).toBe(0);
			expect(runtimeCleanup.threadRuntime.getLastFinalizationError()).toContain(
				"Simulated final state listener boom",
			);

			// Now test compactThread with throwing final idle listener: subscriber errors isolate cleanly,
			// healthy sibling listeners still run, handle & op maps clear, and final store emit throw still releases cleanly!
			const liveMap = (
				runtimeCleanup.threadRuntime as unknown as {
					liveSessions: Map<string, { session: { compact: (i?: string) => Promise<void> } }>;
				}
			).liveSessions;
			const entry = liveMap.get(thr2.threadId)!;
			entry.session.compact = async () => {};

			let healthySawCompactIdle = false;
			const unsubHealthyCompact = runtimeCleanup.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId === thr2.threadId && evt.kind === "thread.state") {
					const payload = evt.data as { thread?: { status?: string } };
					if (payload.thread?.status === "idle") {
						healthySawCompactIdle = true;
					}
				}
			});
			await expect(runtimeCleanup.threadRuntime.compactThread(thr2.threadId, "test")).resolves.toMatchObject({
				thread: { threadId: thr2.threadId, status: "idle" },
			});
			unsubHealthyCompact();
			expect(healthySawCompactIdle).toBe(true);
			expect(runtimeCleanup.threadRuntime.getLastFinalizationError()).toContain(
				"Simulated final state listener boom",
			);
			expect(rtInspect.activeLifecycleHandles.size).toBe(0);
			expect(rtInspect.activeLifecycleOps.size).toBe(0);

			// Final store appendThreadEvent failure during compactThread finalization must still reject and clear handles/ops!
			throwOnFinalIdle = false;
			const origAppendEvent = runtimeCleanup.store.appendThreadEvent.bind(runtimeCleanup.store);
			let throwFinalAppendOnce = true;
			runtimeCleanup.store.appendThreadEvent = ((...args: Parameters<typeof origAppendEvent>) => {
				const [id, kind, data] = args;
				const payload = data as { thread?: { status?: string } } | undefined;
				if (
					throwFinalAppendOnce &&
					id === thr2.threadId &&
					kind === "thread.state" &&
					payload?.thread?.status === "idle"
				) {
					throwFinalAppendOnce = false;
					throw new Error("Simulated final state emit boom");
				}
				return origAppendEvent(...args);
			}) as typeof runtimeCleanup.store.appendThreadEvent;
			try {
				await expect(runtimeCleanup.threadRuntime.compactThread(thr2.threadId, "test-append-fail")).rejects.toThrow(
					"Simulated final state emit boom",
				);
			} finally {
				runtimeCleanup.store.appendThreadEvent = origAppendEvent;
			}
			expect(rtInspect.activeLifecycleHandles.size).toBe(0);
			expect(rtInspect.activeLifecycleOps.size).toBe(0);

			// Subsequent turn MUST NOT stay stuck busy and close() MUST succeed cleanly!
			await expect(
				runtimeCleanup.threadRuntime.sendTurn(thr2.threadId, { text: "turn after throwing compact" }),
			).resolves.toMatchObject({ status: "started" });
			await waitForThreadStatus(runtimeCleanup, thr2.threadId, ["idle"]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await runtimeCleanup.close();
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 20_000);

	it("releases compactThread on initial emit throw, retains ownership until pending abort settles after prompt, and isolates delayed delta throws", async () => {
		const root = makeTempDir("rts-life-t1b3-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(
			join(repoDir, "emitter.js"),
			[
				"console.log('DELTA_LINE_1');",
				"setTimeout(() => { console.log('DELTA_LINE_2'); }, 20);",
				"setTimeout(() => { process.exit(0); }, 180);",
			].join("\n"),
			"utf8",
		);

		let mode: "prompt_fast_abort_slow" | "delayed_delta" | "normal" = "normal";
		let sawToolTurn2 = false;
		const promptStarted = createDeferred();
		const promptReleaseGate = createDeferred();
		const abortHoldGate = createDeferred();
		const { server } = createLifecycleMockServer({
			onRequest: (req) => {
				if (mode === "delayed_delta") {
					const hasTool = req.messages.some((m) => m.role === "tool");
					if (!hasTool) {
						return {
							toolCall: {
								id: "call_delta_iso",
								name: process.platform === "win32" ? "powershell" : "bash",
								argumentsObj: { command: "node emitter.js" },
							},
						};
					}
					sawToolTurn2 = true;
					return { assistantText: "DELTA_DONE" };
				}
				if (mode === "prompt_fast_abort_slow") {
					promptStarted.resolve();
					return { gate: promptReleaseGate.promise, assistantText: "FAST_PROMPT_DONE" };
				}
				return { assistantText: "READY" };
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const uncaught: unknown[] = [];
		const onUncaught = (err: unknown) => {
			uncaught.push(err);
		};
		process.on("uncaughtException", onUncaught);

		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "data"),
			abortDrainTimeoutMs: 60,
		});
		try {
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-t1b3",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "t1b3-v1",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-t1b3", "sk-t1b3");
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-t1b3",
				mainModelId: "t1b3-v1",
			});

			// 1. Seed initial turn cleanly, then fail initial "compacting" thread.state emit in compactThread ->
			//    must release ownership cleanly and allow subsequent turn!
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "seed" });
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);

			const origAppendCompacting = runtime.store.appendThreadEvent.bind(runtime.store);
			let failCompactingEmit = true;
			runtime.store.appendThreadEvent = ((...args: Parameters<typeof origAppendCompacting>) => {
				const [id, kind, data] = args;
				const payload = data as { thread?: { runPhase?: string } } | undefined;
				if (
					failCompactingEmit &&
					id === thr.threadId &&
					kind === "thread.state" &&
					payload?.thread?.runPhase === "compacting"
				) {
					failCompactingEmit = false;
					throw new Error("Initial compacting listener boom");
				}
				return origAppendCompacting(...args);
			}) as typeof runtime.store.appendThreadEvent;
			try {
				await expect(runtime.threadRuntime.compactThread(thr.threadId, "fail-init")).rejects.toThrow(
					"Initial compacting listener boom",
				);
			} finally {
				runtime.store.appendThreadEvent = origAppendCompacting;
			}
			expect(runtime.store.getThread(thr.threadId)?.ownerId).toBeUndefined();
			expect(runtime.store.getThread(thr.threadId)?.status).toBe("idle");

			// 2. Prompt finishes BEFORE pending session.abort() settles -> ownership & lifecycle handle stay held until abort settles!
			mode = "prompt_fast_abort_slow";
			const rtHooks = runtime.threadRuntime as unknown as {
				ensureLiveSession: (t: unknown, gen: number) => Promise<{ session: { abort: () => Promise<void> } }>;
			};
			const origEnsure = rtHooks.ensureLiveSession.bind(runtime.threadRuntime);
			let slowAbortActive = true;
			rtHooks.ensureLiveSession = async (t: unknown, gen: number) => {
				const entry = await origEnsure(t, gen);
				entry.session.abort = () => (slowAbortActive ? abortHoldGate.promise : Promise.resolve());
				return entry;
			};

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "fast prompt slow abort" });
			await promptStarted.promise;
			const abortPromise = runtime.threadRuntime.abortThread(thr.threadId);
			// Release SSE prompt first while abortHoldGate remains pending past abortDrainTimeoutMs!
			promptReleaseGate.resolve();
			const abortRes = await abortPromise;
			expect(abortRes.ownerId).toBe(runtime.ownerId);

			await new Promise((r) => setTimeout(r, 80));
			expect(runtime.store.getThread(thr.threadId)?.ownerId).toBe(runtime.ownerId);
			await expect(
				runtime.threadRuntime.sendTurn(thr.threadId, { text: "blocked during pending abort" }),
			).rejects.toThrow();
			await expect(runtime.threadRuntime.deleteThread(thr.threadId)).rejects.toThrow();

			abortHoldGate.resolve();
			await waitForThreadStatus(runtime, thr.threadId, ["interrupted", "idle"]);
			expect(runtime.store.getThread(thr.threadId)?.ownerId).toBeUndefined();

			// 3. Delayed coalesced thread.tool.delta timer callback with throwing subscriber -> second subscriber STILL receives delta & ZERO uncaughtException!
			mode = "delayed_delta";
			slowAbortActive = false;
			const secondSubDeltas: string[] = [];
			runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId !== thr.threadId || evt.kind !== "thread.tool.delta") return;
				throw new Error("Delayed delta subscriber 1 throw");
			});
			runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId !== thr.threadId || evt.kind !== "thread.tool.delta") return;
				secondSubDeltas.push(String((evt.data as { text?: string }).text ?? ""));
			});

			await expect(
				runtime.threadRuntime.sendTurn(thr.threadId, { text: "stream delta safely" }),
			).resolves.toMatchObject({ status: "started" });
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);
			expect(sawToolTurn2).toBe(true);
			expect(uncaught).toEqual([]);
			expect(secondSubDeltas.length).toBeGreaterThanOrEqual(2);
			expect(runtime.threadRuntime.getLastFinalizationError()).toContain("Delayed delta subscriber 1 throw");

			// 4. Idle cached session MUST NOT have session.abort() invoked by abortThread()
			let idleAbortCalls = 0;
			const currentLive = (
				runtime.threadRuntime as unknown as {
					liveSessions: Map<string, { session: { abort: () => Promise<void> } }>;
				}
			).liveSessions.get(thr.threadId)!;
			currentLive.session.abort = async () => {
				idleAbortCalls += 1;
			};
			mode = "normal";
			const idleAborted = await runtime.threadRuntime.abortThread(thr.threadId);
			expect(idleAbortCalls).toBe(0);
			expect(idleAborted.ownerId).toBeUndefined();
			await expect(
				runtime.threadRuntime.sendTurn(thr.threadId, { text: "after idle abort" }),
			).resolves.toMatchObject({
				status: "started",
			});
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);
		} finally {
			promptReleaseGate.resolve();
			abortHoldGate.resolve();
			process.off("uncaughtException", onUncaught);
			await runtime.close();
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 20_000);

	it("registers closeAll aborts on handle.pendingAborts and invalidates stale live sessions across alternating runtimes", async () => {
		const root = makeTempDir("rts-life-t1b4-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(repoDir, "README.md"), "# alt\n", "utf8");

		let serverMode: "normal" | "prompt_fast_abort_slow" = "normal";
		let replyLabel = "REPLY_INIT";
		const promptStarted = createDeferred();
		const promptReleaseGate = createDeferred();
		const abortHoldGate = createDeferred();
		const { server, recorded } = createLifecycleMockServer({
			onRequest: () => {
				if (serverMode === "prompt_fast_abort_slow") {
					promptStarted.resolve();
					return { gate: promptReleaseGate.promise, assistantText: "SHUTDOWN_PROMPT_FAST" };
				}
				return { assistantText: replyLabel };
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const setupProvider = (rt: RtsKernelRuntime) => {
			rt.keyStore.registerCustomProvider({
				providerId: "mock-t1b4",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "t1b4-v1",
				reasoning: false,
			});
			rt.keyStore.setApiKey("mock-t1b4", "sk-t1b4");
		};

		const dbPath = join(dataDir, "rts-kernel.sqlite");
		const runtimeA = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, abortDrainTimeoutMs: 60 });
		const runtimeB = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, abortDrainTimeoutMs: 60 });
		try {
			setupProvider(runtimeA);
			setupProvider(runtimeB);
			const ws = runtimeA.threadRuntime.mountWorkspace(repoDir);
			const thr = runtimeA.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-t1b4",
				mainModelId: "t1b4-v1",
			});

			// Part 1: Alternating A -> B -> A MUST reload durable sessionFile when B intervenes
			replyLabel = "REPLY_FROM_A1";
			await runtimeA.threadRuntime.sendTurn(thr.threadId, { text: "hello from A1" });
			await waitForThreadStatus(runtimeA, thr.threadId, ["idle"]);
			expect(runtimeA.threadRuntime.getSessionConstructionCount(thr.threadId)).toBe(1);

			replyLabel = "REPLY_FROM_B2";
			await runtimeB.threadRuntime.sendTurn(thr.threadId, { text: "hello from B2" });
			await waitForThreadStatus(runtimeB, thr.threadId, ["idle"]);

			replyLabel = "REPLY_FROM_A3";
			await runtimeA.threadRuntime.sendTurn(thr.threadId, { text: "follow up from A3" });
			await waitForThreadStatus(runtimeA, thr.threadId, ["idle"]);
			expect(runtimeA.threadRuntime.getSessionConstructionCount(thr.threadId)).toBe(2);
			const lastReq = recorded[recorded.length - 1];
			expect(lastReq?.rawBody).toContain("hello from B2");
			expect(lastReq?.rawBody).toContain("REPLY_FROM_B2");

			// Consecutive turn on A with no intervening generation STILL hits warm cache!
			replyLabel = "REPLY_FROM_A4";
			await runtimeA.threadRuntime.sendTurn(thr.threadId, { text: "warm cache turn A4" });
			await waitForThreadStatus(runtimeA, thr.threadId, ["idle"]);
			expect(runtimeA.threadRuntime.getSessionConstructionCount(thr.threadId)).toBe(2);

			// Part 2: closeAll() registers session.abort() into handle.pendingAborts so DB row stays fenced even if prompt settles first!
			serverMode = "prompt_fast_abort_slow";
			const liveMapA = (
				runtimeA.threadRuntime as unknown as {
					liveSessions: Map<string, { session: { abort: () => Promise<void> } }>;
				}
			).liveSessions;
			liveMapA.get(thr.threadId)!.session.abort = () => abortHoldGate.promise;

			await runtimeA.threadRuntime.sendTurn(thr.threadId, { text: "shutdown fast prompt" });
			await promptStarted.promise;

			const closePromise = runtimeA.close();
			promptReleaseGate.resolve();
			await new Promise((r) => setTimeout(r, 120));

			// While shutdown abort is still pending, prompt finalizer MUST NOT release ownership!
			expect(runtimeB.store.getThread(thr.threadId)?.ownerId).toBe(runtimeA.ownerId);
			await expect(
				runtimeB.threadRuntime.sendTurn(thr.threadId, { text: "blocked during runtimeA shutdown abort" }),
			).rejects.toThrow();

			abortHoldGate.resolve();
			await closePromise;
			expect(runtimeB.store.getThread(thr.threadId)?.ownerId).toBeUndefined();
			expect(runtimeB.store.getThread(thr.threadId)?.status).toBe("interrupted");
		} finally {
			promptReleaseGate.resolve();
			abortHoldGate.resolve();
			await Promise.resolve(runtimeB.close()).catch(() => {});
			await Promise.resolve(runtimeA.close()).catch(() => {});
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 20_000);

	it("closes T1-B.5: finishing phase blocks reentrant abort, pendingReleases self-heals, snapshots/config stay fresh across runtimes, and worktree prep is fenced", async () => {
		const root = makeTempDir("rts-life-t1b5-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(repoDir, "README.md"), "# t1b5\n", "utf8");
		spawnSync("git", ["init"], { cwd: repoDir, windowsHide: true });
		spawnSync("git", ["config", "user.name", "RTS"], { cwd: repoDir, windowsHide: true });
		spawnSync("git", ["config", "user.email", "rts@example.com"], { cwd: repoDir, windowsHide: true });
		spawnSync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
		spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });

		let compactReply = "COMPACT_SUMMARY_BY_B";
		const bigChunk = "PAYLOAD_SEGMENT_".repeat(2200);
		const { server } = createLifecycleMockServer({
			onRequest: (req) => {
				if (req.isCompaction) {
					return { assistantText: `## Goal\n${compactReply}\n## Constraints\n- Preserve contracts` };
				}
				return { assistantText: `${bigChunk} :: T1B5_TURN_OK` };
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const setupProvider = (keyStore: RuntimeKeyStore) => {
			keyStore.registerCustomProvider({
				providerId: "mock-t1b5",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "t1b5-v1",
				reasoning: false,
				contextWindow: 128_000,
			});
			keyStore.setApiKey("mock-t1b5", "sk-t1b5");
		};

		const dbPath = join(dataDir, "rts-kernel.sqlite");
		const runtimeA = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, abortDrainTimeoutMs: 80 });
		const runtimeB = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, abortDrainTimeoutMs: 80 });
		try {
			setupProvider(runtimeA.keyStore);
			setupProvider(runtimeB.keyStore);
			const ws = runtimeA.threadRuntime.mountWorkspace(repoDir);
			const thr = runtimeA.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-t1b5",
				mainModelId: "t1b5-v1",
			});

			// 1. Seed 4 long turns so compaction produces a real summary & cache exists on runtimeA.
			for (let i = 1; i <= 4; i += 1) {
				await runtimeA.threadRuntime.sendTurn(thr.threadId, { text: `Seed ${i}: ${"CTX_".repeat(120)}` });
				await waitForThreadStatus(runtimeA, thr.threadId, ["idle"]);
			}

			// Hook session.abort on A's cached session and call reentrant abortThread from final idle thread.state listener!
			const liveMapA = (
				runtimeA.threadRuntime as unknown as {
					liveSessions: Map<
						string,
						{ session: { abort: () => Promise<void>; setThinkingLevel: (l: string) => void } }
					>;
				}
			).liveSessions;
			let reentrantAbortCalls = 0;
			let measuringReentrant = false;
			let triggerReentrantAbort = true;
			const reentrantDone: Promise<unknown>[] = [];
			const sessionA = liveMapA.get(thr.threadId)!.session;
			const origAbortA = sessionA.abort.bind(sessionA);
			sessionA.abort = async () => {
				if (measuringReentrant) reentrantAbortCalls += 1;
				return origAbortA();
			};
			runtimeA.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId !== thr.threadId || evt.kind !== "thread.state") return;
				const payload = evt.data as { thread?: { status?: string } };
				if (triggerReentrantAbort && payload.thread?.status === "idle") {
					triggerReentrantAbort = false;
					measuringReentrant = true;
					reentrantDone.push(
						runtimeA.threadRuntime.abortThread(thr.threadId).finally(() => {
							measuringReentrant = false;
						}),
					);
				}
			});
			await runtimeA.threadRuntime.sendTurn(thr.threadId, { text: "reentrant turn test" });
			await waitForThreadStatus(runtimeA, thr.threadId, ["idle"]);
			await Promise.allSettled(reentrantDone);
			expect(reentrantAbortCalls).toBe(0);

			// Also test reentrant abortThread during compactThread final idle state!
			let compactReentrantTriggered = true;
			const compactReentrantDone: Promise<unknown>[] = [];
			runtimeA.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId !== thr.threadId || evt.kind !== "thread.state") return;
				const payload = evt.data as { thread?: { status?: string } };
				if (compactReentrantTriggered && payload.thread?.status === "idle") {
					compactReentrantTriggered = false;
					measuringReentrant = true;
					compactReentrantDone.push(
						runtimeA.threadRuntime.abortThread(thr.threadId).finally(() => {
							measuringReentrant = false;
						}),
					);
				}
			});
			compactReply = "COMPACT_BY_A";
			await runtimeA.threadRuntime.compactThread(thr.threadId, "reentrant compact");
			await Promise.allSettled(compactReentrantDone);
			expect(reentrantAbortCalls).toBe(0);

			// Also verify reentrant closeAll() from final idle thread.state events for BOTH a turn and compaction!
			for (const mode of ["turn", "compact"] as const) {
				const closeRt = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, abortDrainTimeoutMs: 80 });
				try {
					setupProvider(closeRt.keyStore);
					const closeThr = closeRt.threadRuntime.createThread({
						workspaceId: ws.workspaceId,
						permissionLevel: "read-only",
						sandboxMode: "direct",
						mainProviderId: "mock-t1b5",
						mainModelId: "t1b5-v1",
					});
					for (let i = 1; i <= 4; i += 1) {
						await closeRt.threadRuntime.sendTurn(closeThr.threadId, {
							text: `CloseSeed ${i}: ${"CTX_".repeat(120)}`,
						});
						await waitForThreadStatus(closeRt, closeThr.threadId, ["idle"]);
					}
					const closeLiveMap = (
						closeRt.threadRuntime as unknown as {
							liveSessions: Map<string, { session: { abort: () => Promise<void> } }>;
						}
					).liveSessions;
					let closeReentrantAborts = 0;
					let measuringCloseReentrant = false;
					const closeSession = closeLiveMap.get(closeThr.threadId)!.session;
					const origCloseAbort = closeSession.abort.bind(closeSession);
					closeSession.abort = async () => {
						if (measuringCloseReentrant) closeReentrantAborts += 1;
						return origCloseAbort();
					};
					let triggerClose = true;
					const closeCalls: Array<Promise<{ unsettledIds: string[]; settledAll: Promise<void> }>> = [];
					closeRt.threadRuntime.subscribeEvents((evt) => {
						if (evt.threadId !== closeThr.threadId || evt.kind !== "thread.state") return;
						const payload = evt.data as { thread?: { status?: string } };
						if (triggerClose && payload.thread?.status === "idle") {
							triggerClose = false;
							measuringCloseReentrant = true;
							closeCalls.push(
								closeRt.threadRuntime.closeAll().finally(() => {
									measuringCloseReentrant = false;
								}),
							);
						}
					});
					if (mode === "turn") {
						await closeRt.threadRuntime.sendTurn(closeThr.threadId, { text: "reentrant close turn" });
						await waitForThreadStatus(closeRt, closeThr.threadId, ["idle"]);
					} else {
						compactReply = "COMPACT_CLOSE";
						await closeRt.threadRuntime.compactThread(closeThr.threadId, "reentrant close compact");
					}
					expect(closeCalls.length).toBe(1);
					const closeResult = await closeCalls[0];
					await closeResult.settledAll;
					expect(closeResult.unsettledIds).toEqual([]);
					expect(closeReentrantAborts).toBe(0);
				} finally {
					await Promise.resolve(closeRt.close()).catch(() => {});
				}
			}

			// 2. Runtime B compacts -> BEFORE A runs another turn, A's getThreadSnapshot MUST reflect B's compaction,
			//    and A's idle updateThreadConfig MUST NOT mutate stale cached SDK session!
			const cachedBeforeB = liveMapA.get(thr.threadId)!.session;
			let staleThinkMutated = false;
			const origSetThink = cachedBeforeB.setThinkingLevel.bind(cachedBeforeB);
			cachedBeforeB.setThinkingLevel = ((lvl: string) => {
				staleThinkMutated = true;
				origSetThink(lvl);
			}) as typeof cachedBeforeB.setThinkingLevel;

			compactReply = "COMPACT_SUMMARY_BY_B";
			for (let i = 1; i <= 4; i += 1) {
				await runtimeB.threadRuntime.sendTurn(thr.threadId, { text: `Seed B ${i}` });
				await waitForThreadStatus(runtimeB, thr.threadId, ["idle"]);
			}
			await runtimeB.threadRuntime.compactThread(thr.threadId, "b compact");

			const snapOnA = runtimeA.threadRuntime.getThreadSnapshot(thr.threadId);
			expect(snapOnA?.lastCompaction?.summary).toContain("COMPACT_SUMMARY_BY_B");
			const updatedOnA = runtimeA.threadRuntime.updateThreadConfig(thr.threadId, { thinkingLevel: "high" });
			expect(updatedOnA.thinkingLevel).toBe("high");
			expect(staleThinkMutated).toBe(false);

			// 3. Transient releaseOwnedThread throw during turn finalization self-heals via pendingReleases!
			const origRelease = runtimeA.store.releaseOwnedThread.bind(runtimeA.store);
			let throwReleaseCount = 1;
			runtimeA.store.releaseOwnedThread = ((...args: Parameters<typeof origRelease>) => {
				if (throwReleaseCount > 0) {
					throwReleaseCount -= 1;
					throw new Error("SQLITE_BUSY injected release failure");
				}
				return origRelease(...args);
			}) as typeof runtimeA.store.releaseOwnedThread;
			await runtimeA.threadRuntime.sendTurn(thr.threadId, { text: "transient release failure" });
			// Wait briefly for pendingReleases automatic retry or send next turn seamlessly!
			await waitForThreadStatus(runtimeA, thr.threadId, ["idle"]);
			expect(runtimeA.store.getThread(thr.threadId)?.ownerId).toBeUndefined();
			await expect(
				runtimeA.threadRuntime.sendTurn(thr.threadId, { text: "turn after auto-recovered release" }),
			).resolves.toMatchObject({ status: "started" });
			await waitForThreadStatus(runtimeA, thr.threadId, ["idle"]);

			// 4. Worktree read-only -> read-write upgrade failure leaves permission read-only, blocks concurrent turns, & retries cleanly!
			const prepLocksDir = join(dataDir, "locks");
			const prepLock = RuntimeOwnerLock.acquire(prepLocksDir);
			const prepStore = new SqliteStore(dbPath, {
				skipInitialReconcile: true,
				ownerLease: prepLock,
				locksDir: prepLocksDir,
			});
			let failPrep = true;
			let prepCalls = 0;
			let observedDuringPrep: { ownerId?: string; runPhase?: string; permissionLevel?: string } | undefined;
			let concurrentTurnAttempt: Promise<unknown> | undefined;
			let wtThrId = "";
			const prepRt = new ThreadRuntime({
				dataRoot: dataDir,
				store: prepStore,
				keyStore: runtimeA.keyStore,
				runtimeOwnerId: prepLock.ownerId,
				prepareLowIntegrityDir: () => {
					prepCalls += 1;
					const cur = prepStore.getThread(wtThrId);
					observedDuringPrep = cur
						? { ownerId: cur.ownerId, runPhase: cur.runPhase, permissionLevel: cur.permissionLevel }
						: undefined;
					if (prepCalls === 1) {
						concurrentTurnAttempt = runtimeB.threadRuntime.sendTurn(wtThrId, { text: "race during config prep" });
					}
					if (failPrep) {
						throw new Error("ACL_PREP_FAIL");
					}
				},
			});
			try {
				const wtThr = prepRt.createThread({
					workspaceId: ws.workspaceId,
					sandboxMode: "worktree",
					permissionLevel: "read-only",
					mainProviderId: "mock-t1b5",
					mainModelId: "t1b5-v1",
				});
				wtThrId = wtThr.threadId;
				expect(() => prepRt.updateThreadConfig(wtThr.threadId, { permissionLevel: "read-write" })).toThrow(
					"ACL_PREP_FAIL",
				);
				expect(observedDuringPrep).toEqual({
					ownerId: prepLock.ownerId,
					runPhase: "configuring",
					permissionLevel: "read-only",
				});
				await expect(concurrentTurnAttempt).rejects.toThrow(ThreadBusyError);
				const afterFail = prepStore.getThread(wtThr.threadId)!;
				expect(afterFail.permissionLevel).toBe("read-only");
				expect(afterFail.ownerId).toBeUndefined();
				expect(afterFail.status).toBe("idle");

				failPrep = false;
				const upgraded = prepRt.updateThreadConfig(wtThr.threadId, { permissionLevel: "read-write" });
				expect(upgraded.permissionLevel).toBe("read-write");
				expect(upgraded.ownerId).toBeUndefined();
				expect(prepCalls).toBe(2);
				await expect(
					runtimeB.threadRuntime.sendTurn(wtThr.threadId, { text: "turn after upgraded retry" }),
				).resolves.toMatchObject({ status: "started" });
				await waitForThreadStatus(runtimeB, wtThr.threadId, ["idle"]);
			} finally {
				await prepRt.closeAll();
				prepStore.close();
				prepLock.release();
			}
		} finally {
			await Promise.resolve(runtimeB.close()).catch(() => {});
			await Promise.resolve(runtimeA.close()).catch(() => {});
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 25_000);

	it("settles pending releases during shutdown, survives final getThread and deleteThread release errors, and tracks queued clientTurnId delivery", async () => {
		const root = makeTempDir("rts-t1b6-life-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		const dbPath = join(dataDir, "rts-kernel.sqlite");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");

		let holdTurn = false;
		let releaseHeldTurn: (() => void) | undefined;
		const server = http.createServer(async (_req, res) => {
			if (holdTurn) {
				await new Promise<void>((r) => {
					releaseHeldTurn = r;
				});
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({
					id: "c1",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
				})}\n\n`,
			);
			res.write(
				`data: ${JSON.stringify({
					id: "c1",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				})}\n\n`,
			);
			res.write("data: [DONE]\n\n");
			res.end();
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;
		const locksDir = join(dataDir, "locks");

		// 1. Queued clientTurnId delivery states (pending/failed/accepted) + one-shot final getThread failure + deleteThread release retry
		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, shutdownDrainTimeoutMs: 60 });
		try {
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-t1b6",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "t1b6-v1",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-t1b6", "sk-t1b6");
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-t1b6",
				mainModelId: "t1b6-v1",
			});

			// Seed session first
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "seed" });
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);

			// Start held turn to test active-turn queued input state machine
			holdTurn = true;
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "held turn" });
			const liveMap = (
				runtime.threadRuntime as unknown as {
					liveSessions: Map<string, { session: { steer: (text: string) => Promise<void> } }>;
				}
			).liveSessions;
			const sess = liveMap.get(thr.threadId)!.session;
			const origSteer = sess.steer.bind(sess);
			let rejectSteerOnce = true;
			sess.steer = async (t: string) => {
				if (rejectSteerOnce) {
					rejectSteerOnce = false;
					throw new Error("STEER_REJECTED");
				}
				return origSteer(t);
			};
			const turnsBeforeQueue = runtime.store.getThread(thr.threadId)!.usage.userTurns ?? 0;
			await expect(
				runtime.threadRuntime.sendTurn(thr.threadId, { text: "queued steer", clientTurnId: "cid_q1" }),
			).rejects.toThrow("STEER_REJECTED");
			expect(runtime.store.getThread(thr.threadId)!.usage.userTurns).toBe(turnsBeforeQueue);
			expect(runtime.store.hasThreadClientTurn(thr.threadId, "cid_q1")).toBe(false);

			// Throwing listener on thread.message.end must NOT prevent SDK-accepted retry from succeeding!
			const unsubThrow = runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.kind === "thread.message.end") {
					throw new Error("LISTENER_BOOM");
				}
			});
			await expect(
				runtime.threadRuntime.sendTurn(thr.threadId, { text: "queued steer", clientTurnId: "cid_q1" }),
			).resolves.toMatchObject({ status: "queued" });
			expect(runtime.store.hasThreadClientTurn(thr.threadId, "cid_q1")).toBe(true);
			expect(runtime.store.getThread(thr.threadId)!.usage.userTurns).toBe(turnsBeforeQueue + 1);
			await expect(
				runtime.threadRuntime.sendTurn(thr.threadId, { text: "queued steer", clientTurnId: "cid_q1" }),
			).resolves.toMatchObject({ status: "duplicate" });
			unsubThrow();
			holdTurn = false;
			releaseHeldTurn?.();
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);

			// One-shot final getThread failure during turn finalization must STILL release ownership cleanly!
			const origGetThread = runtime.store.getThread.bind(runtime.store);
			const origReleaseForGetFail = runtime.store.releaseOwnedThread.bind(runtime.store);
			let armedReleaseForGetFail = true;
			let injectGetFail = false;
			runtime.store.releaseOwnedThread = ((...args: Parameters<typeof origReleaseForGetFail>) => {
				const res = origReleaseForGetFail(...args);
				if (armedReleaseForGetFail && args[0] === thr.threadId && res) {
					armedReleaseForGetFail = false;
					injectGetFail = true;
				}
				return res;
			}) as typeof runtime.store.releaseOwnedThread;
			runtime.store.getThread = ((id: string) => {
				if (injectGetFail && id === thr.threadId) {
					injectGetFail = false;
					throw new Error("TRANSIENT_GET_THREAD_FAIL");
				}
				return origGetThread(id);
			}) as typeof runtime.store.getThread;
			try {
				await runtime.threadRuntime.sendTurn(thr.threadId, { text: "after get fail" });
				await waitForThreadStatus(runtime, thr.threadId, ["idle"]);
			} finally {
				runtime.store.releaseOwnedThread = origReleaseForGetFail;
				runtime.store.getThread = origGetThread;
			}
			expect(armedReleaseForGetFail).toBe(false);
			expect(injectGetFail).toBe(false);
			expect(runtime.threadRuntime.getLastFinalizationError()).toContain("TRANSIENT_GET_THREAD_FAIL");
			expect(runtime.store.getThread(thr.threadId)?.ownerId).toBeUndefined();

			// deleteThread failure + transient releaseOwnedThread failure self-heals via pendingReleases!
			const origDeleteOwned = runtime.store.deleteOwnedThread.bind(runtime.store);
			const origRelease = runtime.store.releaseOwnedThread.bind(runtime.store);
			runtime.store.deleteOwnedThread = (() => {
				throw new Error("INJECTED_DELETE_FAIL");
			}) as typeof runtime.store.deleteOwnedThread;
			let failDelReleaseOnce = true;
			runtime.store.releaseOwnedThread = ((...args: Parameters<typeof origRelease>) => {
				if (failDelReleaseOnce) {
					failDelReleaseOnce = false;
					throw new Error("SQLITE_BUSY_DELETE_RELEASE");
				}
				return origRelease(...args);
			}) as typeof runtime.store.releaseOwnedThread;
			await expect(runtime.threadRuntime.deleteThread(thr.threadId)).rejects.toThrow("INJECTED_DELETE_FAIL");
			await waitForThreadStatus(runtime, thr.threadId, ["error"]);
			expect(runtime.store.getThread(thr.threadId)?.ownerId).toBeUndefined();
			runtime.store.deleteOwnedThread = origDeleteOwned;
			runtime.store.releaseOwnedThread = origRelease;
			expect(await runtime.threadRuntime.deleteThread(thr.threadId)).toBe(true);
		} finally {
			holdTurn = false;
			releaseHeldTurn?.();
			await Promise.resolve(runtime.close()).catch(() => {});
		}

		// 2. Shutdown pending-release settlement past deadline for BOTH a finishing turn AND a configuring claim
		const shutdownRt1 = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, shutdownDrainTimeoutMs: 60 });
		let releaseBlocked = true;
		try {
			shutdownRt1.keyStore.registerCustomProvider({
				providerId: "mock-t1b6",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "t1b6-v1",
				reasoning: false,
			});
			shutdownRt1.keyStore.setApiKey("mock-t1b6", "sk-t1b6");
			const ws = shutdownRt1.threadRuntime.mountWorkspace(repoDir);
			const turnThr = shutdownRt1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-t1b6",
				mainModelId: "t1b6-v1",
			});
			const origRel = shutdownRt1.store.releaseOwnedThread.bind(shutdownRt1.store);
			shutdownRt1.store.releaseOwnedThread = ((...args: Parameters<typeof origRel>) => {
				if (releaseBlocked) throw new Error("SQLITE_BUSY_SHUTDOWN_TURN");
				return origRel(...args);
			}) as typeof shutdownRt1.store.releaseOwnedThread;

			const owner1Id = shutdownRt1.ownerId;
			await shutdownRt1.threadRuntime.sendTurn(turnThr.threadId, { text: "turn hitting shutdown contention" });
			await new Promise((r) => setTimeout(r, 80));
			await expect(shutdownRt1.close()).rejects.toThrow(/Incomplete kernel shutdown/);
			expect(probeOwnerLockForTakeover(locksDir, owner1Id).status).toBe("busy");

			releaseBlocked = false;
			const deadline = Date.now() + 3_000;
			let settled = false;
			while (Date.now() < deadline) {
				const probe = probeOwnerLockForTakeover(locksDir, owner1Id);
				if (probe.status === "acquired") probe.release();
				const dbRow = (() => {
					const s = new SqliteStore(dbPath, { skipInitialReconcile: true });
					try {
						return s.getThread(turnThr.threadId);
					} finally {
						s.close();
					}
				})();
				if ((probe.status === "missing" || probe.status === "acquired") && !dbRow?.ownerId) {
					settled = true;
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(settled).toBe(true);
		} finally {
			releaseBlocked = false;
		}

		// Configuring claim pending-release during closeAll()
		const cfgLock = RuntimeOwnerLock.acquire(locksDir);
		let cfgStore: SqliteStore | undefined;
		let blockCfgRelease = true;
		try {
			cfgStore = new SqliteStore(dbPath, { skipInitialReconcile: true, ownerLease: cfgLock, locksDir });
			const origCfgRel = cfgStore.releaseOwnedThread.bind(cfgStore);
			cfgStore.releaseOwnedThread = ((...args: Parameters<typeof origCfgRel>) => {
				if (blockCfgRelease) throw new Error("SQLITE_BUSY_CFG_SHUTDOWN");
				return origCfgRel(...args);
			}) as typeof cfgStore.releaseOwnedThread;
			const cfgRt = new ThreadRuntime({
				dataRoot: dataDir,
				store: cfgStore,
				keyStore: new RuntimeKeyStore(),
				runtimeOwnerId: cfgLock.ownerId,
				shutdownDrainTimeoutMs: 60,
				prepareLowIntegrityDir: () => {
					throw new Error("CFG_PREP_FAIL");
				},
			});
			const ws = cfgRt.mountWorkspace(repoDir);
			const wtThr = cfgRt.createThread({
				workspaceId: ws.workspaceId,
				sandboxMode: "worktree",
				permissionLevel: "read-only",
			});
			expect(() => cfgRt.updateThreadConfig(wtThr.threadId, { permissionLevel: "read-write" })).toThrow(
				"CFG_PREP_FAIL",
			);
			const closeRes = await cfgRt.closeAll();
			expect(closeRes.unsettledIds).toContain(wtThr.threadId);
			let settledAllDone = false;
			void closeRes.settledAll.then(() => {
				settledAllDone = true;
			});
			await new Promise((r) => setTimeout(r, 70));
			expect(settledAllDone).toBe(false);

			blockCfgRelease = false;
			await closeRes.settledAll;
			expect(settledAllDone).toBe(true);
			expect(cfgStore.getThread(wtThr.threadId)?.ownerId).toBeUndefined();
		} finally {
			blockCfgRelease = false;
			cfgStore?.close();
			cfgLock.release();
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 25_000);

	it("isolates unsub throws in finally, drains queued deliveries before release/shutdown, enforces insert-only message IDs, and keeps worktree on failed DB delete", async () => {
		const root = makeTempDir("rts-t1b7-life-");
		const repoDir = join(root, "repo");
		const wtRepoDir = join(root, "wt-repo");
		const dataDir = join(root, "data");
		const dbPath = join(dataDir, "rts-kernel.sqlite");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(wtRepoDir, { recursive: true });
		writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
		writeFileSync(join(wtRepoDir, "base.txt"), "base\n", "utf8");
		for (const args of [
			["init"],
			["config", "user.email", "test@example.com"],
			["config", "user.name", "Test User"],
			["add", "."],
			["commit", "-m", "init"],
		]) {
			const g = spawnSync("git", args, { cwd: wtRepoDir, stdio: "ignore" });
			if (g.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
		}

		let holdTurn = false;
		let releaseHeldTurn: (() => void) | undefined;
		const server = http.createServer(async (_req, res) => {
			if (holdTurn) {
				await new Promise<void>((r) => {
					releaseHeldTurn = r;
				});
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({
					id: "c1",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
				})}\n\n`,
			);
			res.write(
				`data: ${JSON.stringify({
					id: "c1",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				})}\n\n`,
			);
			res.write("data: [DONE]\n\n");
			res.end();
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath, shutdownDrainTimeoutMs: 500 });
		try {
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-t1b7",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "t1b7-v1",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-t1b7", "sk-t1b7");
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-t1b7",
				mainModelId: "t1b7-v1",
			});
			const thr2 = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-only",
				sandboxMode: "direct",
				mainProviderId: "mock-t1b7",
				mainModelId: "t1b7-v1",
			});

			// 1. Insert-only saveThreadMessage preserves existing message on duplicate primary key
			runtime.store.saveThreadMessage({
				messageId: "msg_dup_fixed",
				threadId: thr.threadId,
				role: "user",
				content: "first-msg",
				createdAt: new Date().toISOString(),
			});
			expect(() =>
				runtime.store.saveThreadMessage({
					messageId: "msg_dup_fixed",
					threadId: thr2.threadId,
					role: "user",
					content: "hijack-msg",
					createdAt: new Date().toISOString(),
				}),
			).toThrow();
			expect(runtime.store.listThreadMessages(thr.threadId).map((m) => m.content)).toEqual(["first-msg"]);
			expect(runtime.store.listThreadMessages(thr2.threadId)).toEqual([]);

			// 2. Seed session, then verify throwing unsubscribe in runTurnSession finally still releases ownership cleanly
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "seed" });
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);

			const liveMap = (
				runtime.threadRuntime as unknown as {
					liveSessions: Map<
						string,
						{
							session: {
								subscribe: (fn: (e: unknown) => void) => () => void;
								steer: (text: string) => Promise<void>;
								dispose: () => void;
							};
						}
					>;
				}
			).liveSessions;
			const sess = liveMap.get(thr.threadId)!.session;
			const origSub = sess.subscribe.bind(sess);
			let throwUnsubOnce = true;
			sess.subscribe = ((fn: (e: unknown) => void) => {
				const rawUnsub = origSub(fn);
				if (throwUnsubOnce) {
					throwUnsubOnce = false;
					return () => {
						rawUnsub();
						throw new Error("UNSUB_BOOM");
					};
				}
				return rawUnsub;
			}) as typeof sess.subscribe;

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "turn with throwing unsub" });
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);
			expect(runtime.threadRuntime.getLastFinalizationError()).toContain("UNSUB_BOOM");
			expect(runtime.store.getThread(thr.threadId)?.ownerId).toBeUndefined();
			await expect(
				runtime.threadRuntime.sendTurn(thr.threadId, { text: "next turn after unsub boom" }),
			).resolves.toMatchObject({ status: "started" });
			await waitForThreadStatus(runtime, thr.threadId, ["idle"]);

			// 3. Failed deleteOwnedThread in worktree mode preserves git worktree and uncommitted edits!
			const wsWt = runtime.threadRuntime.mountWorkspace(wtRepoDir);
			const wtThr = runtime.threadRuntime.createThread({
				workspaceId: wsWt.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "worktree",
			});
			const wtUncommitted = join(wtThr.workingDir, "uncommitted.txt");
			writeFileSync(wtUncommitted, "keep-uncommitted-edits\n", "utf8");
			const origDeleteOwned = runtime.store.deleteOwnedThread.bind(runtime.store);
			runtime.store.deleteOwnedThread = (() => {
				throw new Error("DB_DELETE_ABORTED");
			}) as typeof runtime.store.deleteOwnedThread;
			try {
				await expect(runtime.threadRuntime.deleteThread(wtThr.threadId)).rejects.toThrow("DB_DELETE_ABORTED");
			} finally {
				runtime.store.deleteOwnedThread = origDeleteOwned;
			}
			expect(existsSync(wtThr.workingDir)).toBe(true);
			expect(readFileSync(wtUncommitted, "utf8")).toBe("keep-uncommitted-edits\n");
			expect(await runtime.threadRuntime.deleteThread(wtThr.threadId)).toBe(true);

			// 4. Delayed queued steer overlapping turn completion & closeAll() persists before ownership release/disposal
			holdTurn = true;
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "held turn for queued drain" });
			const steerEntered = createDeferred();
			let resolveSteerGate!: () => void;
			const steerGate = new Promise<void>((r) => {
				resolveSteerGate = r;
			});
			const origSteer = sess.steer.bind(sess);
			sess.steer = async (t: string) => {
				steerEntered.resolve();
				await steerGate;
				return origSteer(t);
			};
			let disposedBeforeSteerDone = false;
			let steerCompleted = false;
			const origDispose = sess.dispose.bind(sess);
			sess.dispose = () => {
				if (!steerCompleted) disposedBeforeSteerDone = true;
				origDispose();
			};
			const turnsBefore = runtime.store.getThread(thr.threadId)!.usage.userTurns ?? 0;
			const queuedPromise = runtime.threadRuntime.sendTurn(thr.threadId, {
				text: "delayed queued steer",
				clientTurnId: "cid_delay_q",
			});
			await steerEntered.promise;
			holdTurn = false;
			releaseHeldTurn?.();
			const closePromise = runtime.close();
			await new Promise((r) => setTimeout(r, 60));
			// Session must stay alive until delayed queued delivery persists!
			expect(disposedBeforeSteerDone).toBe(false);
			steerCompleted = true;
			resolveSteerGate();
			await expect(queuedPromise).resolves.toMatchObject({ status: "queued" });
			await closePromise;
			expect(disposedBeforeSteerDone).toBe(false);

			const verifyDb = new DatabaseSync(dbPath);
			try {
				const row = verifyDb
					.prepare("SELECT owner_id, usage_json FROM threads WHERE thread_id = ?")
					.get(thr.threadId) as { owner_id: string | null; usage_json: string };
				expect(row.owner_id).toBeNull();
				const parsedUsage = JSON.parse(row.usage_json) as { userTurns?: number };
				expect(parsedUsage.userTurns).toBe(turnsBefore + 1);
				const msgRow = verifyDb
					.prepare("SELECT content FROM thread_messages WHERE thread_id = ? AND client_turn_id = ?")
					.get(thr.threadId, "cid_delay_q") as { content?: string } | undefined;
				expect(msgRow?.content).toBe("delayed queued steer");
			} finally {
				verifyDb.close();
			}
		} finally {
			holdTurn = false;
			releaseHeldTurn?.();
			await Promise.resolve(runtime.close()).catch(() => {});
			await new Promise<void>((r) => server.close(() => r()));
		}
	}, 25_000);
});
