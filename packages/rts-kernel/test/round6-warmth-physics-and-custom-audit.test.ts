import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	buildStaticSystemPrompt,
	createIsolatedModelRuntime,
	createRtsKernelRuntime,
	RuntimeKeyStore,
	resolveModelInputCapabilities,
	startControlPlaneServer,
	type ThreadRedBlueState,
} from "../src/index.ts";

describe("Round 6 warmth, physics and targeted review", () => {
	it("keeps the Claude handoff self-contained and static after the desktop folds intermediate steps", () => {
		const options = { strategy: "auto", permissionLevel: "read-write", interactionStyle: "claude" } as const;
		const prompt = buildStaticSystemPrompt(options);
		for (const marker of [
			"## Interaction & Collaboration Style (Non-Roleplay)",
			"Natural Breathing Prose First",
			"Sincere Warmth & Anti-Sycophancy",
			"Zero AI Clichés",
			"Single Low-Pressure Question",
			"update_plan",
			"ask_user",
			"Fresh Creations vs. Existing Files",
			"Gentle Spoken Cadence",
			"Post-Collapse Complete Final Reply",
			"3–4",
			"file_link_base",
			"## File Delivery Contract (Mandatory)",
		])
			expect(prompt).toContain(marker);
		expect(prompt).toBe(buildStaticSystemPrompt(options));
		expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}|[a-z]:[\\/]/i);
		expect(buildStaticSystemPrompt({ ...options, isSubagent: true })).not.toMatch(
			/Interaction & Collaboration Style|Gentle Spoken Cadence|Post-Collapse Complete Final Reply/,
		);
		expect(buildStaticSystemPrompt()).not.toContain("Post-Collapse Complete Final Reply");
	});

	it("infers discovered models' capabilities and keeps sibling models when registering a new ID", async () => {
		const keys = new RuntimeKeyStore();
		for (const [provider, id, images] of [
			["openai", "gpt-5.5", true],
			["anthropic", "claude-sonnet-4-7", true],
			["google", "gemini-3.0-pro", true],
			["deepseek", "deepseek-v4.2", false],
		] as const) {
			const input = images ? ["text", "image"] : ["text"];
			expect(resolveModelInputCapabilities(keys, provider, id)).toEqual({
				input,
				supportsImages: images,
				fingerprint: ["inferred", provider, id, input.join(",")].join("|"),
			});
		}
		keys.setApiKey("deepseek", "fixture-key");
		const { modelRuntime, model } = await createIsolatedModelRuntime({
			keyStore: keys,
			providerId: "deepseek",
			modelId: "deepseek-v4.2",
		});
		expect(model).toMatchObject({
			reasoning: true,
			input: ["text"],
			contextWindow: 128_000,
			maxTokens: 32_768,
			compat: {
				supportsStore: false,
				maxTokensField: "max_tokens",
				supportsStrictMode: true,
				thinkingFormat: "deepseek",
				requiresReasoningContentOnAssistantMessages: true,
			},
		});
		expect(modelRuntime.getModel("deepseek", "deepseek-chat")).toBeDefined();
		keys.setApiKey("openai", "fixture-key");
		const baseline = await createIsolatedModelRuntime({ keyStore: keys, providerId: "openai", modelId: "gpt-4.1" });
		const expanded = await createIsolatedModelRuntime({
			keyStore: keys,
			providerId: "openai",
			modelId: "gpt-5-round6-fixture",
			baseUrl: "http://127.0.0.1/v1",
		});
		expect(expanded.model).toMatchObject({ api: "openai-responses", reasoning: true, input: ["text", "image"] });
		for (const sibling of baseline.modelRuntime.getModels("openai")) {
			expect(expanded.modelRuntime.getModel("openai", sibling.id)).toMatchObject({
				id: sibling.id,
				input: sibling.input,
				maxTokens: sibling.maxTokens,
			});
		}
	});

	it("runs a Chinese visual audit and carries a targeted recheck from HTTP to the critic, evidence and history", async () => {
		const root = mkdtempSync(join(tmpdir(), "rts-round6-"));
		const workspace = join(root, "workspace");
		mkdirSync(workspace);
		const evidence = "bike.style.transform = 'translateX(0px)';";
		writeFileSync(join(workspace, "scene.js"), evidence + "\n");
		const rt = createRtsKernelRuntime({
			campaignsRoot: join(root, "data"),
			ecosystemUserHomeDir: root,
			enableLlmRedCritic: true,
		});
		const requests: string[] = [];
		const focus = "[User-Specified Inspection Question — Mandatory Focus]";
		const question = "为什么在原地骑车？";
		const finding = {
			filePath: "scene.js",
			lineStart: 1,
			severity: "P1",
			evidence,
			summary: "车轮在转，车身却一直停在原地。",
		};
		const llm = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const body = JSON.parse(Buffer.concat(chunks).toString()) as {
				messages: Array<{ role: string; content: string | Array<{ text?: string }> }>;
			};
			const content = body.messages.filter((m) => m.role === "user").at(-1)!.content;
			const prompt = typeof content === "string" ? content : content.map((part) => part.text).join("\n");
			requests.push(prompt);
			const findings = prompt.includes(focus)
				? [finding, { ...finding, summary: "未经核实", evidence: "absent fixture line" }]
				: [];
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = {
				id: "round6",
				model: "mock",
				object: "chat.completion.chunk",
				choices: [
					{ index: 0, delta: { role: "assistant", content: JSON.stringify({ findings }) }, finish_reason: "stop" },
				],
			};
			res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
		});
		onTestFinished(async () => {
			await rt.close();
			llm.closeAllConnections();
			await new Promise<void>((resolve) => llm.close(() => resolve()));
			rmSync(root, { recursive: true, force: true, maxRetries: 5 });
		});
		llm.listen(0, "127.0.0.1");
		await once(llm, "listening");
		const addr = llm.address();
		if (!addr || typeof addr === "string") throw new Error("Missing fixture port");
		rt.keyStore.registerCustomProvider({
			providerId: "round6",
			modelId: "mock",
			baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		});
		rt.keyStore.setApiKey("round6", "test");
		const { threadId } = rt.threadRuntime.createThread({
			workspaceId: rt.threadRuntime.mountWorkspace(workspace).workspaceId,
			mainProviderId: "round6",
			mainModelId: "mock",
		});
		rt.store.updateThreadRedBlueMeta(threadId, { revision: 1 });
		const api = await startControlPlaneServer(rt, { host: "127.0.0.1", port: 0, authToken: "test" });
		onTestFinished(() => api.close());
		async function review(action: string, goal: string, customAuditPrompt?: string) {
			const res = await fetch(`${api.baseUrl}/v1/conversations/${threadId}/red-blue/${action}`, {
				method: "POST",
				headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
				body: JSON.stringify({ wait: true, goal, customAuditPrompt }),
			});
			expect(res.status).toBe(200);
			const { redBlue } = (await res.json()) as { redBlue: ThreadRedBlueState };
			return redBlue;
		}
		await review("start", "帮我画一个鹈鹕骑自行车", "   ");
		expect(requests[0]).toContain("(5) physical commonsense & motion realism");
		expect(requests[0]).toContain("原地骑车");
		expect(requests[0]).not.toContain(focus);
		const result = await review("recheck", "核查", `  ${question}  `);
		expect(requests[1]).toContain(focus);
		expect(requests[1]).toContain(question);
		expect(requests[1]).toContain("Even on Round 2+");
		expect(requests[1]).not.toContain("(5) physical commonsense");
		const directive = result.messages.find((m) => m.text.includes(question));
		expect(directive).toMatchObject({
			round: 2,
			side: "red",
			phase: "progress",
			text: `已按你的纠察问题展开定向核查：「${question}」`,
		});
		expect(result.checkRuns.find((c) => c.round === 2 && c.source === "wave2b")?.reviewRunId).toBe(
			directive?.reviewRunId,
		);
		expect(result.findings).toContainEqual(expect.objectContaining({ ...finding, status: "open" }));
		expect(result.findings.some((f) => f.summary === "未经核实")).toBe(false);
		expect(rt.threadRuntime.getThreadSnapshot(threadId)?.redBlue?.messages).toContainEqual(directive);
		writeFileSync(join(workspace, "layout.CSS"), ".wheel { display: block; }\n");
		const long = await review("start", "核查", "字".repeat(601));
		expect(requests[2]).toContain("(5) physical commonsense");
		expect(requests[2]).toContain("字".repeat(600));
		expect(requests[2]).not.toContain("字".repeat(601));
		expect(long.messages.some((m) => m.text.includes("字".repeat(601)))).toBe(false);
	});
});
