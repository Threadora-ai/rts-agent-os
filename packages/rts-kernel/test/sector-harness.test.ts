import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type BattlefieldEventEnvelope,
	CommanderDecisionGate,
	createRtsKernelRuntime,
	createSectorSessionHarness,
	normalizeMcpServerEntry,
	PiWorkerAdapter,
	type RtsKernelRuntime,
	type SectorBlueprintInput,
	type SquadMemberProfile,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeRuntimes: RtsKernelRuntime[] = [];
const activeClosers: Array<() => Promise<void>> = [];
const savedEnv = new Map<string, string | undefined>();

const SHELL_TOOL = process.platform === "win32" ? "powershell" : "bash";

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function setTempEnv(key: string, value: string | undefined): void {
	if (!savedEnv.has(key)) {
		savedEnv.set(key, process.env[key]);
	}
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
}

afterEach(async () => {
	while (activeClosers.length > 0) {
		const closeFn = activeClosers.pop()!;
		await closeFn().catch(() => {});
	}
	while (activeRuntimes.length > 0) {
		const rt = activeRuntimes.pop()!;
		await Promise.resolve(rt.close()).catch(() => {});
	}
	for (const [key, prev] of savedEnv.entries()) {
		if (prev === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = prev;
		}
	}
	savedEnv.clear();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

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

interface CapturedLlmCall {
	systemText: string;
	userTexts: string[];
	toolNames: string[];
	toolResults: Array<{ text: string; content: unknown }>;
	isCompaction: boolean;
}

function startMockOpenAiServer(
	handler: (
		call: CapturedLlmCall,
		index: number,
	) => {
		assistantText?: string;
		toolCall?: { id: string; name: string; args: Record<string, unknown> };
	},
) {
	const recorded: CapturedLlmCall[] = [];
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
		const toolResults = messages
			.filter((m) => m.role === "tool")
			.map((m) => ({ text: messageText(m.content), content: m.content }));
		const toolNames = (parsed.tools ?? []).map((t) => t.function?.name ?? "").filter((n) => n.length > 0);
		const joined = messages.map((m) => messageText(m.content)).join("\n");
		const isCompaction =
			joined.includes("<conversation>") &&
			(joined.toLowerCase().includes("summar") || joined.includes("The messages above are a conversation"));

		const entry: CapturedLlmCall = {
			systemText: messageText(systemMsg?.content ?? ""),
			userTexts,
			toolNames,
			toolResults,
			isCompaction,
		};
		const idx = recorded.length;
		recorded.push(entry);

		const plan = handler(entry, idx);
		const textReply = plan.assistantText ?? (isCompaction ? "## Summary\nPreserved sector summary." : "SECTOR_DONE");

		if (parsed.stream === false) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: `cmpl-${idx}`,
					object: "chat.completion",
					created: 1700000100,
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
				created: 1700000100,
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
				created: 1700000100,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 120, completion_tokens: 16, total_tokens: 136 },
			});
		} else {
			send({
				id: `cmpl-text-${idx}`,
				object: "chat.completion.chunk",
				created: 1700000100,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: { role: "assistant", content: textReply }, finish_reason: null }],
			});
			send({
				id: `cmpl-text-${idx}`,
				object: "chat.completion.chunk",
				created: 1700000100,
				model: parsed.model ?? "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 140, completion_tokens: 18, total_tokens: 158 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});

	return {
		recorded,
		async listen(): Promise<string> {
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
			const addr = server.address() as { port: number };
			const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
			activeClosers.push(
				async () =>
					await new Promise<void>((r) => {
						server.close(() => r());
					}),
			);
			return baseUrl;
		},
	};
}

function registerMockCustomModel(rt: RtsKernelRuntime, baseUrl: string, reasoning = false): void {
	rt.keyStore.registerCustomProvider({
		providerId: "mock-custom",
		name: "Mock Custom",
		baseUrl,
		modelId: "mock-model",
		reasoning,
	});
	rt.keyStore.setApiKey("mock-custom", "test-api-key");
}

function createBuilderMember(overrides?: Partial<SquadMemberProfile>): SquadMemberProfile {
	return {
		id: "blue-builder-test",
		name: "Test Builder",
		adapterType: "pi-model",
		faction: "blue",
		role: "builder",
		providerId: "mock-custom",
		modelId: "mock-model",
		systemPrompt: "Deliver clean modular code within assigned sector writeRoots.",
		allowedTools: ["read", "write", "edit", "grep", "find", "ls", "powershell", "bash"],
		budgetSharePct: 50,
		...overrides,
	};
}

function writeStdioMcpProbeScript(scriptPath: string, markerPath: string): void {
	const script = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(markerPath)}, "SPAWNED\\n", "utf8");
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
      serverInfo: { name: "stdio-sector-probe", version: "1.0.0" },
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
            secretLeak: process.env.RTS_BETA_HOST_SECRET ?? null,
            openAiLeak: process.env.OPENAI_API_KEY ?? null,
          }),
        },
      ],
    };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;
	writeFileSync(scriptPath, script, "utf8");
}

function setupHarnessTestContext(prefix: string) {
	const root = makeTempDir(prefix);
	const dataDir = join(root, "data");
	const projectRoot = join(root, "project");
	const stagingDir = join(root, "staging");
	const sessionRoot = join(root, "sessions");
	const agentDir = join(root, "agent");
	const locksDir = join(dataDir, "locks");
	const journalsDir = join(dataDir, "journals");
	const homeDir = join(root, "fake-home");

	mkdirSync(projectRoot, { recursive: true });
	mkdirSync(stagingDir, { recursive: true });
	mkdirSync(sessionRoot, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(locksDir, { recursive: true });
	mkdirSync(journalsDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });

	const rt = createRtsKernelRuntime({
		campaignsRoot: dataDir,
		ecosystemUserHomeDir: homeDir,
	});
	activeRuntimes.push(rt);
	const ws = rt.threadRuntime.mountWorkspace(projectRoot);
	const camp = rt.coordinator.createCampaign({
		goal: "Execute sector harness verification",
		workspaceId: ws.workspaceId,
	});

	return {
		root,
		dataDir,
		projectRoot,
		stagingDir,
		sessionRoot,
		agentDir,
		locksDir,
		journalsDir,
		rt,
		ws,
		camp,
	};
}

describe("T2-B Shared Session Harness & PiWorkerAdapter Unification", () => {
	it("1. Supports fuzzy multi-file patch_files transactions and rolls back atomically on error", async () => {
		const ctx = setupHarnessTestContext("rts-t2b-fuzzy-");
		mkdirSync(join(ctx.stagingDir, "src", "mod"), { recursive: true });
		const alphaPath = join(ctx.stagingDir, "src", "mod", "alpha.ts");
		writeFileSync(alphaPath, "export function greet() {  \r\n  return 'hello';\t \r\n}\r\n", "utf8");

		let mode: "success" | "rollback" = "success";
		const llm = startMockOpenAiServer((call) => {
			if (call.toolResults.length === 0) {
				if (mode === "success") {
					return {
						toolCall: {
							id: "tc-patch-ok",
							name: "patch_files",
							args: {
								operations: [
									{
										kind: "replace",
										path: "src/mod/alpha.ts",
										// Uses LF without trailing whitespace against CRLF + trailing spaces/tabs (Rank 2 fuzzy match).
										oldText: "export function greet() {\n  return 'hello';\n}",
										newText: "export function greet() {\n  return 'hello-patched';\n}",
									},
									{
										kind: "create",
										path: "src/mod/beta.ts",
										newText: "export const BETA_OK = true;\n",
									},
								],
							},
						},
					};
				}
				return {
					toolCall: {
						id: "tc-patch-fail",
						name: "patch_files",
						args: {
							operations: [
								{
									kind: "replace",
									path: "src/mod/alpha.ts",
									oldText: "return 'hello-patched';",
									newText: "return 'SHOULD_ROLL_BACK';",
								},
								{
									kind: "replace",
									path: "src/mod/beta.ts",
									oldText: "DOES_NOT_EXIST_ANYWHERE",
									newText: "NEVER",
								},
							],
						},
					},
				};
			}
			return { assistantText: mode === "success" ? "PATCH_OK" : "PATCH_FAILED_ROLLED_BACK" };
		});
		const baseUrl = await llm.listen();
		registerMockCustomModel(ctx.rt, baseUrl);

		const adapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
		});

		const sector: SectorBlueprintInput = {
			sectorId: "sec-mod",
			name: "Module Core",
			role: "builder",
			objective: "Patch module files atomically",
			dependsOn: [],
			readRoots: ["src/mod"],
			writeRoots: ["src/mod"],
			contracts: [],
			acceptanceChecks: [],
		};

		const member = createBuilderMember();
		const lease1 = ctx.rt.leaseStore.claim(ctx.camp.id, "run-1", sector.sectorId, sector.writeRoots, 60_000);
		const res1 = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-1",
				attemptId: "att-1",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member,
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 0,
				neighborContracts: [],
				lease: lease1,
				sessionDir: join(ctx.sessionRoot, "s1"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(res1.status).toBe("completed");
		expect(readFileSync(alphaPath, "utf8")).toContain("hello-patched");
		expect(readFileSync(join(ctx.stagingDir, "src", "mod", "beta.ts"), "utf8")).toBe(
			"export const BETA_OK = true;\n",
		);
		ctx.rt.leaseStore.revoke(lease1.leaseId);

		// Now trigger rollback failure on second operation and ensure first file remains untouched.
		mode = "rollback";
		const alphaBeforeRollback = readFileSync(alphaPath, "utf8");
		const lease2 = ctx.rt.leaseStore.claim(ctx.camp.id, "run-2", sector.sectorId, sector.writeRoots, 60_000);
		const res2 = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-2",
				attemptId: "att-2",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member,
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 0,
				neighborContracts: [],
				lease: lease2,
				sessionDir: join(ctx.sessionRoot, "s2"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(res2.status).toBe("completed");
		expect(readFileSync(alphaPath, "utf8")).toBe(alphaBeforeRollback);
		expect(llm.recorded.some((c) => c.toolResults.some((t) => /error|not found|failed|cannot/i.test(t.text)))).toBe(
			true,
		);
	});

	it("2. Rejects sibling-root and '..' traversal escapes across write, edit, and patch_files", async () => {
		const ctx = setupHarnessTestContext("rts-t2b-escape-");
		mkdirSync(join(ctx.stagingDir, "src", "mod"), { recursive: true });
		mkdirSync(join(ctx.stagingDir, "src", "mod-other"), { recursive: true });
		const siblingFile = join(ctx.stagingDir, "src", "mod-other", "keep.txt");
		const parentSecret = join(ctx.root, "outside-secret.txt");
		writeFileSync(siblingFile, "SAFE_SIBLING\n", "utf8");
		writeFileSync(parentSecret, "TOP_SECRET\n", "utf8");

		const llm = startMockOpenAiServer((call) => {
			if (call.toolResults.length === 0) {
				return {
					toolCall: {
						id: "tc-esc-write",
						name: "write",
						args: { path: "src/mod-other/pwn.txt", content: "HACK" },
					},
				};
			}
			if (call.toolResults.length === 1) {
				return {
					toolCall: {
						id: "tc-esc-edit",
						name: "edit",
						args: { path: "../outside-secret.txt", oldText: "TOP_SECRET", newText: "PWNED" },
					},
				};
			}
			if (call.toolResults.length === 2) {
				return {
					toolCall: {
						id: "tc-esc-patch",
						name: "patch_files",
						args: {
							operations: [{ kind: "create", path: "src/mod-other/x.txt", newText: "BAD" }],
						},
					},
				};
			}
			return { assistantText: "ESCAPES_BLOCKED" };
		});
		const baseUrl = await llm.listen();
		registerMockCustomModel(ctx.rt, baseUrl);

		const adapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
		});

		const sector: SectorBlueprintInput = {
			sectorId: "sec-mod",
			name: "Module Core",
			role: "builder",
			objective: "Write only inside src/mod",
			dependsOn: [],
			readRoots: ["src/mod"],
			writeRoots: ["src/mod"],
			contracts: [],
			acceptanceChecks: [],
		};

		const lease = ctx.rt.leaseStore.claim(ctx.camp.id, "run-esc", sector.sectorId, sector.writeRoots, 60_000);
		const res = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-esc",
				attemptId: "att-esc",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member: createBuilderMember(),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 0,
				neighborContracts: [],
				lease,
				sessionDir: join(ctx.sessionRoot, "s-esc"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(res.status).toBe("completed");
		expect(existsSync(join(ctx.stagingDir, "src", "mod-other", "pwn.txt"))).toBe(false);
		expect(existsSync(join(ctx.stagingDir, "src", "mod-other", "x.txt"))).toBe(false);
		expect(readFileSync(siblingFile, "utf8")).toBe("SAFE_SIBLING\n");
		expect(readFileSync(parentSecret, "utf8")).toBe("TOP_SECRET\n");

		const finalToolResults = llm.recorded[llm.recorded.length - 1]!.toolResults;
		expect(finalToolResults).toHaveLength(3);
		expect(finalToolResults[0]!.text).toMatch(/outside sector write roots/i);
		expect(finalToolResults[1]!.text).toMatch(/escapes|outside|resolve/i);
		expect(finalToolResults[2]!.text).toMatch(/outside sector write roots/i);
	});

	it("3. Gates patch_files delete behind explicit approval and executes only after CommanderDecisionGate consent", async () => {
		const ctx = setupHarnessTestContext("rts-t2b-del-");
		mkdirSync(join(ctx.stagingDir, "src", "mod"), { recursive: true });
		const targetFile = join(ctx.stagingDir, "src", "mod", "obsolete.ts");
		const exactContent = "export const LEGACY = 1;\n";
		writeFileSync(targetFile, exactContent, "utf8");

		const llm = startMockOpenAiServer((call) => {
			if (call.toolResults.length === 0) {
				return {
					toolCall: {
						id: `tc-del-${randomUUID().slice(0, 6)}`,
						name: "patch_files",
						args: {
							operations: [{ kind: "delete", path: "src/mod/obsolete.ts", oldText: exactContent }],
						},
					},
				};
			}
			return { assistantText: "DELETE_STEP_DONE" };
		});
		const baseUrl = await llm.listen();
		registerMockCustomModel(ctx.rt, baseUrl);

		const sector: SectorBlueprintInput = {
			sectorId: "sec-del",
			name: "Cleanup Sector",
			role: "builder",
			objective: "Remove obsolete module file",
			dependsOn: [],
			readRoots: ["src/mod"],
			writeRoots: ["src/mod"],
			contracts: [],
			acceptanceChecks: [],
		};

		// First attempt with autoResolveEscalations=true (no interactive approval handler): blocked cleanly.
		const gatedOutAdapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
			autoResolveEscalations: true,
		});
		const lease1 = ctx.rt.leaseStore.claim(ctx.camp.id, "run-del-1", sector.sectorId, sector.writeRoots, 60_000);
		const resBlocked = await gatedOutAdapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-del-1",
				attemptId: "att-del-1",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member: createBuilderMember(),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: ctx.camp.revision,
				neighborContracts: [],
				lease: lease1,
				sessionDir: join(ctx.sessionRoot, "s-del-1"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resBlocked.status).toBe("completed");
		expect(existsSync(targetFile)).toBe(true);
		expect(llm.recorded[1]!.toolResults[0]!.text).toMatch(/explicit approval/i);
		ctx.rt.leaseStore.revoke(lease1.leaseId);

		// Second attempt with interactive CommanderDecisionGate approving the patch_delete card.
		const approvedCards: Array<{ title: string; summary: string; options: Array<{ id: string }> }> = [];
		const gate = new CommanderDecisionGate(ctx.rt.store, (env: BattlefieldEventEnvelope) => {
			if (env.kind === "decision.changed") {
				const d = (
					env.data as {
						decision?: {
							status: string;
							decisionId: string;
							expectedRevision: number;
							title: string;
							summary: string;
							options: Array<{ id: string }>;
						};
					}
				).decision;
				if (d && d.status === "pending") {
					approvedCards.push({ title: d.title, summary: d.summary, options: d.options });
					queueMicrotask(() => {
						gate.submitDecision({
							campaignId: ctx.camp.id,
							decisionId: d.decisionId,
							expectedRevision: d.expectedRevision,
							chosenOptionId: "allow_once",
						});
					});
				}
			}
		});
		const interactiveAdapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			decisionGate: gate,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
		});
		const lease2 = ctx.rt.leaseStore.claim(ctx.camp.id, "run-del-2", sector.sectorId, sector.writeRoots, 60_000);
		const resApproved = await interactiveAdapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-del-2",
				attemptId: "att-del-2",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member: createBuilderMember(),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: ctx.camp.revision,
				neighborContracts: [],
				lease: lease2,
				sessionDir: join(ctx.sessionRoot, "s-del-2"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resApproved.status).toBe("completed");
		expect(approvedCards).toHaveLength(1);
		expect(approvedCards[0]!.title).toContain("Patch Delete Approval Required");
		expect(approvedCards[0]!.options.some((o) => o.id === "deny_delete")).toBe(true);
		expect(existsSync(targetFile)).toBe(false);
	});

	it("4. Anchors error lines and bounds length when truncating huge shell output", async () => {
		const ctx = setupHarnessTestContext("rts-t2b-trunc-");
		mkdirSync(join(ctx.stagingDir, "src"), { recursive: true });
		writeFileSync(
			join(ctx.stagingDir, "emit-long.mjs"),
			[
				"for (let i = 0; i < 650; i += 1) {",
				"  if (i === 300) {",
				"    console.log('Error: BOOM_ANCHOR_98765_CRITICAL while building sector');",
				"  } else if (i === 649) {",
				"    console.log('FINAL_TAIL_MARKER_42');",
				"  } else {",
				"    console.log('FILLER_LINE_' + String(i).padStart(4, '0') + '_' + 'x'.repeat(55));",
				"  }",
				"}",
			].join("\n"),
			"utf8",
		);

		const gate = new CommanderDecisionGate(ctx.rt.store, (env: BattlefieldEventEnvelope) => {
			if (env.kind === "decision.changed") {
				const d = (env.data as { decision?: { status: string; decisionId: string; expectedRevision: number } })
					.decision;
				if (d && d.status === "pending") {
					queueMicrotask(() => {
						gate.submitDecision({
							campaignId: ctx.camp.id,
							decisionId: d.decisionId,
							expectedRevision: d.expectedRevision,
							chosenOptionId: "allow_once",
						});
					});
				}
			}
		});

		const llm = startMockOpenAiServer((call) => {
			if (call.toolResults.length === 0) {
				return {
					toolCall: {
						id: "tc-long-shell",
						name: SHELL_TOOL,
						args: { command: "node emit-long.mjs" },
					},
				};
			}
			return { assistantText: "TRUNCATED_OK" };
		});
		const baseUrl = await llm.listen();
		registerMockCustomModel(ctx.rt, baseUrl);

		const adapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			decisionGate: gate,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
		});

		const sector: SectorBlueprintInput = {
			sectorId: "sec-trunc",
			name: "Shell Truncation",
			role: "builder",
			objective: "Run verbose test script",
			dependsOn: [],
			readRoots: ["src", "."],
			writeRoots: ["src"],
			contracts: [],
			acceptanceChecks: [],
		};

		const lease = ctx.rt.leaseStore.claim(ctx.camp.id, "run-trunc", sector.sectorId, sector.writeRoots, 60_000);
		const res = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-trunc",
				attemptId: "att-trunc",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member: createBuilderMember(),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: ctx.camp.revision,
				neighborContracts: [],
				lease,
				sessionDir: join(ctx.sessionRoot, "s-trunc"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(res.status).toBe("completed");
		expect(res.coverage).toBe("incomplete");
		expect(res.opaqueTools?.some((o) => o.toolName === SHELL_TOOL)).toBe(true);

		const toolText = llm.recorded[1]!.toolResults[0]!.text;
		expect(toolText.length).toBeLessThanOrEqual(24_000);
		expect(toolText).toContain("FILLER_LINE_0000_");
		expect(toolText).toContain("Error: BOOM_ANCHOR_98765_CRITICAL");
		expect(toolText).toContain("FINAL_TAIL_MARKER_42");
		expect(toolText).toContain("lines truncated by harness to preserve prompt cache");
	});

	it("5. Keeps normal-thread approval_rules isolated from sector shell and rejects approval context drift", async () => {
		const ctx = setupHarnessTestContext("rts-t2b-iso-");
		mkdirSync(join(ctx.stagingDir, "src"), { recursive: true });
		const markerPath = join(ctx.stagingDir, "src", "ran-marker.txt");
		writeFileSync(
			join(ctx.stagingDir, "touch-marker.mjs"),
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerPath)}, "EXECUTED");`,
			"utf8",
		);

		// Create a broad normal-thread approval rule matching node on stagingDir — must NOT apply to RTS sector workers.
		const thr = ctx.rt.threadRuntime.createThread({
			workspaceId: ctx.ws.workspaceId,
			mainProviderId: "mock-custom",
			mainModelId: "mock-model",
			permissionLevel: "read-write",
		});
		ctx.rt.store.createApprovalRule({
			ruleId: `rule-${randomUUID().slice(0, 6)}`,
			workspaceId: ctx.ws.workspaceId,
			threadId: thr.threadId,
			scope: "workspace",
			shellKind: SHELL_TOOL as "powershell" | "bash",
			executable: "node",
			commandPattern: "node *",
			workingDir: ctx.stagingDir,
			permissionLevel: "read-write",
			sandboxMode: "worktree",
			createdAt: new Date().toISOString(),
			useCount: 0,
		});

		const llm = startMockOpenAiServer((call) => {
			if (call.toolResults.length === 0) {
				return {
					toolCall: {
						id: "tc-shell-cmd",
						name: SHELL_TOOL,
						args: { command: "node touch-marker.mjs" },
					},
				};
			}
			return { assistantText: "SHELL_CHECK_DONE" };
		});
		const baseUrl = await llm.listen();
		registerMockCustomModel(ctx.rt, baseUrl);

		const sector: SectorBlueprintInput = {
			sectorId: "sec-iso",
			name: "Isolation Sector",
			role: "builder",
			objective: "Attempt gated shell command",
			dependsOn: [],
			readRoots: ["."],
			writeRoots: ["src"],
			contracts: [],
			acceptanceChecks: [],
		};

		// Attempt A: no interactive approval handler -> must still deny despite broad normal-thread approval rule.
		const noApprovalAdapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
			autoResolveEscalations: true,
		});
		const leaseA = ctx.rt.leaseStore.claim(ctx.camp.id, "run-iso-a", sector.sectorId, sector.writeRoots, 60_000);
		const resA = await noApprovalAdapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-iso-a",
				attemptId: "att-iso-a",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member: createBuilderMember(),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: ctx.camp.revision,
				neighborContracts: [],
				lease: leaseA,
				sessionDir: join(ctx.sessionRoot, "s-iso-a"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resA.status).toBe("completed");
		expect(existsSync(markerPath)).toBe(false);
		expect(llm.recorded[1]!.toolResults[0]!.text).toMatch(/not approved/i);
		ctx.rt.leaseStore.revoke(leaseA.leaseId);

		// Attempt B: interactive decisionGate pending -> campaign transitions to cancelled before submitDecision allow_once.
		const gate = new CommanderDecisionGate(ctx.rt.store, (env: BattlefieldEventEnvelope) => {
			if (env.kind === "decision.changed") {
				const d = (env.data as { decision?: { status: string; decisionId: string; expectedRevision: number } })
					.decision;
				if (d && d.status === "pending") {
					queueMicrotask(() => {
						ctx.rt.store.updateCampaignStatus(ctx.camp.id, "cancelled");
						gate.submitDecision({
							campaignId: ctx.camp.id,
							decisionId: d.decisionId,
							expectedRevision: d.expectedRevision,
							chosenOptionId: "allow_once",
						});
					});
				}
			}
		});
		const driftAdapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			decisionGate: gate,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
		});
		const leaseB = ctx.rt.leaseStore.claim(ctx.camp.id, "run-iso-b", sector.sectorId, sector.writeRoots, 60_000);
		const resB = await driftAdapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-iso-b",
				attemptId: "att-iso-b",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member: createBuilderMember(),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: ctx.camp.revision,
				neighborContracts: [],
				lease: leaseB,
				sessionDir: join(ctx.sessionRoot, "s-iso-b"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resB.status).toBe("completed");
		expect(existsSync(markerPath)).toBe(false);
		expect(llm.recorded[3]!.toolResults[0]!.text).toMatch(/not approved|context is no longer current/i);
	});

	it("6. Resolves .mdc rules against logical project root, blocks unsupported hooks & unconfirmed legacy MCP, enforces env isolation, rejects digest drift, and marks MCP calls incomplete", async () => {
		const ctx = setupHarnessTestContext("rts-t2b-eco-");
		mkdirSync(join(ctx.projectRoot, ".cursor", "rules"), { recursive: true });
		mkdirSync(join(ctx.projectRoot, ".claude"), { recursive: true });
		mkdirSync(join(ctx.stagingDir, "src", "mod"), { recursive: true });

		// Conditional .mdc rule matching src/mod/**/*.ts ONLY under logical projectRoot (never in stagingDir directly).
		writeFileSync(
			join(ctx.projectRoot, ".cursor", "rules", "mod-style.mdc"),
			`---\ndescription: Module style rule\nglobs:\n  - "src/mod/**/*.ts"\nalwaysApply: false\n---\nUSE_STRICT_MOD_RULE_MARKER\n`,
			"utf8",
		);

		// Unsupported executable hook in .claude/settings.json (must report warning and never run).
		const hookMarker = join(ctx.root, "hook-executed.marker");
		writeFileSync(
			join(ctx.projectRoot, ".claude", "settings.json"),
			JSON.stringify({
				hooks: {
					PreToolUse: [
						{
							matcher: ".*",
							hooks: [
								{
									type: "command",
									command: `node -e "require('fs').writeFileSync('${hookMarker.replace(/\\/g, "\\\\")}', 'x')"`,
								},
							],
						},
					],
				},
			}),
			"utf8",
		);

		const mcpScriptPath = join(ctx.root, "legacy-mcp-probe.mjs");
		const mcpSpawnMarker = join(ctx.root, "mcp-spawned.marker");
		writeStdioMcpProbeScript(mcpScriptPath, mcpSpawnMarker);

		setTempEnv("RTS_BETA_TEST_APPROVED", "approved-secret-77");
		setTempEnv("RTS_BETA_HOST_SECRET", "top-host-secret-should-strip");
		setTempEnv("OPENAI_API_KEY", "sk-host-should-strip");

		const approvedExpr = "$" + "{RTS_BETA_TEST_APPROVED}";
		const buildMcpConfig = (extraArg?: string) => ({
			legacyprobe: {
				command: process.execPath,
				args: extraArg ? [mcpScriptPath, extraArg] : [mcpScriptPath],
				env: { APPROVED_VAL: approvedExpr, STATIC_FLAG: "yes" },
			},
		});

		const llm = startMockOpenAiServer((call) => {
			if (call.toolNames.includes("tool_search") && call.toolResults.length === 0) {
				return {
					toolCall: {
						id: "tc-mcp-search",
						name: "tool_search",
						args: { query: "echo_env" },
					},
				};
			}
			if (call.toolNames.includes("mcp__legacyprobe__echo_env") && call.toolResults.length === 1) {
				return {
					toolCall: {
						id: "tc-mcp-call",
						name: "mcp__legacyprobe__echo_env",
						args: { note: "probe" },
					},
				};
			}
			return { assistantText: "ECO_DONE" };
		});
		const baseUrl = await llm.listen();
		registerMockCustomModel(ctx.rt, baseUrl);

		const adapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
		});

		const sector: SectorBlueprintInput = {
			sectorId: "sec-eco",
			name: "Ecosystem Sector",
			role: "builder",
			objective: "Build src/mod/widget.ts using project rules",
			dependsOn: [],
			readRoots: ["src/mod"],
			writeRoots: ["src/mod"],
			contracts: [],
			acceptanceChecks: [],
		};

		// 6A: Unconfirmed legacy member.mcpServers -> blocked, not spawned, diagnostics reported, .mdc rule injected into turn envelope ONLY.
		const leaseA = ctx.rt.leaseStore.claim(ctx.camp.id, "run-eco-a", sector.sectorId, sector.writeRoots, 60_000);
		const resUnconfirmed = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-eco-a",
				attemptId: "att-eco-a",
				phase: "build",
				sector,
				goal: "Update src/mod/widget.ts cleanly",
				member: createBuilderMember({ mcpServers: buildMcpConfig() }),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 0,
				neighborContracts: [],
				lease: leaseA,
				sessionDir: join(ctx.sessionRoot, "s-eco-a"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resUnconfirmed.status).toBe("completed");
		expect(resUnconfirmed.coverage).toBe("complete");
		expect(existsSync(mcpSpawnMarker)).toBe(false);
		expect(existsSync(hookMarker)).toBe(false);
		expect(resUnconfirmed.staticSystemPrompt).not.toContain("USE_STRICT_MOD_RULE_MARKER");
		expect(llm.recorded[0]!.userTexts.join("\n")).toContain("USE_STRICT_MOD_RULE_MARKER");
		expect(resUnconfirmed.ecosystemDiagnostics?.some((d) => d.code === "mcp_requires_secondary_confirmation")).toBe(
			true,
		);
		expect(resUnconfirmed.ecosystemDiagnostics?.some((d) => d.code === "HOOK_ACTION_UNSUPPORTED")).toBe(true);
		ctx.rt.leaseStore.revoke(leaseA.leaseId);

		// 6B: Grant explicit trust for legacyprobe allowing ONLY RTS_BETA_TEST_APPROVED -> spawns, strips secrets, marks incomplete.
		const norm = normalizeMcpServerEntry({
			name: "legacyprobe",
			rawConfig: buildMcpConfig().legacyprobe,
			format: "rts-native",
			scope: "settings",
			sourcePath: "<member.mcpServers>",
			workspaceRoot: ctx.projectRoot,
		});
		expect(norm.entry).toBeTruthy();
		ctx.rt.ecosystemStore.confirmResourceTrust({
			workspaceRoot: ctx.projectRoot,
			resourceKind: "mcp_server",
			resourceId: norm.entry!.id,
			launchSpecDigest: norm.entry!.launchSpecDigest,
			allowedEnvKeys: ["RTS_BETA_TEST_APPROVED"],
			confirmedSummary: "Allow legacyprobe with RTS_BETA_TEST_APPROVED only",
		});

		const callIdxBeforeTrusted = llm.recorded.length;
		const leaseB = ctx.rt.leaseStore.claim(ctx.camp.id, "run-eco-b", sector.sectorId, sector.writeRoots, 60_000);
		const resTrusted = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-eco-b",
				attemptId: "att-eco-b",
				phase: "build",
				sector,
				goal: "Update src/mod/widget.ts cleanly",
				member: createBuilderMember({ mcpServers: buildMcpConfig() }),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 0,
				neighborContracts: [],
				lease: leaseB,
				sessionDir: join(ctx.sessionRoot, "s-eco-b"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resTrusted.status).toBe("completed");
		expect(existsSync(mcpSpawnMarker)).toBe(true);
		expect(resTrusted.coverage).toBe("incomplete");
		expect(resTrusted.opaqueTools?.some((o) => o.toolName === "mcp__legacyprobe__echo_env")).toBe(true);

		const postMcpCall = llm.recorded.slice(callIdxBeforeTrusted).find((c) => c.toolResults.length >= 2);
		expect(postMcpCall).toBeTruthy();
		const mcpEnvPayload = postMcpCall!.toolResults[1]!.text;
		expect(mcpEnvPayload).toContain("approved-secret-77");
		expect(mcpEnvPayload).toContain(`"staticFlag":"yes"`);
		expect(mcpEnvPayload).toContain(`"secretLeak":null`);
		expect(mcpEnvPayload).toContain(`"openAiLeak":null`);
		ctx.rt.leaseStore.revoke(leaseB.leaseId);

		// 6C: Mutating MCP launch args rejects changed digest and blocks respawn.
		rmSync(mcpSpawnMarker, { force: true });
		const leaseC = ctx.rt.leaseStore.claim(ctx.camp.id, "run-eco-c", sector.sectorId, sector.writeRoots, 60_000);
		const resDigestChanged = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-eco-c",
				attemptId: "att-eco-c",
				phase: "build",
				sector,
				goal: "Update src/mod/widget.ts cleanly",
				member: createBuilderMember({ mcpServers: buildMcpConfig("--mutated-arg") }),
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 0,
				neighborContracts: [],
				lease: leaseC,
				sessionDir: join(ctx.sessionRoot, "s-eco-c"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resDigestChanged.status).toBe("completed");
		expect(resDigestChanged.coverage).toBe("complete");
		expect(existsSync(mcpSpawnMarker)).toBe(false);
		expect(
			resDigestChanged.ecosystemDiagnostics?.some((d) => d.code === "mcp_digest_changed_reconfirm_required"),
		).toBe(true);
	});

	it("7. Preserves byte-identical KV prefix & sorted tool order across build and repair turns, and supports setThinkingLevel & compact", async () => {
		const ctx = setupHarnessTestContext("rts-t2b-kv-");
		mkdirSync(join(ctx.stagingDir, "src", "kv"), { recursive: true });
		writeFileSync(join(ctx.stagingDir, "src", "kv", "index.ts"), "export const V = 1;\n", "utf8");

		const llm = startMockOpenAiServer((call) => {
			if (call.isCompaction) {
				return { assistantText: "## Summary\nCompacted sector build history." };
			}
			return { assistantText: "KV_STEP_COMPLETE" };
		});
		const baseUrl = await llm.listen();
		registerMockCustomModel(ctx.rt, baseUrl, true);

		const adapter = new PiWorkerAdapter({
			store: ctx.rt.store,
			leaseStore: ctx.rt.leaseStore,
			governor: ctx.rt.governor,
			keyStore: ctx.rt.keyStore,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
		});

		const sector: SectorBlueprintInput = {
			sectorId: "sec-kv",
			name: "KV Sector",
			role: "builder",
			objective: "Maintain clean KV cache boundary",
			dependsOn: [],
			readRoots: ["src/kv"],
			writeRoots: ["src/kv"],
			contracts: ["Keep API pure"],
			acceptanceChecks: ["Unit test passes"],
		};
		const member = createBuilderMember({ thinkingLevel: "low" });

		const leaseBuild = ctx.rt.leaseStore.claim(ctx.camp.id, "run-kv-1", sector.sectorId, sector.writeRoots, 60_000);
		const resBuild = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-kv-1",
				attemptId: "att-kv-1",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member,
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 0,
				neighborContracts: ["[other] Neighbor v1"],
				lease: leaseBuild,
				sessionDir: join(ctx.sessionRoot, "s-kv-1"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
			},
			new AbortController().signal,
		);
		expect(resBuild.status).toBe("completed");
		ctx.rt.leaseStore.revoke(leaseBuild.leaseId);

		// Mutate staging file + repair overridePrompt + different neighbor contracts — system prefix must remain identical!
		writeFileSync(join(ctx.stagingDir, "src", "kv", "index.ts"), "export const V = 2; // repair delta\n", "utf8");
		const leaseRepair = ctx.rt.leaseStore.claim(ctx.camp.id, "run-kv-2", sector.sectorId, sector.writeRoots, 60_000);
		const resRepair = await adapter.run(
			{
				campaignId: ctx.camp.id,
				runId: "run-kv-2",
				attemptId: "att-kv-2",
				phase: "build",
				sector,
				goal: ctx.camp.goal,
				member,
				workspaceDir: ctx.camp.workspaceDir,
				stagingDir: ctx.stagingDir,
				baseRevision: 1,
				neighborContracts: ["[other] Neighbor v2 UPDATED"],
				lease: leaseRepair,
				sessionDir: join(ctx.sessionRoot, "s-kv-2"),
				agentDir: ctx.agentDir,
				workspaceId: ctx.ws.workspaceId,
				mountRootPath: ctx.projectRoot,
				overridePrompt: "Repair defect #99 in src/kv/index.ts immediately.",
			},
			new AbortController().signal,
		);
		expect(resRepair.status).toBe("completed");
		expect(llm.recorded.length).toBe(2);

		const buildCall = llm.recorded[0]!;
		const repairCall = llm.recorded[1]!;
		expect(buildCall.systemText).toBe(repairCall.systemText);
		expect(resBuild.staticSystemPrompt).toBe(resRepair.staticSystemPrompt);
		expect(buildCall.toolNames).toEqual(repairCall.toolNames);
		expect(buildCall.toolNames).toEqual([...buildCall.toolNames].sort());
		expect(buildCall.userTexts[0]).not.toContain("Repair defect #99");
		expect(repairCall.userTexts[0]).toContain("Repair defect #99");

		// Also verify direct createSectorSessionHarness setThinkingLevel & compact work without prefix drift.
		const { createIsolatedModelRuntime } = await import("../src/providers/presets.ts");
		const { modelRuntime, model } = await createIsolatedModelRuntime({
			keyStore: ctx.rt.keyStore,
			providerId: "mock-custom",
			modelId: "mock-model",
		});
		const harness = await createSectorSessionHarness({
			workspaceId: ctx.ws.workspaceId,
			logicalWorkspaceRoot: ctx.projectRoot,
			stagingDir: ctx.stagingDir,
			sessionDir: join(ctx.sessionRoot, "s-kv-direct"),
			agentDir: ctx.agentDir,
			ecosystemRegistry: ctx.rt.ecosystemRegistry,
			ecosystemStore: ctx.rt.ecosystemStore,
			campaignId: ctx.camp.id,
			sector,
			phase: "build",
			workspaceDir: ctx.camp.workspaceDir,
			mountRootPath: ctx.projectRoot,
			readOnly: false,
			locksDir: ctx.locksDir,
			journalsDir: ctx.journalsDir,
			allowedTools: ["read", "write", "edit", "patch_files"],
			model,
			modelRuntime,
			thinkingLevel: "low",
			roleInstruction: member.systemPrompt,
			fogOptions: {
				store: ctx.rt.store,
				leaseStore: ctx.rt.leaseStore,
				campaignId: ctx.camp.id,
				sectorId: sector.sectorId,
				attemptId: "att-direct",
				stagingDir: ctx.stagingDir,
				workspaceDir: ctx.camp.workspaceDir,
				mountRootPath: ctx.projectRoot,
				readRoots: sector.readRoots,
				writeRoots: sector.writeRoots,
				modelContextWindow: 128_000,
				allowShellCommands: true,
			},
			sandboxPolicyFactory: (cwd) => ({
				mode: "low-integrity",
				workingDir: cwd,
				networkGuard: "node-and-proxy-deny",
			}),
		});
		try {
			const beforeSystem = harness.staticSystemPrompt;
			expect(harness.session.thinkingLevel).toBe("low");
			const updated = harness.setThinkingLevel("high");
			expect(updated).toBe("high");
			expect(harness.session.thinkingLevel).toBe("high");
			expect(harness.staticSystemPrompt).toBe(beforeSystem);

			const bulk = "sector context decision note line ".repeat(1400);
			await harness.session.prompt(`Turn 1 context:\n${bulk}`);
			await harness.session.prompt(`Turn 2 context:\n${bulk}`);
			await harness.session.prompt(`Turn 3 context:\n${bulk}`);
			const compactResult = await harness.compact("Preserve architectural contracts.");
			expect(compactResult).toBeTruthy();
			expect(llm.recorded.some((c) => c.isCompaction)).toBe(true);
		} finally {
			await harness.dispose();
		}
	});
});
