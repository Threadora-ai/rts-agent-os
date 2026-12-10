export type CampaignStatus =
	| "draft"
	| "scouting"
	| "awaiting_blueprint"
	| "running"
	| "verifying"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type SectorStatus =
	| "pending"
	| "ready"
	| "active"
	| "verifying"
	| "damaged"
	| "repairing"
	| "completed"
	| "failed"
	| "blocked";

export type WorkerFaction = "blue" | "red";

export type WorkerRole = "scout" | "architect" | "builder" | "repair" | "tester" | "security" | "compliance" | "custom";

export type WorkerAdapterType = "pi-model" | "mcp-specialist" | "external-cli";

export interface CampaignSpec {
	includeOptimizations?: boolean;
	enableForbiddenIp?: boolean;
	v: 1;
	id: string;
	goal: string;
	presetId: string;
	workspaceId?: string;
	maxTokens: number;
	maxCostUsd: number;
	maxConcurrency: number;
	defaultProviderId: string;
	defaultModelId: string;
	requireBlueprintApproval?: boolean;
	maxRepairRounds?: number;
	enableLlmRedCritic?: boolean;
	createdAt: string;
}

export type WorkerBillingProvenance = "metered_api" | "external_cli_unmetered";

export interface PreviewState {
	campaignId: string;
	running: boolean;
	url?: string;
	port?: number;
	entryPath?: string;
	startedAt?: string;
}

export type CampaignSourceMeta =
	| { kind: "sandbox" }
	| {
			kind: "mount";
			workspaceId: string;
			workspaceName: string;
			rootPath: string;
			baselineId: string;
			appliedRevision?: number;
			appliedAt?: string;
	  };

export interface CampaignUsageSummary {
	pricingUnknownTokens?: number;
	steps: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	cacheHitPct: number;
	totalCostUsd: number;
	totalDurationMs: number;
	totalGenerationMs: number;
	timedOutputTokens: number;
	avgTokensPerSec: number;
	wallDurationMs?: number;
}

export type CampaignPhaseName = "recon" | "build" | "repair" | "red_review" | "qa";

export type CampaignTurnIntent = "initial" | "question" | "change";

export type CampaignTurnStatus = "awaiting_confirmation" | "running" | "completed" | "failed" | "cancelled";

export type TurnDeliveryOutcome = "completed" | "failed" | "cancelled" | "interrupted";

export type TurnDeliveryWriteState =
	| "no_changes"
	| "written_to_workspace"
	| "isolated_pending_apply"
	| "partially_applied"
	| "applied"
	| "conflict"
	| "rolled_back";

export interface TurnDeliveryCheckRecord {
	name: string;
	status: "passed" | "failed" | "skipped" | "timeout" | "cancelled";
	command?: string;
	summary?: string;
}

export interface TurnDeliveryFileRecord {
	path: string;
	action: "added" | "modified" | "deleted";
	location: "workspace" | "isolated";
}

export type InteractionStyle = "claude" | "warm" | "concise";

export type ThreadPlanStepStatus = "pending" | "in_progress" | "done" | "skipped";

export interface ThreadPlanStep {
	id: string;
	title: string;
	detail?: string;
	status: ThreadPlanStepStatus;
}

export interface ThreadPlanState {
	planId: string;
	turnId?: string;
	title?: string;
	note?: string;
	steps: ThreadPlanStep[];
	updatedAt: string;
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

export interface TurnDeliverySummary {
	executionStatus?: "completed" | "partial" | "failed" | "interrupted";
	verificationStatus?: "passed" | "partial" | "failed" | "not_run";
	blockingIssues?: Array<{ ruleId: string; severity: string; summary: string; probeRunId?: string }>;
	browserVerify?: Record<string, unknown>;
	baselineId?: string;
	revision?: number;
	turnArtifacts?: TurnDeliveryFileRecord[];
	suggestions?: TurnFollowUpSuggestion[];
	turnId: string;
	outcome: TurnDeliveryOutcome;
	directAnswer: string;
	generatedFallbackAnswer?: boolean;
	changedFiles: TurnDeliveryFileRecord[];
	totalPendingFilesCount: number;
	checks: TurnDeliveryCheckRecord[];
	writeState: TurnDeliveryWriteState;
	artifactLocation?: string;
	plan?: ThreadPlanState;
	nextAction?: {
		kind: "apply_to_workspace" | "preview_file" | "open_diff" | "rollback_turn" | "retry" | "bind_workspace" | "none";
		label: string;
		targetPath?: string;
	};
	completedAt: string;
}

export interface CampaignTurnRecord {
	turnId: string;
	campaignId: string;
	clientTurnId?: string;
	turnIndex: number;
	intent: CampaignTurnIntent;
	detectedIntent: "question" | "change";
	text: string;
	baseRevision: number;
	resultRevision?: number;
	status: CampaignTurnStatus;
	assistantResponse?: string;
	delivery?: TurnDeliverySummary;
	errorMessage?: string;
	createdAt: string;
	completedAt?: string;
}

export interface CampaignUsageSampleInput {
	pricingUnknownTokens?: number;
	campaignId: string;
	sectorId?: string;
	turnId?: string;
	attemptId: string;
	phase: CampaignPhaseName;
	memberId: string;
	providerId: string;
	modelId: string;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	costUsd: number;
	durationMs?: number;
	generationMs?: number;
	timedOutputTokens?: number;
	providerCallId?: string;
	usageAvailable?: boolean;
}

export type SectorVisibility = "shrouded" | "scouted" | "visible";

export interface BattlefieldUnitState {
	unitId: string;
	memberId: string;
	name: string;
	faction: WorkerFaction;
	role: WorkerRole;
	phase: CampaignPhaseName;
	sectorId?: string;
	status: "active" | "completed" | "failed";
	lastTool?: string;
	updatedAt: string;
}

export interface CampaignApplyConflict {
	path: string;
	reason:
		| "modified_externally"
		| "deleted_externally"
		| "created_externally"
		| "skipped_source_path"
		| "type_collision"
		| "symlink_blocked";
	forceable: boolean;
}

export interface CampaignMountRevisionFile {
	relPath: string;
	preimage: TurnFileSnapshotMeta;
	postimage: TurnFileSnapshotMeta;
}

export interface CampaignMountRevisionRecord {
	applyId: string;
	operationId: string;
	campaignId: string;
	workspaceId: string;
	mountRoot: string;
	campaignRevision: number;
	parentApplyId: string | null;
	lineageEpoch: number;
	state: "active" | "rolled_back";
	requestDigest: string;
	appliedPaths: string[];
	files: CampaignMountRevisionFile[];
	createdAt: string;
}

export type CampaignRollbackBlockReason =
	| "pending_conflict"
	| "missing_coverage"
	| "stale_head"
	| "external_edit"
	| "unsafe_path"
	| "campaign_busy"
	| "not_found";

export interface CampaignRollbackFilePreview {
	relPath: string;
	action: "restore" | "delete" | "recreate";
}

export type CampaignRollbackPreview =
	| {
			kind: "ready";
			previewId: string;
			campaignId: string;
			expectedHead: string;
			revisionIds: number[];
			applyIds: string[];
			paths: CampaignRollbackFilePreview[];
	  }
	| {
			kind: "blocked";
			campaignId: string;
			reason: CampaignRollbackBlockReason;
			detail?: string;
			paths: string[];
	  };

export interface CampaignRollbackReceipt {
	operationId: string;
	campaignId: string;
	workspaceId: string;
	head: string | null;
	rolledBackRevisionIds: number[];
	rolledBackApplyIds: string[];
	restoredPaths: string[];
	rolledBackAt: string;
}

export interface PendingCampaignMountConflictRecord {
	opId: string;
	kind: "apply" | "rollback";
	campaignId: string;
	workspaceId: string;
	mountRoot: string;
	conflictPaths: string[];
	errorMessage?: string;
	updatedAt: string;
}

export interface CampaignMountRecoveryReport {
	scannedJournals: number;
	recoveredOps: string[];
	rolledBackOps: string[];
	conflicts: PendingCampaignMountConflictRecord[];
}

export interface CampaignApplyResult {
	campaignId: string;
	workspaceId: string;
	revision: number;
	appliedPaths: string[];
	appliedAt: string;
	operationId?: string;
	applyId?: string;
	parentApplyId?: string | null;
	headApplyId?: string;
	lineageEpoch?: number;
}

export interface CampaignRecord extends CampaignSpec {
	status: CampaignStatus;
	revision: number;
	workspaceDir: string;
	ownerId?: string;
	ownerPid?: number;
	ownerGeneration?: number;
	runPhase?: string;
	recoveryNote?: string;
	source?: CampaignSourceMeta;
	startedAt?: string;
	completedAt?: string;
	errorMessage?: string;
	updatedAt: string;
}

export interface SectorBlueprintInput {
	sectorId: string;
	name: string;
	role: string;
	objective: string;
	dependsOn: string[];
	readRoots: string[];
	writeRoots: string[];
	contracts: string[];
	acceptanceChecks: string[];
	assignedMemberId?: string;
}

export interface SectorBlueprint extends SectorBlueprintInput {
	status: SectorStatus;
	hp: number;
	maxHp: number;
	lastError?: string;
	updatedAt: string;
}

export interface FogMeasurement {
	id?: number;
	campaignId: string;
	sectorId: string;
	attemptId: string;
	turnIndex: number;
	scopedBytes: number;
	scopedFiles: number;
	scopedEstimatedTokens: number;
	baselineBytes: number;
	baselineFiles: number;
	baselineEstimatedTokens: number;
	baselineExceedsWindow: boolean;
	modelContextWindow: number;
	savedBytes: number;
	savedEstimatedTokens: number;
	savingsPct: number;
	tokenizerProvenance: "char_bytes_heuristic_v1";
	payloadDigest: string;
	createdAt: string;
}

export interface FogTotals {
	turnsMeasured: number;
	totalScopedBytes: number;
	totalBaselineBytes: number;
	totalScopedEstimatedTokens: number;
	totalBaselineEstimatedTokens: number;
	totalReconTokens: number;
	netSavedEstimatedTokens: number;
	netSavingsPct: number;
}

export interface BudgetReservation {
	reservationId: string;
	campaignId: string;
	workerId: string;
	sectorId: string;
	estimatedTokens: number;
	estimatedCostUsd: number;
	actualTokens: number | null;
	actualCostUsd: number | null;
	status: "reserved" | "settled" | "released";
	createdAt: string;
	settledAt?: string;
}

export interface BudgetState {
	campaignId: string;
	maxTokens: number;
	maxCostUsd: number;
	committedTokens: number;
	reservedTokens: number;
	remainingTokens: number;
	committedCostUsd: number;
	reservedCostUsd: number;
	remainingCostUsd: number;
	workerSpentTokens: Record<string, number>;
	workerSpentCostUsd: Record<string, number>;
	activePowerSlots: number;
	maxPowerSlots: number;
	lowPower: boolean;
}

export interface MineLease {
	leaseId: string;
	campaignId: string;
	runId: string;
	sectorId: string;
	canonicalRoots: string[];
	fenceToken: number;
	issuedAtMs: number;
	expiresAtMs: number;
	revoked: boolean;
}

export interface SquadMemberProfile {
	id: string;
	name: string;
	adapterType: WorkerAdapterType;
	faction: WorkerFaction;
	role: WorkerRole;
	providerId: string;
	modelId: string;
	inheritDefaultModel?: boolean;
	baseUrl?: string;
	apiKeyEnvVar?: string;
	thinkingLevel?: ThinkingLevel;
	systemPrompt: string;
	allowedTools: string[];
	budgetSharePct: number;
	mcpServers?: Record<string, unknown>;
	cliCommand?: string;
	visualMeta?: {
		codename?: string;
		accent?: string;
		badge?: string;
	};
}

export interface SquadPresetV1 {
	v: 1;
	presetId: string;
	name: string;
	description: string;
	members: SquadMemberProfile[];
}

export interface DecisionCard {
	decisionId: string;
	campaignId: string;
	kind: "blueprint_approval" | "dangerous_shell" | "breach_escalation" | "budget_exhausted";
	title: string;
	summary: string;
	sectorId?: string;
	expectedRevision: number;
	actionDigest: string;
	options: Array<{ id: string; label: string; effect: string }>;
	status: "pending" | "resolved" | "expired" | "cancelled";
	chosenOptionId?: string;
	createdAt: string;
	resolvedAt?: string;
}

export type RedBlueWaveSource = "wave1" | "wave2a" | "wave2b" | "wave3";

export type RedBlueCheckStatus =
	| "running"
	| "passed"
	| "failed"
	| "skipped"
	| "not_applicable"
	| "timed_out"
	| "cancelled"
	| "parse_error"
	| "error";

export type RedBlueClearanceStatus =
	| "open"
	| "rechecked_passed"
	| "rechecked_code_reviewed"
	| "rechecked_still_failing"
	| "not_rechecked"
	| "accepted_exception";

export interface CommandEvidenceRef {
	kind: "command";
	checkRunId: string;
	command: string;
	args: string[];
	cwdLabel: string;
	exitCode: number | null;
	timedOut?: boolean;
	cancelled?: boolean;
	excerpt: string;
	logRef?: string;
}

export interface CodeEvidenceRef {
	kind: "code";
	revision: number;
	relPath: string;
	side: "new" | "old";
	lineStart?: number;
	lineEnd?: number;
	quote: string;
	fallback?: boolean;
}

export interface RuleEvidenceRef {
	kind: "rule";
	ruleId: string;
	confidence: "deterministic" | "static_high" | "static_medium" | "llm_verified";
	note?: string;
}

export interface DiffEvidenceRef {
	kind: "diff";
	relPath: string;
	beforeRevision?: number;
	afterRevision: number;
	additions?: number;
	deletions?: number;
	excerpt?: string;
}

export type RedBlueEvidenceRef = CommandEvidenceRef | CodeEvidenceRef | RuleEvidenceRef | DiffEvidenceRef;

export const RED_AUDIT_CATEGORIES = [
	"bug",
	"motion_physics",
	"visual_craft",
	"interaction_ux",
	"architecture_perf",
] as const;
export type RedAuditCategory = (typeof RED_AUDIT_CATEGORIES)[number];

export function isRedAuditCategory(value: unknown): value is RedAuditCategory {
	return RED_AUDIT_CATEGORIES.some((category) => category === value);
}

export const DEFAULT_RED_FOCUS_AREAS: readonly RedAuditCategory[] = [
	"bug",
	"motion_physics",
	"visual_craft",
	"interaction_ux",
];

export function parseRedFocusAreas(value: unknown): RedAuditCategory[] | undefined {
	return Array.isArray(value) ? [...new Set(value.filter(isRedAuditCategory))] : undefined;
}

export interface VerificationFinding {
	category?: RedAuditCategory;
	findingId: string;
	campaignId: string;
	wave: 1 | 2 | 3;
	severity: "P0" | "P1" | "P2";
	fingerprint: string;
	revision: number;
	sectorId: string;
	filePath: string;
	lineStart?: number;
	lineEnd?: number;
	summary: string;
	evidence: string;
	verifierCmd?: string;
	status: "open" | "repaired" | "escalated";
	issueKey?: string;
	ruleId?: string;
	source?: RedBlueWaveSource;
	round?: number;
	checkRunId?: string;
	evidenceRefs?: RedBlueEvidenceRef[];
	verdict?: "confirmed" | "advisory" | "unverified";
	suggestedVerifierCmd?: string;
	clearanceStatus?: RedBlueClearanceStatus;
	clearanceNote?: string;
	clearedAtRevision?: number;
	clearedByCheckRunId?: string;
	acceptedAt?: string;
	acceptedReason?: string;
	evidenceLegacyUnknown?: boolean;
}

export type {
	ProbeInteractionCoverage,
	ProbeStageMetric,
	ProbeStageStatus,
	RuntimeBrowserProbe,
	RuntimeBrowserProbeInput,
	RuntimeBrowserProbeResult,
} from "../verification/runtime-browser-probe.ts";

export interface RedBlueCheckRun {
	runtimeEvidence?: {
		artifactHash: string;
		entryPath: string;
		probeVersion: string;
		reused: boolean;
		evidenceRefs: RedBlueEvidenceRef[];
	};
	staging?: { mode: "full" | "scoped"; copiedFiles: number; copiedBytes: number; inventoryFiles: number };
	checkRunId: string;
	conversationId: string;
	reviewRunId: string;
	round: number;
	revision: number;
	source: RedBlueWaveSource;
	checkKey: string;
	title: string;
	status: RedBlueCheckStatus;
	command?: string;
	args?: string[];
	cwdLabel?: string;
	exitCode?: number | null;
	durationMs?: number;
	summary: string;
	outputExcerpt?: string;
	findingIds: string[];
	startedAt: string;
	completedAt?: string;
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

export interface WorkerAssignment {
	runtimeScreenshots?: { path: string; sha256: string }[];
	campaignId: string;
	runId: string;
	attemptId: string;
	phase: CampaignPhaseName;
	turnId?: string;
	sector: SectorBlueprintInput;
	goal: string;
	member: SquadMemberProfile;
	workspaceDir: string;
	stagingDir: string;
	baseRevision: number;
	neighborContracts: string[];
	lease?: MineLease;
	sessionDir: string;
	agentDir: string;
	workspaceId?: string;
	mountRootPath?: string;
	existingSessionFile?: string;
	thinkingLevel?: ThinkingLevel;
	reconPreviousError?: string;
	overridePrompt?: string;
	onUsage?: (usage: UsageBucket) => void;
	onStreamDelta?: (event: Pick<RedBlueStreamDeltaPayload, "kind" | "delta" | "toolName" | "toolSummary">) => void;
}

export interface RedBlueArenaMessage {
	messageId: string;
	conversationId: string;
	reviewRunId?: string;
	turnId?: string;
	side: "red" | "blue" | "system";
	phase?: "opening" | "progress" | "response" | "fix" | "delivery";
	replyToFindingId?: string;
	attemptId?: string;
	beforeRevision?: number;
	afterRevision?: number;
	diffRef?: DiffEvidenceRef;
	source?: RedBlueWaveSource;
	checkRunId?: string;
	findingId?: string;
	issueKey?: string;
	severity?: "P0" | "P1" | "P2";
	round?: number;
	revision?: number;
	verdict?:
		| "confirmed"
		| "passed"
		| "advisory"
		| "skipped"
		| "error"
		| "cancelled"
		| "rechecked_passed"
		| "rechecked_still_failing"
		| "accepted_exception";
	text: string;
	evidenceRefs?: RedBlueEvidenceRef[];
	createdAt: string;
}

export type ThreadRedBlueStatus =
	| "idle"
	| "waiting_changes"
	| "running"
	| "passed"
	| "issues_found"
	| "accepted_with_warnings"
	| "cancelled"
	| "error";

export interface ThreadRedBlueState {
	autoConvergeRound?: number;
	autoConvergeBudget?: {
		reviewChainId?: string;
		revision?: number;
		roundsSpent: number;
		maxRounds: number;
		cancelled?: boolean;
	};
	autoConvergeMaxRounds?: number;
	criticProviderId?: string;
	criticModelId?: string;
	conversationId: string;
	enabled: boolean;
	status: ThreadRedBlueStatus;
	activeReviewRunId?: string;
	currentRevision: number;
	lastReviewedRevision: number;
	round: number;
	hasReviewableChanges: boolean;
	checkRuns: RedBlueCheckRun[];
	findings: VerificationFinding[];
	messages: RedBlueArenaMessage[];
	updatedAt: string;
}

export type BattlefieldEventKind =
	| "campaign.state"
	| "sector.state"
	| "fog.measured"
	| "budget.changed"
	| "lease.changed"
	| "worker.output"
	| "worker.tool"
	| "unit.state"
	| "usage.changed"
	| "finding.changed"
	| "redblue.check"
	| "redblue.message"
	| "decision.changed"
	| "revision.published"
	| "campaign.applied"
	| "campaign.rolled_back"
	| "turn.changed"
	| "terminal.available"
	| "preview.changed"
	| "module.telemetry";

export interface BattlefieldEventEnvelope<T = unknown> {
	v: 1;
	seq: number;
	campaignId: string;
	revision: number;
	at: string;
	kind: BattlefieldEventKind;
	data: T;
}

export type CampaignSnapshotRequiredReason =
	| "retention_gap"
	| "future_cursor"
	| "buffer_overflow"
	| "sequence_gap"
	| "invalid_cursor";

export interface CampaignEventBatch {
	v: 1;
	kind: "campaign.event.batch";
	campaignId: string;
	events: BattlefieldEventEnvelope[];
	replay: boolean;
	highWaterSeq: number;
	throughSeq: number;
}

export interface CampaignSnapshotRequiredFrame {
	v: 1;
	kind: "campaign.snapshot.required";
	campaignId: string;
	reason: CampaignSnapshotRequiredReason;
	requestedAfterSeq: number;
	minAvailableSeq: number;
	latestSeq: number;
	at: string;
}

export type CampaignStreamFrame = BattlefieldEventEnvelope | CampaignSnapshotRequiredFrame;

export interface ModuleTelemetry {
	campaignId: string;
	moduleId: string;
	status: SectorStatus;
	elapsedMs: number;
	inputTokens: number | null;
	outputTokens: number | null;
	cachedInputTokens: number | null;
	cacheEligibleInputTokens: number | null;
	cacheHitPct: number | null;
	costUsd: number | null;
	bugsFound: number;
	bugsRepaired: number;
	changedFiles: readonly string[];
}

export interface CampaignSnapshot {
	v: 1;
	campaignId: string;
	seq: number;
	campaign: CampaignRecord;
	lastSeq: number;
	sectors: SectorBlueprint[];
	modules: ModuleTelemetry[];
	leases: MineLease[];
	budget: BudgetState;
	fog: FogTotals;
	decisions: DecisionCard[];
	findings: VerificationFinding[];
	preview?: PreviewState;
	source?: CampaignSourceMeta;
	usage?: CampaignUsageSummary;
	sectorUsage?: Record<string, CampaignUsageSummary>;
	phaseUsage?: Partial<Record<CampaignPhaseName, CampaignUsageSummary>>;
	turnUsage?: Record<string, CampaignUsageSummary>;
	turns?: CampaignTurnRecord[];
	projectBuildings?: ProjectBuildingRecord[];
	units?: BattlefieldUnitState[];
	visibility?: Record<string, SectorVisibility>;
	streamIds?: string[];
}

export interface TerminalLogChunk {
	streamId: string;
	offset: number;
	nextOffset: number;
	totalBytes: number;
	text: string;
}

// ---------------------------------------------------------------------------
// Milestone 1: Desktop Workspaces, Persistent High-Cache Threads & Permissions
// ---------------------------------------------------------------------------

export type SessionType = "normal" | "rts" | "distill";

export type ExecutionStrategy = "auto" | "only" | "ultra";

export type PermissionLevel = "none" | "read-only" | "write-only" | "read-write" | "full-access";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type WorkspaceSandboxMode = "worktree" | "direct";

export type ThreadStatus = "idle" | "running" | "waiting_approval" | "interrupted" | "error";

export const UNBOUND_WORKSPACE_ID = "__unbound__";

export interface WorkspaceMountRecord {
	workspaceId: string;
	name: string;
	rootPath: string;
	kind: "git" | "folder" | "unbound";
	gitRoot?: string;
	currentBranch?: string;
	headCommit?: string;
	isDirty?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface UsageBucket {
	costStatus?: "priced" | "partial" | "unknown";
	pricingUnknownTokens?: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	costUsd: number;
}

export interface ThreadUsageSummary {
	costStatus?: "priced" | "partial" | "unknown";
	pricingUnknownTokens?: number;
	usageBreakdown?: Record<"main" | "subagents" | "redCritic" | "visionBridge", UsageBucket> & {
		compaction?: UsageBucket;
	};
	turns: number;
	userTurns?: number;
	assistantSteps?: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	cacheHitPct: number;
	cacheMissedTokens: number;
	cacheMissedCostUsd: number;
	totalCostUsd: number;
	totalDurationMs?: number;
	totalGenerationMs?: number;
	timedOutputTokens?: number;
	avgTokensPerSec?: number;
}

export interface ThreadToolCallRecord {
	canonicalArgsHash?: string;
	retryOf?: string;
	repeatedCallOf?: string;
	selectedSkill?: string;
	contentHash?: string;
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	outputText?: string;
	isError?: boolean;
	durationMs?: number;
	status: "running" | "completed" | "error" | "denied";
	parentToolCallId?: string;
}

export type SupportedImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export interface ThreadAttachmentRecord {
	attachmentId: string;
	threadId: string;
	messageId?: string;
	mimeType: SupportedImageMimeType;
	width: number;
	height: number;
	byteLength: number;
	sha256: string;
	originalName?: string;
	createdAt: string;
}

export interface ThreadModelCapabilities {
	visionBridgeAvailable?: boolean;
	visionBridgeModel?: string;
	supportsImages: boolean;
	input: Array<"text" | "image">;
}

export interface ThreadMessageRecord {
	messageId: string;
	threadId: string;
	clientTurnId?: string;
	turnId?: string;
	replyToFindingId?: string;
	role: "user" | "assistant" | "system";
	content: string;
	thinking?: string;
	attachments?: ThreadAttachmentRecord[];
	toolCalls?: ThreadToolCallRecord[];
	delivery?: TurnDeliverySummary;
	usage?: {
		systemHash?: string;
		toolsSchemaHash?: string;
		skillCatalogHash?: string;
		stepStartedAtMs?: number;
		firstTokenAtMs?: number | null;
		lastTokenAtMs?: number | null;
		completedAtMs?: number;
		turnReceivedAtMs?: number;
		usageSource?: string;
		inputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		outputTokens: number;
		cacheHitPct: number;
		costUsd: number;
		model: string;
		provider: string;
		durationMs?: number;
		generationMs?: number;
		ttftMs?: number;
		tokensPerSec?: number;
	};
	createdAt: string;
}

export type ApprovalShellKind = "powershell" | "bash";

export type ThreadApprovalActionContext =
	| {
			kind: "shell_command";
			workspaceRoot?: string;
			workspaceId: string;
			workingDir: string;
			permissionLevel: PermissionLevel;
			sandboxMode: WorkspaceSandboxMode;
			shellKind: ApprovalShellKind;
			command: string;
			ownerId?: string;
			ownerGeneration?: number;
	  }
	| {
			kind: "session_delete";
			targetThreadId: string;
			workspaceId: string;
			workingDir: string;
			permissionLevel: PermissionLevel;
			sandboxMode: WorkspaceSandboxMode;
			ownerId?: string;
			ownerGeneration?: number;
	  }
	| {
			kind: "patch_delete";
			workspaceId: string;
			workingDir: string;
			permissionLevel: PermissionLevel;
			sandboxMode: WorkspaceSandboxMode;
			deletePaths: string[];
			ownerId?: string;
			ownerGeneration?: number;
	  };

export interface ThreadApprovalCard {
	decisionId: string;
	threadId: string;
	kind: "shell_command" | "apply_confirm" | "patch_delete" | "session_delete";
	title: string;
	summary: string;
	command?: string;
	actionContext?: ThreadApprovalActionContext;
	options: Array<{ id: string; label: string; effect: string }>;
	status: "pending" | "resolved" | "cancelled" | "expired";
	chosenOptionId?: string;
	createdAt: string;
	resolvedAt?: string;
}

export type ApprovalRuleScope = "session" | "workspace";

export interface ApprovalRuleRecord {
	ruleId: string;
	workspaceId: string;
	threadId?: string;
	scope: ApprovalRuleScope;
	shellKind?: ApprovalShellKind;
	signatureVersion?: number;
	executable: string;
	commandPattern: string;
	workingDir: string;
	permissionLevel: PermissionLevel;
	sandboxMode: WorkspaceSandboxMode;
	createdAt: string;
	lastUsedAt?: string;
	useCount: number;
}

export interface BootReconciliationReport {
	recoveredThreads: string[];
	recoveredCampaigns: string[];
	expiredThreadApprovals: number;
	expiredCampaignDecisions: number;
	revokedLeases: number;
	releasedBudgetReservations: number;
	syncedGitRevisionCampaigns: Array<{ campaignId: string; previousRevision: number; syncedRevision: number }>;
	skippedLivePidCampaigns: string[];
	skippedLivePidThreads: string[];
	skippedIndeterminateCampaigns?: string[];
	skippedIndeterminateThreads?: string[];
}

export interface ThreadDiffFile {
	beforeHash?: string;
	afterHash?: string;
	path: string;
	status: "added" | "modified" | "deleted";
	additions: number;
	deletions: number;
	patch: string;
	originalContent?: string;
	modifiedContent?: string;
}

export interface RedCriticOverrides {
	redProviderId?: string | null;
	redModelId?: string | null;
	redThinkingLevel?: ThinkingLevel | null;
}

export interface ThreadRedBlueStartInput extends RedCriticOverrides {
	enableForbiddenIp?: boolean;
	trigger?: "auto" | "manual" | "recheck";
	turnId?: string;
	changedPaths?: readonly string[];
	goal?: string;
	customAuditPrompt?: string;
	enableLlmRedCritic?: boolean;
	auditFocusAreas?: RedAuditCategory[];
	includeOptimizations?: boolean;
}

export interface RuntimeModelSettings {
	redBlueAutoConverge?: boolean;
	redBlueFocusAreas?: RedAuditCategory[];
	defaultRedProviderId: string | null;
	defaultRedModelId: string | null;
	defaultRedThinkingLevel: ThinkingLevel | null;
	visionBridgeEnabled: boolean;
	visionProviderId: string | null;
	visionModelId: string | null;
	includeUserLocalEcosystem: boolean;
}

export interface ThreadRecord extends RedCriticOverrides {
	archivedAt?: string;
	baselineId?: string;
	criticProviderId?: string;
	criticModelId?: string;
	threadId: string;
	workspaceId: string;
	title: string;
	sessionType: SessionType;
	strategy: ExecutionStrategy;
	permissionLevel: PermissionLevel;
	sandboxMode: WorkspaceSandboxMode;
	mainProviderId: string;
	mainModelId: string;
	subProviderId: string;
	subModelId: string;
	thinkingLevel?: ThinkingLevel;
	subThinkingLevel?: ThinkingLevel;
	workingDir: string;
	worktreeBranch?: string;
	baseCommit?: string;
	baselineManifestJson?: string;
	sessionFile: string;
	status: ThreadStatus;
	version: number;
	lastError?: string;
	ownerId?: string;
	ownerPid?: number;
	ownerGeneration?: number;
	runPhase?: string;
	recoveryNote?: string;
	activeLeafId?: string | null;
	activeLeafPinned?: boolean;
	lineageEpoch?: number;
	redBlueEnabled?: boolean;
	revision?: number;
	lastReviewedRevision?: number;
	redBlueRound?: number;
	redBlueStatus?: ThreadRedBlueStatus;
	usage: ThreadUsageSummary;
	createdAt: string;
	updatedAt: string;
}

export interface ThreadTurnInput {
	autoConverge?: boolean;
	reviewChainId?: string;
	text: string;
	clientTurnId?: string;
	expectedVersion?: number;
	mode?: "send" | "queue" | "steer";
	thinkingLevel?: ThinkingLevel;
	attachmentIds?: string[];
	replyToFindingId?: string;
	redBlueEnabled?: boolean;
}

export interface ThreadToolDeltaPayload {
	threadId: string;
	turnId: string;
	messageId: string;
	toolCallId: string;
	seq: number;
	text: string;
	mode: "replace";
	truncated: boolean;
}

export type ThreadEventKind =
	| "thread.turn.narration"
	| "thread.state"
	| "thread.message.delta"
	| "thread.message.end"
	| "thread.tool.start"
	| "thread.tool.delta"
	| "thread.tool.end"
	| "thread.subagent.state"
	| "thread.usage"
	| "thread.context.changed"
	| "thread.diff.changed"
	| "thread.approval.requested"
	| "thread.approval.resolved"
	| "thread.preview.changed"
	| "thread.checkpoint.updated"
	| "thread.rewound"
	| "thread.parallel.plan"
	| "thread.parallel.sector"
	| "thread.question.requested"
	| "thread.question.resolved"
	| "thread.plan.updated"
	| "thread.redblue.state"
	| "thread.redblue.check"
	| "thread.redblue.finding"
	| "thread.redblue.message"
	| "thread.meta.updated"
	| "thread.deleted"
	| "thread.redblue.delta";

export interface ParallelSectorPlanItem {
	sectorId: string;
	name: string;
	objective: string;
	readRoots: string[];
	writeRoots: string[];
	dependsOn: string[];
	status: "pending" | "ready" | "active" | "completed" | "failed" | "blocked";
	error?: string;
	changedFiles?: string[];
}

export interface ThreadParallelPlanPayload {
	batchId: string;
	campaignId: string;
	turnId?: string;
	goal: string;
	sectors: ParallelSectorPlanItem[];
}

export interface ThreadParallelSectorPayload {
	batchId: string;
	campaignId: string;
	turnId?: string;
	sector: ParallelSectorPlanItem;
}

export type ConversationOriginKind = "thread" | "campaign";

export interface ConversationRecord {
	conversationId: string;
	originKind: ConversationOriginKind;
	workspaceId: string;
	title: string;
	status: string;
	sandboxMode?: WorkspaceSandboxMode;
	mainProviderId: string;
	mainModelId: string;
	updatedAt: string;
	createdAt: string;
}

export interface ConversationEventOrigin {
	kind: ConversationOriginKind;
	id: string;
	seq: number;
}

export interface ConversationEventEnvelope<T = unknown> {
	v: 1;
	conversationId: string;
	turnId?: string;
	seq: number;
	eventId: string;
	kind: string;
	origin: ConversationEventOrigin;
	at: string;
	data: T;
}

export interface ConversationEventBatch {
	v: 1;
	kind: "conversation.events.batch";
	conversationId: string;
	events: ConversationEventEnvelope[];
	lastSeq: number;
	replay?: boolean;
	highWaterSeq?: number;
}

export interface ConversationSnapshotRequiredFrame {
	v: 1;
	kind: "conversation.snapshot.required";
	conversationId: string;
	reason: ThreadSnapshotRequiredReason;
	requestedAfterSeq: number;
	minAvailableSeq: number;
	latestSeq: number;
	at: string;
}

/** Live review output has no replay sequence on either WebSocket. */
export interface RedBlueLiveFrame {
	v: 1;
	threadId: string;
	conversationId: string;
	at: string;
	kind: "thread.redblue.delta";
	data: { delta: RedBlueStreamDeltaPayload };
	seq?: never;
}

export type ConversationStreamFrame = ConversationEventEnvelope | ConversationSnapshotRequiredFrame | RedBlueLiveFrame;

export interface ThreadContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
	lastCompactionAt?: string;
	lastCompactionSummary?: string;
	compactionCount?: number;
}

export interface ThreadLastCompaction {
	at: string;
	summary: string;
	count: number;
}

export interface ThreadEventEnvelope<T = unknown> {
	v: 1;
	seq: number;
	threadId: string;
	at: string;
	kind: ThreadEventKind;
	data: T;
}

export type ThreadSnapshotRequiredReason =
	| "retention_gap"
	| "future_cursor"
	| "buffer_overflow"
	| "sequence_gap"
	| "invalid_cursor";

export interface ThreadEventBatch {
	v: 1;
	kind: "thread.event.batch";
	threadId: string;
	events: ThreadEventEnvelope[];
	replay: boolean;
	highWaterSeq: number;
}

export interface ThreadSnapshotRequiredFrame {
	v: 1;
	kind: "thread.snapshot.required";
	threadId: string;
	reason: ThreadSnapshotRequiredReason;
	requestedAfterSeq: number;
	minAvailableSeq: number;
	latestSeq: number;
	at: string;
}

export type ThreadStreamFrame = ThreadEventEnvelope | ThreadSnapshotRequiredFrame | RedBlueLiveFrame;

export interface TurnFileSnapshotMeta {
	exists: boolean;
	sha256?: string;
	size?: number;
	mode?: number;
	dev?: string;
	ino?: string;
}

export interface ControlledMutation {
	origin: "delete_file" | "move_file" | "write" | "edit" | "patch_files" | "sector_merge" | "shell_isolated";
	beforeHash?: string;
	afterHash?: string;
}

export interface TurnFileMutationRecord {
	operationBefore?: TurnFileSnapshotMeta;
	mutations?: ControlledMutation[];
	relPath: string;
	firstPreimage: TurnFileSnapshotMeta;
	postimage: TurnFileSnapshotMeta;
	mutationCount: number;
}

export type TurnCheckpointCoverage = "complete" | "incomplete";
export type TurnCheckpointState = "active" | "completed" | "rewound" | "superseded" | "pending_conflict";

export interface TurnCheckpoint {
	checkpointId: string;
	threadId: string;
	turnId: string;
	sequenceIndex: number;
	userMessageId: string;
	parentEntryId: string | null;
	firstUserEntryId: string | null;
	headEntryId: string | null;
	changedPaths: string[];
	coverage: TurnCheckpointCoverage;
	coverageReason?: string;
	state: TurnCheckpointState;
	ownerGeneration: number;
	createdAt: string;
	completedAt?: string;
}

export interface TurnCheckpointDetail extends TurnCheckpoint {
	files: TurnFileMutationRecord[];
}

export interface TurnRewindFilePreview {
	relPath: string;
	action: "restore_modified" | "delete_created" | "restore_deleted" | "unchanged";
	preimageExists: boolean;
	postimageExists: boolean;
}

export interface TurnRewindConflict {
	relPath: string;
	reason:
		| "file_modified_externally"
		| "file_deleted_externally"
		| "file_created_externally"
		| "inter_turn_external_edit"
		| "unsafe_path"
		| "recovery_conflict";
	detail?: string;
}

export interface TurnRewindPreview {
	threadId: string;
	targetTurnId: string;
	canRewind: boolean;
	reason?: "incomplete_coverage" | "external_conflict" | "pending_conflict" | "thread_busy" | "checkpoint_not_found";
	affectedTurnIds: string[];
	affectedFiles: TurnRewindFilePreview[];
	conflicts: TurnRewindConflict[];
	blockedTurnIds?: string[];
	blockedReasons?: string[];
}

export interface PendingRewindConflictRecord {
	opId: string;
	threadId: string;
	targetTurnId: string;
	conflictPaths: string[];
	errorMessage?: string;
	updatedAt: string;
}

export interface TurnRewindResult {
	opId: string;
	threadId: string;
	targetTurnId: string;
	rewoundTurnIds: string[];
	restoredPaths: string[];
	activeLeafId: string | null;
	lineageEpoch: number;
	snapshot: ThreadSnapshot;
}

export interface RewindRecoveryReport {
	rolledBack: string[];
	rolledForward: string[];
	cleanedJournals: string[];
	conflicts: PendingRewindConflictRecord[];
}

export interface ThreadSnapshot {
	baselineId?: string;
	sessionArtifacts?: TurnDeliveryFileRecord[];
	observedDiff?: ThreadDiffFile[];
	v: 1;
	thread: ThreadRecord;
	workspace: WorkspaceMountRecord;
	lastSeq: number;
	messages: ThreadMessageRecord[];
	diff: ThreadDiffFile[];
	approvals: ThreadApprovalCard[];
	pendingQuestions?: ThreadQuestionCard[];
	checkpoints?: TurnCheckpoint[];
	pendingRewindConflict?: PendingRewindConflictRecord | null;
	preview?: PreviewState;
	redBlue?: ThreadRedBlueState;
	activePlan?: ThreadPlanState | null;
	effectiveThinkingLevel?: ThinkingLevel;
	availableThinkingLevels?: ThinkingLevel[];
	modelCapabilities?: ThreadModelCapabilities;
	contextUsage?: ThreadContextUsage;
	lastCompaction?: ThreadLastCompaction;
}

export type ProjectBuildingKind = "page" | "module" | "service" | "style" | "asset" | "test" | "doc";

export interface ProjectBuildingRevisionEntry {
	sessionId: string;
	sessionKind: "rts" | "normal";
	revision?: number;
	summary?: string;
	at: string;
}

export interface ProjectBuildingRecord {
	projectId: string;
	buildingId: string;
	label: string;
	kind: ProjectBuildingKind;
	primaryPath: string;
	paths: string[];
	gridCol: number;
	gridRow: number;
	lastSessionId?: string;
	lastSessionKind?: "rts" | "normal";
	lastRevision: number;
	status: "stable" | "active" | "warning";
	revisionHistory: ProjectBuildingRevisionEntry[];
	updatedAt: string;
}

export interface NormalVsRtsComparison {
	sameWorkspace: boolean;
	workspaceId?: string;
	normal: {
		threadId: string;
		title: string;
		mainProviderId: string;
		mainModelId: string;
		strategy: ExecutionStrategy;
		permissionLevel: PermissionLevel;
		usage: ThreadUsageSummary;
		completed?: boolean;
		wallDurationMs?: number;
		cacheEligibleInputTokens?: number;
	};
	rts: {
		campaignId: string;
		goal: string;
		status: CampaignStatus;
		defaultProviderId: string;
		defaultModelId: string;
		sectorCount: number;
		findingsCount: number;
		usage: CampaignUsageSummary;
		fog: FogTotals;
		completedSectorCount?: number;
		verifiedDefectsCount?: number;
		repairedDefectsCount?: number;
		openBlockingDefectsCount?: number;
		wallDurationMs?: number;
		cacheEligibleInputTokens?: number;
	};
	deltas: {
		costDeltaUsd: number;
		tokenDelta: number;
		cacheHitDeltaPct: number;
		durationDeltaMs: number;
		fogSavedEstimatedTokens: number;
		fogSavingsPct: number;
		speedupRatio?: number | null;
	};
}

// --- Phase T1-C: Community Plugin / MCP / Skills / Rules Ecosystem Contracts ---

export type EcosystemClientFormat =
	| "claude-plugin"
	| "claude-user"
	| "codex"
	| "cursor"
	| "gemini-antigravity"
	| "rts-native"
	| "imported-bundle";

export type EcosystemResourceKind = "plugin" | "skill" | "rule" | "command" | "mcp_server" | "hook";

export type EcosystemResourceScope = "settings" | "project" | "bundle" | "user";

export type EcosystemRiskLevel = "low" | "medium" | "high";

export type EcosystemTrustStatus =
	| "auto_safe"
	| "trusted"
	| "requires_secondary_confirmation"
	| "digest_changed_reconfirm_required"
	| "unsupported"
	| "disabled_by_user"
	| "invalid";

export interface EcosystemDiagnostic {
	severity: "info" | "warning" | "error";
	code: string;
	message: string;
	sourcePath: string;
	line?: number;
	component?: string;
}

export interface EcosystemRuleEntry {
	id: string;
	qualifiedName: string;
	kind: "rule";
	format: EcosystemClientFormat;
	scope: EcosystemResourceScope;
	sourcePath: string;
	canonicalPath: string;
	contentDigest: string;
	byteLength: number;
	alwaysApply: boolean;
	globs: string[];
	description?: string;
	enabled: boolean;
	oversized: boolean;
	bundleId?: string;
	diagnostics: EcosystemDiagnostic[];
}

export interface EcosystemSkillEntry {
	id: string;
	qualifiedName: string;
	name: string;
	description: string;
	kind: "skill";
	format: EcosystemClientFormat;
	scope: EcosystemResourceScope;
	sourcePath: string;
	baseDir: string;
	canonicalPath: string;
	contentDigest: string;
	disableModelInvocation: boolean;
	enabled: boolean;
	bundleId?: string;
	diagnostics: EcosystemDiagnostic[];
}

export interface EcosystemCommandEntry {
	id: string;
	qualifiedName: string;
	shortAlias?: string;
	name: string;
	description?: string;
	kind: "command";
	format: EcosystemClientFormat;
	scope: EcosystemResourceScope;
	sourcePath: string;
	canonicalPath: string;
	contentDigest: string;
	template: string;
	executableRisk: boolean;
	enabled: boolean;
	trustStatus: EcosystemTrustStatus;
	bundleId?: string;
	diagnostics: EcosystemDiagnostic[];
}

export interface EcosystemMcpServerEntry {
	id: string;
	qualifiedName: string;
	name: string;
	kind: "mcp_server";
	format: EcosystemClientFormat;
	scope: EcosystemResourceScope;
	sourcePath: string;
	transport: "stdio" | "http";
	command?: string;
	args?: string[];
	cwd?: string;
	url?: string;
	envKeys: string[];
	envTemplate?: Record<string, string>;
	headerKeys: string[];
	headerTemplate?: Record<string, string>;
	exposure: "deferred" | "direct" | "hidden";
	riskLevel: EcosystemRiskLevel;
	riskReasons: string[];
	launchSpecDigest: string;
	bundleId?: string;
	bundleRevision?: string;
	enabled: boolean;
	trustStatus: EcosystemTrustStatus;
	shadowedBy?: string;
	diagnostics: EcosystemDiagnostic[];
}

export interface EcosystemHookEntry {
	id: string;
	qualifiedName: string;
	kind: "hook";
	event: string;
	actionType: "static_text" | "local_notification" | "executable" | "http" | "unknown";
	format: EcosystemClientFormat;
	scope: EcosystemResourceScope;
	sourcePath: string;
	contentDigest: string;
	staticText?: string;
	riskLevel: EcosystemRiskLevel;
	enabled: boolean;
	trustStatus: EcosystemTrustStatus;
	bundleId?: string;
	diagnostics: EcosystemDiagnostic[];
}

export interface EcosystemPluginBundleRecord {
	bundleId: string;
	name: string;
	version?: string;
	description?: string;
	format: EcosystemClientFormat;
	sourceType: "local_dir" | "local_git" | "zip_import";
	sourceLocation: string;
	stagedPath: string;
	revision: string;
	importedAt: string;
	enabled: boolean;
	componentCounts: {
		skills: number;
		rules: number;
		commands: number;
		mcpServers: number;
		hooks: number;
	};
	diagnostics: EcosystemDiagnostic[];
}

export interface EcosystemTrustGrantRecord {
	grantId: string;
	workspaceKey: string;
	resourceKind: "mcp_server" | "hook" | "command";
	resourceId: string;
	launchSpecDigest: string;
	bundleRevision?: string;
	allowedEnvKeys: string[];
	confirmedSummary: string;
	grantedAt: string;
	revokedAt?: string;
}

export interface EcosystemResourceOverride {
	workspaceKey: string;
	resourceId: string;
	enabled?: boolean;
	exposure?: "deferred" | "direct" | "hidden";
	updatedAt: string;
}

export interface EcosystemSettingsRoots {
	includeBuiltinEcosystem?: boolean;
	includeUserCodexSkills?: boolean;
	includeUserClaudeConfig?: boolean;
	selectedGeminiDirs?: string[];
	explicitMcpServers?: Record<string, unknown>;
}

export interface EcosystemManifest {
	revision: string;
	workspaceId: string;
	workspaceRoot: string;
	resolvedAt: string;
	bundles: EcosystemPluginBundleRecord[];
	skills: EcosystemSkillEntry[];
	rules: EcosystemRuleEntry[];
	commands: EcosystemCommandEntry[];
	mcpServers: EcosystemMcpServerEntry[];
	hooks: EcosystemHookEntry[];
	diagnostics: EcosystemDiagnostic[];
}

export interface ConversationSnapshot {
	conversation: ConversationRecord;
	workspace?: WorkspaceMountRecord;
	thread?: ThreadRecord;
	messages: ThreadMessageRecord[];
	diff: ThreadDiffFile[];
	approvals: ThreadApprovalCard[];
	pendingQuestions?: ThreadQuestionCard[];
	checkpoints: TurnCheckpoint[];
	pendingRewindConflict?: PendingRewindConflictRecord | null;
	preview?: PreviewState;
	redBlue?: ThreadRedBlueState;
	activePlan?: ThreadPlanState | null;
	campaignSnapshot?: CampaignSnapshot;
	lastSeq: number;
}
