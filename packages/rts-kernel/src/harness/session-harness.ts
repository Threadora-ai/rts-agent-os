import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	createEditToolDefinition,
	createWriteToolDefinition,
	DefaultResourceLoader,
	type ExtensionFactory,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type {
	ApprovalShellKind,
	CampaignPhaseName,
	EcosystemDiagnostic,
	EcosystemManifest,
	EcosystemMcpServerEntry,
	SectorBlueprintInput,
	ThinkingLevel,
} from "../contracts/types.ts";
import type { EcosystemRegistry } from "../ecosystem/ecosystem-registry.ts";
import { type EcosystemStore, evaluateMcpTrustStatus } from "../ecosystem/ecosystem-store.ts";
import { mergeMcpServersByPrecedence, normalizeMcpServerEntry } from "../ecosystem/mcp-config.ts";
import {
	buildEcosystemSessionBundle,
	type EcosystemSessionBundle,
	extractWorkspaceRelativePathsFromText,
	formatStaticSessionHooksText,
	loadApprovedSdkSkills,
	selectEcosystemRules,
} from "../ecosystem/session-resources.ts";
import { createFogExtensionFactory } from "../fog/fog-of-war.ts";
import type { SandboxPolicy } from "../sandbox/sandbox-runner.ts";
import { createSandboxedShellCustomTools } from "../sandbox/shell-tools.ts";
import type { MineLeaseStore } from "../workspace/mine-leases.ts";
import {
	assertNoSymlinkEscape,
	isPathWithinRoots,
	PathEscapeError,
	resolveCandidateToRelativeScope,
} from "../workspace/path-guard.ts";
import { buildStaticSectorSystemPrompt } from "./cache-prompt-builder.ts";
import {
	acquireWorkspaceWriterLockAsync,
	applyPatchTransaction,
	type PatchOp,
	type PatchPostimageSnapshot,
	type PatchPreimageSnapshot,
} from "./patch-transaction.ts";
import {
	evaluateReadWriteShellPolicy,
	isStrictReadOnlyShellCommand,
	overlapsProtectedKey,
	resolveProtectedDirKeys,
	truncateToolOutputText,
} from "./permission-policy.ts";
import { explainEditMismatch } from "./workspace-inspection.ts";

type WriteToolName = "write" | "edit";

export interface MediatedWriteToolsOptions {
	workingDir: string;
	toolNames: readonly string[];
	locksDir: string;
	checkAbort?: () => boolean;
	getWriteBlockReason?: (relPath: string, toolName: WriteToolName) => string | undefined;
	verifyWriteScope?: (relPath: string, toolName: WriteToolName) => void;
	onBeforeWrite?: (relPath: string, toolName: WriteToolName) => void;
	onAfterWrite?: (relPath: string, toolName: WriteToolName, succeeded: boolean) => void;
}

export function createMediatedWriteCustomTools(options: MediatedWriteToolsOptions): ToolDefinition[] {
	const { workingDir } = options;
	const tools: ToolDefinition[] = [];

	function verifyWrite(relPath: string, toolName: WriteToolName, signal?: AbortSignal): void {
		if (signal?.aborted || options.checkAbort?.()) {
			throw new Error("Turn is aborting");
		}
		options.verifyWriteScope?.(relPath, toolName);
		const reason = options.getWriteBlockReason?.(relPath, toolName);
		if (reason) {
			throw new Error(reason);
		}
	}

	async function runMediatedExecute<T>(
		toolName: WriteToolName,
		rawPath: unknown,
		signal: AbortSignal | undefined,
		execute: (path: string) => T | Promise<T>,
	): Promise<T> {
		if (signal?.aborted || options.checkAbort?.()) {
			throw new Error("Turn is aborting");
		}
		const relPath = resolveCandidateToRelativeScope(workingDir, String(rawPath ?? ""));
		verifyWrite(relPath, toolName, signal);
		const release = await acquireWorkspaceWriterLockAsync(options.locksDir, signal);
		try {
			verifyWrite(relPath, toolName, signal);
			options.onBeforeWrite?.(relPath, toolName);
			let succeeded = false;
			try {
				const result = await execute(relPath);
				succeeded = true;
				return result;
			} finally {
				try {
					options.onAfterWrite?.(relPath, toolName, succeeded);
				} catch {
					// Observation must not mask an execution error or turn a completed write into a retry.
				}
			}
		} finally {
			release();
		}
	}

	if (options.toolNames.includes("write")) {
		const writeBase = createWriteToolDefinition(workingDir);
		const write: typeof writeBase = {
			...writeBase,
			executionMode: "sequential",
			execute: (id, input, signal, ...rest) =>
				runMediatedExecute("write", input.path, signal, (path) =>
					writeBase.execute(id, { ...input, path }, signal, ...rest),
				),
		};
		tools.push(write as unknown as ToolDefinition);
	}
	if (options.toolNames.includes("edit")) {
		const editBase = createEditToolDefinition(workingDir);
		const parameters = Type.Object({ ...editBase.parameters.properties, expectedHash: Type.Optional(Type.String()) });
		const edit: ToolDefinition<typeof parameters, Awaited<ReturnType<typeof editBase.execute>>["details"]> = {
			...editBase,
			parameters,
			executionMode: "sequential",
			execute: (id, input, signal, ...rest) =>
				runMediatedExecute("edit", input.path, signal, async (path) => {
					const full = assertNoSymlinkEscape(workingDir, path, { checkHardLinks: true });
					const bytes = readFileSync(full);
					if (input.expectedHash !== undefined) {
						const current = createHash("sha256").update(bytes).digest("hex");
						if (current !== input.expectedHash) throw new Error("STALE_EDIT contentHash=" + current);
					}
					const source = bytes.toString("utf8").replace(/\r\n/g, "\n");
					for (const change of input.edits) {
						const needle = change.oldText.replace(/\r\n/g, "\n");
						if (source.includes(needle)) continue;
						// Require the model to re-read the exact bytes before changing a fuzzy match.
						const whitespace = (value: string) => value.replace(/\u3000/g, " ").replace(/[ \t]+$/gm, "");
						const normalized = whitespace(needle),
							normalizedSource = whitespace(source);
						const first = normalized ? normalizedSource.indexOf(normalized) : -1;
						const ambiguous = first >= 0 && normalizedSource.indexOf(normalized, first + 1) >= 0;
						throw new Error(
							explainEditMismatch(
								full,
								needle,
								ambiguous
									? "ambiguous_multiple_matches: multiple occurrences"
									: "not_found_with_nearest_hint: old text differs from file",
							),
						);
					}
					try {
						return await editBase.execute(id, { ...input, path }, signal, ...rest);
					} catch (error) {
						if (!(error instanceof Error) || !/^(?:Could not find |Found \d+ occurrences )/.test(error.message))
							throw error;
						const index = Number(/edits\[(\d+)\]/.exec(error.message)?.[1] ?? 0);
						throw new Error(
							explainEditMismatch(
								full,
								input.edits[index].oldText,
								(/^Found /.test(error.message)
									? "ambiguous_multiple_matches: "
									: "not_found_with_nearest_hint: ") + error.message,
							),
							{
								cause: error,
							},
						);
					}
				}),
		};
		tools.push(edit as unknown as ToolDefinition);
	}
	return tools;
}

export interface TransactionalPatchToolOptions {
	workingDir: string;
	workspaceId: string;
	journalsDir: string;
	locksDir: string;
	protectedDirs?: readonly string[];
	approvedDeletesByCallId: Map<string, ReadonlySet<string>>;
	allowDirectDelete?: () => boolean;
	checkPermission?: () => string | undefined;
	getWriteBlockReason?: () => string | undefined;
	verifyOpScopes?: (operations: PatchOp[]) => string | undefined;
	onBeforeApply?: (preimages: readonly PatchPreimageSnapshot[]) => void;
	onAfterCommit?: (postimages: readonly PatchPostimageSnapshot[]) => void;
	workspaceLookup?: (workspaceId: string) => string[] | undefined;
}

const patchParameters = Type.Object({
	operations: Type.Array(
		Type.Union([
			Type.Object({
				kind: Type.Literal("replace"),
				path: Type.String(),
				oldText: Type.String(),
				newText: Type.String(),
			}),
			Type.Object({ kind: Type.Literal("create"), path: Type.String(), newText: Type.String() }),
			Type.Object({ kind: Type.Literal("delete"), path: Type.String(), oldText: Type.String() }),
		]),
		{ maxItems: 50 },
	),
});

export function createTransactionalPatchFilesTool(options: TransactionalPatchToolOptions): ToolDefinition {
	const tool = {
		name: "patch_files",
		label: "Patch files",
		description: "Apply a transaction of file replacements, creations, or explicitly approved deletions.",
		parameters: patchParameters,
		executionMode: "sequential",
		exposure: "direct",
		defaultActive: true,
		async execute(toolCallId: string, input: Static<typeof patchParameters>, signal?: AbortSignal) {
			const approvedDeletePaths = options.allowDirectDelete?.()
				? new Set(
						input.operations
							.filter((op) => op.kind === "delete")
							.map((op) => resolveCandidateToRelativeScope(options.workingDir, op.path)),
					)
				: options.approvedDeletesByCallId.get(toolCallId);
			options.approvedDeletesByCallId.delete(toolCallId);
			if (signal?.aborted) {
				throw new Error("Turn is aborting");
			}
			const reason =
				options.checkPermission?.() ||
				options.getWriteBlockReason?.() ||
				options.verifyOpScopes?.(input.operations);
			if (reason) {
				throw new Error(reason);
			}

			const details = await applyPatchTransaction(input, {
				workspaceId: options.workspaceId,
				workingDir: options.workingDir,
				journalsDir: options.journalsDir,
				locksDir: options.locksDir,
				protectedDirs: options.protectedDirs,
				signal,
				approvedDeletePaths,
				onBeforeApply: options.onBeforeApply,
				onAfterCommit: options.onAfterCommit,
				workspaceLookup: options.workspaceLookup,
			});
			return { content: [{ type: "text" as const, text: "Patch transaction completed." }], details };
		},
	};
	return tool as unknown as ToolDefinition;
}

export interface ResolveSectorResourcesParams {
	workspaceId?: string;
	logicalWorkspaceRoot: string;
	stagingDir: string;
	sector: SectorBlueprintInput;
	readOnly: boolean;
	sessionDir: string;
	ecosystemRegistry?: EcosystemRegistry;
	ecosystemStore?: EcosystemStore;
	legacyMemberMcpServers?: Record<string, unknown>;
	hostEnv?: NodeJS.ProcessEnv;
	taskText?: string;
}

export interface ResolvedSectorResources {
	manifest: EcosystemManifest;
	bundle: EcosystemSessionBundle;
	selectedRulesBlock: string;
	omittedRules: string[];
	staticHooksText: string;
	diagnostics: EcosystemDiagnostic[];
	trustedMcpIds: string[];
	closeTransports: () => Promise<void>;
}

export function resolveSectorResources(params: ResolveSectorResourcesParams): ResolvedSectorResources {
	const workspaceId = params.workspaceId ?? "sector_ws";
	const workspaceRoot = params.logicalWorkspaceRoot;
	const baseManifest: EcosystemManifest =
		params.ecosystemRegistry && existsSync(workspaceRoot)
			? params.ecosystemRegistry.resolve({ workspaceId, workspaceRoot })
			: {
					resolvedAt: new Date().toISOString(),
					workspaceId,
					workspaceRoot,
					revision: "empty",
					bundles: [],
					rules: [],
					skills: [],
					commands: [],
					mcpServers: [],
					hooks: [],
					diagnostics: [],
				};
	const diagnostics = [...baseManifest.diagnostics];
	for (const hook of baseManifest.hooks) {
		if (
			(hook.enabled && hook.trustStatus === "unsupported") ||
			hook.trustStatus === "requires_secondary_confirmation" ||
			hook.trustStatus === "digest_changed_reconfirm_required"
		) {
			diagnostics.push({
				severity: "warning",
				code: `hook_${hook.trustStatus}`,
				message: hook.diagnostics[0]?.message ?? `Hook ${hook.qualifiedName} has status ${hook.trustStatus}.`,
				sourcePath: hook.sourcePath,
			});
		}
	}

	const store = params.ecosystemStore;
	const legacyConfigs = Object.entries(params.legacyMemberMcpServers ?? {});
	const legacyServers: EcosystemMcpServerEntry[] = [];
	const overrides = legacyConfigs.length > 0 ? store?.listOverrides(workspaceRoot) : undefined;
	for (const [name, rawConfig] of legacyConfigs) {
		const normalized = normalizeMcpServerEntry({
			name,
			rawConfig,
			format: "rts-native",
			scope: "settings",
			sourcePath: "<member.mcpServers>",
			workspaceRoot,
		});
		diagnostics.push(...normalized.diagnostics);
		const entry = normalized.entry;
		if (!entry) {
			continue;
		}
		if (!store) {
			legacyServers.push({ ...entry, trustStatus: "requires_secondary_confirmation", enabled: false });
			continue;
		}
		const activeGrant = store.getActiveTrustGrant(workspaceRoot, "mcp_server", entry.id);
		const override = overrides?.find((candidate) => candidate.resourceId === entry.id);
		legacyServers.push({ ...entry, ...evaluateMcpTrustStatus({ entry, activeGrant, override }) });
	}

	const mcpServers =
		legacyConfigs.length > 0
			? mergeMcpServersByPrecedence([...baseManifest.mcpServers, ...legacyServers])
			: baseManifest.mcpServers;
	for (const server of mcpServers) {
		if (!server.shadowedBy && server.trustStatus !== "trusted" && server.trustStatus !== "disabled_by_user") {
			diagnostics.push({
				severity: server.trustStatus === "invalid" ? "error" : "warning",
				code: `mcp_${server.trustStatus}`,
				message: `MCP server ${server.qualifiedName} has status ${server.trustStatus}.`,
				sourcePath: server.sourcePath,
			});
		}
	}

	const manifest = { ...baseManifest, mcpServers, diagnostics };
	const { renderedBlock, omittedRules } = selectEcosystemRules({
		manifest,
		workspaceRelativePaths: extractWorkspaceRelativePathsFromText(params.taskText ?? "", workspaceRoot, [
			...params.sector.readRoots,
			...params.sector.writeRoots,
		]),
		includeAlwaysApply: true,
	});
	const staticHooksText = formatStaticSessionHooksText(manifest);
	const bundle: EcosystemSessionBundle = store
		? buildEcosystemSessionBundle({
				manifest,
				store,
				permissionLevel: params.readOnly ? "read-only" : "read-write",
				sessionDir: params.sessionDir,
				hostEnv: params.hostEnv,
			})
		: {
				sdkSkills: loadApprovedSdkSkills(manifest),
				trustedMcpServers: [],
				mcpToolAllowlistPatterns: [],
				mcpPromptSummaryLines: [],
				hasDeferredMcp: false,
				extensionFactories: [],
				closeTransports: async () => {},
			};
	return {
		manifest,
		bundle,
		selectedRulesBlock: renderedBlock,
		omittedRules,
		staticHooksText,
		diagnostics,
		trustedMcpIds: bundle.trustedMcpServers.map((server) => server.id),
		closeTransports: () => bundle.closeTransports(),
	};
}

export interface SectorApprovalContext {
	campaignId: string;
	sectorId: string;
	phase: CampaignPhaseName;
	stagingDir: string;
	writeRoots: readonly string[];
}

interface OpaqueTool {
	toolName: string;
	toolCallId: string;
	reason: string;
}

export interface SectorHarnessExtensionOptions {
	campaignId: string;
	sectorId: string;
	phase: CampaignPhaseName;
	stagingDir: string;
	workspaceDir: string;
	mountRootPath?: string;
	readRoots: readonly string[];
	writeRoots: readonly string[];
	readOnly: boolean;
	systemPrompt: string;
	protectedDirs?: readonly string[];
	leaseStore?: MineLeaseStore;
	leaseId?: string;
	fenceToken?: number;
	verifyLiveSectorContext?: (expected: SectorApprovalContext) => boolean;
	onShellApprovalRequired?: (
		command: string,
		reason: string,
		shellKind: ApprovalShellKind,
		expectedContext: SectorApprovalContext,
	) => Promise<boolean>;
	onPatchDeleteApprovalRequired?: (
		paths: string[],
		summary: string,
		toolCallId: string,
		expectedContext: SectorApprovalContext,
	) => Promise<boolean>;
	onOpaqueTool?: (info: OpaqueTool) => Promise<void> | void;
}

export function createSectorHarnessExtension(options: SectorHarnessExtensionOptions): ExtensionFactory {
	return buildSectorHarnessExtension(options, createSectorGuards(options), new Map());
}

function buildSectorHarnessExtension(
	options: SectorHarnessExtensionOptions,
	guards: ReturnType<typeof createSectorGuards>,
	approvedDeletesByCallId: Map<string, ReadonlySet<string>>,
): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", () => ({ systemPrompt: options.systemPrompt }));
		pi.on("tool_call", async (event) => {
			const { toolName, toolCallId, input } = event;
			try {
				switch (toolName) {
					case "read":
					case "grep":
					case "find":
					case "ls":
						guards.verifyPath(String(input.path ?? "."), "read");
						return;
					case "write":
					case "edit":
						guards.verifyWritable(toolName);
						guards.verifyPath(String(input.path ?? ""), "write");
						return;
					case "patch_files": {
						approvedDeletesByCallId.delete(toolCallId);
						guards.verifyWritable(toolName);
						const operations: unknown = input.operations;
						if (!Array.isArray(operations) || operations.length > 50 || !operations.every(isPatchOperation)) {
							throw new Error("Invalid patch operations");
						}
						const deletePaths = new Set<string>();
						for (const operation of operations) {
							const relPath = guards.verifyPath(operation.path, "write");
							if (operation.kind === "delete") {
								deletePaths.add(relPath);
							}
						}
						if (deletePaths.size === 0) {
							return;
						}

						const approve = options.onPatchDeleteApprovalRequired;
						if (!approve) {
							throw new Error("Patch file deletion requires explicit approval");
						}
						const paths = [...deletePaths];
						const approved = await approve(
							paths,
							`Delete ${paths.length} file(s) from the sector staging directory`,
							toolCallId,
							guards.expectedContext,
						);
						guards.verifyWritable(toolName);
						if (!approved) {
							throw new Error("Patch file deletion was not approved");
						}
						approvedDeletesByCallId.set(toolCallId, deletePaths);
						return;
					}
					case "powershell":
					case "bash": {
						if (options.phase === "recon" || options.phase === "red_review" || options.phase === "qa") {
							throw new Error(`Phase "${options.phase}" forbids ${toolName}`);
						}
						guards.verifyWritable(toolName);
						const cmd: unknown = input.command;
						if (typeof cmd !== "string" || !cmd.trim()) {
							throw new Error("Shell command must be a nonempty string");
						}
						const policy = evaluateReadWriteShellPolicy(cmd, options.stagingDir);
						if (policy.decision === "hard_block") {
							throw new Error(policy.reason ?? "Shell command is blocked by sector policy");
						}
						if (policy.decision === "require_approval") {
							const approve = options.onShellApprovalRequired;
							if (
								!approve ||
								!(await approve(
									cmd,
									policy.reason ?? "Shell command requires explicit approval",
									toolName,
									guards.expectedContext,
								))
							) {
								throw new Error("Shell command was not approved");
							}
							guards.verifyWritable(toolName);
						}
						if (!isStrictReadOnlyShellCommand(cmd)) {
							await options.onOpaqueTool?.({
								toolName,
								toolCallId,
								reason: `opaque_shell: ${cmd.trim().slice(0, 120)}`,
							});
							guards.verifyWritable(toolName);
						}
						return;
					}
					case "tool_search":
					case "list_mcp_resources":
					case "list_mcp_resource_templates":
					case "read_mcp_resource":
						guards.verifyWritable(toolName);
						return;
					default:
						guards.verifyWritable(toolName);
						await options.onOpaqueTool?.({ toolName, toolCallId, reason: `opaque_mcp: ${toolName}` });
						guards.verifyWritable(toolName);
						return undefined;
				}
			} catch (error) {
				const hint =
					error instanceof PathEscapeError && options.mountRootPath
						? ` Use a sector-relative path or a path under ${options.mountRootPath}.`
						: "";
				return { block: true, reason: `${getErrorMessage(error)}${hint}` };
			}
		});
		pi.on("tool_result", (event) => {
			if (event.toolName === "patch_files") {
				approvedDeletesByCallId.delete(event.toolCallId);
			}
			let changed = false;
			const content = event.content.map((part) => {
				if (part.type !== "text") {
					return part;
				}
				const text = truncateToolOutputText(part.text);
				if (text === part.text) {
					return part;
				}
				changed = true;
				return { ...part, text };
			});
			return changed ? { content } : undefined;
		});
	};
}

function createSectorGuards(options: Omit<SectorHarnessExtensionOptions, "systemPrompt">) {
	const { stagingDir, readRoots, writeRoots, leaseStore, leaseId, fenceToken } = options;
	const readableRoots = [...readRoots, ...writeRoots];
	const protectedKeys = resolveProtectedDirKeys(options.protectedDirs);
	const expectedContext: SectorApprovalContext = {
		campaignId: options.campaignId,
		sectorId: options.sectorId,
		phase: options.phase,
		stagingDir,
		writeRoots: [...writeRoots],
	};

	return {
		expectedContext,
		verifyWritable(toolName: string): void {
			if (options.readOnly) {
				throw new Error(`Permission/phase "readOnly" forbids ${toolName}`);
			}
			if (!(options.verifyLiveSectorContext?.(expectedContext) ?? true)) {
				throw new Error("Sector context is no longer current");
			}
			if (leaseStore || leaseId !== undefined || fenceToken !== undefined) {
				if (!leaseStore || leaseId === undefined || fenceToken === undefined) {
					throw new Error("Sector lease fence is incomplete");
				}
				leaseStore.verifyFence(leaseId, fenceToken);
			}
		},
		verifyPath(rawPath: string, access: "read" | "write"): string {
			if (!rawPath.trim()) {
				throw new Error("A nonempty path is required");
			}
			const relPath = resolveCandidateToRelativeScope(stagingDir, rawPath);
			const roots = access === "write" ? writeRoots : readableRoots;
			if (access === "write") {
				if (relPath === ".") {
					throw new Error("The sector staging root is not a writable file");
				}
				const target = assertNoSymlinkEscape(stagingDir, relPath, { checkHardLinks: true });
				if (overlapsProtectedKey(target, protectedKeys)) {
					throw new Error(`Path overlaps a protected directory: ${relPath}`);
				}
			} else {
				assertNoSymlinkEscape(stagingDir, relPath);
			}
			if (roots.length === 0 || !isPathWithinRoots(relPath, roots)) {
				throw new Error(`Path is outside sector ${access} roots: ${relPath}`);
			}
			return relPath;
		},
	};
}

function isPatchOperation(value: unknown): value is PatchOp {
	if (
		typeof value !== "object" ||
		value === null ||
		!("kind" in value) ||
		!("path" in value) ||
		typeof value.path !== "string"
	) {
		return false;
	}
	switch (value.kind) {
		case "replace":
			return (
				"oldText" in value &&
				typeof value.oldText === "string" &&
				"newText" in value &&
				typeof value.newText === "string"
			);
		case "create":
			return "newText" in value && typeof value.newText === "string";
		case "delete":
			return "oldText" in value && typeof value.oldText === "string";
		default:
			return false;
	}
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface CreateSectorSessionHarnessOptions
	extends ResolveSectorResourcesParams,
		Omit<SectorHarnessExtensionOptions, "sectorId" | "systemPrompt" | "readRoots" | "writeRoots">,
		Pick<MediatedWriteToolsOptions, "checkAbort" | "getWriteBlockReason" | "onBeforeWrite" | "onAfterWrite">,
		Pick<TransactionalPatchToolOptions, "onBeforeApply" | "onAfterCommit" | "workspaceLookup"> {
	allowedTools: readonly string[];
	model: Model<Api>;
	modelRuntime?: ModelRuntime;
	agentDir?: string;
	thinkingLevel: ThinkingLevel;
	roleInstruction: string;
	existingSessionFile?: string;
	locksDir: string;
	journalsDir: string;
	fogOptions: Omit<Parameters<typeof createFogExtensionFactory>[0], "telemetryOnly" | "systemPrompt">;
	sandboxPolicyFactory: (cwd: string) => SandboxPolicy;
	extraExtensionFactories?: ExtensionFactory[];
	getPatchWriteBlockReason?: () => string | undefined;
}

export interface SectorSessionHarness {
	session: AgentSession;
	staticSystemPrompt: string;
	activeTools: string[];
	resources: ResolvedSectorResources;
	opaqueTools: Array<{ toolName: string; toolCallId: string; reason: string }>;
	getCoverage: () => "complete" | "incomplete";
	setThinkingLevel: (level: ThinkingLevel) => ThinkingLevel;
	compact: (customInstructions?: string) => Promise<unknown>;
	dispose: () => Promise<void>;
}

export async function createSectorSessionHarness(
	options: CreateSectorSessionHarnessOptions,
): Promise<SectorSessionHarness> {
	const { stagingDir, sessionDir, sector, model } = options;
	const resources = resolveSectorResources(options);
	let createdSession: AgentSession | undefined;
	let disposal: Promise<void> | undefined;

	function dispose(): Promise<void> {
		disposal ??= (async () => {
			try {
				await resources.closeTransports();
			} catch {
				// Transport cleanup cannot prevent disposal of the agent session.
			} finally {
				await createdSession?.dispose();
			}
		})();
		return disposal;
	}

	try {
		const baseToolSet = new Set(options.allowedTools);
		if (!options.readOnly && (baseToolSet.has("write") || baseToolSet.has("edit"))) {
			baseToolSet.add("patch_files");
		}
		const baseTools = [...baseToolSet].sort();
		const staticSystemPrompt = buildStaticSectorSystemPrompt({
			role: sector.role,
			roleInstruction: options.roleInstruction,
			readOnly: options.readOnly,
			skills: resources.bundle.sdkSkills,
			mcpServersSummary: resources.bundle.mcpPromptSummaryLines,
		});
		const opaqueTools: OpaqueTool[] = [];
		const extensionOptions: SectorHarnessExtensionOptions = {
			...options,
			sectorId: sector.sectorId,
			readRoots: sector.readRoots,
			writeRoots: sector.writeRoots,
			systemPrompt: staticSystemPrompt,
			onOpaqueTool: async (info) => {
				opaqueTools.push(info);
				await options.onOpaqueTool?.(info);
			},
		};
		const guards = createSectorGuards(extensionOptions);
		const approvedDeletesByCallId = new Map<string, ReadonlySet<string>>();
		const customTools = [
			...createMediatedWriteCustomTools({
				workingDir: stagingDir,
				toolNames: baseTools,
				locksDir: options.locksDir,
				checkAbort: options.checkAbort,
				getWriteBlockReason: options.getWriteBlockReason,
				onBeforeWrite: options.onBeforeWrite,
				onAfterWrite: options.onAfterWrite,
				verifyWriteScope: (relPath, toolName) => {
					guards.verifyWritable(toolName);
					guards.verifyPath(relPath, "write");
				},
			}),
			...createSandboxedShellCustomTools(stagingDir, baseTools, options.sandboxPolicyFactory),
		];
		if (baseToolSet.has("patch_files")) {
			customTools.push(
				createTransactionalPatchFilesTool({
					workingDir: stagingDir,
					workspaceId: resources.manifest.workspaceId,
					journalsDir: options.journalsDir,
					locksDir: options.locksDir,
					protectedDirs: options.protectedDirs,
					approvedDeletesByCallId,
					checkPermission: () =>
						options.readOnly ? 'Permission/phase "readOnly" forbids patch_files' : undefined,
					getWriteBlockReason: options.getPatchWriteBlockReason,
					verifyOpScopes: (operations) => {
						try {
							guards.verifyWritable("patch_files");
							for (const operation of operations) {
								guards.verifyPath(operation.path, "write");
							}
						} catch (error) {
							return getErrorMessage(error);
						}
					},
					onBeforeApply: (preimages) => {
						guards.verifyWritable("patch_files");
						const reason = options.getPatchWriteBlockReason?.();
						if (reason) {
							throw new Error(reason);
						}
						for (const preimage of preimages) {
							guards.verifyPath(preimage.relPath, "write");
						}
						options.onBeforeApply?.(preimages);
					},
					onAfterCommit: options.onAfterCommit,
					workspaceLookup: options.workspaceLookup,
				}),
			);
		}
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true } });
		const resolvedAgentDir = options.agentDir ?? resolve(sessionDir, "..", "agent");
		const resourceLoader = new DefaultResourceLoader({
			cwd: stagingDir,
			agentDir: resolvedAgentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				buildSectorHarnessExtension(extensionOptions, guards, approvedDeletesByCallId),
				createFogExtensionFactory({ ...options.fogOptions, systemPrompt: staticSystemPrompt, telemetryOnly: true }),
				...(options.extraExtensionFactories ?? []),
				...resources.bundle.extensionFactories,
			],
			skillsOverride: (current) => ({
				...current,
				skills: resources.bundle.sdkSkills,
			}),
		});
		await resourceLoader.reload();

		const existing = options.existingSessionFile;
		const sessionManager =
			existing && existsSync(existing)
				? SessionManager.open(existing, sessionDir, stagingDir)
				: SessionManager.create(stagingDir, sessionDir);
		const allowlist = [...baseTools, ...resources.bundle.mcpToolAllowlistPatterns].sort();
		const clampedThinking = clampThinkingLevel(model, options.thinkingLevel) as ThinkingLevel;
		const { session } = await createAgentSession({
			cwd: stagingDir,
			agentDir: resolvedAgentDir,
			modelRuntime: options.modelRuntime,
			model,
			thinkingLevel: clampedThinking,
			tools: allowlist.length > 0 ? allowlist : undefined,
			noTools: allowlist.length === 0 ? "all" : undefined,
			customTools,
			resourceLoader,
			sessionManager,
			settingsManager,
		});
		createdSession = session;
		if (session.thinkingLevel !== clampedThinking) {
			session.setThinkingLevel(clampedThinking);
		}
		if (resources.bundle.trustedMcpServers.length > 0) {
			await session.bindExtensions({ mode: "print" });
		}

		const preservedMcpTools = session
			.getActiveToolNames()
			.filter(
				(name) =>
					name.startsWith("mcp__") ||
					name === "list_mcp_resources" ||
					name === "list_mcp_resource_templates" ||
					name === "read_mcp_resource",
			);
		const activeTools = [
			...new Set([...baseTools, ...(resources.bundle.hasDeferredMcp ? ["tool_search"] : []), ...preservedMcpTools]),
		].sort();
		session.setActiveToolsByName(activeTools);
		return {
			session,
			staticSystemPrompt,
			activeTools: [...session.getActiveToolNames()].sort(),
			resources,
			opaqueTools,
			getCoverage: () => (opaqueTools.length === 0 ? "complete" : "incomplete"),
			setThinkingLevel: (level) => {
				const clamped = clampThinkingLevel(model, level);
				if (session.thinkingLevel !== clamped) {
					session.setThinkingLevel(clamped);
				}
				return session.thinkingLevel as ThinkingLevel;
			},
			compact: (customInstructions) => session.compact(customInstructions),
			dispose,
		};
	} catch (error) {
		await dispose().catch(() => {});
		throw error;
	}
}
