import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
	BarracksRegistry,
	buildStaticSystemPrompt,
	createDefaultSquadPreset,
	createRtsKernelRuntime,
	EconomyPowerGovernor,
	type RedBlueCheckRun,
	type RedBlueStreamDeltaPayload,
	RuntimeKeyStore,
	SqliteStore,
	startControlPlaneServer,
	ThreadRuntime,
} from "../src/index.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

function workspace() {
	const root = mkdtempSync(join(tmpdir(), "rts-round4-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const ws = join(root, "ws");
	mkdirSync(ws);
	writeFileSync(join(ws, "sample.json"), '{"saveFeedback":false}');
	writeFileSync(join(ws, "sample.test.mjs"), 'import test from "node:test"; test("sample", () => {});\n');
	return { ws, root };
}

describe("Round 4 live Red-Blue review", () => {
	it("streams the real critic to both live sockets and gives Blue current evidence without rewriting the user message", async () => {
		const { ws, root } = workspace();
		const skillDir = join(ws, ".agents", "skills", "audit-probe");
		const skillFile = join(skillDir, "SKILL.md");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(skillFile, "---\nname: audit-probe\ndescription: Test fixture from 2026-12-09\n---\nProbe.\n");
		const rt = createRtsKernelRuntime({
			campaignsRoot: join(root, "data"),
			ecosystemUserHomeDir: join(root, "home"),
			enableLlmRedCritic: true,
		});
		cleanup.push(() => rt.close());
		const prompts: string[] = [];
		const systemPrompts: string[] = [];
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let requestIndex = 0;
		let holdBlue: Promise<void> | undefined;
		const model = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const body = JSON.parse(Buffer.concat(chunks).toString()) as {
				messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
			};
			const index = ++requestIndex;
			const content = body.messages.filter((m) => m.role === "user").at(-1)!.content;
			const system = body.messages.find((m) => m.role === "system" || m.role === "developer")?.content;
			systemPrompts.push(typeof system === "string" ? system : (system ?? []).map((part) => part.text).join("\n"));
			prompts.push(typeof content === "string" ? content : content.map((part) => part.text ?? "").join("\n"));
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const send = (delta: Record<string, unknown>, finish_reason: string | null = null) => {
				res.write(
					`data: ${JSON.stringify({ id: `chatcmpl-${index}`, model: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
				);
			};
			if (index === 1) {
				send({ role: "assistant", reasoning_content: "正在核对" });
				send({ reasoning_content: "审查证据。" });
				send({
					tool_calls: [
						{
							index: 0,
							id: "read_json",
							type: "function",
							function: { name: "read", arguments: JSON.stringify({ path: "sample.json" }) },
						},
					],
				});
				send({}, "tool_calls");
			} else if (index === 2) {
				send({ role: "assistant", content: '{"find' });
				send({ content: 'ings":' });
				await hold;
				send({ content: "[]}" });
				send({}, "stop");
			} else {
				if (holdBlue) await holdBlue;
				send({ role: "assistant", content: "已确认当前审查状态。" });
				send({}, "stop");
			}
			res.end("data: [DONE]\n\n");
		});
		model.listen(0, "127.0.0.1");
		await once(model, "listening");
		cleanup.push(
			() =>
				new Promise<void>((resolve) => {
					release();
					model.closeAllConnections();
					model.close(() => resolve());
				}),
		);
		const address = model.address();
		if (!address || typeof address === "string") throw new Error("Missing mock port");
		rt.keyStore.registerCustomProvider({
			providerId: "mock4",
			name: "Mock",
			modelId: "mock",
			modelName: "Mock",
			baseUrl: `http://127.0.0.1:${address.port}/v1`,
			reasoning: false,
			supportsImages: false,
		});
		rt.keyStore.setApiKey("mock4", "test");
		const { threadId } = rt.threadRuntime.createThread({
			workspaceId: rt.threadRuntime.mountWorkspace(ws).workspaceId,
			mainProviderId: "mock4",
			mainModelId: "mock",
		});
		// A previous UX finding stays open until its behavioral verifier actually passes.
		rt.store.upsertThreadFinding(threadId, {
			findingId: "sample-save-feedback",
			campaignId: threadId,
			wave: 2,
			source: "wave2b",
			category: "interaction_ux",
			severity: "P1",
			fingerprint: "save-feedback",
			revision: 1,
			sectorId: "main",
			filePath: "sample.json",
			lineStart: 1,
			summary: "保存后没有可见反馈",
			evidence: '"saveFeedback":false',
			status: "open",
		});
		rt.store.updateThreadRedBlueMeta(threadId, { revision: 1 });
		const api = await startControlPlaneServer(rt, { host: "127.0.0.1", port: 0, authToken: "test" });
		cleanup.push(() => api.close());
		type Frame = {
			kind: string;
			seq?: number;
			data: { delta?: RedBlueStreamDeltaPayload; checkRun?: RedBlueCheckRun };
		};
		const streams = await Promise.all(
			["threads", "conversations"].map(async (route) => {
				const socket = new WebSocket(`${api.wsBaseUrl}/v1/${route}/${threadId}/events?token=test`);
				const frames: Frame[] = [];
				socket.on("message", (msg) => frames.push(JSON.parse(msg.toString()) as Frame));
				await once(socket, "open");
				cleanup.push(() => socket.terminate());
				return frames;
			}),
		);
		const review = rt.threadRuntime.startThreadRedBlueReview(threadId);
		try {
			await vi.waitFor(
				() => {
					for (const frames of streams) {
						expect(
							frames
								.filter((f) => f.data.delta?.kind === "text")
								.map((f) => f.data.delta?.delta)
								.join(""),
						).toBe('{"findings":');
						expect(frames.some((f) => f.data.delta?.done)).toBe(false);
					}
				},
				{ timeout: 12000 },
			);
		} finally {
			release();
		}
		const reviewed = await review;
		const finding = reviewed.findings.find((f) => f.filePath === "sample.json" && f.status === "open")!;
		expect(finding).toBeDefined();
		await vi.waitFor(() => {
			for (const frames of streams) {
				expect(frames.filter((f) => f.data.delta?.done)).toHaveLength(1);
				for (const run of reviewed.checkRuns) {
					expect(
						frames.some(
							(f) => f.data.checkRun?.checkRunId === run.checkRunId && f.data.checkRun.status === run.status,
						),
					).toBe(true);
				}
			}
		});
		for (const frames of streams) {
			const streamed = frames.filter((f) => f.kind === "thread.redblue.delta");
			const deltas = streamed.map((f) => f.data.delta!);
			expect(streamed.every((f) => f.seq === undefined)).toBe(true);
			expect(
				deltas
					.filter((d) => d.kind === "thinking")
					.map((d) => d.delta)
					.join(""),
			).toBe("正在核对审查证据。");
			expect(deltas).toContainEqual(
				expect.objectContaining({ kind: "tool", toolName: "read", toolSummary: "sample.json" }),
			);
			expect(
				deltas
					.filter((d) => d.kind === "text")
					.map((d) => d.delta)
					.join(""),
			).toBe('{"findings":[]}');
			expect(deltas.at(-1)).toMatchObject({ conversationId: threadId, revision: 1, round: 1, done: true });
			const check = deltas[0]!.checkRunId;
			expect(deltas.every((d) => d.checkRunId === check && d.reviewRunId === deltas[0]!.reviewRunId)).toBe(true);
			expect(
				frames.findIndex((f) => f.data.checkRun?.checkRunId === check && f.data.checkRun.status === "running"),
			).toBeLessThan(frames.indexOf(streamed[0]!));
			for (const run of reviewed.checkRuns.filter((c) => c.status !== "skipped" && c.status !== "not_applicable")) {
				const statuses = frames
					.filter((f) => f.data.checkRun?.checkRunId === run.checkRunId)
					.map((f) => f.data.checkRun!.status);
				expect(statuses[0]).toBe("running");
				expect(statuses.at(-1)).toBe(run.status);
			}
		}
		expect(rt.store.listThreadEventsAfter(threadId, 0).some((e) => e.kind === "thread.redblue.delta")).toBe(false);
		expect(rt.store.listConversationEventsAfter(threadId, 0).some((e) => e.kind === "thread.redblue.delta")).toBe(
			false,
		);

		const question = "红方审查问题你有修改过吗？";
		await rt.threadRuntime.sendTurn(threadId, { text: question });
		await vi.waitFor(() => expect(rt.store.getThread(threadId)?.status).toBe("idle"), { timeout: 8000 });
		const prompt = prompts.at(-1)!;
		expect(systemPrompts.at(-1)).toContain("audit-probe");
		expect(systemPrompts.at(-1)).not.toMatch(/\d{4}-\d{2}-\d{2}|[a-z]:[\\/]/i);
		expect(prompt).toContain(`<location>${skillFile}</location>`);
		expect(prompt).toContain("Test fixture from 2026-12-09");
		for (const value of [
			"[Active Red-Blue Review Status]",
			`status: ${reviewed.status}`,
			finding.findingId,
			finding.filePath,
			`openFindings: ${reviewed.findings.filter((f) => f.status === "open").length} | repairedCount: 0`,
			"NOT YET FIXED",
			question,
		])
			expect(prompt).toContain(value);
		expect(
			rt.threadRuntime
				.getThreadSnapshot(threadId)
				?.messages.filter((m) => m.role === "user")
				.at(-1)?.content,
		).toBe(question);

		await rt.threadRuntime.sendTurn(threadId, {
			text: "请解释",
			replyToFindingId: finding.findingId,
			redBlueEnabled: false,
		});
		await vi.waitFor(() => expect(rt.store.getThread(threadId)?.status).toBe("idle"), { timeout: 8000 });
		const linked = prompts.at(-1)!;
		expect(linked).toContain("redBlueEnabled: false");
		expect(linked).toContain("[Red-Blue Finding Context]");
		expect(linked.split(finding.findingId)).toHaveLength(2);

		for (const mode of ["queue", "steer"] as const) {
			let resume!: () => void;
			holdBlue = new Promise<void>((resolve) => {
				resume = resolve;
			});
			const activeText = `等待补充 ${mode}`;
			const followUp = `核对红方的状态 ${mode}`;
			try {
				await rt.threadRuntime.sendTurn(threadId, { text: activeText });
				await vi.waitFor(() => expect(prompts.at(-1)).toContain(activeText));
				await rt.threadRuntime.sendTurn(threadId, { text: followUp, mode });
			} finally {
				resume();
				holdBlue = undefined;
			}
			await vi.waitFor(() => expect(rt.store.getThread(threadId)?.status).toBe("idle"), { timeout: 8000 });
			expect(prompts.at(-1)).toContain(followUp);
			expect(prompts.at(-1)).toContain(finding.findingId);
			expect(
				rt.store
					.listThreadMessages(threadId)
					.filter((m) => m.role === "user")
					.at(-1)?.content,
			).toBe(followUp);
		}
	});

	it.each(["error", "cancel"] as const)(
		"flushes buffered output and closes the stream once on %s",
		async (outcome) => {
			const { ws, root } = workspace();
			const store = new SqliteStore(join(root, "test.sqlite"));
			let entered!: () => void;
			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const runtime = new ThreadRuntime({
				dataRoot: root,
				store,
				keyStore: new RuntimeKeyStore(),
				barracks: new BarracksRegistry(createDefaultSquadPreset("local", "mock"), store),
				governor: new EconomyPowerGovernor(store, () => {}),
				enableLlmRedCritic: true,
				redBlueWorkerFactory: () => ({
					run: async (assignment, signal) => {
						assignment.onStreamDelta?.({ kind: "text", delta: "one" });
						assignment.onStreamDelta?.({ kind: "text", delta: "two" });
						entered();
						if (outcome === "cancel")
							await new Promise<void>((resolve) =>
								signal.addEventListener("abort", () => resolve(), { once: true }),
							);
						throw new Error("mock worker stopped");
					},
				}),
			});
			cleanup.push(async () => {
				await runtime.closeAll();
				store.close();
			});
			const { threadId } = runtime.createThread({ workspaceId: runtime.mountWorkspace(ws).workspaceId });
			store.updateThreadRedBlueMeta(threadId, { revision: 1 });
			const deltas: RedBlueStreamDeltaPayload[] = [];
			cleanup.push(
				runtime.subscribeEvents((e) => {
					if (e.kind === "thread.redblue.delta")
						deltas.push((e.data as { delta: RedBlueStreamDeltaPayload }).delta);
				}),
			);
			const review = runtime.startThreadRedBlueReview(threadId);
			await started;
			if (outcome === "cancel") await runtime.cancelThreadRedBlueReview(threadId);
			await review;
			expect(deltas.map((d) => (d.done ? "done" : d.delta))).toEqual(["onetwo", "done"]);
			expect(store.listRedBlueCheckRuns(threadId).find((c) => c.source === "wave2b")?.status).toBe(
				outcome === "cancel" ? "cancelled" : "error",
			);
		},
	);

	it("keeps the fresh-creation guidance static and scoped to eligible primary sessions", () => {
		for (const interactionStyle of ["warm", "concise"] as const) {
			const config = { strategy: "auto" as const, permissionLevel: "read-write" as const, interactionStyle };
			const prompt = buildStaticSystemPrompt(config);
			const rule = interactionStyle === "warm" ? "Fresh Creations vs. Existing Files" : "same-named draft";
			for (const marker of [
				"## Interaction & Collaboration Style (Non-Roleplay)",
				"strictly separate from roleplay",
				"update_plan",
				"ask_user",
				rule,
			])
				expect(prompt).toContain(marker);
			expect(prompt.indexOf(rule)).toBeGreaterThan(prompt.indexOf("ask_user"));
			expect(prompt).toBe(buildStaticSystemPrompt(config));
			expect(prompt).not.toMatch(/\b20\d\d-\d\d|[a-z]:[\\/]/i);
			expect(buildStaticSystemPrompt({ ...config, isSubagent: true })).not.toContain(rule);
			expect(buildStaticSystemPrompt({ ...config, permissionLevel: "none" })).not.toContain(rule);
		}
	});
});
