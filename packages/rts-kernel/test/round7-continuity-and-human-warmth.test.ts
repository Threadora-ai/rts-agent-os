import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildStaticSystemPrompt, createRtsKernelRuntime } from "../src/index.ts";

const greeting = "你好 介绍一下你自己？";
const drawing = "画一个鹈鹕骑自行车";
const file = "pelican-coast-ride.html";
const hint = "<resumed_after_interrupt>";
const callId = "call_orphan_1";
type WireMessage = { role: string; content?: string; tool_call_id?: string };

async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "rts-round7-"));
	const workspace = join(root, "project");
	mkdirSync(workspace);
	const requests: WireMessage[][] = [];
	let response: "text" | "write" | "hold" = "text";
	const model = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as {
			messages: Array<Omit<WireMessage, "content"> & { content?: string | Array<{ text?: string }> }>;
		};
		requests.push(
			body.messages.map(({ content, ...message }) => ({
				...message,
				content: typeof content === "string" ? content : content?.map((part) => part.text).join("\n"),
			})),
		);
		if (response === "hold") return;
		const write = response === "write";
		if (write) response = "hold";
		const delta = write
			? {
					tool_calls: [
						{
							index: 0,
							id: callId,
							type: "function",
							function: { name: "write", arguments: JSON.stringify({ path: file, content: "<svg/>" }) },
						},
					],
				}
			: { content: "收到。" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const choice of [
			{ delta: { role: "assistant", ...delta }, finish_reason: null },
			{ delta: {}, finish_reason: write ? "tool_calls" : "stop" },
		]) {
			res.write(
				`data: ${JSON.stringify({ id: "r7", model: "mock", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
	const port = model.address();
	if (!port || typeof port === "string") throw new Error("Missing fixture port");
	const baseUrl = `http://127.0.0.1:${port.port}/v1`;
	function open() {
		const rt = createRtsKernelRuntime({ campaignsRoot: join(root, "data"), ecosystemUserHomeDir: root });
		rt.keyStore.registerCustomProvider({ providerId: "r7", baseUrl, modelId: "mock", name: "Round 7" });
		rt.keyStore.setApiKey("r7", "fixture-key");
		return rt;
	}
	let rt = open();
	onTestFinished(async () => {
		await rt.close();
		model.closeAllConnections();
		await new Promise<void>((resolve) => model.close(() => resolve()));
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const { threadId } = rt.threadRuntime.createThread({
		workspaceId: rt.threadRuntime.mountWorkspace(workspace).workspaceId,
		mainProviderId: "r7",
		mainModelId: "mock",
		sandboxMode: "direct",
		permissionLevel: "read-write",
	});
	const thread = () => rt.store.getThread(threadId)!;
	async function turn(text: string) {
		await rt.threadRuntime.sendTurn(threadId, { text });
		await vi.waitFor(() => expect(thread().status).toBe("idle"), { timeout: 10000 });
		return requests.at(-1)!;
	}
	async function reopen() {
		await rt.close();
		response = "text";
		rt = open();
	}
	// Recreate the two independently persisted stores at the boundary before finally() runs.
	function seedInterrupted(kind: "written" | "orphan" | "empty") {
		const { sessionFile, activeLeafId } = thread();
		const parent = activeLeafId ?? null;
		const manager = SessionManager.open(sessionFile, dirname(sessionFile), workspace);
		const { ownerGeneration } = rt.store.claimThreadOwnership(threadId, {
			ownerId: "fixture",
			ownerPid: process.pid,
			status: "running",
			runPhase: "running",
		});
		const now = Date.now();
		const createdAt = new Date(now).toISOString();
		const sequenceIndex = rt.store.listTurnCheckpoints(threadId).length + 1;
		rt.store.saveThreadMessage({
			threadId,
			turnId: "crash",
			messageId: "user",
			role: "user",
			content: drawing,
			createdAt,
		});
		rt.store.insertTurnCheckpoint({
			checkpointId: "checkpoint",
			threadId,
			turnId: "crash",
			userMessageId: "user",
			parentEntryId: parent,
			firstUserEntryId: null,
			headEntryId: null,
			sequenceIndex,
			ownerGeneration,
			changedPaths: [],
			coverage: "complete",
			state: "active",
			files: [],
			createdAt,
		});
		if (kind === "empty") {
			rt.store.releaseOwnedThread(threadId, "fixture", ownerGeneration, { status: "interrupted" });
			return { user: null, head: parent };
		}
		const user = manager.appendMessage({ role: "user", content: drawing, timestamp: now });
		manager.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "r7",
			model: "mock",
			stopReason: "toolUse",
			timestamp: now,
			usage: {
				input: 1,
				output: 1,
				totalTokens: 2,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: [{ type: "toolCall", id: callId, name: "write", arguments: { path: file, content: "<svg/>" } }],
		});
		if (kind === "written") {
			writeFileSync(join(workspace, file), "<svg/>");
			manager.appendMessage({
				role: "toolResult",
				toolCallId: callId,
				toolName: "write",
				isError: false,
				timestamp: now,
				content: [{ type: "text", text: `Wrote ${file}` }],
			});
		}
		expect(
			rt.store.releaseOwnedThread(threadId, "fixture", ownerGeneration, {
				status: "interrupted",
				activeLeafId: parent,
				activeLeafPinned: true,
			}),
		).toBe(true);
		return { user, head: manager.getLeafId() };
	}
	return {
		threadId,
		thread,
		turn,
		reopen,
		requests,
		seedInterrupted,
		get rt() {
			return rt;
		},
		writeAndHold() {
			response = "write";
		},
	};
}

describe("Round 7 session continuity", () => {
	it.each([true, false])("recovers the interrupted drawing with a previous completed turn = %s", async (prior) => {
		const f = await fixture();
		if (prior) await f.turn(greeting);
		expect(Boolean(f.thread().activeLeafId)).toBe(prior);
		const { user, head } = f.seedInterrupted("written");
		await f.reopen();
		const messages = await f.turn("继续");
		expect(messages.find((m) => m.role === "user" && m.content?.includes(drawing))).toBeDefined();
		expect(messages.find((m) => m.role === "tool" && m.tool_call_id === callId)?.content).toContain(file);
		expect(messages.at(-1)?.content).toContain(hint);
		expect(
			f.rt.store
				.listThreadMessages(f.threadId)
				.filter((m) => m.role === "user")
				.at(-1)?.content,
		).toBe("继续");
		expect(f.rt.store.getTurnCheckpointByTurnId(f.threadId, "crash")).toMatchObject({
			state: "completed",
			firstUserEntryId: user,
			headEntryId: head,
		});
		expect((await f.turn("再看看")).at(-1)?.content).not.toContain(hint);
	});

	it("repairs an orphaned tool call exactly once before the next user message", async () => {
		const f = await fixture();
		f.seedInterrupted("orphan");
		await f.reopen();
		const messages = await f.turn("继续");
		const results = messages.filter((m) => m.role === "tool" && m.tool_call_id === callId);
		expect(results).toHaveLength(1);
		expect(results[0].content).toContain("interrupted");
		expect(messages.indexOf(results[0])).toBeLessThan(messages.length - 1);
		const manager = SessionManager.open(f.thread().sessionFile);
		const cp = f.rt.store.getTurnCheckpointByTurnId(f.threadId, "crash")!;
		expect(manager.getEntry(cp.headEntryId!)).toMatchObject({
			message: { role: "toolResult", isError: true, toolCallId: callId },
		});
		await f.reopen();
		expect((await f.turn("再看看")).filter((m) => m.tool_call_id === callId)).toHaveLength(1);
	});

	it("pins the live tool result and preserves it across close() during the next model request", async () => {
		const f = await fixture();
		await f.turn(greeting);
		const old = f.thread().activeLeafId;
		const updates = vi.spyOn(f.rt.store, "updateOwnedThread");
		f.writeAndHold();
		await f.rt.threadRuntime.sendTurn(f.threadId, { text: drawing });
		await vi.waitFor(() => expect(f.requests.at(-1)?.at(-1)?.role).toBe("tool"), { timeout: 10000 });
		const live = f.thread();
		expect(live.status).toBe("running");
		expect(live.activeLeafId).not.toBe(old);
		expect(SessionManager.open(live.sessionFile).getEntry(live.activeLeafId!)).toMatchObject({
			message: { role: "toolResult", toolCallId: callId, isError: false },
		});
		const journal = SessionManager.open(live.sessionFile);
		const pinned = updates.mock.calls.flatMap(([, , , patch]) => {
			const entry = patch.activeLeafId && journal.getEntry(patch.activeLeafId);
			return entry && entry.type === "message" ? [{ role: entry.message.role, usage: Boolean(patch.usage) }] : [];
		});
		expect(pinned).toEqual(
			expect.arrayContaining([
				{ role: "user", usage: false },
				{ role: "assistant", usage: true },
				{ role: "toolResult", usage: false },
			]),
		);
		await f.reopen();
		const saved = f.thread();
		expect(saved.activeLeafId).toBe(SessionManager.open(saved.sessionFile).getLeafId());
		const messages = await f.turn("继续");
		expect(messages.some((m) => m.role === "user" && m.content?.includes(drawing))).toBe(true);
		expect(messages.some((m) => m.role === "tool" && m.tool_call_id === callId)).toBe(true);
		expect(messages.at(-1)?.content).toContain(hint);
	});

	it("finalizes an empty interrupted checkpoint without reviving a previously rewound tail", async () => {
		const f = await fixture();
		await f.turn(greeting);
		await f.turn(drawing);
		const [, second] = f.rt.store.listTurnCheckpointDetails(f.threadId, { states: ["completed"] });
		await f.rt.threadRuntime.rewindThreadToTurn(f.threadId, second.turnId);
		const { head } = f.seedInterrupted("empty");
		await f.reopen();
		const messages = await f.turn("继续");
		expect(messages.some((m) => m.role === "user" && m.content?.includes(drawing))).toBe(false);
		expect(messages.some((m) => m.role === "user" && m.content?.includes(greeting))).toBe(true);
		expect(f.rt.store.getTurnCheckpointByTurnId(f.threadId, "crash")).toMatchObject({
			state: "completed",
			firstUserEntryId: null,
			headEntryId: head,
		});
	});

	it.each([0, 1])("honors an explicit rewind at checkpoint index %i after reopening", async (index) => {
		const f = await fixture();
		await f.turn(greeting);
		await f.turn(drawing);
		const checkpoints = f.rt.store.listTurnCheckpointDetails(f.threadId, { states: ["completed"] });
		await f.rt.threadRuntime.rewindThreadToTurn(f.threadId, checkpoints[index].turnId);
		await f.reopen();
		const messages = await f.turn("继续");
		expect(messages.some((m) => m.role === "user" && m.content?.includes(drawing))).toBe(false);
		expect(messages.some((m) => m.role === "user" && m.content?.includes(greeting))).toBe(index === 1);
		expect(messages.at(-1)?.content).not.toContain(hint);
	});
});

it("matches conversational weight in the Claude main prompt", () => {
	const options = { strategy: "auto", permissionLevel: "read-write", interactionStyle: "claude" } as const;
	const prompt = buildStaticSystemPrompt(options);
	expect(prompt.split("## Workspace")[0]).not.toContain("RTS-Agent OS Desktop");
	expect(prompt).toMatch(/Only when the turn ran substantive tool steps or created or modified files[^\n]*3–4/);
	for (const marker of [
		"轻重随聊",
		"1–3 relaxed sentences",
		"介绍一下你自己",
		"question is optional",
		"一方面……另一方面……",
		"人机说明书腔",
		"真人温柔聊天",
		"Post-Collapse Complete Final Reply",
	]) {
		expect(prompt).toContain(marker);
	}
	expect(prompt).toBe(buildStaticSystemPrompt(options));
	expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}|[a-z]:[\\/]/i);
	expect(buildStaticSystemPrompt({ ...options, isSubagent: true })).not.toContain("轻重随聊");
});
