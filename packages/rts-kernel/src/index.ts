export {
	BarracksRegistry,
	createDefaultSquadPreset,
	PresetValidationError,
	validateSquadMember,
} from "./barracks/registry.ts";
export {
	applyCampaignEventsToSnapshot,
	applyCampaignEventToSnapshot,
	CampaignEventLog,
	type CampaignEventLogOptions,
	type CampaignEventLogTestHooks,
	type CampaignLiveEventListener,
	type CampaignSubscriptionHandle,
	type CampaignSubscriptionSink,
} from "./campaign-event-log.ts";
export * from "./contracts/types.ts";
export {
	ConversationEventLog,
	type ConversationEventLogOptions,
	type ConversationLiveEventListener,
	type ConversationSubscriptionHandle,
	type ConversationSubscriptionSink,
} from "./conversation-event-log.ts";
export {
	expandSlashCommand,
	parseCommandArgs,
	type SlashCommandExpansionResult,
} from "./ecosystem/command-registry.ts";
export {
	EcosystemRegistry,
	type EcosystemRegistryOptions,
	MAX_CONTEXT_ENVELOPE_BYTES,
	MAX_RULE_BYTES,
	RESERVED_COMMAND_ALIASES,
} from "./ecosystem/ecosystem-registry.ts";
export {
	canonicalWorkspaceKey,
	EcosystemStore,
	evaluateMcpTrustStatus,
} from "./ecosystem/ecosystem-store.ts";
export {
	BundleImportError,
	type ExtractedBundleFile,
	extractBoundedZipBuffer,
	type ImportBundleOptions,
	importEcosystemBundle,
	MAX_BUNDLE_BYTES,
	MAX_BUNDLE_FILES,
	MAX_ZIP_ARCHIVE_BYTES,
	MAX_ZIP_ENTRY_BYTES,
	validateBundleRelativePath,
} from "./ecosystem/import-bundle.ts";
export {
	computeMcpLaunchSpecDigest,
	mergeMcpServersByPrecedence,
	type NormalizeMcpOptions,
	normalizeMcpServerEntry,
	type ParseMcpConfigResult,
	parseCodexTomlMcpServers,
	parseJsonMcpConfig,
} from "./ecosystem/mcp-config.ts";
export {
	buildEcosystemSessionBundle,
	buildSanitizedChildEnv,
	buildSanitizedHttpHeaders,
	createEcosystemMcpTransportFactory,
	type EcosystemSessionBundle,
	extractWorkspaceRelativePathsFromText,
	formatStaticSessionHooksText,
	globToRegExp,
	loadApprovedSdkSkills,
	matchesRuleGlob,
	resolveApprovedTemplateValue,
	SAFE_STDIO_BASE_ENV_KEYS,
	type SelectEcosystemRulesResult,
	selectApprovedStaticHooks,
	selectEcosystemRules,
} from "./ecosystem/session-resources.ts";
export {
	buildScopedSectorPrompt,
	type CorpusStats,
	checkCommandBoundary,
	classifyShellCommand,
	collectCorpusStats,
	createFogExtensionFactory,
	estimateTokensHeuristic,
	extractExternalDriveReferences,
	type FogExtensionOptions,
	isSafeKnownToolchainExecutable,
	type ShellCommandClassification,
} from "./fog/fog-of-war.ts";
export {
	CommanderDecisionGate,
	DecisionCancelledError,
	DecisionConflictError,
	DecisionNotFoundError,
	type RequestDecisionInput,
	type SubmitDecisionInput,
} from "./gate/decision-gate.ts";
export {
	BudgetExhaustedError,
	EconomyPowerGovernor,
	PowerOverloadError,
	type ReserveBudgetInput,
	WorkerWatchdog,
} from "./governor/economy-power.ts";
export {
	type CommandApprovalSignature,
	CURRENT_APPROVAL_RULE_VERSION,
	canonicalizeApprovalWorkingDir,
	doesActionContextMatchThread,
	doesApprovalRuleMatch,
	parseActionContextJson,
	parseCommandForApproval,
} from "./harness/approval-rules.ts";
export {
	type AssistantTurnCacheStats,
	buildStaticSectorSystemPrompt,
	buildStaticSystemPrompt,
	computeCacheHitPct,
	computeTokensPerSec,
	extractAssistantCacheStats,
	formatSectorTurnEnvelope,
	formatTurnEnvelope,
} from "./harness/cache-prompt-builder.ts";
export {
	acquireWorkspaceWriterLockAsync,
	applyPatchTransaction,
	type ByteRangeEdit,
	MAX_PATCH_OPS,
	MAX_PATCH_TOTAL_BYTES,
	PatchAbortedError,
	type PatchApplyResult,
	PatchConflictError,
	type PatchContext,
	type PatchInput,
	type PatchMatchRank,
	type PatchOp,
	type PatchPostimageSnapshot,
	type PatchPreimageSnapshot,
	type PatchRecoveryOptions,
	type PatchRecoveryResult,
	PatchValidationError,
	recoverIncompletePatchTransactions,
	recoverIncompletePatchTransactionsSync,
	resolvePosixCreateMode,
	resolveReplacement,
	withWorkspaceWriterLock,
} from "./harness/patch-transaction.ts";
export {
	createHarnessExtensionFactory,
	getPermissionTools,
	type HarnessExtensionOptions,
	truncateToolOutputText,
} from "./harness/permission-policy.ts";
export {
	type CreateSectorSessionHarnessOptions,
	createMediatedWriteCustomTools,
	createSectorHarnessExtension,
	createSectorSessionHarness,
	createTransactionalPatchFilesTool,
	type MediatedWriteToolsOptions,
	type ResolvedSectorResources,
	type ResolveSectorResourcesParams,
	resolveSectorResources,
	type SectorApprovalContext,
	type SectorHarnessExtensionOptions,
	type SectorSessionHarness,
	type TransactionalPatchToolOptions,
} from "./harness/session-harness.ts";
export {
	type CreateThreadInput,
	ThreadBusyError,
	ThreadCompactionError,
	type ThreadEventListener,
	ThreadNotFoundError,
	ThreadRuntime,
	type ThreadRuntimeDependencies,
	type UpdateThreadConfigInput,
} from "./harness/thread-runtime.ts";
export {
	type ControlPlaneDependencies,
	type ControlPlaneServerHandle,
	startControlPlaneServer,
} from "./http/server.ts";
export {
	BlueprintValidationError,
	CampaignBusyError,
	CampaignCoordinator,
	type ContinueCampaignInput,
	type CoordinatorDependencies,
	type CreateCampaignInput,
	classifyFollowUpIntent,
	extractBlueprintJson,
	type FollowUpConfirmAction,
	type ParallelSectorsExecutionResult,
	sectorsHaveOverlappingWriteRoots,
	validateBlueprint,
} from "./orchestrator/campaign-coordinator.ts";
export { PreviewManager } from "./preview/preview-manager.ts";
export {
	BUILTIN_PROVIDER_PRESETS,
	type CustomProviderDefinition,
	createIsolatedModelRuntime,
	inferBuiltinModelMetadata,
	type PresetApiType,
	type ProviderPreset,
	RuntimeKeyStore,
	resolveModelInputCapabilities,
} from "./providers/presets.ts";
export {
	createSandboxedShellOperations,
	prepareExclusiveLowIntegrityDir,
	runSandboxedProcess,
	runSandboxedProcessSync,
	type SandboxedBashOperations,
	type SandboxGuarantees,
	type SandboxMode,
	type SandboxNetworkGuard,
	type SandboxPolicy,
	type SandboxRunResult,
	SandboxUnavailableError,
} from "./sandbox/sandbox-runner.ts";
export {
	acquirePatchWriterLock,
	type LockHandle,
	type OwnerLockProbeResult,
	probeOwnerLockForTakeover,
	RuntimeOwnerLock,
	StaleOwnerError,
} from "./state/owner-lock.ts";
export {
	ApprovalConflictError,
	type CampaignMountOpRecord,
	type CampaignMountOpState,
	classifyBuildingKind,
	deriveBuildingId,
	type ReconcileRuntimeOptions,
	SqliteStore,
	type SqliteStoreOptions,
	type StoredThreadAttachmentRecord,
	type TurnRewindOpRecord,
	type TurnRewindOpState,
} from "./state/sqlite-store.ts";
export {
	ABANDONED_ATTACHMENT_TTL_MS,
	type AttachmentLimits,
	AttachmentNotFoundError,
	AttachmentValidationError,
	type InspectedImageInfo,
	inspectAndValidateImageBuffer,
	MAX_IMAGE_BYTES,
	MAX_IMAGE_DIMENSION,
	MAX_IMAGE_MEGAPIXELS,
	MAX_IMAGES_PER_TURN,
	MAX_TURN_IMAGE_TOTAL_BYTES,
	ModelVisionUnsupportedError,
	SUPPORTED_IMAGE_MIME_TYPES,
	ThreadAttachmentStore,
} from "./threads/thread-attachments.ts";
export {
	ThreadEventLog,
	type ThreadEventLogOptions,
	type ThreadEventLogTestHooks,
	type ThreadLiveEventListener,
	type ThreadSubscriptionHandle,
	type ThreadSubscriptionSink,
} from "./threads/thread-event-log.ts";
export {
	DEFAULT_MAX_RETAINED_CHECKPOINTS,
	type ExecuteRewindInput,
	type ExecuteRewindOutput,
	type RewindPlanItem,
	SimulatedRewindCrashError,
	TurnCheckpointManager,
	type TurnCheckpointManagerOptions,
	type TurnCheckpointTestHooks,
	TurnRewindConflictError,
	TurnRewindError,
	type TurnRewindErrorCode,
} from "./threads/turn-checkpoints.ts";
export {
	computeStableIssueKey,
	extractRedCriticFindings,
	type FindingClearanceDecision,
	HP_DAMAGE_BY_SEVERITY,
	type HtmlSvgCheckIssue,
	type ParsedCriticFinding,
	type ParsedRedCriticResult,
	parseRedCriticResponse,
	RedBlueArena,
	type RedBlueArenaDependencies,
	type RedBlueVerificationResult,
	type RedBlueVerifyCallbacks,
	reconcileFindingsClearance,
	type VerificationCoverage,
	verifyHtmlSvgContent,
} from "./verification/red-blue-arena.ts";
export {
	createScopedMcpExtensions,
	ExternalCliWorkerAdapter,
	type ExternalCliWorkerDependencies,
	killProcessTree,
	sanitizeMcpServerConfigForWorker,
	splitCommandTokens,
	verifyCliAdapterCapability,
} from "./workers/mcp-cli-adapters.ts";
export {
	buildReconPrompt,
	PiWorkerAdapter,
	type PiWorkerDependencies,
	type WorkerAssignment,
	type WorkerRunner,
	type WorkerRunResult,
} from "./workers/pi-worker.ts";
export {
	applyCampaignChangesToMount,
	CAMPAIGN_SEED_EXCLUDED_DIRS,
	CampaignApplyConflictError,
	type CampaignSeedResult,
	computeCampaignStructuredDiff,
	MAX_SEED_BINARY_BYTES,
	seedCampaignFromMount,
} from "./workspace/campaign-baseline.ts";
export {
	type ApplyCampaignRevisionInput,
	type CampaignMountErrorCode,
	CampaignMountTransactionError,
	CampaignMountTransactionManager,
	type CampaignMountTransactionManagerOptions,
	type CampaignMountTxTestHooks,
	SimulatedMountTxCrashError,
} from "./workspace/campaign-mount-transaction.ts";
export {
	type EventEmitterFn,
	FenceInvalidError,
	LeaseConflictError,
	MineLeaseStore,
} from "./workspace/mine-leases.ts";
export {
	assertNoSymlinkEscape,
	canonicalComparePath,
	InvalidScopePathError,
	isPathWithinRoots,
	normalizeRelativeScope,
	PathEscapeError,
	pathsOverlap,
	resolveCandidateToRelativeScope,
} from "./workspace/path-guard.ts";
export {
	type PublishOptions,
	type PublishResult,
	readHighestRtsGitRevisionTag,
	ScopeViolationError,
	type StagingChangeSet,
	type StagingView,
	StaleBaseError,
	WorkspacePublisher,
} from "./workspace/publisher.ts";
export {
	applyThreadChanges,
	type BaselineManifest,
	buildDirectoryManifest,
	cleanupThreadWorktree,
	computeThreadDiff,
	discardThreadChanges,
	inspectLocalWorkspace,
	listWorkspaceFiles,
	prepareThreadWorkspace,
	readWorkspaceFile,
	WorkspaceApplyConflictError,
} from "./workspace/workspace-mounts.ts";

import { join, resolve } from "node:path";
import { BarracksRegistry, createDefaultSquadPreset } from "./barracks/registry.ts";
import { CampaignEventLog, type CampaignEventLogOptions } from "./campaign-event-log.ts";
import type {
	BootReconciliationReport,
	CampaignMountRecoveryReport,
	RewindRecoveryReport,
	RuntimeModelSettings,
} from "./contracts/types.ts";
import { ConversationEventLog } from "./conversation-event-log.ts";
import { EcosystemRegistry } from "./ecosystem/ecosystem-registry.ts";
import { EcosystemStore } from "./ecosystem/ecosystem-store.ts";
import { CommanderDecisionGate } from "./gate/decision-gate.ts";
import { EconomyPowerGovernor } from "./governor/economy-power.ts";
import { type PatchRecoveryResult, recoverIncompletePatchTransactionsSync } from "./harness/patch-transaction.ts";
import { ThreadRuntime } from "./harness/thread-runtime.ts";
import { CampaignCoordinator } from "./orchestrator/campaign-coordinator.ts";
import { PreviewManager } from "./preview/preview-manager.ts";
import { RuntimeKeyStore } from "./providers/presets.ts";
import { RuntimeOwnerLock } from "./state/owner-lock.ts";
import { SqliteStore } from "./state/sqlite-store.ts";
import type { ThreadEventLogOptions } from "./threads/thread-event-log.ts";
import type { TurnCheckpointTestHooks } from "./threads/turn-checkpoints.ts";
import {
	CampaignMountTransactionManager,
	type CampaignMountTxTestHooks,
} from "./workspace/campaign-mount-transaction.ts";
import { MineLeaseStore } from "./workspace/mine-leases.ts";
import { readHighestRtsGitRevisionTag, WorkspacePublisher } from "./workspace/publisher.ts";

export interface RtsKernelRuntime {
	campaignsRoot: string;
	ownerId: string;
	store: SqliteStore;
	reconciliationReport: BootReconciliationReport;
	patchRecoveryReport: PatchRecoveryResult;
	rewindRecoveryReport: RewindRecoveryReport;
	campaignMountRecoveryReport: CampaignMountRecoveryReport;
	leaseStore: MineLeaseStore;
	publisher: WorkspacePublisher;
	governor: EconomyPowerGovernor;
	barracks: BarracksRegistry;
	keyStore: RuntimeKeyStore;
	decisionGate: CommanderDecisionGate;
	previewManager: PreviewManager;
	coordinator: CampaignCoordinator;
	campaignEventLog: CampaignEventLog;
	conversationEventLog: ConversationEventLog;
	threadRuntime: ThreadRuntime;
	ecosystemStore: EcosystemStore;
	ecosystemRegistry: EcosystemRegistry;
	close(): Promise<void> | void;
}

export {
	createHttpRuntimeBrowserProbe,
	type RuntimeBrowserProbe,
	type RuntimeBrowserProbeInput,
	type RuntimeBrowserProbeResult,
} from "./verification/runtime-browser-probe.ts";

import type { RuntimeBrowserProbe } from "./verification/runtime-browser-probe.ts";

export function createRtsKernelRuntime(
	options: Partial<RuntimeModelSettings> & {
		runtimeBrowserProbe?: RuntimeBrowserProbe;
		campaignsRoot: string;
		dbPath?: string;
		defaultProviderId?: string;
		defaultModelId?: string;
		autoResolveEscalations?: boolean;
		enableLlmRedCritic?: boolean;
		abortDrainTimeoutMs?: number;
		shutdownDrainTimeoutMs?: number;
		ecosystemUserHomeDir?: string;
		includeBuiltinEcosystem?: boolean;
		maxConcurrentSubagents?: number;
		eventRetentionCap?: number;
		eventReplayPageSize?: number;
		maxEventSubscriberBuffer?: number;
		maxRetainedCheckpoints?: number;
		eventLogTestHooks?: ThreadEventLogOptions["testHooks"];
		campaignEventLogTestHooks?: CampaignEventLogOptions["testHooks"];
		checkpointTestHooks?: TurnCheckpointTestHooks;
		campaignMountTxTestHooks?: CampaignMountTxTestHooks;
	},
): RtsKernelRuntime {
	const campaignsRoot = resolve(options.campaignsRoot);
	const locksDir = join(campaignsRoot, "locks");
	const ownerLock = RuntimeOwnerLock.acquire(locksDir);
	const dbPath = options.dbPath ?? join(campaignsRoot, "rts-kernel.sqlite");
	let store: SqliteStore | undefined;
	try {
		store = new SqliteStore(dbPath, { skipInitialReconcile: true, ownerLease: ownerLock, locksDir });
		store.setDefaultCampaignRetentionCap(options.eventRetentionCap);
		const conversationEventLog = new ConversationEventLog({
			store,
			...(options.eventReplayPageSize !== undefined ? { replayPageSize: options.eventReplayPageSize } : {}),
			...(options.maxEventSubscriberBuffer !== undefined
				? { maxSubscriberBuffer: options.maxEventSubscriberBuffer }
				: {}),
		});
		const campaignEventLog = new CampaignEventLog({
			store,
			conversationEventLog,
			...(options.eventRetentionCap !== undefined ? { retentionCap: options.eventRetentionCap } : {}),
			...(options.eventReplayPageSize !== undefined ? { replayPageSize: options.eventReplayPageSize } : {}),
			...(options.maxEventSubscriberBuffer !== undefined
				? { maxSubscriberBuffer: options.maxEventSubscriberBuffer }
				: {}),
			...(options.campaignEventLogTestHooks ? { testHooks: options.campaignEventLogTestHooks } : {}),
		});
		const reconciliationReport = store.reconcileOrphanedRuntimeState({
			locksDir,
			workspaceGitTagReader: readHighestRtsGitRevisionTag,
		});
		const storeRef = store;
		const protectedDirs = [
			join(campaignsRoot, "patch-journals"),
			locksDir,
			join(campaignsRoot, "threads"),
			join(campaignsRoot, "agent-isolation"),
			join(campaignsRoot, "ecosystem"),
			join(campaignsRoot, "attachments"),
			join(campaignsRoot, "checkpoints"),
			join(campaignsRoot, "campaign-mount-ops"),
		];
		const patchRecoveryReport = recoverIncompletePatchTransactionsSync({
			journalsDir: join(campaignsRoot, "patch-journals"),
			locksDir,
			protectedDirs,
			workspaceLookup: (wsId) => {
				const roots: string[] = [];
				const ws = storeRef.getWorkspace(wsId);
				if (ws?.rootPath) roots.push(ws.rootPath);
				for (const thr of storeRef.listThreads(wsId)) {
					if (thr.workingDir) roots.push(thr.workingDir);
				}
				return roots.length > 0 ? roots : undefined;
			},
		});

		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry(
			createDefaultSquadPreset(options.defaultProviderId ?? "deepseek", options.defaultModelId ?? "deepseek-chat"),
			store,
		);

		let coordinatorRef: CampaignCoordinator | undefined;
		const emit = (event: import("./contracts/types.ts").BattlefieldEventEnvelope): void => {
			coordinatorRef?.emit(event);
		};

		const leaseStore = new MineLeaseStore(store, emit);
		const publisher = new WorkspacePublisher(store, leaseStore, emit);
		const governor = new EconomyPowerGovernor(store, emit);
		const decisionGate = new CommanderDecisionGate(store, emit);
		const previewManager = new PreviewManager(store, emit);
		const ecosystemStore = new EcosystemStore(store);
		const ecosystemRegistry = new EcosystemRegistry({
			store: ecosystemStore,
			bundlesRoot: join(campaignsRoot, "ecosystem", "bundles"),
			includeBuiltinEcosystem: options.includeBuiltinEcosystem,
			userHomeDir: options.ecosystemUserHomeDir,
		});
		const mountTx = new CampaignMountTransactionManager({
			opsDir: join(campaignsRoot, "campaign-mount-ops"),
			locksDir,
			store,
			protectedDirs,
			testHooks: options.campaignMountTxTestHooks,
		});
		const campaignMountRecoveryReport = mountTx.recoverIncompleteOps();
		const coordinator = new CampaignCoordinator({
			runtimeBrowserProbe: options.runtimeBrowserProbe,
			campaignsRoot,
			store,
			leaseStore,
			publisher,
			governor,
			barracks,
			keyStore,
			decisionGate,
			campaignEventLog,
			ecosystemRegistry,
			ecosystemStore,
			mountTx,
			protectedDirs,
			journalsDir: join(campaignsRoot, "patch-journals"),
			locksDir,
			mountTxTestHooks: options.campaignMountTxTestHooks,
			runtimeOwnerId: ownerLock.ownerId,
			autoResolveEscalations: options.autoResolveEscalations,
			enableLlmRedCritic: options.enableLlmRedCritic,
		});
		coordinatorRef = coordinator;
		const threadRuntime = new ThreadRuntime({
			runtimeBrowserProbe: options.runtimeBrowserProbe,
			maxConcurrentSubagents: options.maxConcurrentSubagents,
			redBlueAutoConverge: options.redBlueAutoConverge,
			redBlueFocusAreas: options.redBlueFocusAreas,
			defaultRedProviderId: options.defaultRedProviderId,
			defaultRedModelId: options.defaultRedModelId,
			defaultRedThinkingLevel: options.defaultRedThinkingLevel,
			visionBridgeEnabled: options.visionBridgeEnabled,
			visionProviderId: options.visionProviderId,
			visionModelId: options.visionModelId,
			includeUserLocalEcosystem: options.includeUserLocalEcosystem,
			dataRoot: campaignsRoot,
			store,
			keyStore,
			coordinator,
			conversationEventLog,
			barracks,
			governor,
			publisher,
			leaseStore,
			...(options.enableLlmRedCritic !== undefined ? { enableLlmRedCritic: options.enableLlmRedCritic } : {}),
			runtimeOwnerId: ownerLock.ownerId,
			ecosystemRegistry,
			ecosystemStore,
			...(options.abortDrainTimeoutMs !== undefined ? { abortDrainTimeoutMs: options.abortDrainTimeoutMs } : {}),
			...(options.shutdownDrainTimeoutMs !== undefined
				? { shutdownDrainTimeoutMs: options.shutdownDrainTimeoutMs }
				: {}),
			...(options.eventRetentionCap !== undefined ? { eventRetentionCap: options.eventRetentionCap } : {}),
			...(options.eventReplayPageSize !== undefined ? { eventReplayPageSize: options.eventReplayPageSize } : {}),
			...(options.maxEventSubscriberBuffer !== undefined
				? { maxEventSubscriberBuffer: options.maxEventSubscriberBuffer }
				: {}),
			...(options.maxRetainedCheckpoints !== undefined
				? { maxRetainedCheckpoints: options.maxRetainedCheckpoints }
				: {}),
			...(options.eventLogTestHooks ? { eventLogTestHooks: options.eventLogTestHooks } : {}),
			...(options.checkpointTestHooks ? { checkpointTestHooks: options.checkpointTestHooks } : {}),
		});
		const rewindRecoveryReport = threadRuntime.recoverInterruptedRewinds();

		return {
			campaignsRoot,
			ownerId: ownerLock.ownerId,
			store,
			reconciliationReport,
			patchRecoveryReport,
			rewindRecoveryReport,
			campaignMountRecoveryReport,
			leaseStore,
			publisher,
			governor,
			barracks,
			keyStore,
			decisionGate,
			previewManager,
			coordinator,
			campaignEventLog,
			conversationEventLog,
			threadRuntime,
			ecosystemStore,
			ecosystemRegistry,
			async close() {
				const threadClose = await threadRuntime.closeAll();
				const campClose = await coordinator.closeAll();
				await previewManager.closeAll();
				if (threadClose.unsettledIds.length === 0 && campClose.unsettledIds.length === 0) {
					try {
						storeRef.close();
					} finally {
						ownerLock.release();
					}
					return;
				}
				void Promise.allSettled([threadClose.settledAll, campClose.settledAll]).finally(() => {
					try {
						storeRef.close();
					} catch {
						// Ignore store close errors during deferred worker settlement cleanup.
					}
					try {
						ownerLock.release();
					} catch {
						// Ignore lock release errors during deferred worker settlement cleanup.
					}
				});
				const remaining = [...threadClose.unsettledIds, ...campClose.unsettledIds];
				throw new Error(
					`Incomplete kernel shutdown: active workers (${remaining.join(", ")}) did not settle before deadline; keeping store and owner lock alive until settlement`,
				);
			},
		};
	} catch (error) {
		try {
			store?.close();
		} catch {
			// Ignore close errors while rolling back failed runtime startup.
		}
		ownerLock.release();
		throw error;
	}
}
