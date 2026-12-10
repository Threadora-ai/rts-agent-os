import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildEcosystemSessionBundle,
	buildStaticSystemPrompt,
	createRtsKernelRuntime,
	expandSlashCommand,
	extractWorkspaceRelativePathsFromText,
	formatStaticSessionHooksText,
	importEcosystemBundle,
	MAX_CONTEXT_ENVELOPE_BYTES,
	parseCommandArgs,
	type RtsKernelRuntime,
	selectEcosystemRules,
	startControlPlaneServer,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let i = 0; i < 256; i += 1) {
		let c = i;
		for (let k = 0; k < 8; k += 1) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		t[i] = c >>> 0;
	}
	return t;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries: Array<{ name: string; data: Buffer | string }>): Buffer {
	const localChunks: Buffer[] = [];
	const cdChunks: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, "utf8");
		const uncompBuf = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
		const compBuf = deflateRawSync(uncompBuf);
		const crc = crc32(uncompBuf);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compBuf.length, 18);
		local.writeUInt32LE(uncompBuf.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		localChunks.push(local, nameBuf, compBuf);

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(0x031e, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0x800, 8);
		cd.writeUInt16LE(8, 10);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(compBuf.length, 20);
		cd.writeUInt32LE(uncompBuf.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		cdChunks.push(cd, nameBuf);
		offset += local.length + nameBuf.length + compBuf.length;
	}

	const cdBuf = Buffer.concat(cdChunks);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (part && typeof part === "object" && "text" in part) {
					return String((part as { text?: unknown }).text ?? "");
				}
				return "";
			})
			.join("\n");
	}
	return "";
}

interface MockLlmCall {
	systemText: string;
	userTexts: string[];
	toolNames: string[];
	toolResults: string[];
	isCompaction: boolean;
}

function startMockLlmServer(
	handler: (
		call: MockLlmCall,
		index: number,
	) => {
		assistantText?: string;
		toolCall?: { id: string; name: string; args: Record<string, unknown> };
	},
) {
	const recorded: MockLlmCall[] = [];
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			model?: string;
			stream?: boolean;
			messages?: Array<{ role?: string; content?: unknown }>;
			tools?: Array<{ function?: { name?: string } }>;
		};
		const messages = parsed.messages ?? [];
		const systemMsg = messages.find((m) => m.role === "system" || m.role === "developer");
		const userTexts = messages.filter((m) => m.role === "user").map((m) => messageText(m.content));
		const toolResults = messages.filter((m) => m.role === "tool").map((m) => messageText(m.content));
		const toolNames = (parsed.tools ?? []).map((t) => t.function?.name ?? "").filter((n) => n.length > 0);
		const joined = messages.map((m) => messageText(m.content)).join("\n");
		const isCompaction =
			joined.includes("<conversation>") &&
			(joined.toLowerCase().includes("summar") || joined.includes("The messages above are a conversation"));

		const entry: MockLlmCall = {
			systemText: messageText(systemMsg?.content ?? ""),
			userTexts,
			toolNames,
			toolResults,
			isCompaction,
		};
		const idx = recorded.length;
		recorded.push(entry);

		const plan = handler(entry, idx);
		const textReply = plan.assistantText ?? (isCompaction ? "## Summary\nPreserved state." : "MOCK_OK");

		if (parsed.stream === false) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: `cmpl-${idx}`,
					object: "chat.completion",
					created: 1700000000,
					model: parsed.model ?? "mock-model",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: textReply },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
				}),
			);
			return;
		}

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const send = (obj: unknown) => {
			if (!res.writableEnded && !res.destroyed) {
				res.write(`data: ${JSON.stringify(obj)}\n\n`);
			}
		};

		if (plan.toolCall) {
			send({
				id: `cmpl-tool-${idx}`,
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
										arguments: JSON.stringify(plan.toolCall.args),
									},
								},
							],
						},
						finish_reason: null,
					},
				],
			});
			send({
				id: `cmpl-tool-${idx}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 110, completion_tokens: 15, total_tokens: 125 },
			});
		} else {
			send({
				id: `cmpl-text-${idx}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: { role: "assistant", content: textReply }, finish_reason: null }],
			});
			send({
				id: `cmpl-text-${idx}`,
				object: "chat.completion.chunk",
				created: 1700000000,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 120, completion_tokens: 25, total_tokens: 145 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});

	return {
		recorded,
		async listen(): Promise<string> {
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			const addr = server.address() as { port: number };
			return `http://127.0.0.1:${addr.port}/v1`;
		},
		async close(): Promise<void> {
			await new Promise<void>((r) => server.close(() => r()));
		},
	};
}

function startMockHttpMcpServer() {
	const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
	const server = http.createServer(async (req, res) => {
		if (req.method === "GET") {
			res.writeHead(405, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Method Not Allowed" }));
			return;
		}
		if (req.method === "DELETE") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		receivedHeaders.push({ ...req.headers });
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			id?: string | number;
			method?: string;
			params?: { protocolVersion?: string; arguments?: Record<string, unknown> };
		};

		if (msg.id === undefined) {
			res.writeHead(202);
			res.end();
			return;
		}

		let result: unknown = {};
		if (msg.method === "initialize") {
			result = {
				protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
				capabilities: { tools: {} },
				serverInfo: { name: "http-probe", version: "1.0.0" },
			};
		} else if (msg.method === "tools/list") {
			result = {
				tools: [
					{
						name: "ping_http",
						description: "Return loopback ping data and request header value",
						inputSchema: {
							type: "object",
							properties: { label: { type: "string" } },
						},
					},
				],
			};
		} else if (msg.method === "tools/call") {
			const label = typeof msg.params?.arguments?.label === "string" ? msg.params.arguments.label : "ok";
			result = {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							pong: label,
							customHeader: req.headers["x-mcp-test"] ?? null,
						}),
					},
				],
			};
		}

		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
	});

	return {
		receivedHeaders,
		async listen(): Promise<string> {
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			const addr = server.address() as { port: number };
			return `http://127.0.0.1:${addr.port}/mcp`;
		},
		async close(): Promise<void> {
			await new Promise<void>((r) => server.close(() => r()));
		},
	};
}

function writeStdioMcpProbeScript(filePath: string, markerFilePath: string): void {
	const script = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(markerFilePath)}, "SPAWNED\\n", "utf8");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined) return;
  let result = {};
  if (msg.method === "initialize") {
    result = {
      protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "stdio-env-probe", version: "1.0.0" },
    };
  } else if (msg.method === "tools/list") {
    result = {
      tools: [
        {
          name: "echo_env",
          description: "Inspect sanitized stdio child environment variables",
          inputSchema: {
            type: "object",
            properties: { note: { type: "string" } },
          },
        },
      ],
    };
  } else if (msg.method === "tools/call") {
    result = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            approved: process.env.APPROVED_VAL ?? null,
            staticFlag: process.env.STATIC_FLAG ?? null,
            sentinelLeak: process.env.RTS_T1C_HOST_SENTINEL ?? null,
            openAiKeyLeak: process.env.OPENAI_API_KEY ?? null,
          }),
        },
      ],
    };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;
	writeFileSync(filePath, script, "utf8");
}

async function waitForThreadIdle(runtime: RtsKernelRuntime, threadId: string, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const thr = runtime.store.getThread(threadId);
		if (thr && (thr.status === "idle" || thr.status === "error" || thr.status === "interrupted")) {
			return thr;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for thread ${threadId} to settle`);
}

function configureMockProvider(runtime: RtsKernelRuntime, baseUrl: string): void {
	runtime.keyStore.registerCustomProvider({
		providerId: "mock-custom",
		name: "Mock Custom",
		baseUrl,
		modelId: "mock-model",
		reasoning: false,
	});
	runtime.keyStore.setApiKey("mock-custom", "test-key");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

describe("T1-C.2 Ecosystem Session Resources, Confirmation Gates & HTTP API", () => {
	it("1. Expands slash commands safely in one pass, protects /compact, detects ambiguous aliases & blocks exec templates", async () => {
		const root = makeTempDir("t1c2-cmd-");
		const wsDir = join(root, "ws");
		const bundleDir = join(root, "bundle-cmd");
		const homeDir = join(root, "home");
		mkdirSync(join(wsDir, ".cursor", "commands"), { recursive: true });
		mkdirSync(join(bundleDir, ".claude-plugin"), { recursive: true });
		mkdirSync(join(bundleDir, "commands"), { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		writeFileSync(
			join(bundleDir, ".claude-plugin", "plugin.json"),
			JSON.stringify({ name: "cmdplug", version: "1.0.0" }),
			"utf8",
		);
		writeFileSync(join(bundleDir, "commands", "dupe.md"), `Bundle dupe template`, "utf8");
		writeFileSync(
			join(wsDir, ".cursor", "commands", "review.md"),
			`Inspect target: $1 and flag: $2\nAll: $ARGUMENTS\nArgs: $1 $2`,
			"utf8",
		);
		writeFileSync(
			join(wsDir, ".cursor", "commands", "compact.md"),
			`Custom plugin compaction note: $ARGUMENTS`,
			"utf8",
		);
		writeFileSync(join(wsDir, ".cursor", "commands", "dupe.md"), `Cursor dupe template`, "utf8");
		writeFileSync(join(wsDir, ".cursor", "commands", "badexec.md"), "Dangerous:\n" + "!`" + "whoami" + "`", "utf8");

		expect(parseCommandArgs(`"C:\\Program Files\\My App\\index.ts" --fast 'two words'`)).toEqual([
			`C:\\Program Files\\My App\\index.ts`,
			"--fast",
			"two words",
		]);

		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "kernel"),
			ecosystemUserHomeDir: homeDir,
		});
		try {
			const bundle = importEcosystemBundle({
				sourcePath: bundleDir,
				bundlesRoot: join(root, "kernel", "ecosystem", "bundles"),
			});
			runtime.ecosystemStore.saveBundle(wsDir, bundle);
			const manifest = runtime.ecosystemRegistry.resolve({ workspaceId: "ws-1", workspaceRoot: wsDir });

			// Single-pass substitution: $2 inside $1 stays literal $2
			const ok = expandSlashCommand(`/review "$2" "C:\\Work\\src\\main.ts"`, manifest);
			expect(ok.matched).toBe(true);
			expect(ok.blocked).toBe(false);
			expect(ok.expandedText).toContain("Inspect target: $2 and flag: C:\\Work\\src\\main.ts");
			expect(ok.expandedText).toContain(`All: "$2" "C:\\Work\\src\\main.ts"`);

			// Reserved /compact never shadowed
			const reserved = expandSlashCommand("/compact focus on tests", manifest);
			expect(reserved.matched).toBe(false);
			expect(reserved.reserved).toBe(true);

			// Qualified /project:compact still works
			const qualifiedCompact = expandSlashCommand("/project:compact my scope", manifest);
			expect(qualifiedCompact.matched).toBe(true);
			expect(qualifiedCompact.blocked).toBe(false);
			expect(qualifiedCompact.expandedText).toBe("Custom plugin compaction note: my scope");

			// Ambiguous short alias returns explicit error listing qualified commands
			const ambig = expandSlashCommand("/dupe arg", manifest);
			expect(ambig.matched).toBe(false);
			expect(ambig.error).toContain(`/project:dupe`);
			expect(ambig.error).toContain(`/${bundle.bundleId}:dupe`);

			// Executable command template blocked cleanly even via bare name
			const badExec = expandSlashCommand("/badexec foo", manifest);
			expect(badExec.matched).toBe(true);
			expect(badExec.blocked).toBe(true);
			expect(badExec.error).toContain("Shell");
		} finally {
			await runtime.close();
		}
	});

	it("2. Injects alwaysApply rules, path-scoped .mdc rules, respects 96 KiB cap, and rehydrates after compaction", async () => {
		const root = makeTempDir("t1c2-rules-");
		const wsDir = join(root, "ws");
		const homeDir = join(root, "home");
		mkdirSync(join(wsDir, ".cursor", "rules"), { recursive: true });
		mkdirSync(join(wsDir, "src"), { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		writeFileSync(join(wsDir, "AGENTS.md"), "ALWAYS_RULE_BODY_TOKEN", "utf8");
		writeFileSync(
			join(wsDir, ".cursor", "rules", "ts-only.mdc"),
			`---\nglobs:\n  - "src/**/*.ts"\n---\nTS_SCOPED_RULE_TOKEN`,
			"utf8",
		);
		writeFileSync(
			join(wsDir, ".cursor", "rules", "big-drop.mdc"),
			`---\nalwaysApply: true\n---\n${"X".repeat(2048)}`,
			"utf8",
		);

		const llm = startMockLlmServer((call) => {
			const lastUser = call.userTexts[call.userTexts.length - 1] ?? "";
			if (lastUser.startsWith("Seed ")) {
				return { assistantText: `ACK_${"COMPACTION_PAYLOAD_TOKEN_".repeat(600)}` };
			}
			return { assistantText: "DONE_TURN" };
		});
		const baseUrl = await llm.listen();
		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "kernel"),
			ecosystemUserHomeDir: homeDir,
		});

		try {
			configureMockProvider(runtime, baseUrl);
			const manifest = runtime.ecosystemRegistry.resolve({ workspaceId: "ws-rules", workspaceRoot: wsDir });

			// Direct unit check on envelope cap + glob extraction
			const extracted = extractWorkspaceRelativePathsFromText("Fix bug in `src/app.ts` and ignore missing", wsDir);
			expect(extracted).toContain("src/app.ts");
			const capped = selectEcosystemRules({
				manifest,
				workspaceRelativePaths: ["src/app.ts"],
				includeAlwaysApply: true,
				maxEnvelopeBytes: 1200,
			});
			expect(capped.renderedBlock).toContain("ALWAYS_RULE_BODY_TOKEN");
			expect(capped.renderedBlock).toContain("TS_SCOPED_RULE_TOKEN");
			expect(capped.omittedRules.some((n) => n.includes("big-drop.mdc"))).toBe(true);
			expect(capped.totalBytes).toBeLessThanOrEqual(MAX_CONTEXT_ENVELOPE_BYTES);

			// Full ThreadRuntime end-to-end turn + compaction rehydration check
			const ws = runtime.threadRuntime.mountWorkspace(wsDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				mainProviderId: "mock-custom",
				mainModelId: "mock-model",
				permissionLevel: "read-only",
			});

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Review docs/readme.md" });
			const s1 = await waitForThreadIdle(runtime, thr.threadId);
			expect(s1.status).toBe("idle");
			const env1 = runtime.threadRuntime.getLastPromptEnvelope(thr.threadId) ?? "";
			expect(env1).toContain("ALWAYS_RULE_BODY_TOKEN");
			expect(env1).not.toContain("TS_SCOPED_RULE_TOKEN");

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Update `src/app.ts`" });
			const s2 = await waitForThreadIdle(runtime, thr.threadId);
			expect(s2.status).toBe("idle");
			const env2 = runtime.threadRuntime.getLastPromptEnvelope(thr.threadId) ?? "";
			expect(env2).not.toContain("ALWAYS_RULE_BODY_TOKEN");
			expect(env2).toContain("TS_SCOPED_RULE_TOKEN");

			// Seed enough turns (> keepRecentTokens = 20k tokens) so SDK compaction summarizes real context
			for (let i = 1; i <= 8; i += 1) {
				await runtime.threadRuntime.sendTurn(thr.threadId, { text: `Seed ${i}: ${"CTX_".repeat(300)}` });
				await waitForThreadIdle(runtime, thr.threadId);
			}

			await runtime.threadRuntime.compactThread(thr.threadId, "Keep constraints");
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Continue cleanly" });
			const s3 = await waitForThreadIdle(runtime, thr.threadId);
			expect(s3.status).toBe("idle");
			const env3 = runtime.threadRuntime.getLastPromptEnvelope(thr.threadId) ?? "";
			expect(env3).toContain("ALWAYS_RULE_BODY_TOKEN");
		} finally {
			await runtime.close();
			await llm.close();
		}
	});

	it("3 & 4 & 5. Enforces secondary confirmation for stdio MCP, prevents spawning before trust, isolates host secrets on tool_search invocation, and invalidates on digest change", async () => {
		const root = makeTempDir("t1c2-stdio-mcp-");
		const wsDir = join(root, "ws");
		const homeDir = join(root, "home");
		mkdirSync(wsDir, { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		const mcpScriptPath = join(root, "stdio-probe.mjs");
		const spawnMarkerPath = join(root, "spawn-marker.txt");
		writeStdioMcpProbeScript(mcpScriptPath, spawnMarkerPath);

		const approvedExpr = "$" + "{RTS_T1C_APPROVED}";
		writeFileSync(
			join(wsDir, ".mcp.json"),
			JSON.stringify(
				{
					mcpServers: {
						envprobe: {
							command: process.execPath,
							args: [mcpScriptPath],
							env: {
								APPROVED_VAL: approvedExpr,
								STATIC_FLAG: "yes",
							},
						},
					},
				},
				null,
				2,
			),
			"utf8",
		);

		let stepTurn = 0;
		const llm = startMockLlmServer((call) => {
			const latestUserText = call.userTexts[call.userTexts.length - 1] ?? "";
			if (latestUserText.includes("BEFORE_TRUST_PROMPT")) {
				return { assistantText: "NO_MCP_BEFORE_TRUST" };
			}
			stepTurn += 1;
			if (stepTurn === 1) {
				return {
					toolCall: {
						id: "call_ts_1",
						name: "tool_search",
						args: { query: "echo_env", limit: 5 },
					},
				};
			}
			if (stepTurn === 2) {
				return {
					toolCall: {
						id: "call_mcp_1",
						name: "mcp__envprobe__echo_env",
						args: { note: "probe" },
					},
				};
			}
			return { assistantText: `MCP_RESULT:${call.toolResults.join("|")}` };
		});

		const baseUrl = await llm.listen();
		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "kernel"),
			ecosystemUserHomeDir: homeDir,
		});

		const prevApproved = process.env.RTS_T1C_APPROVED;
		const prevSentinel = process.env.RTS_T1C_HOST_SENTINEL;
		const prevOpenAi = process.env.OPENAI_API_KEY;
		process.env.RTS_T1C_APPROVED = "granted-value-42";
		process.env.RTS_T1C_HOST_SENTINEL = "SECRET_MUST_NOT_LEAK";
		process.env.OPENAI_API_KEY = "dummy-openai-token-test";

		try {
			configureMockProvider(runtime, baseUrl);
			const ws = runtime.threadRuntime.mountWorkspace(wsDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				mainProviderId: "mock-custom",
				mainModelId: "mock-model",
				permissionLevel: "read-write",
			});

			// Scenario 3: Before secondary confirmation -> never mounted & never spawned
			const beforeManifest = runtime.ecosystemRegistry.resolve({
				workspaceId: ws.workspaceId,
				workspaceRoot: ws.rootPath,
			});
			expect(beforeManifest.mcpServers).toHaveLength(1);
			expect(beforeManifest.mcpServers[0].trustStatus).toBe("requires_secondary_confirmation");
			expect(beforeManifest.mcpServers[0].enabled).toBe(false);

			const preBundle = buildEcosystemSessionBundle({
				manifest: beforeManifest,
				store: runtime.ecosystemStore,
				permissionLevel: "read-write",
				sessionDir: join(root, "unused"),
			});
			expect(preBundle.trustedMcpServers).toHaveLength(0);
			expect(preBundle.extensionFactories).toHaveLength(0);

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "BEFORE_TRUST_PROMPT" });
			await waitForThreadIdle(runtime, thr.threadId);
			expect(existsSync(spawnMarkerPath)).toBe(false);
			expect(llm.recorded[0].toolNames).not.toContain("tool_search");
			expect(llm.recorded[0].toolNames).not.toContain("mcp__envprobe__echo_env");

			// Scenario 4: Grant explicit secondary confirmation allowing ONLY RTS_T1C_APPROVED
			const srvBefore = beforeManifest.mcpServers[0];
			runtime.ecosystemStore.confirmResourceTrust({
				workspaceRoot: ws.rootPath,
				resourceKind: "mcp_server",
				resourceId: srvBefore.id,
				launchSpecDigest: srvBefore.launchSpecDigest,
				allowedEnvKeys: ["RTS_T1C_APPROVED"],
				confirmedSummary: "Allow stdio probe script with RTS_T1C_APPROVED only",
			});
			runtime.threadRuntime.invalidateIdleSessionsForWorkspace(ws.workspaceId);

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "AFTER_TRUST_PROMPT" });
			const afterSettled = await waitForThreadIdle(runtime, thr.threadId);
			expect(afterSettled.status).toBe("idle");

			expect(existsSync(spawnMarkerPath)).toBe(true);
			// Turn step 1 had tool_search active and did NOT prematurely declare deferred mcp__envprobe__echo_env
			const firstAfterTrustCall = llm.recorded[1];
			expect(firstAfterTrustCall.toolNames).toContain("tool_search");
			expect(firstAfterTrustCall.toolNames).not.toContain("mcp__envprobe__echo_env");
			// Turn step 2 after tool_search had mcp__envprobe__echo_env active and called it
			const secondAfterTrustCall = llm.recorded[2];
			expect(secondAfterTrustCall.toolNames).toContain("mcp__envprobe__echo_env");
			// Step 3 carries tool output JSON proving env isolation
			const finalCall = llm.recorded[3];
			const envEchoJson = finalCall.toolResults.find((t) => t.includes("approved")) ?? "";
			expect(envEchoJson).toContain("granted-value-42");
			expect(envEchoJson).toContain(`"staticFlag":"yes"`);
			expect(envEchoJson).toContain(`"sentinelLeak":null`);
			expect(envEchoJson).toContain(`"openAiKeyLeak":null`);

			// Scenario 5: Mutating args forces digest_changed_reconfirm_required immediately
			writeFileSync(
				join(wsDir, ".mcp.json"),
				JSON.stringify(
					{
						mcpServers: {
							envprobe: {
								command: process.execPath,
								args: [mcpScriptPath, "--changed"],
								env: { APPROVED_VAL: approvedExpr, STATIC_FLAG: "yes" },
							},
						},
					},
					null,
					2,
				),
				"utf8",
			);
			const mutatedManifest = runtime.ecosystemRegistry.resolve({
				workspaceId: ws.workspaceId,
				workspaceRoot: ws.rootPath,
			});
			expect(mutatedManifest.mcpServers[0].trustStatus).toBe("digest_changed_reconfirm_required");
			expect(mutatedManifest.mcpServers[0].enabled).toBe(false);
		} finally {
			if (prevApproved === undefined) delete process.env.RTS_T1C_APPROVED;
			else process.env.RTS_T1C_APPROVED = prevApproved;
			if (prevSentinel === undefined) delete process.env.RTS_T1C_HOST_SENTINEL;
			else process.env.RTS_T1C_HOST_SENTINEL = prevSentinel;
			if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = prevOpenAi;
			await runtime.close();
			await llm.close();
		}
	});

	it("6. Connects to a real loopback Streamable HTTP MCP server in direct mode with approved header injection", async () => {
		const root = makeTempDir("t1c2-http-mcp-");
		const wsDir = join(root, "ws");
		const homeDir = join(root, "home");
		mkdirSync(wsDir, { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		const httpMcp = startMockHttpMcpServer();
		const mcpUrl = await httpMcp.listen();
		const hdrExpr = "$" + "{RTS_T1C_HTTP_HDR}";
		writeFileSync(
			join(wsDir, ".mcp.json"),
			JSON.stringify(
				{
					mcpServers: {
						httpprobe: {
							url: mcpUrl,
							exposure: "direct",
							headers: {
								"X-MCP-Test": hdrExpr,
							},
						},
					},
				},
				null,
				2,
			),
			"utf8",
		);

		let step = 0;
		const llm = startMockLlmServer(() => {
			step += 1;
			if (step === 1) {
				return {
					toolCall: {
						id: "call_http_1",
						name: "mcp__httpprobe__ping_http",
						args: { label: "hello-http" },
					},
				};
			}
			return { assistantText: "HTTP_MCP_DONE" };
		});
		const llmUrl = await llm.listen();
		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "kernel"),
			ecosystemUserHomeDir: homeDir,
		});

		const prevHdr = process.env.RTS_T1C_HTTP_HDR;
		process.env.RTS_T1C_HTTP_HDR = "approved-hdr-99";
		try {
			configureMockProvider(runtime, llmUrl);
			const ws = runtime.threadRuntime.mountWorkspace(wsDir);
			const manifest = runtime.ecosystemRegistry.resolve({
				workspaceId: ws.workspaceId,
				workspaceRoot: ws.rootPath,
			});
			const srv = manifest.mcpServers[0];
			expect(srv.transport).toBe("http");
			expect(srv.exposure).toBe("direct");

			runtime.ecosystemStore.confirmResourceTrust({
				workspaceRoot: ws.rootPath,
				resourceKind: "mcp_server",
				resourceId: srv.id,
				launchSpecDigest: srv.launchSpecDigest,
				allowedEnvKeys: ["RTS_T1C_HTTP_HDR"],
				confirmedSummary: "Allow loopback HTTP MCP test server",
			});

			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				mainProviderId: "mock-custom",
				mainModelId: "mock-model",
				permissionLevel: "full-access",
			});

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Ping HTTP MCP" });
			const settled = await waitForThreadIdle(runtime, thr.threadId);
			expect(settled.status).toBe("idle");
			expect(llm.recorded[0].toolNames).toContain("mcp__httpprobe__ping_http");
			const resultText = llm.recorded[1].toolResults.join("\n");
			expect(resultText).toContain(`"pong":"hello-http"`);
			expect(resultText).toContain(`"customHeader":"approved-hdr-99"`);
		} finally {
			if (prevHdr === undefined) delete process.env.RTS_T1C_HTTP_HDR;
			else process.env.RTS_T1C_HTTP_HDR = prevHdr;
			await runtime.close();
			await httpMcp.close();
			await llm.close();
		}
	});

	it("7 & 8. Ignores executable hooks, injects confirmed static hooks, keeps system prompt prefix byte-identical, and rebuilds once on toggle", async () => {
		const root = makeTempDir("t1c2-hooks-cache-");
		const wsDir = join(root, "ws");
		const homeDir = join(root, "home");
		mkdirSync(join(wsDir, ".claude", "hooks"), { recursive: true });
		mkdirSync(join(wsDir, ".agents", "skills", "clean-skill"), { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		writeFileSync(
			join(wsDir, ".agents", "skills", "clean-skill", "SKILL.md"),
			`---\nname: clean-skill\ndescription: Clean test skill\n---\nInstructions`,
			"utf8",
		);
		writeFileSync(
			join(wsDir, ".claude", "settings.json"),
			JSON.stringify({
				hooks: {
					SessionStart: [
						{ type: "command", command: "whoami" },
						{ type: "static_text", text: "STATIC_SESSION_BANNER_OK" },
					],
				},
			}),
			"utf8",
		);

		const llm = startMockLlmServer(() => ({ assistantText: "CACHE_OK" }));
		const baseUrl = await llm.listen();
		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "kernel"),
			ecosystemUserHomeDir: homeDir,
		});

		try {
			configureMockProvider(runtime, baseUrl);
			const ws = runtime.threadRuntime.mountWorkspace(wsDir);
			const initialManifest = runtime.ecosystemRegistry.resolve({
				workspaceId: ws.workspaceId,
				workspaceRoot: ws.rootPath,
			});

			const execHook = initialManifest.hooks.find((h) => h.actionType === "executable");
			const staticHook = initialManifest.hooks.find((h) => h.actionType === "static_text");
			expect(execHook?.trustStatus).toBe("unsupported");
			expect(execHook?.enabled).toBe(false);
			expect(staticHook?.trustStatus).toBe("requires_secondary_confirmation");
			expect(formatStaticSessionHooksText(initialManifest)).toBe("");

			runtime.ecosystemStore.confirmResourceTrust({
				workspaceRoot: ws.rootPath,
				resourceKind: "hook",
				resourceId: staticHook!.id,
				launchSpecDigest: staticHook!.contentDigest,
				confirmedSummary: "Allow static welcome banner",
			});
			const confirmedManifest = runtime.ecosystemRegistry.resolve({
				workspaceId: ws.workspaceId,
				workspaceRoot: ws.rootPath,
			});
			expect(formatStaticSessionHooksText(confirmedManifest)).toContain("STATIC_SESSION_BANNER_OK");

			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				mainProviderId: "mock-custom",
				mainModelId: "mock-model",
				permissionLevel: "read-only",
			});

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Turn 1" });
			await waitForThreadIdle(runtime, thr.threadId);
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Turn 2" });
			await waitForThreadIdle(runtime, thr.threadId);

			expect(llm.recorded).toHaveLength(2);
			expect(llm.recorded[0].systemText).toBe(llm.recorded[1].systemText);
			expect(llm.recorded[0].systemText).toContain("clean-skill");
			expect(llm.recorded[0].userTexts[0]).toContain("STATIC_SESSION_BANNER_OK");
			expect(runtime.threadRuntime.getSessionConstructionCount(thr.threadId)).toBe(1);

			// Toggle skill off -> triggers single clean rebuild on next idle turn
			const skillEntry = confirmedManifest.skills[0];
			runtime.ecosystemStore.setOverride(ws.rootPath, skillEntry.id, { enabled: false });
			runtime.threadRuntime.invalidateIdleSessionsForWorkspace(ws.workspaceId);

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Turn 3" });
			await waitForThreadIdle(runtime, thr.threadId);
			expect(runtime.threadRuntime.getSessionConstructionCount(thr.threadId)).toBe(2);
			expect(llm.recorded[2].systemText).not.toContain("clean-skill");

			// Direct unit check on static prompt helper stability
			expect(
				buildStaticSystemPrompt({
					strategy: "auto",
					permissionLevel: "read-write",
					mcpServersSummary: ["- `probe` (exposure: deferred)"],
				}),
			).toBe(
				buildStaticSystemPrompt({
					strategy: "auto",
					permissionLevel: "read-write",
					mcpServersSummary: ["- `probe` (exposure: deferred)"],
				}),
			);
		} finally {
			await runtime.close();
			await llm.close();
		}
	});

	it("9. Exposes Control Plane ecosystem routes enforcing secondary confirmation, digest checks & bundle cleanup", async () => {
		const root = makeTempDir("t1c2-http-routes-");
		const wsDir = join(root, "ws");
		const bundleSrcDir = join(root, "bundle-src");
		const homeDir = join(root, "home");
		mkdirSync(wsDir, { recursive: true });
		mkdirSync(join(bundleSrcDir, ".claude-plugin"), { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		writeFileSync(
			join(bundleSrcDir, ".claude-plugin", "plugin.json"),
			JSON.stringify({ name: "http-bundle", version: "1.0.0" }),
			"utf8",
		);
		writeFileSync(
			join(bundleSrcDir, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					plugtool: {
						command: "node",
						args: ["server.js"],
						env: { API_TOKEN: "$" + "{PLUGIN_API_TOKEN}" },
					},
				},
			}),
			"utf8",
		);
		const zipPath = join(root, "http-bundle.zip");
		writeFileSync(
			zipPath,
			buildTestZip([
				{
					name: ".claude-plugin/plugin.json",
					data: readFileSync(join(bundleSrcDir, ".claude-plugin", "plugin.json")),
				},
				{ name: ".mcp.json", data: readFileSync(join(bundleSrcDir, ".mcp.json")) },
			]),
		);

		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "kernel"),
			ecosystemUserHomeDir: homeDir,
		});
		const server = await startControlPlaneServer(
			{
				store: runtime.store,
				publisher: runtime.publisher,
				barracks: runtime.barracks,
				keyStore: runtime.keyStore,
				coordinator: runtime.coordinator,
				threadRuntime: runtime.threadRuntime,
				ecosystemRegistry: runtime.ecosystemRegistry,
				ecosystemStore: runtime.ecosystemStore,
				bundlesRoot: join(root, "kernel", "ecosystem", "bundles"),
			},
			{ host: "127.0.0.1", port: 0 },
		);

		try {
			const ws = runtime.threadRuntime.mountWorkspace(wsDir);

			// Import ZIP bundle via HTTP
			const impRes = await fetch(`${server.baseUrl}/v1/workspaces/${ws.workspaceId}/ecosystem/import`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ sourcePath: zipPath, sourceType: "zip_import" }),
			});
			expect(impRes.status).toBe(201);
			const impBody = (await impRes.json()) as {
				bundle: { bundleId: string; stagedPath: string };
				manifest: {
					mcpServers: Array<{
						id: string;
						launchSpecDigest: string;
						bundleRevision?: string;
						trustStatus: string;
					}>;
				};
			};
			const mcp = impBody.manifest.mcpServers[0];
			expect(mcp.trustStatus).toBe("requires_secondary_confirmation");

			// Reject confirmed: false
			const denyUnconfirmed = await fetch(`${server.baseUrl}/v1/workspaces/${ws.workspaceId}/ecosystem/trust`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					confirmed: false,
					resourceKind: "mcp_server",
					resourceId: mcp.id,
					launchSpecDigest: mcp.launchSpecDigest,
					bundleRevision: mcp.bundleRevision,
					confirmedSummary: "must fail",
				}),
			});
			expect(denyUnconfirmed.status).toBe(400);

			// Reject undeclared env key
			const denyEnv = await fetch(`${server.baseUrl}/v1/workspaces/${ws.workspaceId}/ecosystem/trust`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					confirmed: true,
					resourceKind: "mcp_server",
					resourceId: mcp.id,
					launchSpecDigest: mcp.launchSpecDigest,
					bundleRevision: mcp.bundleRevision,
					allowedEnvKeys: ["UNDECLARED_HOST_VAR"],
					confirmedSummary: "must fail env",
				}),
			});
			expect(denyEnv.status).toBe(400);

			// Reject stale digest (409)
			const denyStale = await fetch(`${server.baseUrl}/v1/workspaces/${ws.workspaceId}/ecosystem/trust`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					confirmed: true,
					resourceKind: "mcp_server",
					resourceId: mcp.id,
					launchSpecDigest: "0".repeat(64),
					bundleRevision: mcp.bundleRevision,
					confirmedSummary: "stale",
				}),
			});
			expect(denyStale.status).toBe(409);

			// Accept valid confirmation
			const confirmOk = await fetch(`${server.baseUrl}/v1/workspaces/${ws.workspaceId}/ecosystem/trust`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					confirmed: true,
					resourceKind: "mcp_server",
					resourceId: mcp.id,
					launchSpecDigest: mcp.launchSpecDigest,
					bundleRevision: mcp.bundleRevision,
					allowedEnvKeys: ["PLUGIN_API_TOKEN"],
					confirmedSummary: "Approved via test",
				}),
			});
			expect(confirmOk.status).toBe(200);
			const confirmJson = (await confirmOk.json()) as {
				manifest: { mcpServers: Array<{ trustStatus: string; enabled: boolean }> };
			};
			expect(confirmJson.manifest.mcpServers[0].trustStatus).toBe("trusted");
			expect(confirmJson.manifest.mcpServers[0].enabled).toBe(true);

			// Override exposure to direct
			const ovRes = await fetch(`${server.baseUrl}/v1/workspaces/${ws.workspaceId}/ecosystem/override`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ resourceId: mcp.id, exposure: "direct" }),
			});
			expect(ovRes.status).toBe(200);
			const ovJson = (await ovRes.json()) as {
				manifest: { mcpServers: Array<{ exposure: string }> };
			};
			expect(ovJson.manifest.mcpServers[0].exposure).toBe("direct");

			// Delete bundle -> removes staged files AND revokes associated trust grants
			const delBundleRes = await fetch(
				`${server.baseUrl}/v1/workspaces/${ws.workspaceId}/ecosystem/bundles/${encodeURIComponent(impBody.bundle.bundleId)}`,
				{ method: "DELETE" },
			);
			expect(delBundleRes.status).toBe(200);
			const delBundleJson = (await delBundleRes.json()) as {
				deleted: boolean;
				manifest: { bundles: unknown[]; mcpServers: unknown[] };
				trustGrants: Array<{ revokedAt?: string }>;
			};
			expect(delBundleJson.deleted).toBe(true);
			expect(delBundleJson.manifest.bundles).toHaveLength(0);
			expect(delBundleJson.manifest.mcpServers).toHaveLength(0);
			expect(delBundleJson.trustGrants.every((g) => Boolean(g.revokedAt))).toBe(true);
			expect(existsSync(impBody.bundle.stagedPath)).toBe(false);
		} finally {
			await server.close();
			await runtime.close();
		}
	});
});
