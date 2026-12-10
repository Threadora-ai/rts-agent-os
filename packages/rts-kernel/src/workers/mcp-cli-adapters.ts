import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createMcpExtension, type InlineExtension, type McpServerConfig } from "@earendil-works/pi-coding-agent";
import type { SquadMemberProfile } from "../contracts/types.ts";
import { buildScopedSectorPrompt, collectCorpusStats } from "../fog/fog-of-war.ts";
import { WorkerWatchdog } from "../governor/economy-power.ts";
import { prepareExclusiveLowIntegrityDir, runSandboxedProcess } from "../sandbox/sandbox-runner.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { EventEmitterFn } from "../workspace/mine-leases.ts";
import type { WorkerAssignment, WorkerRunner, WorkerRunResult } from "./pi-worker.ts";

const SENSITIVE_HOST_ENV_KEYS = [
	"DEEPSEEK_API_KEY",
	"ARK_API_KEY",
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
];

export function sanitizeMcpServerConfigForWorker(rawConfig: unknown): McpServerConfig {
	const cloned = structuredClone(rawConfig) as Record<string, unknown>;
	if (cloned.exposure === undefined) {
		cloned.exposure = "direct";
	}
	if (typeof cloned.command === "string") {
		const userEnv =
			cloned.env && typeof cloned.env === "object" && !Array.isArray(cloned.env)
				? { ...(cloned.env as Record<string, string>) }
				: {};
		for (const key of SENSITIVE_HOST_ENV_KEYS) {
			if (!(key in userEnv)) {
				userEnv[key] = "";
			}
		}
		cloned.env = userEnv;
	}
	return cloned as McpServerConfig;
}

export function createScopedMcpExtensions(member: SquadMemberProfile, sessionDir: string): InlineExtension[] {
	const mcpServers = member.mcpServers ?? {};
	const entries = Object.entries(mcpServers);
	if (entries.length === 0) return [];

	const registerExtension: InlineExtension = (pi) => {
		for (const [name, rawConfig] of entries) {
			pi.registerMcpServer(name, sanitizeMcpServerConfigForWorker(rawConfig));
		}
	};

	const mcpExtension = createMcpExtension({
		loadConfig: () => ({ servers: [], errors: [] }),
		logPath: join(sessionDir, "mcp.log"),
		startupWaitMs: 5_000,
	});

	return [registerExtension, mcpExtension];
}

export function splitCommandTokens(commandLine: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;

	for (let i = 0; i < commandLine.length; i += 1) {
		const ch = commandLine[i];
		if (ch === "\\") {
			// Count consecutive backslashes; treat backslashes specially only when followed by double-quote
			// (matching Windows CommandLineToArgvW rules so C:\Users\... paths stay intact).
			let slashes = 1;
			while (i + slashes < commandLine.length && commandLine[i + slashes] === "\\") {
				slashes += 1;
			}
			const nextChar = commandLine[i + slashes];
			if (nextChar === '"') {
				current += "\\".repeat(Math.floor(slashes / 2));
				if (slashes % 2 === 1) {
					current += '"';
					i += slashes;
					continue;
				}
				i += slashes - 1;
				continue;
			}
			current += "\\".repeat(slashes);
			i += slashes - 1;
			continue;
		}
		if (quote) {
			if (ch === quote) {
				quote = undefined;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}

	if (quote) {
		throw new Error(`Unterminated quote in cliCommand: ${commandLine}`);
	}
	if (current.length > 0) {
		tokens.push(current);
	}
	return tokens;
}

function resolveExecutablePath(executable: string): { found: boolean; resolvedPath: string } {
	if (!executable) {
		return { found: false, resolvedPath: "" };
	}
	if (/[\\/]/.test(executable) || /^[A-Za-z]:/.test(executable)) {
		return { found: existsSync(executable), resolvedPath: executable };
	}
	const locator = process.platform === "win32" ? "where.exe" : "which";
	const res = spawnSync(locator, [executable], {
		encoding: "utf8",
		windowsHide: true,
		timeout: 5_000,
	});
	if (res.status !== 0) {
		return { found: false, resolvedPath: executable };
	}
	const candidates = (res.stdout ?? "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (candidates.length === 0) {
		return { found: false, resolvedPath: executable };
	}
	if (process.platform === "win32") {
		const exePreferred = candidates.find((c) => /\.(?:exe|com)$/i.test(c)) ?? candidates[0];
		return { found: true, resolvedPath: exePreferred };
	}
	return { found: true, resolvedPath: candidates[0] };
}

export function verifyCliAdapterCapability(cliCommand: string): { ok: boolean; executable: string; reason?: string } {
	let tokens: string[];
	try {
		tokens = splitCommandTokens(cliCommand.trim());
	} catch (error) {
		return {
			ok: false,
			executable: "",
			reason: error instanceof Error ? error.message : String(error),
		};
	}
	if (tokens.length === 0) {
		return { ok: false, executable: "", reason: "cliCommand is empty" };
	}
	const exe = tokens[0];
	const lookup = resolveExecutablePath(exe);
	if (!lookup.found) {
		return {
			ok: false,
			executable: exe,
			reason: `Executable "${exe}" not found on PATH or filesystem`,
		};
	}
	return { ok: true, executable: lookup.resolvedPath };
}

export function killProcessTree(pid: number): void {
	if (!Number.isFinite(pid) || pid <= 0) return;
	if (process.platform === "win32") {
		spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
			windowsHide: true,
			stdio: "ignore",
			timeout: 5_000,
		});
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process already exited.
		}
	}
}

export interface ExternalCliWorkerDependencies {
	store: SqliteStore;
	onEvent?: EventEmitterFn;
	idleTimeoutMs?: number;
	maxRuntimeMs?: number;
}

export class ExternalCliWorkerAdapter implements WorkerRunner {
	private readonly deps: ExternalCliWorkerDependencies;

	constructor(deps: ExternalCliWorkerDependencies) {
		this.deps = deps;
	}

	async run(assignment: WorkerAssignment, externalSignal: AbortSignal): Promise<WorkerRunResult> {
		if (externalSignal.aborted) {
			return {
				status: "cancelled",
				assistantText: "",
				totalTokens: 0,
				totalCostUsd: 0,
				billingProvenance: "external_cli_unmetered",
				errorMessage: "Cancelled before start",
			};
		}

		const rawCmd = assignment.member.cliCommand?.trim() ?? "";
		const cap = verifyCliAdapterCapability(rawCmd);
		if (!cap.ok) {
			return {
				status: "failed",
				assistantText: "",
				totalTokens: 0,
				totalCostUsd: 0,
				billingProvenance: "external_cli_unmetered",
				errorMessage: cap.reason ?? `Invalid CLI command "${rawCmd}"`,
			};
		}

		const tokens = splitCommandTokens(rawCmd);
		const readableRoots = [...new Set([...assignment.sector.readRoots, ...assignment.sector.writeRoots])];
		const scopedCorpus = collectCorpusStats(assignment.stagingDir, readableRoots, { includeContent: true });
		const promptText =
			assignment.overridePrompt ??
			buildScopedSectorPrompt({
				goal: assignment.goal,
				sector: assignment.sector,
				roleInstruction: assignment.member.systemPrompt,
				neighborContracts: assignment.neighborContracts,
				scopedFiles: scopedCorpus.snippets,
			});

		let injectedPromptInArg = false;
		const args = tokens.slice(1).map((tok) => {
			let next = tok
				.replaceAll("{stagingDir}", assignment.stagingDir)
				.replaceAll("{sectorId}", assignment.sector.sectorId)
				.replaceAll("{phase}", assignment.phase);
			if (next.includes("{prompt}")) {
				injectedPromptInArg = true;
				next = next.replaceAll("{prompt}", promptText);
			}
			return next;
		});

		if (existsSync(assignment.stagingDir)) {
			prepareExclusiveLowIntegrityDir(assignment.stagingDir);
		}
		const streamId = `${assignment.sector.sectorId}:${assignment.attemptId}`;
		let abortReason = "";
		let cancelled = false;
		let outputBuffer = "";
		const decoder = new StringDecoder("utf8");
		const runAbort = new AbortController();

		const emitLogChunk = (chunkText: string): void => {
			if (!chunkText) return;
			outputBuffer += chunkText;
			this.deps.store.appendTerminalLog(assignment.campaignId, streamId, chunkText);
			const outEnv = this.deps.store.appendEvent(assignment.campaignId, "worker.output", {
				sectorId: assignment.sector.sectorId,
				attemptId: assignment.attemptId,
				memberId: assignment.member.id,
				delta: chunkText,
			});
			this.deps.onEvent?.(outEnv);
			const termEnv = this.deps.store.appendEvent(assignment.campaignId, "terminal.available", {
				sectorId: assignment.sector.sectorId,
				streamId,
			});
			this.deps.onEvent?.(termEnv);
		};

		const watchdog = new WorkerWatchdog({
			idleTimeoutMs: this.deps.idleTimeoutMs ?? 120_000,
			maxRuntimeMs: this.deps.maxRuntimeMs ?? 300_000,
			onTrigger: (reason) => {
				abortReason = reason;
				runAbort.abort();
			},
		});

		const onAbort = (): void => {
			cancelled = true;
			abortReason = "Cancelled by coordinator";
			runAbort.abort();
		};
		externalSignal.addEventListener("abort", onAbort, { once: true });

		try {
			const result = await runSandboxedProcess(
				cap.executable,
				args,
				{
					mode: "low-integrity",
					workingDir: assignment.stagingDir,
					networkGuard: "allow",
					signal: runAbort.signal,
					extraEnv: {
						RTS_CAMPAIGN_ID: assignment.campaignId,
						RTS_SECTOR_ID: assignment.sector.sectorId,
						RTS_PHASE: assignment.phase,
						RTS_STAGING_DIR: assignment.stagingDir,
					},
				},
				{
					stdinText: !injectedPromptInArg && promptText ? `${promptText}\n` : undefined,
					onData: (chunk) => {
						watchdog.touch();
						emitLogChunk(decoder.write(chunk));
					},
				},
			);
			const flush = decoder.end();
			if (flush) emitLogChunk(flush);

			if (cancelled || result.aborted) {
				return {
					status: "cancelled",
					assistantText: outputBuffer,
					totalTokens: 0,
					totalCostUsd: 0,
					billingProvenance: "external_cli_unmetered",
					errorMessage: abortReason || "Cancelled by coordinator",
				};
			}
			if (abortReason || result.exitCode !== 0) {
				return {
					status: "failed",
					assistantText: outputBuffer,
					totalTokens: 0,
					totalCostUsd: 0,
					billingProvenance: "external_cli_unmetered",
					errorMessage:
						abortReason ||
						`External CLI exited with code ${result.exitCode ?? "null"}${result.signal ? ` (signal ${result.signal})` : ""}`,
				};
			}
			return {
				status: "completed",
				assistantText: outputBuffer,
				totalTokens: 0,
				totalCostUsd: 0,
				billingProvenance: "external_cli_unmetered",
			};
		} catch (error) {
			return {
				status: cancelled ? "cancelled" : "failed",
				assistantText: outputBuffer,
				totalTokens: 0,
				totalCostUsd: 0,
				billingProvenance: "external_cli_unmetered",
				errorMessage: error instanceof Error ? error.message : String(error),
			};
		} finally {
			watchdog.stop();
			externalSignal.removeEventListener("abort", onAbort);
		}
	}
}
