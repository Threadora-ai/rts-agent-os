export type ApprovalMode = "auto" | "plan" | "strict";
export type ThemePreset = "codex-dark" | "claude-light" | "tactical-slate";
export type FxMode = "full" | "calm";
export type NavTab = "command" | "barracks" | "settings";
export type InspectorTab = "live" | "files" | "diff" | "findings" | "preview";

export type CampaignStatus =
	| "draft"
	| "scouting"
	| "awaiting_blueprint"
	| "running"
	| "verifying"
	| "completed"
	| "failed"
	| "cancelled";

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
export type WorkerRole =
	| "scout"
	| "architect"
	| "builder"
	| "repair"
	| "tester"
	| "security"
	| "compliance"
	| "custom";
export type WorkerAdapterType = "pi-model" | "mcp-specialist" | "external-cli";

export interface CampaignRecord {
	v: 1;
	id: string;
	goal: string;
	presetId: string;
	maxTokens: number;
	maxCostUsd: number;
	maxConcurrency: number;
	defaultProviderId: string;
	defaultModelId: string;
	requireBlueprintApproval?: boolean;
	maxRepairRounds?: number;
	enableLlmRedCritic?: boolean;
	status: CampaignStatus;
	revision: number;
	workspaceDir: string;
	errorMessage?: string;
	createdAt: string;
	updatedAt: string;
}

export interface SectorBlueprint {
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
	status: SectorStatus;
	hp: number;
	maxHp: number;
	lastError?: string;
	updatedAt: string;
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

export interface VerificationFinding {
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
}

export interface PreviewState {
	campaignId: string;
	running: boolean;
	url?: string;
	port?: number;
	entryPath?: string;
	startedAt?: string;
}

export interface CampaignSnapshot {
	v: 1;
	campaign: CampaignRecord;
	lastSeq: number;
	sectors: SectorBlueprint[];
	leases: MineLease[];
	budget: BudgetState;
	fog: FogTotals;
	decisions: DecisionCard[];
	findings: VerificationFinding[];
	preview?: PreviewState;
}

export interface SquadMemberProfile {
	id: string;
	name: string;
	adapterType: WorkerAdapterType;
	faction: WorkerFaction;
	role: WorkerRole;
	providerId: string;
	modelId: string;
	baseUrl?: string;
	apiKeyEnvVar?: string;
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

export interface ProviderPreset {
	id: string;
	name: string;
	baseUrl: string;
	api: "openai-completions";
	defaultApiKeyEnvVar: string;
	models: Array<{
		id: string;
		name: string;
		reasoning: boolean;
		contextWindow: number;
		maxTokens: number;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	}>;
}

export interface RegistryResponse {
	members: SquadMemberProfile[];
	providerPresets: ProviderPreset[];
	providerAuthStatus: Array<{
		providerId: string;
		name: string;
		configured: boolean;
		source: "runtime" | "env" | "none";
	}>;
}

export interface BattlefieldEventEnvelope<T = unknown> {
	v: 1;
	seq: number;
	campaignId: string;
	revision: number;
	at: string;
	kind:
		| "campaign.state"
		| "sector.state"
		| "fog.measured"
		| "budget.changed"
		| "lease.changed"
		| "worker.output"
		| "worker.tool"
		| "finding.changed"
		| "decision.changed"
		| "revision.published"
		| "terminal.available"
		| "preview.changed";
	data: T;
}

export interface LiveFeedEntry {
	id: string;
	at: string;
	kind: string;
	sectorId?: string;
	text: string;
	tone?: "info" | "blue" | "red" | "heal" | "warn";
}

export interface AppSettings {
	defaultProviderId: string;
	defaultModelId: string;
	approvalMode: ApprovalMode;
	maxTokens: number;
	maxCostUsd: number;
	maxConcurrency: number;
	enableLlmRedCritic: boolean;
	maxRepairRounds: number;
	theme: ThemePreset;
	fxMode: FxMode;
	showFogHud: boolean;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
	defaultProviderId: "deepseek",
	defaultModelId: "deepseek-chat",
	approvalMode: "auto",
	maxTokens: 250_000,
	maxCostUsd: 0.5,
	maxConcurrency: 3,
	enableLlmRedCritic: true,
	maxRepairRounds: 2,
	theme: "codex-dark",
	fxMode: "full",
	showFogHud: true,
};
