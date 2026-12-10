import type {
	ApprovalRuleRecord,
	ApprovalRuleScope,
	BattlefieldEventEnvelope,
	BattlefieldUnitState,
	BudgetState,
	CampaignApplyConflict,
	CampaignApplyResult,
	CampaignMountRevisionRecord,
	CampaignPhaseName,
	CampaignRecord,
	CampaignRollbackPreview,
	CampaignRollbackReceipt,
	CampaignSnapshot,
	CampaignSnapshotRequiredFrame,
	CampaignSourceMeta,
	CampaignStatus,
	CampaignTurnIntent,
	CampaignTurnRecord,
	CampaignTurnStatus,
	CampaignUsageSummary,
	CodeEvidenceRef,
	CommandEvidenceRef,
	ConversationEventBatch,
	ConversationEventEnvelope,
	ConversationEventOrigin,
	ConversationOriginKind,
	ConversationRecord,
	ConversationSnapshot,
	ConversationSnapshotRequiredFrame,
	ConversationStreamFrame,
	DecisionCard,
	DiffEvidenceRef,
	EcosystemClientFormat,
	EcosystemCommandEntry,
	EcosystemDiagnostic,
	EcosystemHookEntry,
	EcosystemManifest,
	EcosystemMcpServerEntry,
	EcosystemPluginBundleRecord,
	EcosystemResourceKind,
	EcosystemResourceOverride,
	EcosystemResourceScope,
	EcosystemRiskLevel,
	EcosystemRuleEntry,
	EcosystemSkillEntry,
	EcosystemTrustGrantRecord,
	EcosystemTrustStatus,
	ExecutionStrategy,
	FogTotals,
	InteractionStyle,
	ModuleTelemetry,
	NormalVsRtsComparison,
	ParallelSectorPlanItem,
	PendingCampaignMountConflictRecord,
	PendingRewindConflictRecord,
	PermissionLevel,
	PreviewState,
	ProjectBuildingKind,
	ProjectBuildingRecord,
	ProjectBuildingRevisionEntry,
	ProviderPreset,
	RedBlueArenaMessage,
	RedBlueCheckRun,
	RedBlueCheckStatus,
	RedBlueClearanceStatus,
	RedBlueEvidenceRef,
	RedBlueWaveSource,
	RuleEvidenceRef,
	SectorBlueprint,
	SectorStatus,
	SectorVisibility,
	SessionType,
	SquadMemberProfile,
	SupportedImageMimeType,
	TerminalLogChunk,
	ThinkingLevel,
	ThreadApprovalCard,
	ThreadAttachmentRecord,
	ThreadContextUsage,
	ThreadDiffFile,
	ThreadEventEnvelope,
	ThreadLastCompaction,
	ThreadMessageRecord as KernelThreadMessageRecord,
	ThreadModelCapabilities as KernelThreadModelCapabilities,
	ThreadParallelPlanPayload,
	ThreadParallelSectorPayload,
	ThreadPlanState,
	ThreadPlanStep,
	ThreadPlanStepStatus,
	ThreadRecord as KernelThreadRecord,
	ThreadRedBlueState as KernelThreadRedBlueState,
	ThreadRedBlueStatus,
	ThreadSnapshot as KernelThreadSnapshot,
	ThreadSnapshotRequiredFrame,
	ThreadStreamFrame,
	ThreadToolCallRecord,
	ThreadToolDeltaPayload,
	ThreadUsageSummary as KernelThreadUsageSummary,
	TurnCheckpoint,
	TurnDeliveryCheckRecord,
	TurnDeliveryFileRecord,
	TurnDeliveryOutcome,
	TurnDeliverySummary as KernelTurnDeliverySummary,
	TurnDeliveryWriteState,
	TurnRewindConflict,
	TurnRewindFilePreview,
	TurnRewindPreview,
	TurnRewindResult,
	UNBOUND_WORKSPACE_ID as KernelUnboundWorkspaceId,
	VerificationFinding as KernelVerificationFinding,
	WorkspaceMountRecord,
	WorkspaceSandboxMode,
} from "@rts/kernel";

export const UNBOUND_WORKSPACE_ID: typeof KernelUnboundWorkspaceId = "__unbound__";

export type {
	ApprovalRuleRecord,
	ApprovalRuleScope,
	BattlefieldEventEnvelope,
	BattlefieldUnitState,
	BudgetState,
	CampaignApplyConflict,
	CampaignApplyResult,
	CampaignMountRevisionRecord,
	CampaignPhaseName,
	CampaignRecord,
	CampaignRollbackPreview,
	CampaignRollbackReceipt,
	CampaignSnapshot,
	CampaignSnapshotRequiredFrame,
	CampaignSourceMeta,
	CampaignStatus,
	CampaignTurnIntent,
	CampaignTurnRecord,
	CampaignTurnStatus,
	CampaignUsageSummary,
	CodeEvidenceRef,
	CommandEvidenceRef,
	ConversationEventBatch,
	ConversationEventEnvelope,
	ConversationEventOrigin,
	ConversationOriginKind,
	ConversationRecord,
	ConversationSnapshot,
	ConversationSnapshotRequiredFrame,
	ConversationStreamFrame,
	DecisionCard,
	DiffEvidenceRef,
	EcosystemClientFormat,
	EcosystemCommandEntry,
	EcosystemDiagnostic,
	EcosystemHookEntry,
	EcosystemManifest,
	EcosystemMcpServerEntry,
	EcosystemPluginBundleRecord,
	EcosystemResourceKind,
	EcosystemResourceOverride,
	EcosystemResourceScope,
	EcosystemRiskLevel,
	EcosystemRuleEntry,
	EcosystemSkillEntry,
	EcosystemTrustGrantRecord,
	EcosystemTrustStatus,
	ExecutionStrategy,
	FogTotals,
	InteractionStyle,
	ModuleTelemetry,
	NormalVsRtsComparison,
	ParallelSectorPlanItem,
	PendingCampaignMountConflictRecord,
	PendingRewindConflictRecord,
	PermissionLevel,
	PreviewState,
	ProjectBuildingKind,
	ProjectBuildingRecord,
	ProjectBuildingRevisionEntry,
	ProviderPreset,
	RedBlueArenaMessage,
	RedBlueCheckRun,
	RedBlueCheckStatus,
	RedBlueClearanceStatus,
	RedBlueEvidenceRef,
	RedBlueWaveSource,
	RuleEvidenceRef,
	SectorBlueprint,
	SectorStatus,
	SectorVisibility,
	SessionType,
	SquadMemberProfile,
	SupportedImageMimeType,
	TerminalLogChunk,
	ThinkingLevel,
	ThreadApprovalCard,
	ThreadAttachmentRecord,
	ThreadContextUsage,
	ThreadDiffFile,
	ThreadEventEnvelope,
	ThreadLastCompaction,
	ThreadParallelPlanPayload,
	ThreadParallelSectorPayload,
	ThreadPlanState,
	ThreadPlanStep,
	ThreadPlanStepStatus,
	ThreadRedBlueStatus,
	ThreadSnapshotRequiredFrame,
	ThreadStreamFrame,
	ThreadToolCallRecord,
	ThreadToolDeltaPayload,
	TurnCheckpoint,
	TurnDeliveryCheckRecord,
	TurnDeliveryFileRecord,
	TurnDeliveryOutcome,
	TurnDeliveryWriteState,
	TurnRewindConflict,
	TurnRewindFilePreview,
	TurnRewindPreview,
	TurnRewindResult,
	WorkspaceMountRecord,
	WorkspaceSandboxMode,
};

export type ProseFontPreset = "modern" | "editorial" | "compact";

export type RedAuditCategory =
	| "bug"
	| "motion_physics"
	| "visual_craft"
	| "interaction_ux"
	| "architecture_perf";

export type UsageCostStatus = "priced" | "partial" | "unknown";

export interface UsageBucket {
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	costUsd: number;
	costStatus?: UsageCostStatus;
	pricingUnknownTokens?: number;
}

export interface ThreadUsageSummary extends KernelThreadUsageSummary {
	usageBreakdown?: {
		main: UsageBucket;
		subagents: UsageBucket;
		redCritic: UsageBucket;
		visionBridge: UsageBucket;
	};
	estimatedCostCny?: number;
	costStatus?: UsageCostStatus;
	pricingUnknownTokens?: number;
}

export interface VerificationFinding extends KernelVerificationFinding {
	category?: RedAuditCategory;
}

export interface RuntimeSettingsSnapshot {
	maxConcurrentSubagents: number;
	activeSubagentsCount?: number;
	interactionStyle?: InteractionStyle;
	visionBridgeEnabled?: boolean;
	visionProviderId?: string | null;
	visionModelId?: string | null;
	includeUserLocalEcosystem?: boolean;
	defaultRedProviderId?: string | null;
	defaultRedModelId?: string | null;
	defaultRedThinkingLevel?: ThinkingLevel | null;
	redBlueAutoConverge?: boolean;
	redBlueFocusAreas?: RedAuditCategory[];
}

export interface ThreadModelCapabilities extends KernelThreadModelCapabilities {
	visionBridgeAvailable?: boolean;
	visionBridgeModel?: string;
}

export type ThreadArtifactScope = "turn" | "session" | "project";

export interface RedBlueAutoConvergeBudget {
	reviewChainId?: string;
	revision?: number;
	roundsSpent: number;
	maxRounds: number;
	cancelled?: boolean;
}

export interface ThreadRedBlueState extends Omit<KernelThreadRedBlueState, "findings"> {
	criticProviderId?: string;
	criticModelId?: string;
	redThinkingLevel?: ThinkingLevel | null;
	autoConvergeRound?: number;
	autoConvergeMaxRounds?: number;
	autoConvergeBudget?: RedBlueAutoConvergeBudget;
	findings: VerificationFinding[];
}

export interface ThreadRecord extends Omit<KernelThreadRecord, "usage"> {
	usage: ThreadUsageSummary;
	redProviderId?: string | null;
	redModelId?: string | null;
	redThinkingLevel?: ThinkingLevel | null;
}

export interface ThreadQuestionOption {
	id: string;
	label: string;
	description?: string;
	recommended?: boolean;
}

export interface ThreadQuestionCard {
	questionId: string;
	threadId: string;
	turnId?: string;
	prompt: string;
	context?: string;
	multiSelect?: boolean;
	allowCustomText?: boolean;
	options: ThreadQuestionOption[];
	status: "pending" | "answered" | "dismissed" | "expired";
	selectedOptionIds?: string[];
	customText?: string;
	createdAt: string;
	answeredAt?: string;
}

export interface ThreadQuestionAnswerInput {
	selectedOptionIds?: string[];
	customText?: string;
	dismissed?: boolean;
}

export interface TurnFollowUpSuggestion {
	id: string;
	label: string;
	prompt: string;
	kind: "action" | "explain" | "verify" | "refine";
}

export type TurnDeliverySummary = KernelTurnDeliverySummary & {
	suggestions?: TurnFollowUpSuggestion[];
	baselineId?: string;
	revision?: number;
	turnArtifacts?: TurnDeliveryFileRecord[];
};

export interface ThreadMessageRecord extends Omit<KernelThreadMessageRecord, "delivery"> {
	delivery?: TurnDeliverySummary;
}

export type ThreadSnapshot = Omit<KernelThreadSnapshot, "thread" | "messages" | "redBlue"> & {
	thread: ThreadRecord;
	messages: ThreadMessageRecord[];
	redBlue?: ThreadRedBlueState;
	pendingQuestions?: ThreadQuestionCard[];
	baselineId?: string;
	sessionArtifacts?: TurnDeliveryFileRecord[];
	observedDiff?: ThreadDiffFile[];
};

export interface ThreadTrashRecord {
	threadId: string;
	workspaceId: string;
	title: string;
	titleSnapshot?: string;
	deletedAt: string;
	recoverableUntil: string;
}

export interface ThreadAuditEntry {
	id?: number;
	threadId: string;
	workspaceId?: string;
	titleSnapshot?: string;
	action: string;
	reason?: string | null;
	decisionId?: string | null;
	chosenOptionId?: string | null;
	createdAt: string;
}

export interface WorkspaceTempArtifact {
	path: string;
	bytes: number;
	kind: "browser_profile" | "preview_image" | string;
}

export interface WorkspaceTempArtifactsResult {
	artifacts: WorkspaceTempArtifact[];
	totalBytes: number;
}

export interface WorkspaceTempArtifactsCleanResult {
	dryRun: boolean;
	executed: boolean;
	receiptId?: string;
	artifacts: WorkspaceTempArtifact[];
	totalBytes: number;
}

export interface ToastItem {
	id: string;
	message: string;
	kind: "ok" | "info" | "warn";
}

export interface RedBlueStreamDeltaPayload {
	conversationId: string;
	reviewRunId: string;
	checkRunId: string;
	round: number;
	revision: number;
	kind: "thinking" | "text" | "tool";
	delta?: string;
	toolName?: string;
	toolSummary?: string;
	done?: boolean;
}

export interface RedBlueLiveStreamState {
	checkRunId: string;
	round: number;
	revision: number;
	thinking: string;
	text: string;
	activeTool?: string;
	updatedAt: number;
}

export interface ThreadStreamStatus {
	threadId: string;
	status: "live" | "reconnecting" | "resyncing";
	attempt?: number;
	reason?: string;
}

export interface CampaignStreamStatus {
	campaignId: string;
	status: "live" | "reconnecting" | "resyncing";
	attempt?: number;
	reason?: string;
}

export interface ConversationStreamStatus {
	conversationId: string;
	status: "live" | "reconnecting" | "resyncing";
	attempt?: number;
	reason?: string;
}

export interface CampaignSnapshotReplaceFrame {
	v: 1;
	kind: "campaign.snapshot.replace";
	campaignId: string;
	reason: string;
	snapshot: CampaignSnapshot;
}

export type CampaignClientFrame =
	| BattlefieldEventEnvelope
	| CampaignSnapshotRequiredFrame
	| CampaignSnapshotReplaceFrame;

export type AppMode = "normal" | "rts";

export type DesktopInteractionStyle = InteractionStyle | "claude";

export type DefaultSandboxPref = "auto" | WorkspaceSandboxMode;
export type UiDensity = "comfortable" | "compact";
export type SendKeyMode = "enter" | "ctrl-enter";
export type SettingsTabId = "general" | "models" | "permissions" | "projects" | "ecosystem" | "agents" | "cache" | "about";

export interface WorkspaceMetaEntry {
	category?: string;
	pinned?: boolean;
	collapsed?: boolean;
}

export type PreferenceMutationOp =
	| {
			op: "patchWorkspaceMeta";
			workspaceId: string;
			patch: { category?: string | null; pinned?: boolean; collapsed?: boolean };
	  }
	| { op: "deleteWorkspaceMeta"; workspaceId: string }
	| { op: "addCategory"; name: string }
	| { op: "removeCategory"; name: string };

export interface DesktopPreferences {
	prefsVersion?: number;
	theme: "dark" | "light";
	proseFontPreset?: ProseFontPreset;
	density: UiDensity;
	sendKeyMode: SendKeyMode;
	showTurnMetrics: boolean;
	showTokenSpeed: boolean;
	defaultWorkbenchOpen: boolean;
	defaultStrategy: ExecutionStrategy;
	defaultPermissionLevel: PermissionLevel;
	defaultSandboxMode: DefaultSandboxPref;
	defaultMainProviderId: string;
	defaultMainModelId: string;
	defaultSubProviderId: string;
	defaultSubModelId: string;
	defaultThinkingLevel?: ThinkingLevel;
	defaultRedProviderId?: string;
	defaultRedModelId?: string;
	defaultRedThinkingLevel?: ThinkingLevel;
	redBlueAutoConverge?: boolean;
	redBlueFocusAreas?: RedAuditCategory[];
	visionBridgeEnabled?: boolean;
	visionProviderId?: string;
	visionModelId?: string;
	includeUserLocalEcosystem?: boolean;
	lastUsedProviderId?: string;
	lastUsedModelId?: string;
	redBlueEnabled?: boolean;
	maxConcurrentSubagents: number;
	interactionStyle: DesktopInteractionStyle;
	reducedMotion?: boolean;
	projectCategories: string[];
	workspaceMeta: Record<string, WorkspaceMetaEntry>;
}

export interface DiscoveredProviderModel {
	id: string;
	name?: string;
	reasoning?: boolean;
	supportsImages?: boolean;
}

export interface VaultProviderSummary {
	providerId: string;
	hasSavedKey: boolean;
	name?: string;
	baseUrl?: string;
	modelId?: string;
	reasoning: boolean;
	supportsImages?: boolean;
	isCustom: boolean;
	discoveredModels?: DiscoveredProviderModel[];
	modelsFetchedAt?: string;
	updatedAt?: string;
}

export interface FetchProviderModelsResponse {
	ok: boolean;
	providerId?: string;
	models?: DiscoveredProviderModel[];
	fetchedAt?: string;
	error?: string;
	totalModels?: number;
	results?: Array<{ providerId: string; ok: boolean; count: number; error?: string }>;
	vaultSummary: VaultProviderSummary[];
}

export interface CustomProviderSummary {
	providerId: string;
	name: string;
	baseUrl: string;
	modelId: string;
	modelName: string;
	reasoning: boolean;
	supportsImages: boolean;
	input: Array<"text" | "image">;
}

export interface ProviderAuthStatus {
	providerId: string;
	hasRuntimeKey: boolean;
	hasEnvKey: boolean;
}

export interface RegistryResponse {
	providerPresets: ProviderPreset[];
	providerAuthStatus: ProviderAuthStatus[];
	customProviders?: CustomProviderSummary[];
}

export interface KernelHealthInfo {
	ok: boolean;
	service: string;
	version: string;
	commit?: string;
	nodeVersion?: string;
	kernelNodeMajor?: number;
	electronVersion?: string;
	electronMajor?: number;
	packaged?: boolean;
	artifactDigest?: string;
	requiresAuth: boolean;
}

export interface DesktopAppInfo {
	version: string;
	commit?: string;
	packaged?: boolean;
	electronVersion?: string;
	electronMajor?: number;
	kernelNodeMajor?: number;
	artifactDigest?: string | null;
	kernelHealth?: KernelHealthInfo | null;
	platform: string;
	dataDir: string;
	preferences: DesktopPreferences;
	vaultSummary: VaultProviderSummary[];
	startupError?: string | null;
	syncWarnings?: Array<{ providerId: string; message: string }>;
}

export interface SubagentActivity {
	subagentId: string;
	parentToolCallId?: string;
	role: string;
	model: string;
	status: "running" | "completed" | "error";
	cacheHitPct?: number;
	costUsd?: number;
	at: string;
}

export interface StreamingDraft {
	messageId: string;
	content: string;
	thinking: string;
	toolCalls: ThreadToolCallRecord[];
}

export interface LiveTurnMetrics {
	threadId: string;
	startedAtMs: number;
	stepStartedAtMs: number;
	firstTokenAtMs?: number;
	streamedChars: number;
	completedSteps: number;
	completedOutputTokens: number;
	completedGenMs: number;
	lastStepTokPerSec?: number;
	activeToolName?: string;
	activeToolSummary?: string;
	latestNarration?: string;
}

export interface EvidenceFocusRequest {
	kind: "code" | "command" | "diff";
	relPath?: string;
	lineStart?: number;
	lineEnd?: number;
	checkRunId?: string;
	quote?: string;
	nonce: number;
}

export interface RtsDesktopBridge {
	pickWorkspaceFolder(): Promise<{ canceled: boolean; path?: string }>;
	pickPluginBundle(mode: "zip" | "dir"): Promise<{ canceled: boolean; path?: string }>;
	getAppInfo(): Promise<DesktopAppInfo>;
	setWindowTheme(theme: "dark" | "light"): Promise<{ theme: "dark" | "light" }>;
	savePreferences(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences & { runtimeSyncWarning?: string }>;
	mutatePreferences(operation: PreferenceMutationOp): Promise<DesktopPreferences>;
	openExternal(url: string): Promise<void>;
	openLocalFile(
		pathOrPayload: string | { path: string; threadId?: string; campaignId?: string },
	): Promise<{ ok: boolean; path: string }>;
	revealInExplorer(
		pathOrPayload: string | { path: string; threadId?: string; campaignId?: string },
	): Promise<{ ok: boolean; path: string }>;
	openFolder(target: { kind: "dataDir" } | { kind: "workspace"; workspaceId: string }): Promise<{ ok: boolean; path: string }>;
	api<T = unknown>(method: "GET" | "POST" | "DELETE", reqPath: string, body?: unknown): Promise<T>;
	saveProviderKey(payload: {
		providerId: string;
		apiKey?: string;
		name?: string;
		baseUrl?: string;
		modelId?: string;
		reasoning?: boolean;
		supportsImages?: boolean;
		isCustom?: boolean;
		discoverModels?: boolean;
	}): Promise<{
		vaultSummary: VaultProviderSummary[];
		registry: RegistryResponse;
		discoveredCount?: number;
		discoveryError?: string;
	}>;
	fetchProviderModels(payload: {
		providerId?: string;
		apiKey?: string;
		baseUrl?: string;
		allConfigured?: boolean;
		persist?: boolean;
	}): Promise<FetchProviderModelsResponse>;
	deleteProviderKey(providerId: string): Promise<{ vaultSummary: VaultProviderSummary[]; registry: RegistryResponse }>;
	getVaultSummary(): Promise<VaultProviderSummary[]>;
	resyncVaultKeys(): Promise<{
		vaultSummary: VaultProviderSummary[];
		registry: RegistryResponse;
		syncWarnings: Array<{ providerId: string; message: string }>;
	}>;
	uploadThreadAttachment(payload: {
		threadId: string;
		bytes: Uint8Array;
		mimeType?: string;
		originalName?: string;
	}): Promise<{ attachment: ThreadAttachmentRecord }>;
	pickAndUploadThreadImages(payload: {
		threadId: string;
		maxCount?: number;
	}): Promise<{ canceled: boolean; attachments: ThreadAttachmentRecord[]; errors: string[] }>;
	getThreadAttachment(payload: {
		threadId: string;
		attachmentId: string;
	}): Promise<{ bytes: Uint8Array; mimeType: string }>;
	deleteThreadAttachment(payload: { threadId: string; attachmentId: string }): Promise<{
		deleted: boolean;
		attachmentId: string;
	}>;
	readEvidenceImage(imagePath: string): Promise<{
		ok: boolean;
		mimeType?: string;
		dataUrl?: string;
		error?: string;
	}>;
	subscribeThread(threadId: string, afterSeq?: number): Promise<{ ok: boolean }>;
	unsubscribeThread(): Promise<{ ok: boolean }>;
	onThreadEvent(callback: (evt: ThreadStreamFrame) => void): () => void;
	onThreadStreamStatus(callback: (status: ThreadStreamStatus) => void): () => void;
	subscribeCampaign(campaignId: string, afterSeq?: number): Promise<{ ok: boolean }>;
	unsubscribeCampaign(): Promise<{ ok: boolean }>;
	onCampaignEvent(callback: (evt: CampaignClientFrame) => void): () => void;
	onCampaignStreamStatus(callback: (status: CampaignStreamStatus) => void): () => void;
	subscribeConversation(conversationId: string, afterSeq?: number): Promise<{ ok: boolean }>;
	unsubscribeConversation(): Promise<{ ok: boolean }>;
	onConversationEvent(callback: (evt: ConversationStreamFrame) => void): () => void;
	onConversationStreamStatus(callback: (status: ConversationStreamStatus) => void): () => void;
	previewCampaignRollback(campaignId: string, firstRevisionId: string | number): Promise<CampaignRollbackPreview>;
	rollbackCampaign(campaignId: string, previewId: string, operationId?: string): Promise<CampaignRollbackReceipt>;
}

declare global {
	interface Window {
		rtsDesktop: RtsDesktopBridge;
		__RTS_DESKTOP_STATUS__?: { ready: boolean; ok: boolean; error?: string };
		__RTS_SET_THEME__?: (theme: "dark" | "light") => void;
		__RTS_SET_SETTINGS__?: (open: boolean, tab?: SettingsTabId) => void;
		__RTS_SET_MODE__?: (mode: AppMode) => void;
		__RTS_NEW_DRAFT__?: () => void;
	}
}
