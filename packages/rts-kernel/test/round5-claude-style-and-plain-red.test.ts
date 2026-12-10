import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildStaticSystemPrompt, createRtsKernelRuntime, startControlPlaneServer } from "../src/index.ts";

async function createFixture(reply: string) {
	const root = mkdtempSync(join(tmpdir(), "rts-round5-"));
	const workspace = join(root, "project");
	mkdirSync(workspace);
	writeFileSync(join(workspace, "app.js"), "export const version = 1;\n");
	const rt = createRtsKernelRuntime({
		campaignsRoot: join(root, "data"),
		ecosystemUserHomeDir: root,
		enableLlmRedCritic: true,
	});
	const requests: Array<{ system: string; user: string }> = [];
	const model = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as {
			messages: Array<{ role: string; content: string | Array<{ text?: string }> }>;
		};
		const messageText = (role: string) => {
			const content = messages.filter((m) => m.role === role).at(-1)?.content;
			return typeof content === "string" ? content : (content ?? []).map((p) => p.text).join("\n");
		};
		requests.push({ system: messageText("system") || messageText("developer"), user: messageText("user") });
		res.writeHead(200, { "content-type": "text/event-stream" });
		const completion = {
			id: "r5",
			model: "mock",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: "stop" }],
		};
		res.end(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`);
	});
	onTestFinished(async () => {
		await rt.close();
		model.closeAllConnections();
		await new Promise<void>((resolve) => model.close(() => resolve()));
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});
	model.listen(0, "127.0.0.1");
	await once(model, "listening");
	const address = model.address();
	if (!address || typeof address === "string") throw new Error("Missing mock server port");
	rt.keyStore.registerCustomProvider({
		providerId: "round5",
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		modelId: "mock",
		name: "Round 5",
	});
	rt.keyStore.setApiKey("round5", "fixture-key");
	const { threadId } = rt.threadRuntime.createThread({
		workspaceId: rt.threadRuntime.mountWorkspace(workspace).workspaceId,
		mainProviderId: "round5",
		mainModelId: "mock",
	});
	return { rt, threadId, requests };
}

describe("Round 5 interaction style and critic summaries", () => {
	it("keeps Claude distinct, deterministic and limited to the primary conversation", () => {
		const options = { strategy: "auto", permissionLevel: "read-write" } as const;
		const claude = { ...options, interactionStyle: "claude" } as const;
		const prompt = buildStaticSystemPrompt(claude);
		for (const marker of [
			"## Interaction & Collaboration Style (Non-Roleplay)",
			"Natural Breathing Prose First",
			"Sincere Warmth & Anti-Sycophancy",
			"Zero AI Clichés",
			"Single Low-Pressure Question",
			"update_plan",
			"ask_user",
			"Fresh Creations vs. Existing Files",
		])
			expect(prompt).toContain(marker);
		expect(prompt).toBe(buildStaticSystemPrompt(claude));
		expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}|[a-z]:[\\/]/i);
		const warm = buildStaticSystemPrompt({ ...options, interactionStyle: "warm" });
		expect(buildStaticSystemPrompt()).toBe(warm);
		expect(buildStaticSystemPrompt(options)).toBe(warm);
		expect(prompt).not.toBe(warm);
		expect(prompt).not.toBe(buildStaticSystemPrompt({ ...options, interactionStyle: "concise" }));
		const subagent = buildStaticSystemPrompt({ ...claude, isSubagent: true });
		expect(subagent).toBe(buildStaticSystemPrompt({ ...options, isSubagent: true }));
		expect(subagent).not.toContain("Interaction & Collaboration Style");
		for (const permissionLevel of ["none", "write-only"] as const) {
			expect(buildStaticSystemPrompt({ ...claude, permissionLevel })).not.toMatch(
				/ask_user|update_plan|Fresh Creations/,
			);
		}
	});

	it("reads and updates runtime settings and rebuilds the next turn only on a style change", async () => {
		const { rt, threadId, requests } = await createFixture("收到。");
		const api = await startControlPlaneServer(rt, { host: "127.0.0.1", port: 0, authToken: "test" });
		onTestFinished(() => api.close());
		async function settings(style?: string) {
			const res = await fetch(`${api.baseUrl}/v1/runtime/settings`, {
				method: style === undefined ? "GET" : "POST",
				headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
				body: style === undefined ? undefined : JSON.stringify({ interactionStyle: style }),
			});
			expect(res.status).toBe(200);
			return ((await res.json()) as { interactionStyle: string }).interactionStyle;
		}
		async function turn(marker: string, constructions: number) {
			await rt.threadRuntime.sendTurn(threadId, { text: "请确认" });
			await vi.waitFor(() => expect(rt.store.getThread(threadId)?.status).toBe("idle"), { timeout: 10000 });
			expect(requests.at(-1)?.system).toContain(marker);
			expect(rt.threadRuntime.getSessionConstructionCount(threadId)).toBe(constructions);
		}
		expect(await settings()).toBe("warm");
		await turn("Warm Opening & Genuine Care", 1);
		expect(await settings("claude")).toBe("claude");
		expect(await settings()).toBe("claude");
		await turn("Natural Breathing Prose First", 2);
		expect(await settings("invalid")).toBe("claude");
		expect(await settings("claude")).toBe("claude");
		await turn("Natural Breathing Prose First", 2);
		expect(await settings("concise")).toBe("concise");
		expect(await settings()).toBe("concise");
		await turn("brisk, plain-spoken", 3);
		expect(await settings("warm")).toBe("warm");
		expect(await settings()).toBe("warm");
		await turn("Warm Opening & Genuine Care", 4);
	});

	it("sends the plain-Chinese impact instruction and verbatim evidence schema to the Wave 2B critic", async () => {
		const { rt, threadId, requests } = await createFixture('{"findings":[]}');
		rt.store.updateThreadRedBlueMeta(threadId, { revision: 1 });
		const review = await rt.threadRuntime.startThreadRedBlueReview(threadId);
		expect(review.checkRuns.find((run) => run.source === "wave2b")?.status).toBe("passed");
		expect(requests).toHaveLength(1);
		const prompt = requests[0]!.user;
		for (const marker of [
			"每条 summary",
			"一句简短通俗的中文大白话",
			"45 个汉字",
			"哪里坏了",
			"实际影响",
			"不要重复 filePath",
			"quote verbatim code/markup",
			"Respond ONLY with valid JSON",
			'"verifierCmd"',
		])
			expect(prompt).toContain(marker);
	});
});
