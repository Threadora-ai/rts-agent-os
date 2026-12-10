import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import type {
	BattlefieldUnitState,
	EcosystemDiagnostic,
	SectorBlueprintInput,
	WorkerAssignment,
	WorkerBillingProvenance,
} from "../contracts/types.ts";
import type { EcosystemRegistry } from "../ecosystem/ecosystem-registry.ts";
import type { EcosystemStore } from "../ecosystem/ecosystem-store.ts";
import { collectCorpusStats, estimateTokensHeuristic } from "../fog/fog-of-war.ts";
import type { CommanderDecisionGate } from "../gate/decision-gate.ts";
import { BudgetExhaustedError, type EconomyPowerGovernor, WorkerWatchdog } from "../governor/economy-power.ts";
import {
	extractAssistantCacheStats,
	formatSectorRoleContext,
	formatSectorTurnEnvelope,
	formatThreadResourceContext,
} from "../harness/cache-prompt-builder.ts";
import {
	createSectorSessionHarness,
	type SectorApprovalContext,
	type SectorSessionHarness,
} from "../harness/session-harness.ts";
import { createIsolatedModelRuntime, type RuntimeKeyStore } from "../providers/presets.ts";
import { prepareExclusiveLowIntegrityDir } from "../sandbox/sandbox-runner.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import { screenshotImages } from "../verification/runtime-browser-probe.ts";
import type { EventEmitterFn, MineLeaseStore } from "../workspace/mine-leases.ts";

export type { WorkerAssignment } from "../contracts/types.ts";

export interface WorkerRunResult {
	status: "completed" | "failed" | "cancelled";
	assistantText: string;
	totalTokens: number;
	totalCostUsd: number;
	billingProvenance?: WorkerBillingProvenance;
	budgetExhausted?: boolean;
	errorMessage?: string;
	sessionFile?: string;
	staticSystemPrompt?: string;
	activeTools?: string[];
	ecosystemDiagnostics?: EcosystemDiagnostic[];
	opaqueTools?: Array<{ toolName: string; toolCallId: string; reason: string }>;
	coverage?: "complete" | "incomplete";
}

export interface WorkerRunner {
	run(assignment: WorkerAssignment, signal: AbortSignal): Promise<WorkerRunResult>;
}

export interface PiWorkerDependencies {
	store: SqliteStore;
	leaseStore: MineLeaseStore;
	governor: EconomyPowerGovernor;
	keyStore: RuntimeKeyStore;
	decisionGate?: CommanderDecisionGate;
	autoResolveEscalations?: boolean;
	onEvent?: EventEmitterFn;
	idleTimeoutMs?: number;
	maxRuntimeMs?: number;
	ecosystemRegistry?: EcosystemRegistry;
	ecosystemStore?: EcosystemStore;
	protectedDirs?: string[];
	journalsDir?: string;
	locksDir?: string;
}

function resolveWindowsSafeTools(allowedTools: readonly string[], phase: WorkerAssignment["phase"]): string[] {
	const readOnlyPhase = phase === "recon" || phase === "red_review" || phase === "qa";
	const baseAllowed = readOnlyPhase
		? allowedTools.filter((t) => ["read", "grep", "find", "ls"].includes(t))
		: [...allowedTools];
	if (process.platform === "win32") {
		return [...new Set(baseAllowed)];
	}
	return [...new Set(baseAllowed.filter((t) => t !== "powershell"))];
}

function extractTextFromMessage(msg: AgentMessage): string {
	if (!msg || typeof msg !== "object") return "";
	const content = (msg as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } =>
			Boolean(part && part.type === "text" && typeof part.text === "string"),
		)
		.map((part) => part.text)
		.join("");
}

export function buildReconPrompt(params: {
	goal: string;
	files: Array<{ path: string; bytes: number }>;
	mountRootPath?: string;
	previousError?: string;
}): string {
	const sections: string[] = [];
	if (params.previousError) {
		sections.push(
			`PREVIOUS BLUEPRINT REJECTED: ${params.previousError}\nFix the validation error above and re-emit ONLY valid JSON using the EXACT schema keys ("sectorId", "name", "role", "objective", "dependsOn", "readRoots", "writeRoots", "contracts", "acceptanceChecks").`,
		);
	}
	sections.push(
		`Goal: ${params.goal}`,
		`Workspace files snapshot (${params.files.length} files):\n${
			params.files.map((f) => `- ${f.path} (${f.bytes} bytes)`).join("\n") || "- (empty workspace)"
		}`,
	);
	if (params.mountRootPath) {
		sections.push(
			`Mounted project workspace: your isolated working directory "." is ALREADY a sandbox mirror of "${params.mountRootPath}". ALL tool paths and ALL "readRoots"/"writeRoots" MUST be workspace-relative paths (e.g. "pony-lake-ride.html" or "src/app.ts")—NEVER include "${params.mountRootPath}", drive letters, or absolute paths. Approved outputs are safely synced back to "${params.mountRootPath}" after verification.`,
		);
	}
	sections.push(
		`Inspect workspace metadata carefully, then respond strictly with JSON matching: {"sectors":[{"sectorId":"...","name":"...","role":"builder","objective":"...","dependsOn":[],"readRoots":[],"writeRoots":["..."],"contracts":["..."],"acceptanceChecks":["..."]}]}`,
		`Ensure sectors have disjoint writeRoots and acyclic dependsOn.`,
		`Context & readRoots discipline: for greenfield / new-file tasks (e.g. drawing or creating a new standalone .html/.svg file), set "readRoots": [] so unrelated pre-existing files in the folder are NOT injected into the builder. Only include an existing file in "readRoots" when the campaign goal explicitly asks to modify/reference that exact file or imports/depends on it.`,
		`Match sector granularity to real file modularity: for a single self-contained file deliverable (e.g. one standalone index.html), emit 1 focused builder sector (or at most 2 if adding a separate test suite); NEVER chain 3+ sequential sectors editing the exact same file. Reserve multi-sector plans for genuinely independent files or modules that can build in parallel.`,
	);
	return sections.join("\n\n");
}

export class PiWorkerAdapter implements WorkerRunner {
	private readonly deps: PiWorkerDependencies;

	constructor(deps: PiWorkerDependencies) {
		this.deps = deps;
	}

	async run(assignment: WorkerAssignment, externalSignal: AbortSignal): Promise<WorkerRunResult> {
		mkdirSync(assignment.sessionDir, { recursive: true });
		mkdirSync(assignment.agentDir, { recursive: true });

		const { modelRuntime, model } = await createIsolatedModelRuntime({
			keyStore: this.deps.keyStore,
			providerId: assignment.member.providerId,
			modelId: assignment.member.modelId,
			baseUrl: assignment.member.baseUrl,
			apiKeyEnvVar: assignment.member.apiKeyEnvVar,
		});

		const readOnlyPhase =
			assignment.phase === "recon" || assignment.phase === "red_review" || assignment.phase === "qa";
		if (!readOnlyPhase && existsSync(assignment.stagingDir)) {
			prepareExclusiveLowIntegrityDir(assignment.stagingDir);
		}
		const readableRoots = [...new Set([...assignment.sector.readRoots, ...assignment.sector.writeRoots])];
		const reconOrCriticRoots =
			assignment.phase === "recon" || assignment.phase === "qa" ? ["."] : assignment.sector.readRoots;
		const scopedCorpus = readOnlyPhase
			? collectCorpusStats(assignment.stagingDir, reconOrCriticRoots, {
					includeContent: assignment.phase !== "recon",
					maxSnippetBytes: 4_096,
				})
			: collectCorpusStats(assignment.stagingDir, readableRoots, {
					includeContent: true,
					maxSnippetBytes: 4_096,
				});

		const rawTaskBody =
			assignment.overridePrompt ??
			(assignment.phase === "recon"
				? buildReconPrompt({
						goal: assignment.goal,
						files: scopedCorpus.snippets,
						mountRootPath: assignment.mountRootPath,
						previousError: assignment.reconPreviousError,
					})
				: [
						`Execute your assigned sector "${assignment.sector.name}" (${assignment.sector.sectorId}). Deliver complete, polished files directly inside writeRoots (${assignment.sector.writeRoots.join(", ")}) using write/edit. Keep every write/edit tool call under ~10 KB (~2,500 tokens) so arguments NEVER truncate at 8,192 output tokens. For rich single-file HTML/SVG/CSS pages, first write a clean scaffold with unique HTML placeholder comments (e.g. <!-- LAYER_BACKGROUND -->, <!-- LAYER_SUBJECT -->, <!-- LAYER_FOREGROUND -->), then fill each placeholder in 2-3 concise edit calls aiming for a crisp ~12-20 KB deliverable without bloated repetitive elements. Do NOT run exploratory shell commands (node --version, Get-Location) or custom PowerShell/Python HTML/SVG validation scripts; only run shell commands for real project tests (node --test, npm test, node --check on .js/.mjs). Once files are written, stop immediately and summarize—Red-Team Wave 1-3 verifies HTML/SVG structure, geometry, security, and compliance automatically.`,
						...(assignment.mountRootPath
							? [
									`Reminder: your isolated sandbox "." is ALREADY a mirror of "${assignment.mountRootPath}". Use only workspace-relative paths inside writeRoots (${assignment.sector.writeRoots.join(", ")}) for all tool calls—never drive prefixes.`,
								]
							: []),
					].join("\n\n"));

		const localAbort = new AbortController();
		let abortReason = "";
		let sawBudgetExhausted = false;
		const onExternalAbort = (): void => {
			abortReason = "Cancelled by coordinator";
			localAbort.abort();
		};
		if (externalSignal.aborted) {
			return {
				status: "cancelled",
				assistantText: "",
				totalTokens: 0,
				totalCostUsd: 0,
				billingProvenance: "metered_api",
				errorMessage: "Cancelled before start",
			};
		}
		externalSignal.addEventListener("abort", onExternalAbort, { once: true });

		const watchdog = new WorkerWatchdog({
			idleTimeoutMs: this.deps.idleTimeoutMs ?? 90_000,
			maxRuntimeMs: this.deps.maxRuntimeMs ?? 300_000,
			onTrigger: (reason) => {
				abortReason = reason;
				localAbort.abort();
			},
		});

		const pendingReservationIds: string[] = [];
		let totalTokens = 0;
		let totalCostUsd = 0;
		let stepStartMs = Date.now();
		let firstTokenMs: number | undefined;
		let activeToolsCount = 0;
		let usageCallIndex = 0;

		const unitSectorId =
			assignment.phase === "build" || assignment.phase === "repair" ? assignment.sector.sectorId : undefined;
		const emitUnit = (status: BattlefieldUnitState["status"], lastTool?: string): void => {
			const unit: BattlefieldUnitState = {
				unitId: assignment.attemptId,
				memberId: assignment.member.id,
				name: assignment.member.name,
				faction: assignment.member.faction,
				role: assignment.member.role,
				phase: assignment.phase,
				...(assignment.phase === "recon" || assignment.phase === "qa"
					? {}
					: { sectorId: assignment.sector.sectorId }),
				status,
				...(lastTool ? { lastTool } : {}),
				updatedAt: new Date().toISOString(),
			};
			const env = this.deps.store.appendEvent(assignment.campaignId, "unit.state", { unit });
			this.deps.onEvent?.(env);
		};
		emitUnit("active");

		const governorExtension: InlineExtension = (pi) => {
			pi.on("before_provider_request", async (event) => {
				watchdog.touch();
				if (activeToolsCount === 0 && firstTokenMs === undefined) {
					stepStartMs = Date.now();
				}
				// Release any previous un-settled reservation from a retried request before reserving anew.
				while (pendingReservationIds.length > 0) {
					const staleId = pendingReservationIds.shift()!;
					this.deps.governor.release(staleId);
				}
				try {
					this.deps.governor.checkRateLimit(assignment.campaignId);
					const payloadStr = JSON.stringify(event.payload ?? "");
					const estInput = estimateTokensHeuristic(payloadStr);
					const estReserveTokens = estInput + Math.min(4_096, model.maxTokens || 4_096);
					const estReserveCost = Number(
						(((estInput * model.cost.input + 2_048 * model.cost.output) / 1_000_000) * 1.25).toFixed(6),
					);
					const reservation = this.deps.governor.reserve({
						campaignId: assignment.campaignId,
						workerId: assignment.member.id,
						sectorId: assignment.phase === "recon" ? "recon" : assignment.sector.sectorId,
						estimatedTokens: estReserveTokens,
						estimatedCostUsd: estReserveCost,
						workerSharePct: assignment.member.budgetSharePct,
					});
					pendingReservationIds.push(reservation.reservationId);
				} catch (error) {
					abortReason = error instanceof Error ? error.message : String(error);
					if (error instanceof BudgetExhaustedError) {
						sawBudgetExhausted = true;
					}
					localAbort.abort();
					throw error;
				}
				return undefined;
			});

			pi.on("after_provider_response", async () => {
				watchdog.touch();
			});

			pi.on("message_end", async (event) => {
				watchdog.touch();
				const msg = event.message as AssistantMessage;
				if (msg && msg.role === "assistant" && msg.usage) {
					const inputTokens = msg.usage.input ?? 0;
					const cacheReadTokens = msg.usage.cacheRead ?? 0;
					const cacheWriteTokens = msg.usage.cacheWrite ?? 0;
					const outputTokens = msg.usage.output ?? 0;
					const usedTokens =
						msg.usage.totalTokens || inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
					const billing = extractAssistantCacheStats(msg, undefined, model);
					const usedCost = msg.usage.cost?.total || billing.costUsd;
					totalTokens += usedTokens;
					totalCostUsd += usedCost;

					const endMs = Date.now();
					const durationMs = Math.max(1, endMs - stepStartMs);
					const generationMs = firstTokenMs !== undefined ? Math.max(1, endMs - firstTokenMs) : undefined;
					usageCallIndex += 1;
					const usageAvailable =
						inputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0 || outputTokens > 0 || usedTokens > 0;
					const inserted = this.deps.store.recordCampaignUsageSample({
						campaignId: assignment.campaignId,
						...(unitSectorId ? { sectorId: unitSectorId } : {}),
						...(assignment.turnId ? { turnId: assignment.turnId } : {}),
						attemptId: assignment.attemptId,
						phase: assignment.phase,
						memberId: assignment.member.id,
						providerId: msg.provider || assignment.member.providerId,
						modelId: msg.model || assignment.member.modelId,
						inputTokens,
						cacheReadTokens,
						cacheWriteTokens,
						outputTokens,
						totalTokens: usedTokens,
						costUsd: usedCost,
						pricingUnknownTokens: billing.pricingUnknownTokens,
						durationMs,
						...(generationMs !== undefined ? { generationMs } : {}),
						...(generationMs !== undefined && generationMs >= 100 && outputTokens > 0
							? { timedOutputTokens: outputTokens }
							: {}),
						providerCallId: `${assignment.attemptId}:step-${usageCallIndex}`,
						usageAvailable,
					});
					const usageEnv = this.deps.store.appendEvent(assignment.campaignId, "usage.changed", {
						...(unitSectorId ? { sectorId: unitSectorId } : {}),
						usage: this.deps.store.getCampaignUsageSummary(assignment.campaignId),
						sectorUsage: this.deps.store.getSectorUsageMap(assignment.campaignId),
						phaseUsage: this.deps.store.getPhaseUsageMap(assignment.campaignId),
						turnUsage: this.deps.store.getTurnUsageMap(assignment.campaignId),
					});
					this.deps.onEvent?.(usageEnv);
					if (inserted && unitSectorId) {
						const modTelemetry = this.deps.store.getModuleTelemetry(assignment.campaignId, unitSectorId);
						if (modTelemetry) {
							this.deps.onEvent?.(
								this.deps.store.appendEvent(assignment.campaignId, "module.telemetry", {
									module: modTelemetry,
								}),
							);
						}
					}
					stepStartMs = Date.now();
					firstTokenMs = undefined;

					const resId = pendingReservationIds.shift();
					if (resId) {
						this.deps.governor.settle(resId, usedTokens, usedCost);
					}
				}
			});
		};

		const decisionGate = this.deps.decisionGate;
		const allowInteractiveApproval = Boolean(decisionGate && !this.deps.autoResolveEscalations);
		const locksDir = this.deps.locksDir ?? resolve(assignment.sessionDir, "..", "locks");
		const journalsDir = this.deps.journalsDir ?? resolve(assignment.sessionDir, "..", "journals");
		mkdirSync(locksDir, { recursive: true });
		mkdirSync(journalsDir, { recursive: true });

		const effectiveSector: SectorBlueprintInput = {
			...assignment.sector,
			sectorId: assignment.phase === "recon" ? "recon" : assignment.sector.sectorId,
			readRoots: readOnlyPhase ? reconOrCriticRoots : assignment.sector.readRoots,
			writeRoots: readOnlyPhase ? [] : assignment.sector.writeRoots,
		};
		const logicalWorkspaceRoot = assignment.mountRootPath ?? assignment.workspaceDir;
		const protectedDirs = [
			...(this.deps.protectedDirs ?? []),
			assignment.workspaceDir,
			assignment.sessionDir,
			assignment.agentDir,
			journalsDir,
			locksDir,
		];
		const expectedWriteRootsKey = effectiveSector.writeRoots.join("\0");
		const verifyLiveSectorContext = (expected: SectorApprovalContext): boolean => {
			if (localAbort.signal.aborted || externalSignal.aborted) {
				return false;
			}
			if (
				expected.campaignId !== assignment.campaignId ||
				expected.sectorId !== effectiveSector.sectorId ||
				expected.phase !== assignment.phase ||
				expected.stagingDir !== assignment.stagingDir ||
				expected.writeRoots.join("\0") !== expectedWriteRootsKey
			) {
				return false;
			}
			const liveCampaign = this.deps.store.getCampaign(expected.campaignId);
			if (
				liveCampaign &&
				(liveCampaign.status === "cancelled" ||
					liveCampaign.status === "failed" ||
					liveCampaign.status === "interrupted" ||
					liveCampaign.status === "completed")
			) {
				return false;
			}
			return true;
		};

		const tools = resolveWindowsSafeTools(assignment.member.allowedTools, assignment.phase);
		const harness: SectorSessionHarness = await createSectorSessionHarness({
			workspaceId: assignment.workspaceId,
			logicalWorkspaceRoot,
			stagingDir: assignment.stagingDir,
			sessionDir: assignment.sessionDir,
			agentDir: assignment.agentDir,
			existingSessionFile: assignment.existingSessionFile,
			ecosystemRegistry: this.deps.ecosystemRegistry,
			ecosystemStore: this.deps.ecosystemStore,
			legacyMemberMcpServers: assignment.member.mcpServers,
			hostEnv: process.env,
			taskText: [
				assignment.goal,
				assignment.sector.objective,
				rawTaskBody,
				...scopedCorpus.snippets.map((snippet) => snippet.path),
			]
				.filter(Boolean)
				.join("\n"),
			campaignId: assignment.campaignId,
			sector: effectiveSector,
			phase: assignment.phase,
			workspaceDir: assignment.workspaceDir,
			mountRootPath: assignment.mountRootPath,
			readOnly: readOnlyPhase,
			protectedDirs,
			locksDir,
			journalsDir,
			leaseStore: this.deps.leaseStore,
			leaseId: assignment.lease?.leaseId,
			fenceToken: assignment.lease?.fenceToken,
			verifyLiveSectorContext,
			...(allowInteractiveApproval && decisionGate
				? {
						onShellApprovalRequired: async (command, reason, shellKind, expectedContext) => {
							watchdog.pause();
							try {
								if (!verifyLiveSectorContext(expectedContext)) {
									return false;
								}
								const decision = await decisionGate.requestDecision({
									campaignId: assignment.campaignId,
									kind: "dangerous_shell",
									title: `Shell Approval Required (${assignment.sector.name})`,
									summary: `Worker "${assignment.member.name}" requested a gated ${shellKind} command (${reason}): ${command}`,
									sectorId: effectiveSector.sectorId,
									expectedRevision: assignment.baseRevision,
									actionPayload: {
										sectorId: effectiveSector.sectorId,
										command,
										reason,
										shellKind,
										expectedContext,
									},
									options: [
										{ id: "allow_once", label: "Allow Once", effect: "Approve and execute this command" },
										{ id: "deny_command", label: "Deny", effect: "Block command and continue sector" },
									],
									signal: localAbort.signal,
								});
								return decision.chosenOptionId === "allow_once" && verifyLiveSectorContext(expectedContext);
							} catch {
								return false;
							} finally {
								watchdog.resume();
							}
						},
						onPatchDeleteApprovalRequired: async (paths, summary, toolCallId, expectedContext) => {
							watchdog.pause();
							try {
								if (!verifyLiveSectorContext(expectedContext)) {
									return false;
								}
								const decision = await decisionGate.requestDecision({
									campaignId: assignment.campaignId,
									kind: "dangerous_shell",
									title: `Patch Delete Approval Required (${assignment.sector.name})`,
									summary: `Worker "${assignment.member.name}" requested file deletion (${summary}): ${paths.join(", ")}`,
									sectorId: effectiveSector.sectorId,
									expectedRevision: assignment.baseRevision,
									actionPayload: {
										kind: "patch_delete",
										sectorId: effectiveSector.sectorId,
										paths,
										toolCallId,
										expectedContext,
									},
									options: [
										{
											id: "allow_once",
											label: "Allow Once",
											effect: "Approve and apply requested file deletion(s)",
										},
										{
											id: "deny_delete",
											label: "Deny",
											effect: "Reject deletion and abort patch transaction",
										},
									],
									signal: localAbort.signal,
								});
								return decision.chosenOptionId === "allow_once" && verifyLiveSectorContext(expectedContext);
							} catch {
								return false;
							} finally {
								watchdog.resume();
							}
						},
					}
				: {}),
			allowedTools: tools,
			model,
			modelRuntime,
			thinkingLevel: assignment.thinkingLevel ?? assignment.member.thinkingLevel ?? "off",
			roleInstruction: assignment.member.systemPrompt,
			checkAbort: () => localAbort.signal.aborted,
			fogOptions: {
				store: this.deps.store,
				leaseStore: this.deps.leaseStore,
				onEvent: this.deps.onEvent,
				campaignId: assignment.campaignId,
				sectorId: effectiveSector.sectorId,
				attemptId: assignment.attemptId,
				stagingDir: assignment.stagingDir,
				workspaceDir: assignment.workspaceDir,
				mountRootPath: assignment.mountRootPath,
				readRoots: effectiveSector.readRoots,
				writeRoots: effectiveSector.writeRoots,
				leaseId: assignment.lease?.leaseId,
				fenceToken: assignment.lease?.fenceToken,
				modelContextWindow: model.contextWindow || 128_000,
				allowShellCommands: !readOnlyPhase,
			},
			sandboxPolicyFactory: (cwd) => ({
				mode: "low-integrity",
				workingDir: cwd,
				networkGuard: "node-and-proxy-deny",
			}),
			extraExtensionFactories: [governorExtension as ExtensionFactory],
		});
		const { session } = harness;
		const resourceContext = [
			formatSectorRoleContext(assignment.member.systemPrompt),
			formatThreadResourceContext({
				skills: harness.resources.bundle.sdkSkills,
				mcpServersSummary: harness.resources.bundle.mcpPromptSummaryLines,
			}),
		]
			.filter(Boolean)
			.join("\n\n");
		const promptText =
			assignment.phase === "recon"
				? [resourceContext, harness.resources.staticHooksText, harness.resources.selectedRulesBlock, rawTaskBody]
						.filter((chunk) => Boolean(chunk?.trim()))
						.join("\n\n")
				: formatSectorTurnEnvelope({
						goal: assignment.goal,
						sector: assignment.sector,
						mountRootPath: assignment.mountRootPath,
						neighborContracts: assignment.neighborContracts,
						scopedFiles: scopedCorpus.snippets,
						ecosystemRulesBlock: harness.resources.selectedRulesBlock,
						sessionHooksText: harness.resources.staticHooksText,
						taskBody: [resourceContext, rawTaskBody].filter(Boolean).join("\n\n"),
					});
		const harnessMeta = (): Pick<
			WorkerRunResult,
			"sessionFile" | "staticSystemPrompt" | "activeTools" | "ecosystemDiagnostics" | "opaqueTools" | "coverage"
		> => ({
			...(session.sessionFile ? { sessionFile: session.sessionFile } : {}),
			staticSystemPrompt: harness.staticSystemPrompt,
			activeTools: harness.activeTools,
			ecosystemDiagnostics: harness.resources.diagnostics,
			opaqueTools: [...harness.opaqueTools],
			coverage: harness.getCoverage(),
		});

		const streamId = `${assignment.sector.sectorId}:${assignment.attemptId}`;
		let streamedText = "";
		let sawSessionError: string | undefined;

		const unsubscribe = session.subscribe((evt: AgentSessionEvent) => {
			watchdog.touch();
			if (evt.type === "message_start" && evt.message?.role === "assistant") {
				stepStartMs = Date.now();
				firstTokenMs = undefined;
			} else if (evt.type === "message_update") {
				const ae = evt.assistantMessageEvent;
				if (
					firstTokenMs === undefined &&
					(ae?.type === "text_delta" || ae?.type === "thinking_delta" || ae?.type === "toolcall_delta")
				) {
					firstTokenMs = Date.now();
				}
				if (ae?.type === "text_delta" && ae.delta) {
					const delta = ae.delta;
					streamedText += delta;
					const env = this.deps.store.appendEvent(assignment.campaignId, "worker.output", {
						sectorId: assignment.sector.sectorId,
						attemptId: assignment.attemptId,
						memberId: assignment.member.id,
						delta,
					});
					this.deps.onEvent?.(env);
				}
			} else if (evt.type === "tool_execution_start") {
				activeToolsCount += 1;
				emitUnit("active", evt.toolName);
				const line = `\n[TOOL START] ${evt.toolName} ${JSON.stringify(evt.args ?? {})}\n`;
				this.deps.store.appendTerminalLog(assignment.campaignId, streamId, line);
				const env = this.deps.store.appendEvent(assignment.campaignId, "worker.tool", {
					phase: "start",
					sectorId: assignment.sector.sectorId,
					attemptId: assignment.attemptId,
					toolCallId: evt.toolCallId,
					toolName: evt.toolName,
					args: evt.args,
					streamId,
				});
				this.deps.onEvent?.(env);
			} else if (evt.type === "tool_execution_end") {
				activeToolsCount = Math.max(0, activeToolsCount - 1);
				if (activeToolsCount === 0) {
					stepStartMs = Date.now();
					firstTokenMs = undefined;
				}
				const outText = extractTextFromMessage({ role: "toolResult", ...evt.result } as AgentMessage);
				const line = `[TOOL END] ${evt.toolName} isError=${evt.isError}\n${outText}\n`;
				this.deps.store.appendTerminalLog(assignment.campaignId, streamId, line);
				const toolEnv = this.deps.store.appendEvent(assignment.campaignId, "worker.tool", {
					phase: "end",
					sectorId: assignment.sector.sectorId,
					attemptId: assignment.attemptId,
					toolCallId: evt.toolCallId,
					toolName: evt.toolName,
					isError: evt.isError,
					durationMs: evt.durationMs,
					streamId,
				});
				this.deps.onEvent?.(toolEnv);
				const termEnv = this.deps.store.appendEvent(assignment.campaignId, "terminal.available", {
					sectorId: assignment.sector.sectorId,
					streamId,
				});
				this.deps.onEvent?.(termEnv);
			} else if (evt.type === "message_end") {
				const msg = evt.message as AssistantMessage;
				if (msg?.role === "assistant" && msg.stopReason === "error" && msg.errorMessage) {
					sawSessionError = msg.errorMessage;
				}
			}
		});

		const onLocalAbort = (): void => {
			void session.abort();
		};
		localAbort.signal.addEventListener("abort", onLocalAbort, { once: true });

		try {
			const images = model.input.includes("image") ? screenshotImages(assignment.runtimeScreenshots ?? []) : [];
			await session.prompt(promptText, images.length ? { images } : undefined);
			if (localAbort.signal.aborted) {
				emitUnit("failed");
				return {
					status: externalSignal.aborted ? "cancelled" : "failed",
					assistantText: session.getLastAssistantText() ?? streamedText,
					totalTokens,
					totalCostUsd,
					billingProvenance: "metered_api",
					...(sawBudgetExhausted ? { budgetExhausted: true } : {}),
					errorMessage: abortReason || "Aborted",
					...harnessMeta(),
				};
			}
			if (sawSessionError) {
				emitUnit("failed");
				return {
					status: "failed",
					assistantText: session.getLastAssistantText() ?? streamedText,
					totalTokens,
					totalCostUsd,
					billingProvenance: "metered_api",
					...(sawBudgetExhausted ? { budgetExhausted: true } : {}),
					errorMessage: sawSessionError,
					...harnessMeta(),
				};
			}
			const stats = session.getSessionStats();
			emitUnit("completed");
			return {
				status: "completed",
				assistantText: session.getLastAssistantText() ?? streamedText,
				totalTokens: stats.tokens.total || totalTokens,
				totalCostUsd: stats.cost || totalCostUsd,
				billingProvenance: "metered_api",
				...harnessMeta(),
			};
		} catch (error) {
			emitUnit("failed");
			return {
				status: externalSignal.aborted ? "cancelled" : "failed",
				assistantText: session.getLastAssistantText() ?? streamedText,
				totalTokens,
				totalCostUsd,
				billingProvenance: "metered_api",
				...(sawBudgetExhausted ? { budgetExhausted: true } : {}),
				errorMessage: abortReason || (error instanceof Error ? error.message : String(error)),
				...harnessMeta(),
			};
		} finally {
			while (pendingReservationIds.length > 0) {
				const staleId = pendingReservationIds.shift()!;
				this.deps.governor.release(staleId);
			}
			watchdog.stop();
			localAbort.signal.removeEventListener("abort", onLocalAbort);
			externalSignal.removeEventListener("abort", onExternalAbort);
			unsubscribe();
			await harness.dispose();
		}
	}
}
