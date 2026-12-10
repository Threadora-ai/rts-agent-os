import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildStaticSystemPrompt,
	type ConversationSnapshot,
	createRtsKernelRuntime,
	getPermissionTools,
	startControlPlaneServer,
	type ThreadEventEnvelope,
	type ThreadQuestionCard,
} from "../src/index.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

const ask = {
	name: "ask_user",
	args: {
		prompt: "  选择实现范围？ ",
		context: "  决定本轮改动文件。 ",
		allowCustomText: true,
		options: [
			{ label: " 只改界面 ", recommended: true },
			{ id: "opt_1", label: "包括测试" },
		],
	},
};

const patch = {
	name: "patch_files",
	args: { operations: [{ kind: "create", path: "page.css", newText: "body { color: black; }\n" }] },
};

interface ScriptStep {
	name: string;
	args: Record<string, unknown>;
}

async function fixture(steps: Array<ScriptStep | string>, sandboxMode: "direct" | "worktree" = "direct") {
	const root = mkdtempSync(join(tmpdir(), "rts-interactive-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const ws = join(root, "workspace");
	mkdirSync(ws);
	const data = join(root, "kernel");
	const received: Array<{ role: string; content: unknown }> = [];
	let index = 0;
	const model = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: typeof received };
		received.push(...body.messages.slice(-1));
		const step = steps[index++] ?? "脚本结束";
		const tool = typeof step !== "string";
		const delta =
			typeof step === "string"
				? { content: step }
				: {
						tool_calls: [
							{
								index: 0,
								id: `tool_${index}`,
								type: "function",
								function: { name: step.name, arguments: JSON.stringify(step.args) },
							},
						],
					};
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const choice of [
			{ delta: { role: "assistant", ...delta }, finish_reason: null },
			{ delta: {}, finish_reason: tool ? "tool_calls" : "stop" },
		]) {
			res.write(
				`data: ${JSON.stringify({ id: `chatcmpl-${index}`, model: "mock", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
	cleanup.push(
		() =>
			new Promise<void>((resolve) => {
				model.closeAllConnections();
				model.close(() => resolve());
			}),
	);
	const address = model.address();
	if (!address || typeof address === "string") throw new Error("Missing mock port");
	const rt = createRtsKernelRuntime({ campaignsRoot: data, enableLlmRedCritic: false });
	cleanup.push(() => rt.close());
	rt.keyStore.registerCustomProvider({
		providerId: "local",
		name: "Local",
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		modelId: "mock",
		modelName: "Mock",
		reasoning: false,
		supportsImages: false,
	});
	rt.keyStore.setApiKey("local", "mock-key");
	const thread = rt.threadRuntime.createThread({
		workspaceId: rt.threadRuntime.mountWorkspace(ws).workspaceId,
		sandboxMode,
		permissionLevel: "full-access",
		mainProviderId: "local",
		mainModelId: "mock",
	});
	const id = thread.threadId;
	const events: ThreadEventEnvelope[] = [];
	cleanup.push(
		rt.threadRuntime.subscribeEvents((event) => {
			if (event.threadId === id) events.push(event);
		}),
	);
	const api = await startControlPlaneServer(rt, { host: "127.0.0.1", port: 0, authToken: "test" });
	cleanup.push(() => api.close());
	const request = (route: string, body?: string) =>
		fetch(`${api.baseUrl}/v1/${route}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
			body,
		});
	const snapshot = () => rt.threadRuntime.getThreadSnapshot(id)!;
	const pending = async () => {
		await vi.waitFor(() => expect(snapshot().pendingQuestions).toHaveLength(1), { timeout: 8000 });
		return snapshot().pendingQuestions![0]!;
	};
	const finished = async () => {
		await vi.waitFor(() => expect(snapshot().thread.ownerId).toBeFalsy(), { timeout: 12000 });
		return snapshot().messages.at(-1)!.delivery!;
	};
	return { rt, id, thread, data, events, received, request, snapshot, pending, finished };
}

describe("interactive thread turns", () => {
	it("gates static ask_user instructions and capabilities by role, permission and style", () => {
		for (const permissionLevel of ["none", "write-only", "read-only", "read-write", "full-access"] as const) {
			const enabled = ["read-only", "read-write", "full-access"].includes(permissionLevel);
			expect(getPermissionTools(permissionLevel, true).includes("ask_user")).toBe(enabled);
			expect(getPermissionTools(permissionLevel, false)).not.toContain("ask_user");
			for (const interactionStyle of ["warm", "concise"] as const) {
				const config = { strategy: "auto" as const, permissionLevel, interactionStyle };
				const prompt = buildStaticSystemPrompt(config);
				expect(prompt).toBe(buildStaticSystemPrompt(config));
				expect(prompt.includes("ask_user")).toBe(enabled);
				expect(prompt.includes("update_plan")).toBe(enabled);
				expect(prompt.includes("Warm Opening & Genuine Care")).toBe(interactionStyle === "warm");
				expect(prompt).not.toMatch(/2026-|[A-Z]:[\\/]/);
				expect(prompt).toContain("strictly separate from roleplay");
				expect(prompt).toContain(
					interactionStyle === "warm" ? "Natural Live Thinking & Progress Narration" : "AI clichés",
				);
				expect(buildStaticSystemPrompt({ ...config, isSubagent: true })).not.toContain("ask_user");
			}
		}
		expect(getPermissionTools("read-only", false)).toEqual(["find", "grep", "ls", "read"]);
	});

	it.each(["edit", "qa"] as const)(
		"pauses and resumes the same %s turn through HTTP",
		async (mode) => {
			const f = await fixture(mode === "edit" ? [ask, patch, "已更新界面。"] : [ask, "已说明范围。"]);
			if (mode === "qa") f.rt.threadRuntime.setThreadRedBlueEnabled(f.id, true);
			await f.rt.threadRuntime.sendTurn(f.id, { text: "确认范围再继续" });
			const q = await f.pending();
			expect(q).toMatchObject({
				status: "pending",
				prompt: "选择实现范围？",
				context: "决定本轮改动文件。",
				options: [
					{ id: "opt_1", label: "只改界面", recommended: true },
					{ id: "opt_2", label: "包括测试" },
				],
			});
			expect(q.questionId).toMatch(/^q_/);
			expect(f.snapshot().thread).toMatchObject({ status: "waiting_approval", runPhase: "waiting_user_answer" });
			const conv = (await (await f.request(`conversations/${f.id}`)).json()) as ConversationSnapshot;
			expect(conv.pendingQuestions).toEqual([q]);
			expect(f.events.filter((e) => e.kind === "thread.question.requested").map((e) => e.data)).toEqual([
				{ question: q },
			]);
			const path = `${mode === "edit" ? "threads" : "conversations"}/${f.id}/questions/${q.questionId}`;
			for (const invalid of [
				"{",
				"{}",
				'{"selectedOptionIds":["unknown"]}',
				'{"customText":2}',
				'{"selectedOptionIds":["opt_1","opt_2"]}',
			]) {
				expect((await f.request(path, invalid)).status).toBe(400);
			}
			expect((await f.request(`threads/${f.id}/questions/missing`, "{}")).status).toBe(404);
			expect((await f.request(`conversations/missing/questions/${q.questionId}`, "{}")).status).toBe(404);
			const input = JSON.stringify({ selectedOptionIds: ["opt_1"], customText: " 保留布局 " });
			const response = await f.request(path, input);
			expect(response.status).toBe(200);
			const { question } = (await response.json()) as { question: ThreadQuestionCard };
			expect(question).toMatchObject({
				status: "answered",
				customText: "保留布局",
				turnId: q.turnId,
				answeredAt: expect.any(String),
			});
			expect(await (await f.request(path, input)).json()).toEqual({ question });
			const delivery = await f.finished();
			expect(delivery).toMatchObject({ outcome: "completed", turnId: q.turnId });
			expect(f.events.filter((e) => e.kind === "thread.question.resolved").map((e) => e.data)).toEqual([
				{ question },
			]);
			expect(f.events.filter((e) => e.kind === "thread.state").map((e) => e.data)).toContainEqual({
				thread: expect.objectContaining({ status: "running", runPhase: "thinking" }),
			});
			expect(f.snapshot().pendingQuestions).toEqual([]);
			expect(f.snapshot().checkpoints?.find((cp) => cp.turnId === q.turnId)?.coverage).toBe("complete");
			const reply = f.received.find((m) => m.role === "tool")!;
			expect(JSON.parse(String(reply.content))).toEqual({
				status: "answered",
				dismissed: false,
				selectedOptionIds: ["opt_1"],
				selectedLabels: ["只改界面"],
				customText: "保留布局",
			});
			if (mode === "edit") {
				expect(readFileSync(join(f.thread.workingDir, "page.css"), "utf8")).toContain("color: black");
				expect(delivery.suggestions?.map((s) => s.id)).toEqual(["ui", "tests", "explain"]);
				f.rt.store.insertThreadQuestion({ ...q, questionId: "before_rewind" });
				const rewound = await f.rt.threadRuntime.rewindThreadToTurn(f.id, delivery.turnId);
				expect(rewound.snapshot.pendingQuestions).toEqual([]);
				expect(f.rt.store.getThreadQuestion(f.id, "before_rewind")?.status).toBe("expired");
			} else {
				expect(delivery.suggestions?.map((s) => s.id)).toEqual(["example", "list"]);
				expect(delivery.changedFiles).toEqual([]);
				expect(f.snapshot().redBlue).toMatchObject({
					status: "waiting_changes",
					currentRevision: 0,
					checkRuns: [],
				});
			}
		},
		20000,
	);

	it("keeps live questions through another kernel's boot and resumes a multi-select answer from that kernel", async () => {
		const f = await fixture([{ ...ask, args: { ...ask.args, multiSelect: true, allowCustomText: false } }, "收到"]);
		await f.rt.threadRuntime.sendTurn(f.id, { text: "选择范围" });
		const q = await f.pending();
		const peer = createRtsKernelRuntime({ campaignsRoot: f.data, enableLlmRedCritic: false });
		cleanup.push(() => peer.close());
		expect(peer.store.listPendingThreadQuestions(f.id)).toEqual([q]);
		expect(() => peer.threadRuntime.answerQuestion(f.id, q.questionId, { customText: "其他" })).toThrow(
			"custom text",
		);
		const chosen = peer.threadRuntime.answerQuestion(f.id, q.questionId, { selectedOptionIds: ["opt_2", "opt_1"] });
		expect(chosen.status).toBe("answered");
		expect((await f.finished()).directAnswer).toBe("收到");
		expect(JSON.parse(String(f.received.find((m) => m.role === "tool")?.content))).toMatchObject({
			selectedLabels: ["包括测试", "只改界面"],
		});
		expect(f.events.filter((e) => e.kind === "thread.state").map((e) => e.data)).toContainEqual({
			thread: expect.objectContaining({ runPhase: "thinking" }),
		});
	});

	it("dismisses on abort, expires residual cards on boot and cascades deletion", async () => {
		const f = await fixture([ask]);
		await f.rt.threadRuntime.sendTurn(f.id, { text: "先询问" });
		const q = await f.pending();
		await f.rt.threadRuntime.abortThread(f.id);
		expect(f.rt.store.getThreadQuestion(f.id, q.questionId)?.status).toBe("dismissed");
		expect(f.events.filter((e) => e.kind === "thread.question.resolved")).toHaveLength(1);
		expect((await f.finished()).suggestions?.map((s) => s.id)).toEqual(["progress", "retry"]);
		f.rt.store.insertThreadQuestion({ ...q, questionId: "q_residual" });
		const recovered = createRtsKernelRuntime({ campaignsRoot: f.data, enableLlmRedCritic: false });
		cleanup.push(() => recovered.close());
		expect(recovered.store.listPendingThreadQuestions(f.id)).toEqual([]);
		expect(recovered.store.getThreadQuestion(f.id, "q_residual")).toMatchObject({
			status: "expired",
			answeredAt: expect.any(String),
		});
		expect(recovered.store.listThreadQuestions(f.id)).toHaveLength(2);
		expect(await recovered.threadRuntime.deleteThread(f.id)).toBe(true);
		expect(recovered.store.listThreadQuestions(f.id)).toEqual([]);
	});

	it.each(["worktree", "direct"] as const)(
		"tailors %s delivery suggestions using the actual write and check results",
		async (mode) => {
			const check = {
				name: process.platform === "win32" ? "powershell" : "bash",
				args: { command: "node --check missing.js" },
			};
			const f = await fixture(mode === "worktree" ? [patch, "已改"] : [patch, check, "检查未通过"], mode);
			await f.rt.threadRuntime.sendTurn(f.id, { text: "更新页面" });
			const delivery = await f.finished();
			expect(delivery.outcome).toBe("completed");
			if (mode === "direct") expect(delivery.checks).toContainEqual(expect.objectContaining({ status: "failed" }));
			expect(delivery.writeState).toBe(mode === "worktree" ? "isolated_pending_apply" : "written_to_workspace");
			expect(delivery.suggestions?.map((s) => s.id)).toEqual(
				mode === "worktree" ? ["tests", "edges", "explain"] : ["fix", "ui", "tests"],
			);
			expect(delivery.suggestions).toEqual(f.snapshot().messages.at(-1)?.delivery?.suggestions);
			for (const s of delivery.suggestions!) {
				expect(s.label).toMatch(/[\u4e00-\u9fff]/);
				expect(s.prompt).toBeTruthy();
			}
		},
		20000,
	);
});
