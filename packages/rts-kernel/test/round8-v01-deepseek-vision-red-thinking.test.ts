import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	createIsolatedModelRuntime,
	createRtsKernelRuntime,
	ModelVisionUnsupportedError,
	startControlPlaneServer,
} from "../src/index.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAALSURBVBhXY2BABwAAEgABp3qZbgAAAABJRU5ErkJggg==",
	"base64",
);
interface Request {
	model: string;
	messages: { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[];
	tools?: { function: { name: string } }[];
	reasoning_effort?: string;
}
type Reply = string | { name: string; args: Record<string, unknown> };

async function fixture(reply: (request: Request) => Reply | Promise<Reply> = () => "收到") {
	const root = mkdtempSync(join(tmpdir(), "rts-round8-"));
	const workspace = join(root, "project");
	const home = join(root, "home");
	mkdirSync(workspace);
	mkdirSync(home);
	writeFileSync(join(workspace, "app.js"), "export const value = 1;\n");
	const requests: Request[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body: Request = JSON.parse(Buffer.concat(chunks).toString());
		requests.push(body);
		const answer = await reply(body);
		const delta =
			typeof answer === "string"
				? { content: answer }
				: {
						tool_calls: [
							{
								index: 0,
								id: "c" + requests.length,
								type: "function",
								function: { name: answer.name, arguments: JSON.stringify(answer.args) },
							},
						],
					};
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const choice of [
			{ delta: { role: "assistant", ...delta }, finish_reason: null },
			{ delta: {}, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" },
		]) {
			res.write(
				`data: ${JSON.stringify({ id: "r8", model: body.model, object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no fixture port");
	const port = address.port;
	const rt = createRtsKernelRuntime({ campaignsRoot: join(root, "data"), ecosystemUserHomeDir: home });
	const http = await startControlPlaneServer(rt, { host: "127.0.0.1", port: 0, authToken: "test" });
	onTestFinished(async () => {
		await http.close();
		await rt.close();
		server.closeAllConnections();
		await new Promise<void>((ok) => server.close(() => ok()));
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
	async function request(path: string, data?: Record<string, unknown>) {
		const res = await fetch(http.baseUrl + path, {
			headers,
			method: data === undefined ? "GET" : "POST",
			body: data && JSON.stringify(data),
		});
		expect(res.status).toBe(200);
		return res.json();
	}
	function provider(providerId: string, modelId: string, reasoning?: boolean, supportsImages = false) {
		rt.keyStore.registerCustomProvider({
			providerId,
			baseUrl: `http://127.0.0.1:${port}/v1`,
			modelId,
			reasoning,
			supportsImages,
		});
		rt.keyStore.setApiKey(providerId, "fixture-key");
	}
	const { workspaceId } = rt.threadRuntime.mountWorkspace(workspace);
	const create = (options: Partial<Parameters<typeof rt.threadRuntime.createThread>[0]> = {}) =>
		rt.threadRuntime.createThread({
			workspaceId,
			mainProviderId: "deepseek",
			mainModelId: "deepseek-chat",
			...options,
		});
	async function wait(threadId: string) {
		await vi.waitFor(() => expect(rt.store.getThread(threadId)?.status).toBe("idle"), { timeout: 10000 });
	}
	return { rt, workspace, workspaceId, home, requests, provider, create, request, wait };
}

describe("Round 8 model selection and tool boundaries", () => {
	it("offers the same thinking depths before and after resolving discovered, preset and relay models", async () => {
		const f = await fixture();
		f.provider("relay", "relay-gpt-6", undefined);
		f.provider("ordinary", "ordinary", true);
		await f.request("/v1/providers/keys", {
			providerId: "custom",
			modelId: "opaque",
			baseUrl: f.rt.keyStore.getCustomProvider("ordinary")!.baseUrl,
			reasoning: true,
			supportsXhigh: true,
			apiKey: "fixture-key",
		});
		for (const [providerId, modelId, xhigh] of [
			["openai", "gpt-5.4", true],
			["openai", "gpt-6-new", true],
			["deepseek", "deepseek-v4-pro", true],
			["deepseek", "deepseek-v4-future", true],
			["zhipu", "glm-4.6v-flash", false],
			["custom", "opaque", true],
			["ordinary", "ordinary", false],
			["relay", "relay-gpt-6", true],
		] as const) {
			const thread = f.create({ mainProviderId: providerId, mainModelId: modelId });
			const expected = ["off", "minimal", "low", "medium", "high", ...(xhigh ? ["xhigh"] : [])];
			expect(f.rt.threadRuntime.getThreadSnapshot(thread.threadId)?.availableThinkingLevels).toEqual(expected);
			f.rt.keyStore.setApiKey(providerId, "fixture-key");
			const { model } = await createIsolatedModelRuntime({ keyStore: f.rt.keyStore, providerId, modelId });
			expect(getSupportedThinkingLevels(model)).toEqual(expected);
		}
	});

	it("sends actual Wave 2B requests to the explicit, thread, global or main model in priority order", async () => {
		const f = await fixture(() => '{"findings":[]}');
		for (const id of ["main", "red", "default", "once"]) f.provider(id, id + "-model", true);
		const thread = f.create({
			mainProviderId: "main",
			mainModelId: "main-model",
			redProviderId: "red",
			redModelId: "red-model",
			redThinkingLevel: "low",
		});
		await f.request("/v1/runtime/settings", {
			defaultRedProviderId: "default",
			defaultRedModelId: "default-model",
			defaultRedThinkingLevel: "medium",
		});
		f.rt.store.updateThreadRedBlueMeta(thread.threadId, { revision: 1 });
		async function review(id: string, effort?: string, override = {}) {
			const { redBlue } = await f.request("/v1/conversations/" + thread.threadId + "/red-blue/start", {
				wait: true,
				changedPaths: ["app.js"],
				enableLlmRedCritic: true,
				...override,
			});
			expect(redBlue.criticProviderId).toBe(id);
			expect(redBlue.criticModelId).toBe(id + "-model");
			expect(redBlue.checkRuns.findLast((run: { source: string }) => run.source === "wave2b")?.status).toBe(
				"passed",
			);
			expect(f.requests.at(-1)?.model).toBe(id + "-model");
			if (effort) expect(f.requests.at(-1)?.reasoning_effort).toBe(effort);
		}
		await review("once", "high", { redProviderId: "once", redModelId: "once-model", redThinkingLevel: "high" });
		await review("red", "low");
		f.rt.threadRuntime.updateThreadConfig(thread.threadId, {
			redProviderId: null,
			redModelId: null,
			redThinkingLevel: null,
		});
		expect(f.rt.store.getThread(thread.threadId)?.redProviderId).toBeNull();
		await review("default", "medium");
		const cleared = await f.request("/v1/runtime/settings", {
			defaultRedProviderId: "",
			defaultRedModelId: null,
			defaultRedThinkingLevel: "",
		});
		expect(cleared.defaultRedModelId).toBeNull();
		await review("main");
	});

	it("routes attachments only to the selected vision model and sends its observations to DeepSeek", async () => {
		const f = await fixture((req) => (req.model === "glm-4v-flash" ? "右下角有红色按钮" : "已检查"));
		f.provider("deepseek", "deepseek-chat", false);
		f.provider("zhipu", "glm-4v-flash", false, true);
		const { threadId } = f.create();
		const att = f.rt.threadRuntime.uploadThreadAttachment(threadId, { bytes: png, originalName: "ui.png" });
		const turn = { text: "按钮在哪里？", attachmentIds: [att.attachmentId] };
		await expect(f.rt.threadRuntime.sendTurn(threadId, turn)).rejects.toBeInstanceOf(ModelVisionUnsupportedError);
		await f.request("/v1/runtime/settings", { visionBridgeEnabled: true });
		expect(f.rt.threadRuntime.getThreadSnapshot(threadId)?.modelCapabilities).toMatchObject({
			supportsImages: false,
			visionBridgeAvailable: true,
			visionBridgeModel: "zhipu/glm-4v-flash",
		});
		await f.rt.threadRuntime.sendTurn(threadId, turn);
		await f.wait(threadId);
		expect(f.requests.map((req) => req.model)).toEqual(["glm-4v-flash", "deepseek-chat"]);
		expect(JSON.stringify(f.requests[0].messages)).toContain("data:image/png;base64,");
		expect(f.requests[0].tools ?? []).toHaveLength(0);
		const main = JSON.stringify(f.requests[1].messages);
		expect(main).toContain("<attached_image_vision_analysis");
		expect(main).toContain("右下角有红色按钮");
		expect(main).not.toContain("data:image/");
		expect(f.rt.store.listThreadMessages(threadId).find((m) => m.role === "user")?.content).toBe(turn.text);
	});

	it("invokes analyze_image on a workspace file and blocks traversal before the vision request", async () => {
		let path = "ui.png";
		const f = await fixture((req) =>
			req.model === "glm-4v-flash"
				? "左侧有标题"
				: req.messages.at(-1)?.role === "tool"
					? "完成"
					: { name: "analyze_image", args: { path, question: "看到了什么？" } },
		);
		f.provider("deepseek", "deepseek-chat", false);
		f.provider("zhipu", "glm-4v-flash", false, true);
		writeFileSync(join(f.workspace, "ui.png"), png);
		await f.request("/v1/runtime/settings", {
			visionBridgeEnabled: true,
			visionProviderId: "zhipu",
			visionModelId: "glm-4v-flash",
		});
		const { threadId } = f.create({ permissionLevel: "read-only" });
		await f.rt.threadRuntime.sendTurn(threadId, { text: "看一下图片" });
		await f.wait(threadId);
		expect(f.requests.map((req) => req.model)).toEqual(["deepseek-chat", "glm-4v-flash", "deepseek-chat"]);
		expect(JSON.stringify(f.requests.at(-1)?.messages.at(-1))).toContain("左侧有标题");
		path = "../ui.png";
		await f.rt.threadRuntime.sendTurn(threadId, { text: "检查另一个路径" });
		await f.wait(threadId);
		expect(f.requests.filter((req) => req.model === "glm-4v-flash")).toHaveLength(1);
		expect(JSON.stringify(f.requests.at(-1)?.messages.at(-1))).toMatch(/traversal|escape/i);
	});

	it("keeps built-in and project skills visible while disabling host resources across API and sessions", async () => {
		const f = await fixture();
		f.provider("deepseek", "deepseek-chat", false);
		for (const [root, source, name] of [
			[f.home, ".codex", "local-codex"],
			[f.home, ".claude", "local-claude"],
			[f.workspace, ".agents", "project-skill"],
		]) {
			const dir = join(root, source, "skills", name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: fixture ${name}\n---\n\n${name}\n`);
		}
		const endpoint = "/v1/workspaces/" + f.workspaceId + "/ecosystem";
		const { manifest: before } = await f.request(endpoint);
		expect(before.skills.map((s: { name: string }) => s.name)).toEqual(
			expect.arrayContaining(["local-codex", "local-claude"]),
		);
		await f.request("/v1/runtime/settings", { includeUserLocalEcosystem: false });
		const { manifest } = await f.request(endpoint);
		expect(manifest.skills.map((s: { qualifiedName: string }) => s.qualifiedName)).toEqual(
			expect.arrayContaining(
				[
					"deep-thinking-harness",
					"deepseek-vision-bridge",
					"frontend-craft-aesthetic",
					"systematic-debugging",
					"verification-before-delivery",
				].map((n) => "builtin:" + n),
			),
		);
		expect(manifest.skills.some((s: { scope: string }) => s.scope === "user")).toBe(false);
		expect(manifest.mcpServers).toHaveLength(0);
		f.rt.ecosystemStore.setOverride(f.workspace, "skill:builtin:deep-thinking-harness", { enabled: false });
		const { threadId } = f.create();
		await f.rt.threadRuntime.sendTurn(threadId, { text: "查看可用技能" });
		await f.wait(threadId);
		const prompt = JSON.stringify(f.requests.at(-1)?.messages);
		expect(prompt).toContain("project-skill");
		expect(prompt).toContain("deepseek-vision-bridge");
		expect(prompt).not.toMatch(/local-codex|local-claude|deep-thinking-harness/);
	});

	it("enforces only/auto/ultra on actual tool schemas and reports a running child", async () => {
		let done!: () => void;
		const hold = new Promise<void>((resolve) => {
			done = resolve;
		});
		let delegate = false;
		const f = await fixture(async (req) => {
			if (req.model === "child") {
				await hold;
				return "检查完成";
			}
			if (delegate && req.messages.at(-1)?.role !== "tool")
				return { name: "delegate_subagent", args: { role: "review", objective: "核对文件" } };
			return "收到";
		});
		f.provider("deepseek", "deepseek-chat", false);
		f.provider("child", "child");
		await f.request("/v1/runtime/settings", { maxConcurrentSubagents: 1 });
		const { threadId } = f.create({ strategy: "only", subProviderId: "child", subModelId: "child" });
		for (const strategy of ["only", "auto", "ultra"] as const) {
			f.rt.threadRuntime.updateThreadConfig(threadId, { strategy });
			await f.rt.threadRuntime.sendTurn(threadId, { text: "查看工具" });
			await f.wait(threadId);
			const names = f.requests.at(-1)?.tools?.map((t) => t.function.name);
			for (const name of ["delegate_subagent", "run_parallel_sectors"])
				expect(names?.includes(name)).toBe(strategy !== "only");
			expect(names).toContain("ask_user");
		}
		delegate = true;
		try {
			await f.rt.threadRuntime.sendTurn(threadId, { text: "请分工核对" });
			await vi.waitFor(() => expect(f.requests.at(-1)?.model).toBe("child"), { timeout: 10000 });
			expect(await f.request("/v1/runtime/settings")).toMatchObject({
				activeSubagentsCount: 1,
				maxConcurrentSubagents: 1,
			});
		} finally {
			done();
		}
		await f.wait(threadId);
		expect((await f.request("/v1/runtime/settings")).activeSubagentsCount).toBe(0);
	});
});
