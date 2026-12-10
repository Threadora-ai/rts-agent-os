import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { createRtsKernelRuntime, type RuntimeBrowserProbe, startControlPlaneServer } from "../../src/index.ts";

interface Request {
	model: string;
	messages: { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[];
	tools?: { function: { name: string } }[];
	reasoning_effort?: string;
}
export const truncatedStream = Symbol("truncated stream");
type Reply = string | number | typeof truncatedStream | { name: string; args: Record<string, unknown> };

export async function fixture(
	reply: (request: Request) => Reply | Promise<Reply> = () => "收到",
	runtimeBrowserProbe?: RuntimeBrowserProbe,
) {
	const root = mkdtempSync(join(tmpdir(), "rts-round9-"));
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
		if (typeof answer === "number") {
			res.writeHead(answer, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `HTTP ${answer} rate limit` } }));
			return;
		}
		if (answer === truncatedStream) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n');
			return;
		}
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
				`data: ${JSON.stringify({ id: "r9", usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }, model: body.model, object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no fixture port");
	const port = address.port;
	const rt = createRtsKernelRuntime({
		runtimeBrowserProbe,
		campaignsRoot: join(root, "data"),
		ecosystemUserHomeDir: home,
	});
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
			cost: { input: 1_000_000, output: 2_000_000, cacheRead: 0, cacheWrite: 0 },
			supportsImages,
		});
		rt.keyStore.setApiKey(providerId, "fixture-key");
	}
	provider("main", "main");
	const { workspaceId } = rt.threadRuntime.mountWorkspace(workspace);
	const create = (options: Partial<Parameters<typeof rt.threadRuntime.createThread>[0]> = {}) =>
		rt.threadRuntime.createThread({
			workspaceId,
			mainProviderId: "main",
			mainModelId: "main",
			...options,
		});
	async function wait(threadId: string) {
		await vi.waitFor(() => expect(rt.store.getThread(threadId)?.status).toBe("idle"), { timeout: 10000 });
	}
	return { rt, http, root, workspace, workspaceId, home, requests, provider, create, request, wait };
}
