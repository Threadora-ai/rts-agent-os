import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type ApprovalRuleRecord,
	type ApprovalShellKind,
	type BattlefieldEventEnvelope,
	type BattlefieldEventKind,
	type BootReconciliationReport,
	type BudgetReservation,
	type BudgetState,
	type CampaignMountRevisionFile,
	type CampaignMountRevisionRecord,
	type CampaignPhaseName,
	type CampaignRecord,
	type CampaignSnapshot,
	type CampaignSourceMeta,
	type CampaignSpec,
	type CampaignStatus,
	type CampaignTurnRecord,
	type CampaignTurnStatus,
	type CampaignUsageSampleInput,
	type CampaignUsageSummary,
	type ConversationEventEnvelope,
	type ConversationOriginKind,
	type DecisionCard,
	type DiffEvidenceRef,
	type EcosystemManifest,
	type EcosystemPluginBundleRecord,
	type EcosystemResourceOverride,
	type EcosystemTrustGrantRecord,
	type FogMeasurement,
	type FogTotals,
	isRedAuditCategory,
	type MineLease,
	type ModuleTelemetry,
	type PendingCampaignMountConflictRecord,
	type PendingRewindConflictRecord,
	type PermissionLevel,
	type ProjectBuildingKind,
	type ProjectBuildingRecord,
	type ProjectBuildingRevisionEntry,
	type RedBlueArenaMessage,
	type RedBlueCheckRun,
	type RedBlueCheckStatus,
	type RedBlueClearanceStatus,
	type RedBlueEvidenceRef,
	type RedBlueWaveSource,
	type SectorBlueprint,
	type SectorStatus,
	type SectorVisibility,
	type SquadMemberProfile,
	type SupportedImageMimeType,
	type TerminalLogChunk,
	type ThinkingLevel,
	type ThreadApprovalActionContext,
	type ThreadApprovalCard,
	type ThreadAttachmentRecord,
	type ThreadEventEnvelope,
	type ThreadEventKind,
	type ThreadMessageRecord,
	type ThreadPlanState,
	type ThreadQuestionAnswerInput,
	type ThreadQuestionCard,
	type ThreadRecord,
	type ThreadRedBlueStatus,
	type ThreadStatus,
	type ThreadUsageSummary,
	type TurnCheckpoint,
	type TurnCheckpointCoverage,
	type TurnCheckpointDetail,
	type TurnCheckpointState,
	type TurnDeliveryFileRecord,
	type TurnDeliverySummary,
	type TurnFileMutationRecord,
	UNBOUND_WORKSPACE_ID,
	type VerificationFinding,
	type WorkspaceMountRecord,
	type WorkspaceSandboxMode,
} from "../contracts/types.ts";
import {
	CURRENT_APPROVAL_RULE_VERSION,
	canonicalizeApprovalWorkingDir,
	doesActionContextMatchThread,
	doesApprovalRuleMatch,
	parseActionContextJson,
	parseCommandForApproval,
} from "../harness/approval-rules.ts";
import { computeCacheHitPct, computeTokensPerSec } from "../harness/cache-prompt-builder.ts";
import { canonicalComparePath } from "../workspace/path-guard.ts";
import type { ThreadApplyPreimage } from "../workspace/workspace-mounts.ts";
import {
	type OwnerLockProbeResult,
	probeOwnerLockForTakeover,
	RuntimeOwnerLock,
	StaleOwnerError,
} from "./owner-lock.ts";

const OWNER_LOCK_NAMESPACE_META_KEY = "owner_lock_namespace";

export interface StoredThreadAttachmentRecord extends ThreadAttachmentRecord {
	storageRelPath: string;
}

export type TurnRewindOpState =
	| "prepared"
	| "files_applied"
	| "tree_navigated"
	| "committed"
	| "rolled_back"
	| "pending_conflict"
	| "resolved";

export interface TurnRewindOpRecord {
	opId: string;
	threadId: string;
	workspaceId: string;
	workingDir: string;
	targetTurnId: string;
	affectedTurnIds: string[];
	priorLeafId: string | null;
	targetParentEntryId: string | null;
	targetUserEntryId: string | null;
	ownerId: string;
	ownerGeneration: number;
	state: TurnRewindOpState;
	planJson: string;
	conflictPaths?: string[];
	errorMessage?: string;
	createdAt: string;
	updatedAt: string;
}

export type CampaignMountOpState =
	| "prepared"
	| "files_applied"
	| "committed"
	| "rolled_back"
	| "pending_conflict"
	| "resolved";

export interface CampaignMountOpRecord {
	opId: string;
	kind: "apply" | "rollback";
	campaignId: string;
	workspaceId: string;
	mountRoot: string;
	requestDigest: string;
	state: CampaignMountOpState;
	planJson: string;
	receiptJson?: string;
	conflictPaths?: string[];
	errorMessage?: string;
	createdAt: string;
	updatedAt: string;
}

function canonicalLockPath(p: string): string {
	const abs = resolve(p);
	const suffix: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			const real = realpathSync.native(cur);
			return canonicalComparePath(suffix.length > 0 ? join(real, ...suffix) : real)
				.replaceAll("\\", "/")
				.replace(/\/+$/, "");
		} catch {
			const parent = dirname(cur);
			if (parent === cur) {
				return canonicalComparePath(abs).replaceAll("\\", "/").replace(/\/+$/, "");
			}
			suffix.unshift(basename(cur));
			cur = parent;
		}
	}
}

export class ApprovalConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ApprovalConflictError";
	}
}

export interface ReconcileRuntimeOptions {
	currentOwnerId?: string;
	locksDir?: string;
	forceRecoverOwnerIds?: readonly string[];
	isPidAlive?: (pid: number) => boolean;
	workspaceGitTagReader?: (workspaceDir: string) => number | null;
}

export interface SqliteStoreOptions {
	skipInitialReconcile?: boolean;
	ownerLease?: RuntimeOwnerLock;
	locksDir?: string;
}

function defaultIsPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export function classifyBuildingKind(relPath: string): ProjectBuildingKind {
	const norm = relPath.replace(/\\/g, "/").toLowerCase();
	if (/(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[^/]+$/i.test(norm)) return "test";
	if (/\.(?:html?|htm|tsx|jsx)$/i.test(norm)) return "page";
	if (/\.(?:css|scss|less|sass)$/i.test(norm)) return "style";
	if (/\.(?:svg|png|jpe?g|webp|gif|ico|woff2?)$/i.test(norm)) return "asset";
	if (/\.(?:md|txt|rst)$/i.test(norm)) return "doc";
	if (/(?:server|api|http|route|controller|service)/i.test(norm)) return "service";
	return "module";
}

export function deriveBuildingId(relPath: string): string {
	const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
	const clean =
		norm
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "_")
			.replace(/^_+|_+$/g, "")
			.slice(0, 28) || "item";
	const hash = createHash("sha1").update(norm.toLowerCase()).digest("hex").slice(0, 8);
	return `bld_${clean}_${hash}`;
}

function defaultBuildingLabel(relPath: string): string {
	const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
	const parts = norm.split("/").filter(Boolean);
	return parts[parts.length - 1] || norm;
}

export interface CampaignM2MetaRecord {
	source?: CampaignSourceMeta;
	baselineManifest?: Record<string, { hash: string; size: number }>;
	skippedPaths?: string[];
	startedAt?: string;
	completedAt?: string;
	parentThreadId?: string;
	hiddenFromList?: boolean;
}

interface CampaignRow {
	id: string;
	goal: string;
	preset_id: string;
	max_tokens: number;
	max_cost_usd: number;
	max_concurrency: number;
	default_provider_id: string;
	default_model_id: string;
	require_blueprint_approval: number;
	status: CampaignStatus;
	revision: number;
	workspace_dir: string;
	error_message: string | null;
	owner_id: string | null;
	owner_pid: number | null;
	owner_generation: number;
	run_phase: string | null;
	recovery_note: string | null;
	created_at: string;
	updated_at: string;
}

interface SectorRow {
	campaign_id: string;
	sector_id: string;
	name: string;
	role: string;
	objective: string;
	depends_on_json: string;
	read_roots_json: string;
	write_roots_json: string;
	contracts_json: string;
	acceptance_checks_json: string;
	assigned_member_id: string | null;
	status: SectorBlueprint["status"];
	hp: number;
	max_hp: number;
	last_error: string | null;
	updated_at: string;
}

interface EventRow {
	seq: number;
	campaign_seq: number | null;
	campaign_id: string;
	revision: number;
	at: string;
	kind: BattlefieldEventKind;
	data_json: string;
}

interface LeaseRow {
	lease_id: string;
	campaign_id: string;
	run_id: string;
	sector_id: string;
	canonical_roots_json: string;
	fence_token: number;
	issued_at_ms: number;
	expires_at_ms: number;
	revoked: number;
}

interface ReservationRow {
	reservation_id: string;
	campaign_id: string;
	worker_id: string;
	sector_id: string;
	estimated_tokens: number;
	estimated_cost_usd: number;
	actual_tokens: number | null;
	actual_cost_usd: number | null;
	status: BudgetReservation["status"];
	created_at: string;
	settled_at: string | null;
}

interface FogSummaryRow {
	turns_measured: number;
	total_scoped_bytes: number;
	total_baseline_bytes: number;
	total_scoped_tokens: number;
	total_baseline_tokens: number;
}

const trashTables = [
	["threads", "thread_id"],
	["thread_messages", "thread_id"],
	["thread_attachments", "thread_id"],
	["thread_questions", "thread_id"],
	["thread_approvals", "thread_id"],
	["thread_events", "thread_id"],
	["thread_event_cursors", "thread_id"],
	["turn_checkpoints", "thread_id"],
	["turn_rewind_ops", "thread_id"],
	["thread_mutation_receipts", "thread_id"],
	["thread_apply_ops", "thread_id"],
	["thread_findings", "thread_id"],
	["red_blue_check_runs", "conversation_id"],
	["red_blue_messages", "conversation_id"],
	["thread_verification_receipts", "thread_id"],
	["thread_review_budget", "thread_id"],
] as const;
export class SqliteStore {
	private readonly db: DatabaseSync;
	private readonly ownerLease?: RuntimeOwnerLock;
	private readonly expectedLocksDir?: string;
	private defaultCampaignRetentionCap?: number;
	private txDepth = 0;

	setDefaultCampaignRetentionCap(cap?: number): void {
		this.defaultCampaignRetentionCap = cap !== undefined && cap > 0 ? Math.floor(cap) : undefined;
	}

	constructor(dbPath: string, options?: SqliteStoreOptions) {
		if (dbPath !== ":memory:") {
			mkdirSync(dirname(dbPath), { recursive: true });
		}
		if (options?.ownerLease !== undefined && !(options.ownerLease instanceof RuntimeOwnerLock)) {
			throw new TypeError("SqliteStore ownerLease must be a RuntimeOwnerLock instance");
		}
		this.ownerLease = options?.ownerLease;
		this.db = new DatabaseSync(dbPath);
		try {
			if (dbPath !== ":memory:") {
				this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
			}
			this.db.exec("PRAGMA foreign_keys = ON;");
			this.initSchema(options?.skipInitialReconcile ?? false);
			if (options?.ownerLease !== undefined || options?.locksDir !== undefined) {
				const leaseDir = options?.ownerLease ? canonicalLockPath(dirname(options.ownerLease.lockPath)) : undefined;
				const requestedDir = options?.locksDir ? canonicalLockPath(options.locksDir) : leaseDir;
				if (
					options?.ownerLease &&
					canonicalLockPath(options.ownerLease.lockPath) !==
						canonicalLockPath(join(dirname(options.ownerLease.lockPath), `${options.ownerLease.ownerId}.sqlite`))
				) {
					throw new ApprovalConflictError(
						`Owner lease lock path ${options.ownerLease.lockPath} does not match expected lease file format`,
					);
				}
				this.expectedLocksDir = this.runInTransaction(() => {
					const existingRow = this.db
						.prepare("SELECT value FROM meta WHERE key = ?")
						.get(OWNER_LOCK_NAMESPACE_META_KEY) as { value?: unknown } | undefined;
					let storedNamespace =
						typeof existingRow?.value === "string" && existingRow.value.length > 0
							? existingRow.value
							: undefined;
					if (!storedNamespace && requestedDir) {
						this.db
							.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)")
							.run(OWNER_LOCK_NAMESPACE_META_KEY, requestedDir);
						const insertedRow = this.db
							.prepare("SELECT value FROM meta WHERE key = ?")
							.get(OWNER_LOCK_NAMESPACE_META_KEY) as { value?: unknown } | undefined;
						storedNamespace =
							typeof insertedRow?.value === "string" && insertedRow.value.length > 0
								? insertedRow.value
								: undefined;
					}
					if (storedNamespace) {
						if (requestedDir && requestedDir !== storedNamespace) {
							throw new ApprovalConflictError(
								`Store lock namespace ${requestedDir} does not match database namespace ${storedNamespace}`,
							);
						}
						if (leaseDir && leaseDir !== storedNamespace) {
							throw new ApprovalConflictError(
								`Owner lease lock directory ${leaseDir} does not match authoritative database namespace ${storedNamespace}`,
							);
						}
					}
					return storedNamespace ?? requestedDir;
				});
			}
		} catch (error) {
			try {
				this.db.close();
			} catch {
				// Ignore SQLite close error when aborting failed construction.
			}
			throw error;
		}
	}

	private initSchema(skipInitialReconcile: boolean): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS campaigns (
				id TEXT PRIMARY KEY,
				goal TEXT NOT NULL,
				preset_id TEXT NOT NULL,
				max_tokens INTEGER NOT NULL,
				max_cost_usd REAL NOT NULL,
				max_concurrency INTEGER NOT NULL,
				default_provider_id TEXT NOT NULL,
				default_model_id TEXT NOT NULL,
				require_blueprint_approval INTEGER NOT NULL DEFAULT 0,
				status TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 0,
				workspace_dir TEXT NOT NULL,
				error_message TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS sectors (
				campaign_id TEXT NOT NULL,
				sector_id TEXT NOT NULL,
				name TEXT NOT NULL,
				role TEXT NOT NULL,
				objective TEXT NOT NULL,
				depends_on_json TEXT NOT NULL,
				read_roots_json TEXT NOT NULL,
				write_roots_json TEXT NOT NULL,
				contracts_json TEXT NOT NULL,
				acceptance_checks_json TEXT NOT NULL,
				assigned_member_id TEXT,
				status TEXT NOT NULL,
				hp INTEGER NOT NULL,
				max_hp INTEGER NOT NULL,
				last_error TEXT,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (campaign_id, sector_id),
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS events (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				campaign_id TEXT NOT NULL,
				campaign_seq INTEGER,
				revision INTEGER NOT NULL,
				at TEXT NOT NULL,
				kind TEXT NOT NULL,
				data_json TEXT NOT NULL,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_events_campaign_seq ON events (campaign_id, seq);
			CREATE TABLE IF NOT EXISTS campaign_event_cursors (
				campaign_id TEXT PRIMARY KEY,
				last_seq INTEGER NOT NULL DEFAULT 0,
				min_retained_seq INTEGER NOT NULL DEFAULT 1,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS campaign_sector_files (
				campaign_id TEXT NOT NULL,
				sector_id TEXT NOT NULL,
				rel_path TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (campaign_id, sector_id, rel_path),
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_campaign_sector_files_sector ON campaign_sector_files (campaign_id, sector_id);
			CREATE TABLE IF NOT EXISTS leases (
				lease_id TEXT PRIMARY KEY,
				campaign_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				sector_id TEXT NOT NULL,
				canonical_roots_json TEXT NOT NULL,
				fence_token INTEGER NOT NULL UNIQUE,
				issued_at_ms INTEGER NOT NULL,
				expires_at_ms INTEGER NOT NULL,
				revoked INTEGER NOT NULL DEFAULT 0,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_leases_campaign_active ON leases (campaign_id, revoked);
			CREATE TABLE IF NOT EXISTS budget_ledger (
				reservation_id TEXT PRIMARY KEY,
				campaign_id TEXT NOT NULL,
				worker_id TEXT NOT NULL,
				sector_id TEXT NOT NULL,
				estimated_tokens INTEGER NOT NULL,
				estimated_cost_usd REAL NOT NULL,
				actual_tokens INTEGER,
				actual_cost_usd REAL,
				status TEXT NOT NULL,
				created_at TEXT NOT NULL,
				settled_at TEXT,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_budget_campaign ON budget_ledger (campaign_id, status);
			CREATE TABLE IF NOT EXISTS fog_metrics (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				campaign_id TEXT NOT NULL,
				sector_id TEXT NOT NULL,
				attempt_id TEXT NOT NULL,
				turn_index INTEGER NOT NULL,
				scoped_bytes INTEGER NOT NULL,
				scoped_files INTEGER NOT NULL,
				scoped_estimated_tokens INTEGER NOT NULL,
				baseline_bytes INTEGER NOT NULL,
				baseline_files INTEGER NOT NULL,
				baseline_estimated_tokens INTEGER NOT NULL,
				baseline_exceeds_window INTEGER NOT NULL,
				model_context_window INTEGER NOT NULL,
				saved_bytes INTEGER NOT NULL,
				saved_estimated_tokens INTEGER NOT NULL,
				savings_pct REAL NOT NULL,
				tokenizer_provenance TEXT NOT NULL,
				payload_digest TEXT NOT NULL,
				created_at TEXT NOT NULL,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS terminal_logs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				campaign_id TEXT NOT NULL,
				stream_id TEXT NOT NULL,
				chunk_text TEXT NOT NULL,
				byte_length INTEGER NOT NULL,
				created_at TEXT NOT NULL,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_terminal_logs_stream ON terminal_logs (campaign_id, stream_id, id);
			CREATE TABLE IF NOT EXISTS decisions (
				decision_id TEXT PRIMARY KEY,
				campaign_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				title TEXT NOT NULL,
				summary TEXT NOT NULL,
				sector_id TEXT,
				expected_revision INTEGER NOT NULL,
				action_digest TEXT NOT NULL,
				options_json TEXT NOT NULL,
				status TEXT NOT NULL,
				chosen_option_id TEXT,
				created_at TEXT NOT NULL,
				resolved_at TEXT,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS findings (
				finding_id TEXT PRIMARY KEY,
				campaign_id TEXT NOT NULL,
				wave INTEGER NOT NULL,
				severity TEXT NOT NULL,
				fingerprint TEXT NOT NULL,
				revision INTEGER NOT NULL,
				sector_id TEXT NOT NULL,
				file_path TEXT NOT NULL,
				line_start INTEGER,
				line_end INTEGER,
				summary TEXT NOT NULL,
				evidence TEXT NOT NULL,
				verifier_cmd TEXT,
				status TEXT NOT NULL,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS decision_idempotency (
				campaign_id TEXT NOT NULL,
				decision_id TEXT NOT NULL,
				idempotency_key TEXT NOT NULL,
				chosen_option_id TEXT NOT NULL,
				resolved_at TEXT NOT NULL,
				PRIMARY KEY (decision_id, idempotency_key),
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS workspaces (
				workspace_id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				root_path TEXT NOT NULL UNIQUE,
				kind TEXT NOT NULL,
				git_root TEXT,
				current_branch TEXT,
				head_commit TEXT,
				is_dirty INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS threads (
				thread_id TEXT PRIMARY KEY,
				workspace_id TEXT NOT NULL,
				title TEXT NOT NULL,
				session_type TEXT NOT NULL,
				strategy TEXT NOT NULL,
				permission_level TEXT NOT NULL,
				sandbox_mode TEXT NOT NULL,
				main_provider_id TEXT NOT NULL,
				main_model_id TEXT NOT NULL,
				sub_provider_id TEXT NOT NULL,
				sub_model_id TEXT NOT NULL,
				working_dir TEXT NOT NULL,
				worktree_branch TEXT,
				base_commit TEXT,
				baseline_manifest_json TEXT,
				session_file TEXT NOT NULL,
				status TEXT NOT NULL,
				version INTEGER NOT NULL DEFAULT 1,
				last_error TEXT,
				usage_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_threads_workspace ON threads (workspace_id, updated_at);
			CREATE TABLE IF NOT EXISTS thread_messages (
				message_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				client_turn_id TEXT,
				role TEXT NOT NULL,
				content TEXT NOT NULL,
				thinking TEXT,
				tool_calls_json TEXT,
				usage_json TEXT,
				created_at TEXT NOT NULL,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_thread_messages_thread ON thread_messages (thread_id, created_at);
			CREATE TABLE IF NOT EXISTS thread_questions (
				question_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
				turn_id TEXT,
				payload_json TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at TEXT NOT NULL,
				answered_at TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_thread_questions_thread ON thread_questions(thread_id, status, created_at);
			CREATE TABLE IF NOT EXISTS thread_approvals (
				decision_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				title TEXT NOT NULL,
				summary TEXT NOT NULL,
				command TEXT,
				options_json TEXT NOT NULL,
				status TEXT NOT NULL,
				chosen_option_id TEXT,
				created_at TEXT NOT NULL,
				resolved_at TEXT,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS thread_events (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				thread_id TEXT NOT NULL,
				thread_seq INTEGER,
				at TEXT NOT NULL,
				kind TEXT NOT NULL,
				data_json TEXT NOT NULL,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_thread_events_thread_seq ON thread_events (thread_id, seq);
			CREATE TABLE IF NOT EXISTS thread_event_cursors (
				thread_id TEXT PRIMARY KEY,
				last_seq INTEGER NOT NULL DEFAULT 0,
				min_retained_seq INTEGER NOT NULL DEFAULT 1,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS thread_mutation_receipts (
				seq INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id TEXT NOT NULL UNIQUE,
				workspace_id TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
				turn_id TEXT NOT NULL, baseline_id TEXT NOT NULL, path TEXT NOT NULL, old_path TEXT, attempt_id TEXT,
				before_hash TEXT, after_hash TEXT, op TEXT NOT NULL, origin TEXT NOT NULL,
				state TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_thread_receipts ON thread_mutation_receipts(thread_id,baseline_id,state,turn_id);
			CREATE TABLE IF NOT EXISTS thread_apply_journals (
				thread_id TEXT NOT NULL, operation_id TEXT NOT NULL, workspace_id TEXT NOT NULL, mount_root TEXT NOT NULL,
				preimages TEXT NOT NULL, PRIMARY KEY(thread_id, operation_id)
			);
			CREATE TABLE IF NOT EXISTS thread_verification_receipts (
				thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,
				cache_key TEXT NOT NULL, receipt_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS thread_review_budget (
				thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE, chain_id TEXT NOT NULL,
				revision INTEGER NOT NULL, rounds_spent INTEGER NOT NULL DEFAULT 0, max_rounds INTEGER NOT NULL DEFAULT 2, cancelled INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS turn_checkpoints (
				checkpoint_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				turn_id TEXT NOT NULL UNIQUE,
				sequence_index INTEGER NOT NULL,
				user_message_id TEXT NOT NULL,
				parent_entry_id TEXT,
				first_user_entry_id TEXT,
				head_entry_id TEXT,
				changed_paths_json TEXT NOT NULL,
				coverage TEXT NOT NULL,
				coverage_reason TEXT,
				state TEXT NOT NULL,
				owner_generation INTEGER NOT NULL,
				files_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				completed_at TEXT,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_thread_seq ON turn_checkpoints (thread_id, sequence_index);
			CREATE TABLE IF NOT EXISTS turn_rewind_ops (
				op_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				workspace_id TEXT NOT NULL,
				working_dir TEXT NOT NULL,
				target_turn_id TEXT NOT NULL,
				affected_turn_ids_json TEXT NOT NULL,
				prior_leaf_id TEXT,
				target_parent_entry_id TEXT,
				target_user_entry_id TEXT,
				owner_id TEXT NOT NULL,
				owner_generation INTEGER NOT NULL,
				state TEXT NOT NULL,
				plan_json TEXT NOT NULL,
				conflict_paths_json TEXT,
				error_message TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_turn_rewind_ops_thread ON turn_rewind_ops (thread_id, updated_at);
			CREATE TABLE IF NOT EXISTS campaign_usage_samples (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				campaign_id TEXT NOT NULL,
				sector_id TEXT,
				turn_id TEXT,
				attempt_id TEXT NOT NULL,
				phase TEXT NOT NULL,
				member_id TEXT NOT NULL,
				provider_id TEXT NOT NULL,
				model_id TEXT NOT NULL,
				input_tokens INTEGER NOT NULL,
				cache_read_tokens INTEGER NOT NULL,
				cache_write_tokens INTEGER NOT NULL,
				output_tokens INTEGER NOT NULL,
				total_tokens INTEGER NOT NULL,
				cost_usd REAL NOT NULL,
				duration_ms INTEGER,
				generation_ms INTEGER,
				timed_output_tokens INTEGER,
				created_at TEXT NOT NULL,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_campaign_usage_campaign ON campaign_usage_samples (campaign_id, sector_id);
			CREATE TABLE IF NOT EXISTS campaign_turns (
				turn_id TEXT PRIMARY KEY,
				campaign_id TEXT NOT NULL,
				client_turn_id TEXT,
				turn_index INTEGER NOT NULL,
				intent TEXT NOT NULL,
				detected_intent TEXT NOT NULL,
				text TEXT NOT NULL,
				base_revision INTEGER NOT NULL,
				result_revision INTEGER,
				status TEXT NOT NULL,
				assistant_response TEXT,
				error_message TEXT,
				created_at TEXT NOT NULL,
				completed_at TEXT,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_campaign_turns_campaign ON campaign_turns (campaign_id, turn_index);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_campaign_turns_client ON campaign_turns (campaign_id, client_turn_id) WHERE client_turn_id IS NOT NULL;
			CREATE TABLE IF NOT EXISTS barracks_members (
				id TEXT PRIMARY KEY,
				profile_json TEXT NOT NULL,
				sort_order INTEGER NOT NULL DEFAULT 0,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS project_buildings (
				project_id TEXT NOT NULL,
				building_id TEXT NOT NULL,
				label TEXT NOT NULL,
				kind TEXT NOT NULL,
				primary_path TEXT NOT NULL,
				paths_json TEXT NOT NULL,
				grid_col INTEGER NOT NULL,
				grid_row INTEGER NOT NULL,
				last_session_id TEXT,
				last_session_kind TEXT,
				last_revision INTEGER NOT NULL DEFAULT 0,
				revision_history_json TEXT NOT NULL DEFAULT '[]',
				status TEXT NOT NULL DEFAULT 'stable',
				updated_at TEXT NOT NULL,
				PRIMARY KEY (project_id, building_id),
				FOREIGN KEY (project_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_project_buildings_project ON project_buildings (project_id, updated_at);
			CREATE TABLE IF NOT EXISTS approval_rules (
				rule_id TEXT PRIMARY KEY,
				workspace_id TEXT NOT NULL,
				thread_id TEXT,
				scope TEXT NOT NULL,
				executable TEXT NOT NULL,
				command_pattern TEXT NOT NULL,
				working_dir TEXT NOT NULL,
				permission_level TEXT NOT NULL,
				sandbox_mode TEXT NOT NULL,
				created_at TEXT NOT NULL,
				last_used_at TEXT,
				use_count INTEGER NOT NULL DEFAULT 0,
				FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_approval_rules_workspace ON approval_rules (workspace_id, executable);
			CREATE TABLE IF NOT EXISTS ecosystem_bundles (
				bundle_id TEXT PRIMARY KEY,
				workspace_key TEXT NOT NULL,
				record_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_eco_bundles_ws ON ecosystem_bundles (workspace_key, updated_at);
			CREATE TABLE IF NOT EXISTS ecosystem_trust_grants (
				grant_id TEXT PRIMARY KEY,
				workspace_key TEXT NOT NULL,
				resource_kind TEXT NOT NULL,
				resource_id TEXT NOT NULL,
				launch_spec_digest TEXT NOT NULL,
				bundle_revision TEXT,
				allowed_env_keys_json TEXT NOT NULL,
				confirmed_summary TEXT NOT NULL,
				granted_at TEXT NOT NULL,
				revoked_at TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_eco_trust_lookup ON ecosystem_trust_grants (workspace_key, resource_kind, resource_id);
			CREATE TABLE IF NOT EXISTS ecosystem_overrides (
				workspace_key TEXT NOT NULL,
				resource_id TEXT NOT NULL,
				enabled INTEGER,
				exposure TEXT,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (workspace_key, resource_id)
			);
			CREATE TABLE IF NOT EXISTS ecosystem_manifest_cache (
				workspace_id TEXT PRIMARY KEY,
				revision TEXT NOT NULL,
				manifest_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS thread_attachments (
				attachment_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				message_id TEXT,
				mime_type TEXT NOT NULL,
				width INTEGER NOT NULL,
				height INTEGER NOT NULL,
				byte_length INTEGER NOT NULL,
				sha256 TEXT NOT NULL,
				original_name TEXT,
				storage_rel_path TEXT NOT NULL,
				created_at TEXT NOT NULL,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_thread_attachments_thread ON thread_attachments (thread_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_thread_attachments_msg ON thread_attachments (message_id);
			CREATE TABLE IF NOT EXISTS campaign_mount_revisions (
				apply_id TEXT PRIMARY KEY,
				operation_id TEXT NOT NULL,
				campaign_id TEXT NOT NULL,
				workspace_id TEXT NOT NULL,
				mount_root TEXT NOT NULL,
				campaign_revision INTEGER NOT NULL,
				parent_apply_id TEXT,
				lineage_epoch INTEGER NOT NULL DEFAULT 1,
				state TEXT NOT NULL,
				request_digest TEXT NOT NULL,
				applied_paths_json TEXT NOT NULL,
				files_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_cm_revisions_campaign ON campaign_mount_revisions (campaign_id, state, created_at);
			CREATE INDEX IF NOT EXISTS idx_cm_revisions_mount ON campaign_mount_revisions (workspace_id, state, created_at);
			CREATE TABLE IF NOT EXISTS campaign_mount_ops (
				op_id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				campaign_id TEXT NOT NULL,
				workspace_id TEXT NOT NULL,
				mount_root TEXT NOT NULL,
				request_digest TEXT NOT NULL,
				state TEXT NOT NULL,
				plan_json TEXT NOT NULL,
				receipt_json TEXT,
				conflict_paths_json TEXT,
				error_message TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_cm_ops_campaign ON campaign_mount_ops (campaign_id, state, updated_at);
			CREATE INDEX IF NOT EXISTS idx_cm_ops_state ON campaign_mount_ops (state, updated_at);
			CREATE TABLE IF NOT EXISTS conversation_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				conversation_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				event_id TEXT NOT NULL,
				turn_id TEXT,
				origin_kind TEXT NOT NULL,
				origin_id TEXT NOT NULL,
				origin_seq INTEGER NOT NULL,
				at TEXT NOT NULL,
				kind TEXT NOT NULL,
				data_json TEXT NOT NULL,
				UNIQUE (conversation_id, seq),
				UNIQUE (conversation_id, origin_kind, origin_id, origin_seq)
			);
			CREATE INDEX IF NOT EXISTS idx_conv_events_conv_seq ON conversation_events (conversation_id, seq);
			CREATE TABLE IF NOT EXISTS conversation_event_cursors (
				conversation_id TEXT PRIMARY KEY,
				last_seq INTEGER NOT NULL DEFAULT 0,
				min_retained_seq INTEGER NOT NULL DEFAULT 1
			);
			CREATE TABLE IF NOT EXISTS thread_apply_ops (
				thread_id TEXT NOT NULL,
				operation_id TEXT NOT NULL,
				applied_paths_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (thread_id, operation_id),
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS thread_findings (
				finding_id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				wave INTEGER NOT NULL,
				severity TEXT NOT NULL,
				fingerprint TEXT NOT NULL,
				revision INTEGER NOT NULL,
				sector_id TEXT NOT NULL,
				file_path TEXT NOT NULL,
				line_start INTEGER,
				line_end INTEGER,
				summary TEXT NOT NULL,
				evidence TEXT NOT NULL,
				verifier_cmd TEXT,
				status TEXT NOT NULL,
				issue_key TEXT,
				rule_id TEXT,
				source TEXT,
				round INTEGER,
				check_run_id TEXT,
				evidence_refs_json TEXT,
				verdict TEXT,
				suggested_verifier_cmd TEXT,
				clearance_status TEXT,
				clearance_note TEXT,
				cleared_at_revision INTEGER,
				cleared_by_check_run_id TEXT,
				accepted_at TEXT,
				accepted_reason TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_thread_findings_thread ON thread_findings (thread_id, status);
			CREATE TABLE IF NOT EXISTS red_blue_check_runs (
				check_run_id TEXT PRIMARY KEY,
				conversation_id TEXT NOT NULL,
				review_run_id TEXT NOT NULL,
				round INTEGER NOT NULL,
				revision INTEGER NOT NULL,
				source TEXT NOT NULL,
				check_key TEXT NOT NULL,
				title TEXT NOT NULL,
				status TEXT NOT NULL,
				command TEXT,
				args_json TEXT,
				cwd_label TEXT,
				exit_code INTEGER,
				duration_ms INTEGER,
				summary TEXT NOT NULL,
				output_excerpt TEXT,
				finding_ids_json TEXT NOT NULL,
				started_at TEXT NOT NULL,
				completed_at TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_rb_checks_conv ON red_blue_check_runs (conversation_id, started_at);
			CREATE TABLE IF NOT EXISTS red_blue_messages (
				message_id TEXT PRIMARY KEY,
				conversation_id TEXT NOT NULL,
				review_run_id TEXT,
				turn_id TEXT,
				side TEXT NOT NULL,
				phase TEXT,
				reply_to_finding_id TEXT,
				attempt_id TEXT,
				before_revision INTEGER,
				after_revision INTEGER,
				diff_ref_json TEXT,
				source TEXT,
				check_run_id TEXT,
				finding_id TEXT,
				issue_key TEXT,
				severity TEXT,
				round INTEGER,
				revision INTEGER,
				verdict TEXT,
				text TEXT NOT NULL,
				evidence_refs_json TEXT,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_rb_messages_conv ON red_blue_messages (conversation_id, created_at);
			INSERT OR IGNORE INTO meta (key, value) VALUES ('fence_counter', '0');
		`);
		const ensureColumns = (table: string, cols: Array<[string, string]>): void => {
			const existing = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
			for (const [col, def] of cols) {
				if (!existing.some((c) => c.name === col)) {
					this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
				}
			}
		};
		ensureColumns("campaign_usage_samples", [
			["turn_id", "TEXT"],
			["provider_call_id", "TEXT"],
			["usage_available", "INTEGER NOT NULL DEFAULT 1"],
			["pricing_unknown_tokens", "INTEGER"],
		]);
		this.db.exec(
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_campaign_usage_dedup ON campaign_usage_samples (campaign_id, provider_call_id) WHERE provider_call_id IS NOT NULL;`,
		);
		ensureColumns("threads", [
			["owner_id", "TEXT"],
			["owner_pid", "INTEGER"],
			["owner_generation", "INTEGER NOT NULL DEFAULT 0"],
			["run_phase", "TEXT"],
			["recovery_note", "TEXT"],
			["thinking_level", "TEXT NOT NULL DEFAULT 'medium'"],
			["sub_thinking_level", "TEXT NOT NULL DEFAULT 'off'"],
			["red_provider_id", "TEXT"],
			["red_model_id", "TEXT"],
			["red_thinking_level", "TEXT"],
			["critic_provider_id", "TEXT"],
			["critic_model_id", "TEXT"],
			["active_leaf_id", "TEXT"],
			["active_leaf_pinned", "INTEGER NOT NULL DEFAULT 0"],
			["lineage_epoch", "INTEGER NOT NULL DEFAULT 1"],
			["red_blue_enabled", "INTEGER NOT NULL DEFAULT 0"],
			["revision", "INTEGER NOT NULL DEFAULT 0"],
			["last_reviewed_revision", "INTEGER NOT NULL DEFAULT 0"],
			["red_blue_round", "INTEGER NOT NULL DEFAULT 0"],
			["red_blue_status", "TEXT NOT NULL DEFAULT 'idle'"],
			["active_plan_json", "TEXT"],
		]);
		ensureColumns("threads", [
			["baseline_id", "TEXT"],
			["archived_at", "TEXT"],
		]);
		this.db.exec(`CREATE TABLE IF NOT EXISTS thread_trash(thread_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,title TEXT NOT NULL,deleted_at TEXT NOT NULL,recoverable_until TEXT NOT NULL,session_file TEXT NOT NULL,snapshot_json TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS thread_audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,thread_id TEXT NOT NULL,workspace_id TEXT NOT NULL,action TEXT NOT NULL,title_snapshot TEXT NOT NULL,reason TEXT,decision_id TEXT,chosen_option_id TEXT,created_at TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS idx_thread_audit_workspace ON thread_audit_log(workspace_id,id);
   CREATE INDEX IF NOT EXISTS idx_trash_expiry ON thread_trash(recoverable_until);`);
		ensureColumns("red_blue_check_runs", [["audit_json", "TEXT"]]);
		this.db.exec(
			"CREATE TABLE IF NOT EXISTS runtime_probe_receipts (owner_id TEXT NOT NULL, cache_key TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY(owner_id, cache_key))",
		);
		this.db.exec(`
			CREATE TRIGGER IF NOT EXISTS thread_baseline_insert AFTER INSERT ON threads WHEN NEW.baseline_manifest_json IS NOT NULL
			BEGIN UPDATE threads SET baseline_id=json_extract(NEW.baseline_manifest_json,'$.baselineId') WHERE thread_id=NEW.thread_id; END;
			CREATE TRIGGER IF NOT EXISTS thread_baseline_change AFTER UPDATE OF baseline_manifest_json ON threads
			WHEN OLD.baseline_manifest_json IS NOT NEW.baseline_manifest_json
			BEGIN UPDATE threads SET baseline_id=json_extract(NEW.baseline_manifest_json,'$.baselineId') WHERE thread_id=NEW.thread_id; END;
		`);
		ensureColumns("thread_findings", [["category", "TEXT"]]);
		ensureColumns("findings", [
			["category", "TEXT"],
			["issue_key", "TEXT"],
			["rule_id", "TEXT"],
			["source", "TEXT"],
			["round", "INTEGER"],
			["check_run_id", "TEXT"],
			["evidence_refs_json", "TEXT"],
			["verdict", "TEXT"],
			["suggested_verifier_cmd", "TEXT"],
			["clearance_status", "TEXT"],
			["clearance_note", "TEXT"],
			["cleared_at_revision", "INTEGER"],
			["cleared_by_check_run_id", "TEXT"],
			["accepted_at", "TEXT"],
			["accepted_reason", "TEXT"],
		]);
		ensureColumns("campaigns", [
			["owner_id", "TEXT"],
			["owner_pid", "INTEGER"],
			["owner_generation", "INTEGER NOT NULL DEFAULT 0"],
			["run_phase", "TEXT"],
			["recovery_note", "TEXT"],
		]);
		ensureColumns("thread_approvals", [["action_context_json", "TEXT"]]);
		ensureColumns("approval_rules", [
			["shell_kind", "TEXT"],
			["signature_version", "INTEGER NOT NULL DEFAULT 1"],
		]);
		ensureColumns("thread_messages", [
			["attachments_json", "TEXT"],
			["turn_id", "TEXT"],
			["archived_at", "TEXT"],
			["delivery_json", "TEXT"],
			["reply_to_finding_id", "TEXT"],
		]);
		ensureColumns("campaign_turns", [["delivery_json", "TEXT"]]);
		ensureColumns("thread_events", [["thread_seq", "INTEGER"]]);
		this.db.exec(
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_events_thread_tseq ON thread_events (thread_id, thread_seq);`,
		);
		this.backfillPerThreadEventSequences();
		ensureColumns("events", [["campaign_seq", "INTEGER"]]);
		this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_events_campaign_cseq ON events (campaign_id, campaign_seq);`);
		this.backfillPerCampaignEventSequences();
		if (!skipInitialReconcile) {
			this.reconcileOrphanedRuntimeState();
		}
	}

	private backfillPerCampaignEventSequences(): void {
		const needsBackfill = this.db.prepare("SELECT 1 as ok FROM events WHERE campaign_seq IS NULL LIMIT 1").get() as
			| { ok?: number }
			| undefined;
		if (!needsBackfill?.ok) {
			return;
		}
		this.runInTransaction(() => {
			const campaignRows = this.db
				.prepare("SELECT DISTINCT campaign_id FROM events WHERE campaign_seq IS NULL")
				.all() as Array<{ campaign_id: string }>;
			const selectMissing = this.db.prepare(
				"SELECT seq FROM events WHERE campaign_id = ? AND campaign_seq IS NULL ORDER BY seq ASC",
			);
			const selectMax = this.db.prepare(
				"SELECT MAX(campaign_seq) as max_seq, MIN(campaign_seq) as min_seq FROM events WHERE campaign_id = ? AND campaign_seq IS NOT NULL",
			);
			const updateStmt = this.db.prepare("UPDATE events SET campaign_seq = ? WHERE seq = ?");
			const upsertCursor = this.db.prepare(
				`INSERT INTO campaign_event_cursors (campaign_id, last_seq, min_retained_seq)
				VALUES (?, ?, ?)
				ON CONFLICT(campaign_id) DO UPDATE SET
					last_seq = MAX(campaign_event_cursors.last_seq, excluded.last_seq),
					min_retained_seq = MIN(campaign_event_cursors.min_retained_seq, excluded.min_retained_seq)`,
			);
			for (const { campaign_id: campaignId } of campaignRows) {
				const maxRow = selectMax.get(campaignId) as { max_seq: number | null; min_seq: number | null } | undefined;
				let nextSeq = Number(maxRow?.max_seq ?? 0);
				let minSeq = maxRow?.min_seq ?? null;
				const missingRows = selectMissing.all(campaignId) as Array<{ seq: number }>;
				for (const item of missingRows) {
					nextSeq += 1;
					if (minSeq === null) minSeq = nextSeq;
					updateStmt.run(nextSeq, item.seq);
				}
				if (nextSeq > 0) {
					upsertCursor.run(campaignId, nextSeq, minSeq ?? 1);
				}
			}
		});
	}

	private backfillPerThreadEventSequences(): void {
		const needsBackfill = this.db
			.prepare("SELECT 1 as ok FROM thread_events WHERE thread_seq IS NULL LIMIT 1")
			.get() as { ok?: number } | undefined;
		if (!needsBackfill?.ok) {
			return;
		}
		this.runInTransaction(() => {
			const threadRows = this.db
				.prepare("SELECT DISTINCT thread_id FROM thread_events WHERE thread_seq IS NULL")
				.all() as Array<{ thread_id: string }>;
			const selectMissing = this.db.prepare(
				"SELECT seq FROM thread_events WHERE thread_id = ? AND thread_seq IS NULL ORDER BY seq ASC",
			);
			const selectMax = this.db.prepare(
				"SELECT MAX(thread_seq) as max_seq, MIN(thread_seq) as min_seq FROM thread_events WHERE thread_id = ? AND thread_seq IS NOT NULL",
			);
			const updateStmt = this.db.prepare("UPDATE thread_events SET thread_seq = ? WHERE seq = ?");
			const upsertCursor = this.db.prepare(
				`INSERT INTO thread_event_cursors (thread_id, last_seq, min_retained_seq)
				VALUES (?, ?, ?)
				ON CONFLICT(thread_id) DO UPDATE SET
					last_seq = MAX(thread_event_cursors.last_seq, excluded.last_seq),
					min_retained_seq = MIN(thread_event_cursors.min_retained_seq, excluded.min_retained_seq)`,
			);
			for (const { thread_id: threadId } of threadRows) {
				const maxRow = selectMax.get(threadId) as { max_seq: number | null; min_seq: number | null } | undefined;
				let nextSeq = Number(maxRow?.max_seq ?? 0);
				let minSeq = maxRow?.min_seq ?? null;
				const missingRows = selectMissing.all(threadId) as Array<{ seq: number }>;
				for (const item of missingRows) {
					nextSeq += 1;
					if (minSeq === null) minSeq = nextSeq;
					updateStmt.run(nextSeq, item.seq);
				}
				if (nextSeq > 0) {
					upsertCursor.run(threadId, nextSeq, minSeq ?? 1);
				}
			}
		});
	}

	runInReadTransaction<T>(fn: () => T): T {
		const isOuter = this.txDepth === 0;
		if (isOuter) {
			this.db.exec("BEGIN DEFERRED");
		}
		this.txDepth += 1;
		try {
			const result = fn();
			if (isOuter) {
				this.db.exec("COMMIT");
			}
			return result;
		} catch (error) {
			if (isOuter) {
				try {
					this.db.exec("ROLLBACK");
				} catch {
					// Ignore rollback errors if connection already closed or rolled back.
				}
			}
			throw error;
		} finally {
			this.txDepth -= 1;
		}
	}

	runInTransaction<T>(fn: () => T): T {
		const isOuter = this.txDepth === 0;
		if (isOuter) {
			this.db.exec("BEGIN IMMEDIATE");
		}
		this.txDepth += 1;
		try {
			const result = fn();
			if (isOuter) {
				this.db.exec("COMMIT");
			}
			return result;
		} catch (error) {
			if (isOuter) {
				try {
					this.db.exec("ROLLBACK");
				} catch {
					// Ignore rollback errors if connection already closed or rolled back.
				}
			}
			throw error;
		} finally {
			this.txDepth -= 1;
		}
	}

	nextFenceToken(): number {
		return this.runInTransaction(() => {
			const row = this.db.prepare("SELECT value FROM meta WHERE key = 'fence_counter'").get() as
				| { value: string }
				| undefined;
			const next = (row ? Number(row.value) : 0) + 1;
			this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('fence_counter', ?)").run(String(next));
			return next;
		});
	}

	createCampaign(spec: CampaignSpec, workspaceDir: string, initialStatus: CampaignStatus = "draft"): CampaignRecord {
		const now = new Date().toISOString();
		this.runInTransaction(() => {
			this.db
				.prepare(
					`INSERT INTO campaigns (
						id, goal, preset_id, max_tokens, max_cost_usd, max_concurrency,
						default_provider_id, default_model_id, require_blueprint_approval,
						status, revision, workspace_dir, error_message, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
				)
				.run(
					spec.id,
					spec.goal,
					spec.presetId,
					spec.maxTokens,
					spec.maxCostUsd,
					spec.maxConcurrency,
					spec.defaultProviderId,
					spec.defaultModelId,
					spec.requireBlueprintApproval ? 1 : 0,
					initialStatus,
					workspaceDir,
					spec.createdAt,
					now,
				);
			const opts: {
				includeOptimizations?: boolean;
				enableForbiddenIp?: boolean;
				maxRepairRounds?: number;
				enableLlmRedCritic?: boolean;
				workspaceId?: string;
			} = {};
			if (spec.maxRepairRounds !== undefined) {
				opts.maxRepairRounds = spec.maxRepairRounds;
			}
			if (spec.includeOptimizations) opts.includeOptimizations = true;
			if (spec.enableForbiddenIp) opts.enableForbiddenIp = true;
			if (spec.enableLlmRedCritic !== undefined) {
				opts.enableLlmRedCritic = spec.enableLlmRedCritic;
			}
			if (spec.workspaceId) {
				opts.workspaceId = spec.workspaceId;
			}
			if (Object.keys(opts).length > 0) {
				this.db
					.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
					.run(`campaign_opts:${spec.id}`, JSON.stringify(opts));
			}
		});
		return this.getCampaign(spec.id)!;
	}

	getCampaignM2Meta(campaignId: string): CampaignM2MetaRecord | undefined {
		const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(`campaign_m2:${campaignId}`) as
			| { value: string }
			| undefined;
		if (!row) return undefined;
		try {
			return JSON.parse(row.value) as CampaignM2MetaRecord;
		} catch {
			return undefined;
		}
	}

	setCampaignM2Meta(campaignId: string, patch: Partial<CampaignM2MetaRecord>): CampaignM2MetaRecord {
		return this.runInTransaction(() => {
			const prev = this.getCampaignM2Meta(campaignId) ?? {};
			const next: CampaignM2MetaRecord = { ...prev };
			for (const [key, value] of Object.entries(patch)) {
				if (value === undefined) {
					delete (next as Record<string, unknown>)[key];
				} else {
					(next as Record<string, unknown>)[key] = value;
				}
			}
			this.db
				.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
				.run(`campaign_m2:${campaignId}`, JSON.stringify(next));
			return next;
		});
	}

	revokeActiveLeases(campaignId: string): void {
		this.db.prepare("UPDATE leases SET revoked = 1 WHERE campaign_id = ? AND revoked = 0").run(campaignId);
	}

	resetCampaignForRetry(campaignId: string): void {
		this.runInTransaction(() => {
			this.db.prepare("DELETE FROM sectors WHERE campaign_id = ?").run(campaignId);
			this.db
				.prepare("UPDATE findings SET status = 'escalated' WHERE campaign_id = ? AND status = 'open'")
				.run(campaignId);
			this.db.prepare("UPDATE leases SET revoked = 1 WHERE campaign_id = ? AND revoked = 0").run(campaignId);
		});
	}

	getCampaign(campaignId: string): CampaignRecord | undefined {
		const row = this.db.prepare("SELECT * FROM campaigns WHERE id = ?").get(campaignId) as unknown as
			| CampaignRow
			| undefined;
		if (!row) return undefined;
		const optsRow = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(`campaign_opts:${campaignId}`) as
			| { value: string }
			| undefined;
		const opts = optsRow
			? (JSON.parse(optsRow.value) as {
					maxRepairRounds?: number;
					enableLlmRedCritic?: boolean;
					includeOptimizations?: boolean;
					enableForbiddenIp?: boolean;
					workspaceId?: string;
				})
			: undefined;
		const m2Meta = this.getCampaignM2Meta(campaignId);
		return {
			v: 1,
			id: row.id,
			goal: row.goal,
			presetId: row.preset_id,
			...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
			maxTokens: row.max_tokens,
			maxCostUsd: row.max_cost_usd,
			maxConcurrency: row.max_concurrency,
			defaultProviderId: row.default_provider_id,
			defaultModelId: row.default_model_id,
			requireBlueprintApproval: row.require_blueprint_approval === 1,
			...(opts?.maxRepairRounds !== undefined ? { maxRepairRounds: opts.maxRepairRounds } : {}),
			...(opts?.includeOptimizations ? { includeOptimizations: true } : {}),
			...(opts?.enableForbiddenIp ? { enableForbiddenIp: true } : {}),
			...(opts?.enableLlmRedCritic !== undefined ? { enableLlmRedCritic: opts.enableLlmRedCritic } : {}),
			status: row.status,
			revision: row.revision,
			workspaceDir: row.workspace_dir,
			...(row.owner_id ? { ownerId: row.owner_id } : {}),
			...(row.owner_pid !== null && row.owner_pid !== undefined ? { ownerPid: Number(row.owner_pid) } : {}),
			ownerGeneration: Number(row.owner_generation ?? 0),
			...(row.run_phase ? { runPhase: row.run_phase } : {}),
			...(row.recovery_note ? { recoveryNote: row.recovery_note } : {}),
			...(m2Meta?.source ? { source: m2Meta.source } : {}),
			...(m2Meta?.startedAt ? { startedAt: m2Meta.startedAt } : {}),
			...(m2Meta?.completedAt ? { completedAt: m2Meta.completedAt } : {}),
			...(row.error_message ? { errorMessage: row.error_message } : {}),
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	listCampaigns(workspaceId?: string): CampaignRecord[] {
		const rows = this.db.prepare("SELECT id FROM campaigns ORDER BY created_at DESC").all() as unknown as Array<{
			id: string;
		}>;
		const all = rows
			.filter((row) => !this.getCampaignM2Meta(row.id)?.hiddenFromList)
			.map((row) => this.getCampaign(row.id)!)
			.filter(Boolean);
		if (!workspaceId) return all;
		return all.filter(
			(c) => c.workspaceId === workspaceId || (c.source?.kind === "mount" && c.source.workspaceId === workspaceId),
		);
	}

	deleteCampaign(campaignId: string): boolean {
		return this.runInTransaction(() => {
			const info = this.db.prepare("DELETE FROM campaigns WHERE id = ?").run(campaignId);
			this.db
				.prepare("DELETE FROM meta WHERE key IN (?, ?)")
				.run(`campaign_opts:${campaignId}`, `campaign_m2:${campaignId}`);
			this.deleteConversationRedBlueData(campaignId);
			return Number(info.changes) > 0;
		});
	}

	updateCampaignStatus(campaignId: string, status: CampaignStatus, errorMessage?: string): CampaignRecord {
		const now = new Date().toISOString();
		this.db
			.prepare("UPDATE campaigns SET status = ?, error_message = ?, updated_at = ? WHERE id = ?")
			.run(status, errorMessage ?? null, now, campaignId);
		return this.getCampaign(campaignId)!;
	}

	updateCampaignRevision(campaignId: string, revision: number): CampaignRecord {
		const now = new Date().toISOString();
		this.db.prepare("UPDATE campaigns SET revision = ?, updated_at = ? WHERE id = ?").run(revision, now, campaignId);
		return this.getCampaign(campaignId)!;
	}

	updateCampaignBudgetLimits(campaignId: string, maxTokens: number, maxCostUsd: number): CampaignRecord {
		const now = new Date().toISOString();
		this.db
			.prepare("UPDATE campaigns SET max_tokens = ?, max_cost_usd = ?, updated_at = ? WHERE id = ?")
			.run(maxTokens, maxCostUsd, now, campaignId);
		return this.getCampaign(campaignId)!;
	}

	upsertSector(campaignId: string, sector: SectorBlueprint): void {
		this.db
			.prepare(
				`INSERT INTO sectors (
					campaign_id, sector_id, name, role, objective,
					depends_on_json, read_roots_json, write_roots_json,
					contracts_json, acceptance_checks_json, assigned_member_id,
					status, hp, max_hp, last_error, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(campaign_id, sector_id) DO UPDATE SET
					name = excluded.name,
					role = excluded.role,
					objective = excluded.objective,
					depends_on_json = excluded.depends_on_json,
					read_roots_json = excluded.read_roots_json,
					write_roots_json = excluded.write_roots_json,
					contracts_json = excluded.contracts_json,
					acceptance_checks_json = excluded.acceptance_checks_json,
					assigned_member_id = excluded.assigned_member_id,
					status = excluded.status,
					hp = excluded.hp,
					max_hp = excluded.max_hp,
					last_error = excluded.last_error,
					updated_at = excluded.updated_at`,
			)
			.run(
				campaignId,
				sector.sectorId,
				sector.name,
				sector.role,
				sector.objective,
				JSON.stringify(sector.dependsOn),
				JSON.stringify(sector.readRoots),
				JSON.stringify(sector.writeRoots),
				JSON.stringify(sector.contracts),
				JSON.stringify(sector.acceptanceChecks),
				sector.assignedMemberId ?? null,
				sector.status,
				sector.hp,
				sector.maxHp,
				sector.lastError ?? null,
				sector.updatedAt,
			);
	}

	listSectors(campaignId: string): SectorBlueprint[] {
		const rows = this.db
			.prepare("SELECT * FROM sectors WHERE campaign_id = ? ORDER BY rowid ASC")
			.all(campaignId) as unknown as SectorRow[];
		return rows.map((row) => ({
			sectorId: row.sector_id,
			name: row.name,
			role: row.role,
			objective: row.objective,
			dependsOn: JSON.parse(row.depends_on_json) as string[],
			readRoots: JSON.parse(row.read_roots_json) as string[],
			writeRoots: JSON.parse(row.write_roots_json) as string[],
			contracts: JSON.parse(row.contracts_json) as string[],
			acceptanceChecks: JSON.parse(row.acceptance_checks_json) as string[],
			...(row.assigned_member_id ? { assignedMemberId: row.assigned_member_id } : {}),
			status: row.status,
			hp: row.hp,
			maxHp: row.max_hp,
			...(row.last_error ? { lastError: row.last_error } : {}),
			updatedAt: row.updated_at,
		}));
	}

	appendEvent<T = unknown>(
		campaignId: string,
		kind: BattlefieldEventKind,
		data: T,
		revision?: number,
		retentionCap?: number,
	): BattlefieldEventEnvelope<T> {
		return this.runInTransaction(() => {
			const rev = revision ?? this.getCampaign(campaignId)?.revision ?? 0;
			const at = new Date().toISOString();
			this.db
				.prepare(
					`INSERT INTO campaign_event_cursors (campaign_id, last_seq, min_retained_seq)
					VALUES (?, 1, 1)
					ON CONFLICT(campaign_id) DO UPDATE SET last_seq = campaign_event_cursors.last_seq + 1`,
				)
				.run(campaignId);
			const cur = this.db
				.prepare("SELECT last_seq, min_retained_seq FROM campaign_event_cursors WHERE campaign_id = ?")
				.get(campaignId) as { last_seq: number; min_retained_seq: number };
			const seq = Number(cur.last_seq);
			this.db
				.prepare(
					"INSERT INTO events (campaign_id, campaign_seq, revision, at, kind, data_json) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run(campaignId, seq, rev, at, kind, JSON.stringify(data));
			const effectiveCap =
				retentionCap !== undefined && retentionCap > 0
					? Math.floor(retentionCap)
					: this.defaultCampaignRetentionCap;
			if (effectiveCap !== undefined && effectiveCap > 0) {
				const minAllowed = Math.max(1, seq - effectiveCap + 1);
				if (minAllowed > Number(cur.min_retained_seq)) {
					this.db
						.prepare("DELETE FROM events WHERE campaign_id = ? AND campaign_seq < ?")
						.run(campaignId, minAllowed);
					this.db
						.prepare("UPDATE campaign_event_cursors SET min_retained_seq = ? WHERE campaign_id = ?")
						.run(minAllowed, campaignId);
				}
			}
			const m2Meta = this.getCampaignM2Meta(campaignId);
			if (!m2Meta?.hiddenFromList) {
				this.appendConversationEvent({
					conversationId: campaignId,
					originKind: "campaign",
					originId: campaignId,
					originSeq: seq,
					kind,
					data,
					at,
					turnId: this.extractEventTurnId(data),
					retentionCap: effectiveCap,
				});
			}
			return {
				v: 1,
				seq,
				campaignId,
				revision: rev,
				at,
				kind,
				data,
			};
		});
	}

	getCampaignEventCursor(campaignId: string): { latestSeq: number; minRetainedSeq: number } {
		const row = this.db
			.prepare("SELECT last_seq, min_retained_seq FROM campaign_event_cursors WHERE campaign_id = ?")
			.get(campaignId) as { last_seq?: number; min_retained_seq?: number } | undefined;
		if (row && typeof row.last_seq === "number") {
			return {
				latestSeq: Number(row.last_seq),
				minRetainedSeq: Math.max(1, Number(row.min_retained_seq ?? 1)),
			};
		}
		const fallback = this.db
			.prepare("SELECT MAX(campaign_seq) as max_seq, MIN(campaign_seq) as min_seq FROM events WHERE campaign_id = ?")
			.get(campaignId) as { max_seq: number | null; min_seq: number | null } | undefined;
		const latestSeq = Number(fallback?.max_seq ?? 0);
		return {
			latestSeq,
			minRetainedSeq: latestSeq > 0 ? Math.max(1, Number(fallback?.min_seq ?? 1)) : 1,
		};
	}

	listEventsAfter(campaignId: string, afterSeq = 0, limit?: number): BattlefieldEventEnvelope[] {
		const sql =
			limit !== undefined && limit > 0
				? "SELECT * FROM events WHERE campaign_id = ? AND campaign_seq > ? ORDER BY campaign_seq ASC LIMIT ?"
				: "SELECT * FROM events WHERE campaign_id = ? AND campaign_seq > ? ORDER BY campaign_seq ASC";
		const rows = (limit !== undefined && limit > 0
			? this.db.prepare(sql).all(campaignId, afterSeq, Math.floor(limit))
			: this.db.prepare(sql).all(campaignId, afterSeq)) as unknown as EventRow[];
		return rows.map((row) => ({
			v: 1,
			seq: Number(row.campaign_seq ?? row.seq),
			campaignId: row.campaign_id,
			revision: row.revision,
			at: row.at,
			kind: row.kind,
			data: JSON.parse(row.data_json) as unknown,
		}));
	}

	listCampaignEventsRange(
		campaignId: string,
		afterSeq: number,
		upToSeq: number,
		limit: number,
	): BattlefieldEventEnvelope[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM events WHERE campaign_id = ? AND campaign_seq > ? AND campaign_seq <= ? ORDER BY campaign_seq ASC LIMIT ?",
			)
			.all(campaignId, afterSeq, upToSeq, Math.max(1, Math.floor(limit))) as unknown as EventRow[];
		return rows.map((row) => ({
			v: 1,
			seq: Number(row.campaign_seq ?? row.seq),
			campaignId: row.campaign_id,
			revision: row.revision,
			at: row.at,
			kind: row.kind,
			data: JSON.parse(row.data_json) as unknown,
		}));
	}

	pruneCampaignEvents(
		campaignId: string,
		retainLast: number,
	): { deleted: number; minRetainedSeq: number; latestSeq: number } {
		return this.runInTransaction(() => {
			const cur = this.getCampaignEventCursor(campaignId);
			if (cur.latestSeq === 0) {
				return { deleted: 0, minRetainedSeq: 1, latestSeq: 0 };
			}
			const keepCount = Math.max(0, Math.floor(retainLast));
			const minAllowed = Math.max(cur.minRetainedSeq, cur.latestSeq - keepCount + 1);
			const res = this.db
				.prepare("DELETE FROM events WHERE campaign_id = ? AND campaign_seq < ?")
				.run(campaignId, minAllowed);
			this.db
				.prepare(
					`INSERT INTO campaign_event_cursors (campaign_id, last_seq, min_retained_seq)
					VALUES (?, ?, ?)
					ON CONFLICT(campaign_id) DO UPDATE SET
						min_retained_seq = MAX(campaign_event_cursors.min_retained_seq, excluded.min_retained_seq)`,
				)
				.run(campaignId, cur.latestSeq, minAllowed);
			this.pruneConversationEvents(campaignId, retainLast);
			return {
				deleted: Number(res.changes),
				minRetainedSeq: minAllowed,
				latestSeq: cur.latestSeq,
			};
		});
	}

	getLastSeq(campaignId: string): number {
		return this.getCampaignEventCursor(campaignId).latestSeq;
	}

	insertLease(lease: MineLease): void {
		this.db
			.prepare(
				`INSERT INTO leases (
					lease_id, campaign_id, run_id, sector_id, canonical_roots_json,
					fence_token, issued_at_ms, expires_at_ms, revoked
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				lease.leaseId,
				lease.campaignId,
				lease.runId,
				lease.sectorId,
				JSON.stringify(lease.canonicalRoots),
				lease.fenceToken,
				lease.issuedAtMs,
				lease.expiresAtMs,
				lease.revoked ? 1 : 0,
			);
	}

	getLease(leaseId: string): MineLease | undefined {
		const row = this.db.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId) as unknown as
			| LeaseRow
			| undefined;
		return row ? this.mapLeaseRow(row) : undefined;
	}

	listLeases(campaignId: string, onlyActive = false): MineLease[] {
		const sql = onlyActive
			? "SELECT * FROM leases WHERE campaign_id = ? AND revoked = 0 ORDER BY fence_token ASC"
			: "SELECT * FROM leases WHERE campaign_id = ? ORDER BY fence_token ASC";
		const rows = this.db.prepare(sql).all(campaignId) as unknown as LeaseRow[];
		return rows.map((r) => this.mapLeaseRow(r));
	}

	updateLeaseExpiry(leaseId: string, expiresAtMs: number): void {
		this.db.prepare("UPDATE leases SET expires_at_ms = ? WHERE lease_id = ?").run(expiresAtMs, leaseId);
	}

	revokeLease(leaseId: string): void {
		this.db.prepare("UPDATE leases SET revoked = 1 WHERE lease_id = ?").run(leaseId);
	}

	revokeExpiredLeases(campaignId: string, nowMs: number): MineLease[] {
		const expired = this.db
			.prepare("SELECT * FROM leases WHERE campaign_id = ? AND revoked = 0 AND expires_at_ms <= ?")
			.all(campaignId, nowMs) as unknown as LeaseRow[];
		if (expired.length > 0) {
			this.db
				.prepare("UPDATE leases SET revoked = 1 WHERE campaign_id = ? AND revoked = 0 AND expires_at_ms <= ?")
				.run(campaignId, nowMs);
		}
		return expired.map((row) => ({ ...this.mapLeaseRow(row), revoked: true }));
	}

	private mapLeaseRow(row: LeaseRow): MineLease {
		return {
			leaseId: row.lease_id,
			campaignId: row.campaign_id,
			runId: row.run_id,
			sectorId: row.sector_id,
			canonicalRoots: JSON.parse(row.canonical_roots_json) as string[],
			fenceToken: row.fence_token,
			issuedAtMs: row.issued_at_ms,
			expiresAtMs: row.expires_at_ms,
			revoked: row.revoked === 1,
		};
	}

	insertReservation(res: BudgetReservation): void {
		this.db
			.prepare(
				`INSERT INTO budget_ledger (
					reservation_id, campaign_id, worker_id, sector_id,
					estimated_tokens, estimated_cost_usd, actual_tokens, actual_cost_usd,
					status, created_at, settled_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				res.reservationId,
				res.campaignId,
				res.workerId,
				res.sectorId,
				res.estimatedTokens,
				res.estimatedCostUsd,
				res.actualTokens,
				res.actualCostUsd,
				res.status,
				res.createdAt,
				res.settledAt ?? null,
			);
	}

	getReservation(reservationId: string): BudgetReservation | undefined {
		const row = this.db
			.prepare("SELECT * FROM budget_ledger WHERE reservation_id = ?")
			.get(reservationId) as unknown as ReservationRow | undefined;
		if (!row) return undefined;
		return {
			reservationId: row.reservation_id,
			campaignId: row.campaign_id,
			workerId: row.worker_id,
			sectorId: row.sector_id,
			estimatedTokens: row.estimated_tokens,
			estimatedCostUsd: row.estimated_cost_usd,
			actualTokens: row.actual_tokens,
			actualCostUsd: row.actual_cost_usd,
			status: row.status,
			createdAt: row.created_at,
			...(row.settled_at ? { settledAt: row.settled_at } : {}),
		};
	}

	settleReservationRow(
		reservationId: string,
		status: "settled" | "released",
		actualTokens: number | null,
		actualCostUsd: number | null,
		settledAt: string,
	): void {
		this.db
			.prepare(
				`UPDATE budget_ledger
				SET status = ?, actual_tokens = ?, actual_cost_usd = ?, settled_at = ?
				WHERE reservation_id = ?`,
			)
			.run(status, actualTokens, actualCostUsd, settledAt, reservationId);
	}

	listReservations(campaignId: string): BudgetReservation[] {
		const rows = this.db
			.prepare("SELECT * FROM budget_ledger WHERE campaign_id = ? ORDER BY rowid ASC")
			.all(campaignId) as unknown as ReservationRow[];
		return rows.map((row) => ({
			reservationId: row.reservation_id,
			campaignId: row.campaign_id,
			workerId: row.worker_id,
			sectorId: row.sector_id,
			estimatedTokens: row.estimated_tokens,
			estimatedCostUsd: row.estimated_cost_usd,
			actualTokens: row.actual_tokens,
			actualCostUsd: row.actual_cost_usd,
			status: row.status,
			createdAt: row.created_at,
			...(row.settled_at ? { settledAt: row.settled_at } : {}),
		}));
	}

	getBudgetTotals(campaignId: string): {
		committedTokens: number;
		reservedTokens: number;
		committedCostUsd: number;
		reservedCostUsd: number;
		workerSpentTokens: Record<string, number>;
		workerSpentCostUsd: Record<string, number>;
	} {
		const rows = this.listReservations(campaignId);
		let committedTokens = 0;
		let reservedTokens = 0;
		let committedCostUsd = 0;
		let reservedCostUsd = 0;
		const workerSpentTokens: Record<string, number> = {};
		const workerSpentCostUsd: Record<string, number> = {};

		for (const r of rows) {
			if (r.status === "reserved") {
				reservedTokens += r.estimatedTokens;
				reservedCostUsd += r.estimatedCostUsd;
			} else if (r.status === "settled") {
				const tokens = r.actualTokens ?? 0;
				const cost = r.actualCostUsd ?? 0;
				committedTokens += tokens;
				committedCostUsd += cost;
				workerSpentTokens[r.workerId] = (workerSpentTokens[r.workerId] ?? 0) + tokens;
				workerSpentCostUsd[r.workerId] = (workerSpentCostUsd[r.workerId] ?? 0) + cost;
			}
		}

		return {
			committedTokens,
			reservedTokens,
			committedCostUsd,
			reservedCostUsd,
			workerSpentTokens,
			workerSpentCostUsd,
		};
	}

	recordFogMetric(metric: FogMeasurement): FogMeasurement {
		const res = this.db
			.prepare(
				`INSERT INTO fog_metrics (
					campaign_id, sector_id, attempt_id, turn_index,
					scoped_bytes, scoped_files, scoped_estimated_tokens,
					baseline_bytes, baseline_files, baseline_estimated_tokens,
					baseline_exceeds_window, model_context_window,
					saved_bytes, saved_estimated_tokens, savings_pct,
					tokenizer_provenance, payload_digest, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				metric.campaignId,
				metric.sectorId,
				metric.attemptId,
				metric.turnIndex,
				metric.scopedBytes,
				metric.scopedFiles,
				metric.scopedEstimatedTokens,
				metric.baselineBytes,
				metric.baselineFiles,
				metric.baselineEstimatedTokens,
				metric.baselineExceedsWindow ? 1 : 0,
				metric.modelContextWindow,
				metric.savedBytes,
				metric.savedEstimatedTokens,
				metric.savingsPct,
				metric.tokenizerProvenance,
				metric.payloadDigest,
				metric.createdAt,
			);
		return { ...metric, id: Number(res.lastInsertRowid) };
	}

	getFogTotals(campaignId: string): FogTotals {
		const summary = this.db
			.prepare(
				`SELECT
					COUNT(*) AS turns_measured,
					COALESCE(SUM(scoped_bytes), 0) AS total_scoped_bytes,
					COALESCE(SUM(baseline_bytes), 0) AS total_baseline_bytes,
					COALESCE(SUM(scoped_estimated_tokens), 0) AS total_scoped_tokens,
					COALESCE(SUM(baseline_estimated_tokens), 0) AS total_baseline_tokens
				FROM fog_metrics WHERE campaign_id = ?`,
			)
			.get(campaignId) as unknown as FogSummaryRow;

		const reconRow = this.db
			.prepare(
				`SELECT COALESCE(SUM(actual_tokens), 0) AS recon_tokens
				FROM budget_ledger
				WHERE campaign_id = ? AND status = 'settled' AND sector_id = 'recon'`,
			)
			.get(campaignId) as { recon_tokens: number };

		const totalScopedEstimatedTokens = summary.total_scoped_tokens ?? 0;
		const totalBaselineEstimatedTokens = summary.total_baseline_tokens ?? 0;
		const totalReconTokens = reconRow?.recon_tokens ?? 0;
		const netSavedEstimatedTokens = totalBaselineEstimatedTokens - totalScopedEstimatedTokens - totalReconTokens;
		const netSavingsPct =
			totalBaselineEstimatedTokens > 0
				? Number(((netSavedEstimatedTokens / totalBaselineEstimatedTokens) * 100).toFixed(2))
				: 0;

		return {
			turnsMeasured: summary.turns_measured ?? 0,
			totalScopedBytes: summary.total_scoped_bytes ?? 0,
			totalBaselineBytes: summary.total_baseline_bytes ?? 0,
			totalScopedEstimatedTokens,
			totalBaselineEstimatedTokens,
			totalReconTokens,
			netSavedEstimatedTokens,
			netSavingsPct,
		};
	}

	appendTerminalLog(campaignId: string, streamId: string, chunkText: string): number {
		const now = new Date().toISOString();
		const bytes = Buffer.byteLength(chunkText, "utf8");
		const res = this.db
			.prepare(
				"INSERT INTO terminal_logs (campaign_id, stream_id, chunk_text, byte_length, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(campaignId, streamId, chunkText, bytes, now);
		return Number(res.lastInsertRowid);
	}

	readTerminalLogs(campaignId: string, streamId: string, offset = 0, limit = 65536): TerminalLogChunk {
		const rows = this.db
			.prepare("SELECT chunk_text FROM terminal_logs WHERE campaign_id = ? AND stream_id = ? ORDER BY id ASC")
			.all(campaignId, streamId) as unknown as Array<{ chunk_text: string }>;
		const combined = Buffer.from(rows.map((r) => r.chunk_text).join(""), "utf8");
		const totalBytes = combined.length;
		const safeOffset = Math.max(0, Math.min(offset, totalBytes));
		const safeEnd = Math.min(totalBytes, safeOffset + Math.max(1, limit));
		const text = combined.subarray(safeOffset, safeEnd).toString("utf8");
		return {
			streamId,
			offset: safeOffset,
			nextOffset: safeEnd,
			totalBytes,
			text,
		};
	}

	listTerminalStreamIds(campaignId: string): string[] {
		const rows = this.db
			.prepare("SELECT stream_id FROM terminal_logs WHERE campaign_id = ? GROUP BY stream_id ORDER BY MIN(id) ASC")
			.all(campaignId) as unknown as Array<{ stream_id: string }>;
		return rows.map((r) => String(r.stream_id));
	}

	recordCampaignUsageSample(sample: CampaignUsageSampleInput): boolean {
		const now = new Date().toISOString();
		const usageAvailable = sample.usageAvailable === false ? 0 : 1;
		const res = this.db
			.prepare(
				`INSERT OR IGNORE INTO campaign_usage_samples (
					campaign_id, sector_id, turn_id, attempt_id, phase, member_id, provider_id, model_id,
					input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens,
					cost_usd, duration_ms, generation_ms, timed_output_tokens, provider_call_id, usage_available, pricing_unknown_tokens, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				sample.campaignId,
				sample.sectorId ?? null,
				sample.turnId ?? null,
				sample.attemptId,
				sample.phase,
				sample.memberId,
				sample.providerId,
				sample.modelId,
				Math.max(0, Math.round(sample.inputTokens)),
				Math.max(0, Math.round(sample.cacheReadTokens)),
				Math.max(0, Math.round(sample.cacheWriteTokens)),
				Math.max(0, Math.round(sample.outputTokens)),
				Math.max(0, Math.round(sample.totalTokens)),
				Math.max(0, Number(sample.costUsd) || 0),
				sample.durationMs !== undefined ? Math.max(0, Math.round(sample.durationMs)) : null,
				sample.generationMs !== undefined ? Math.max(0, Math.round(sample.generationMs)) : null,
				sample.timedOutputTokens !== undefined ? Math.max(0, Math.round(sample.timedOutputTokens)) : null,
				sample.providerCallId ?? null,
				usageAvailable,
				sample.pricingUnknownTokens ?? null,
				now,
			);
		return Number(res.changes) > 0;
	}

	recordSectorChangedFiles(campaignId: string, sectorId: string, relPaths: readonly string[]): string[] {
		return this.runInTransaction(() => {
			const now = new Date().toISOString();
			const stmt = this.db.prepare(
				`INSERT INTO campaign_sector_files (campaign_id, sector_id, rel_path, updated_at)
				VALUES (?, ?, ?, ?)
				ON CONFLICT(campaign_id, sector_id, rel_path) DO UPDATE SET updated_at = excluded.updated_at`,
			);
			for (const rawPath of relPaths) {
				const norm = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
				if (!norm) continue;
				stmt.run(campaignId, sectorId, norm, now);
			}
			const rows = this.db
				.prepare(
					"SELECT rel_path FROM campaign_sector_files WHERE campaign_id = ? AND sector_id = ? ORDER BY rel_path ASC",
				)
				.all(campaignId, sectorId) as unknown as Array<{ rel_path: string }>;
			return rows.map((r) => String(r.rel_path));
		});
	}

	listSectorChangedFilesMap(campaignId: string): Record<string, string[]> {
		const rows = this.db
			.prepare("SELECT sector_id, rel_path FROM campaign_sector_files WHERE campaign_id = ? ORDER BY rel_path ASC")
			.all(campaignId) as unknown as Array<{ sector_id: string; rel_path: string }>;
		const out: Record<string, string[]> = {};
		for (const row of rows) {
			const sec = String(row.sector_id);
			const list = out[sec] ?? [];
			list.push(String(row.rel_path));
			out[sec] = list;
		}
		return out;
	}

	getModuleTelemetryList(campaignId: string): ModuleTelemetry[] {
		const sectors = this.listSectors(campaignId);
		const sectorStatusById = new Map<string, SectorStatus>(sectors.map((s) => [s.sectorId, s.status]));
		const usageRows = this.db
			.prepare(
				`SELECT sector_id, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
					cost_usd, duration_ms, usage_available
				FROM campaign_usage_samples WHERE campaign_id = ? AND sector_id IS NOT NULL`,
			)
			.all(campaignId) as unknown as Array<{
			sector_id: string;
			input_tokens: number;
			cache_read_tokens: number;
			cache_write_tokens: number;
			output_tokens: number;
			cost_usd: number;
			duration_ms: number | null;
			usage_available: number | null;
		}>;

		const usageBySector = new Map<
			string,
			{
				elapsedMs: number;
				availableRows: number;
				input: number;
				cachedInput: number;
				cacheWrite: number;
				output: number;
				costUsd: number;
			}
		>();
		for (const row of usageRows) {
			const sid = String(row.sector_id);
			const acc = usageBySector.get(sid) ?? {
				elapsedMs: 0,
				availableRows: 0,
				input: 0,
				cachedInput: 0,
				cacheWrite: 0,
				output: 0,
				costUsd: 0,
			};
			acc.elapsedMs += Math.max(0, Number(row.duration_ms) || 0);
			if (Number(row.usage_available ?? 1) === 1) {
				acc.availableRows += 1;
				acc.input += Math.max(0, Number(row.input_tokens) || 0);
				acc.cachedInput += Math.max(0, Number(row.cache_read_tokens) || 0);
				acc.cacheWrite += Math.max(0, Number(row.cache_write_tokens) || 0);
				acc.output += Math.max(0, Number(row.output_tokens) || 0);
				acc.costUsd += Math.max(0, Number(row.cost_usd) || 0);
			}
			usageBySector.set(sid, acc);
		}

		const findings = this.listFindings(campaignId);
		const defectStatesBySector = new Map<string, Map<string, { hasOpen: boolean; hasRepaired: boolean }>>();
		for (const finding of findings) {
			let perDefect = defectStatesBySector.get(finding.sectorId);
			if (!perDefect) {
				perDefect = new Map();
				defectStatesBySector.set(finding.sectorId, perDefect);
			}
			const defectKey = finding.fingerprint || finding.findingId;
			const st = perDefect.get(defectKey) ?? { hasOpen: false, hasRepaired: false };
			if (finding.status === "open") {
				st.hasOpen = true;
			} else if (finding.status === "repaired") {
				st.hasRepaired = true;
			}
			perDefect.set(defectKey, st);
		}

		const filesMap = this.listSectorChangedFilesMap(campaignId);
		const orderedIds: string[] = [];
		const seen = new Set<string>();
		for (const sec of sectors) {
			seen.add(sec.sectorId);
			orderedIds.push(sec.sectorId);
		}
		const extraIds = [...new Set([...usageBySector.keys(), ...defectStatesBySector.keys(), ...Object.keys(filesMap)])]
			.filter((id) => !seen.has(id))
			.sort();
		orderedIds.push(...extraIds);

		return orderedIds.map((moduleId) => {
			const u = usageBySector.get(moduleId);
			const defectMap = defectStatesBySector.get(moduleId);
			let bugsFound = 0;
			let bugsRepaired = 0;
			if (defectMap) {
				bugsFound = defectMap.size;
				for (const st of defectMap.values()) {
					if (st.hasRepaired && !st.hasOpen) {
						bugsRepaired += 1;
					}
				}
			}
			const hasUsage = Boolean(u && u.availableRows > 0);
			const eligible = u && hasUsage ? u.input + u.cachedInput + u.cacheWrite : null;
			return {
				campaignId,
				moduleId,
				status: sectorStatusById.get(moduleId) ?? "pending",
				elapsedMs: u?.elapsedMs ?? 0,
				inputTokens: hasUsage && u ? u.input : null,
				outputTokens: hasUsage && u ? u.output : null,
				cachedInputTokens: hasUsage && u ? u.cachedInput : null,
				cacheEligibleInputTokens: eligible,
				cacheHitPct:
					eligible !== null && eligible > 0 && u ? computeCacheHitPct(u.input, u.cachedInput, u.cacheWrite) : null,
				costUsd: hasUsage && u ? Number(u.costUsd.toFixed(6)) : null,
				bugsFound,
				bugsRepaired,
				changedFiles: filesMap[moduleId] ?? [],
			};
		});
	}

	getModuleTelemetry(campaignId: string, moduleId: string): ModuleTelemetry | undefined {
		return this.getModuleTelemetryList(campaignId).find((m) => m.moduleId === moduleId);
	}

	private aggregateUsageRows(
		rows: Array<{
			input_tokens: number;
			cache_read_tokens: number;
			cache_write_tokens: number;
			output_tokens: number;
			total_tokens: number;
			cost_usd: number;
			pricing_unknown_tokens?: number | null;
			duration_ms: number | null;
			generation_ms: number | null;
			timed_output_tokens: number | null;
		}>,
		wallDurationMs?: number,
	): CampaignUsageSummary {
		let inputTokens = 0;
		let cacheReadTokens = 0;
		let cacheWriteTokens = 0;
		let outputTokens = 0;
		let totalTokens = 0;
		let totalCostUsd = 0;
		let pricingUnknownTokens = 0;
		let totalDurationMs = 0;
		let totalGenerationMs = 0;
		let timedOutputTokens = 0;

		for (const row of rows) {
			inputTokens += Number(row.input_tokens) || 0;
			cacheReadTokens += Number(row.cache_read_tokens) || 0;
			cacheWriteTokens += Number(row.cache_write_tokens) || 0;
			outputTokens += Number(row.output_tokens) || 0;
			totalTokens += Number(row.total_tokens) || 0;
			totalCostUsd += Number(row.cost_usd) || 0;
			pricingUnknownTokens += row.pricing_unknown_tokens ?? (row.cost_usd > 0 ? 0 : row.total_tokens);
			totalDurationMs += Number(row.duration_ms) || 0;
			const genMs = Number(row.generation_ms) || 0;
			const timedOut = Number(row.timed_output_tokens) || 0;
			if (genMs >= 100 && timedOut > 0) {
				totalGenerationMs += genMs;
				timedOutputTokens += timedOut;
			}
		}

		return {
			steps: rows.length,
			pricingUnknownTokens,
			inputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			outputTokens,
			totalTokens,
			cacheHitPct: computeCacheHitPct(inputTokens, cacheReadTokens, cacheWriteTokens),
			totalCostUsd: Number(totalCostUsd.toFixed(6)),
			totalDurationMs,
			totalGenerationMs,
			timedOutputTokens,
			avgTokensPerSec: computeTokensPerSec(timedOutputTokens, totalGenerationMs),
			...(wallDurationMs !== undefined ? { wallDurationMs } : {}),
		};
	}

	getCampaignUsageSummary(campaignId: string): CampaignUsageSummary {
		const rows = this.db
			.prepare(
				`SELECT input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens,
					cost_usd, pricing_unknown_tokens, duration_ms, generation_ms, timed_output_tokens
				FROM campaign_usage_samples WHERE campaign_id = ?`,
			)
			.all(campaignId) as unknown as Array<{
			input_tokens: number;
			cache_read_tokens: number;
			cache_write_tokens: number;
			output_tokens: number;
			total_tokens: number;
			cost_usd: number;
			duration_ms: number | null;
			generation_ms: number | null;
			timed_output_tokens: number | null;
		}>;

		const meta = this.getCampaignM2Meta(campaignId);
		const campaignRow = this.db.prepare("SELECT status FROM campaigns WHERE id = ?").get(campaignId) as
			| { status: CampaignStatus }
			| undefined;
		let wallDurationMs: number | undefined;
		if (meta?.startedAt) {
			const startMs = Date.parse(meta.startedAt);
			if (Number.isFinite(startMs)) {
				const endMs = meta.completedAt
					? Date.parse(meta.completedAt)
					: campaignRow && ["scouting", "awaiting_blueprint", "running", "verifying"].includes(campaignRow.status)
						? Date.now()
						: Number.NaN;
				if (Number.isFinite(endMs)) {
					wallDurationMs = Math.max(0, Math.round(endMs - startMs));
				}
			}
		}
		return this.aggregateUsageRows(rows, wallDurationMs);
	}

	getSectorUsageMap(campaignId: string): Record<string, CampaignUsageSummary> {
		const rows = this.db
			.prepare(
				`SELECT sector_id, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens,
					cost_usd, pricing_unknown_tokens, duration_ms, generation_ms, timed_output_tokens
				FROM campaign_usage_samples WHERE campaign_id = ? AND sector_id IS NOT NULL`,
			)
			.all(campaignId) as unknown as Array<{
			sector_id: string;
			input_tokens: number;
			cache_read_tokens: number;
			cache_write_tokens: number;
			output_tokens: number;
			total_tokens: number;
			cost_usd: number;
			duration_ms: number | null;
			generation_ms: number | null;
			timed_output_tokens: number | null;
		}>;

		const bySector = new Map<string, typeof rows>();
		for (const row of rows) {
			const list = bySector.get(row.sector_id) ?? [];
			list.push(row);
			bySector.set(row.sector_id, list);
		}
		const result: Record<string, CampaignUsageSummary> = {};
		for (const [sectorId, list] of bySector.entries()) {
			result[sectorId] = this.aggregateUsageRows(list);
		}
		return result;
	}

	getPhaseUsageMap(campaignId: string): Partial<Record<CampaignPhaseName, CampaignUsageSummary>> {
		const rows = this.db
			.prepare(
				`SELECT phase, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens,
					cost_usd, pricing_unknown_tokens, duration_ms, generation_ms, timed_output_tokens
				FROM campaign_usage_samples WHERE campaign_id = ?`,
			)
			.all(campaignId) as unknown as Array<{
			phase: CampaignPhaseName;
			input_tokens: number;
			cache_read_tokens: number;
			cache_write_tokens: number;
			output_tokens: number;
			total_tokens: number;
			cost_usd: number;
			duration_ms: number | null;
			generation_ms: number | null;
			timed_output_tokens: number | null;
		}>;

		const byPhase = new Map<CampaignPhaseName, typeof rows>();
		for (const row of rows) {
			const list = byPhase.get(row.phase) ?? [];
			list.push(row);
			byPhase.set(row.phase, list);
		}
		const result: Partial<Record<CampaignPhaseName, CampaignUsageSummary>> = {};
		for (const [phase, list] of byPhase.entries()) {
			result[phase] = this.aggregateUsageRows(list);
		}
		return result;
	}

	getTurnUsageMap(campaignId: string): Record<string, CampaignUsageSummary> {
		const rows = this.db
			.prepare(
				`SELECT turn_id, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens,
					cost_usd, pricing_unknown_tokens, duration_ms, generation_ms, timed_output_tokens
				FROM campaign_usage_samples WHERE campaign_id = ? AND turn_id IS NOT NULL`,
			)
			.all(campaignId) as unknown as Array<{
			turn_id: string;
			input_tokens: number;
			cache_read_tokens: number;
			cache_write_tokens: number;
			output_tokens: number;
			total_tokens: number;
			cost_usd: number;
			duration_ms: number | null;
			generation_ms: number | null;
			timed_output_tokens: number | null;
		}>;

		const byTurn = new Map<string, typeof rows>();
		for (const row of rows) {
			const list = byTurn.get(row.turn_id) ?? [];
			list.push(row);
			byTurn.set(row.turn_id, list);
		}
		const result: Record<string, CampaignUsageSummary> = {};
		for (const [turnId, list] of byTurn.entries()) {
			result[turnId] = this.aggregateUsageRows(list);
		}
		return result;
	}

	private mapCampaignTurnRow(row: Record<string, unknown>): CampaignTurnRecord {
		return {
			turnId: String(row.turn_id),
			campaignId: String(row.campaign_id),
			...(row.client_turn_id ? { clientTurnId: String(row.client_turn_id) } : {}),
			turnIndex: Number(row.turn_index),
			intent: String(row.intent) as CampaignTurnRecord["intent"],
			detectedIntent: String(row.detected_intent) as "question" | "change",
			text: String(row.text),
			baseRevision: Number(row.base_revision),
			...(row.result_revision !== null && row.result_revision !== undefined
				? { resultRevision: Number(row.result_revision) }
				: {}),
			status: String(row.status) as CampaignTurnStatus,
			...(row.assistant_response ? { assistantResponse: String(row.assistant_response) } : {}),
			...(row.delivery_json ? { delivery: JSON.parse(String(row.delivery_json)) as TurnDeliverySummary } : {}),
			...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
			createdAt: String(row.created_at),
			...(row.completed_at ? { completedAt: String(row.completed_at) } : {}),
		};
	}

	listCampaignTurns(campaignId: string): CampaignTurnRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM campaign_turns WHERE campaign_id = ? ORDER BY turn_index ASC, rowid ASC")
			.all(campaignId) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapCampaignTurnRow(r));
	}

	getCampaignTurn(turnId: string): CampaignTurnRecord | undefined {
		const row = this.db.prepare("SELECT * FROM campaign_turns WHERE turn_id = ?").get(turnId) as unknown as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapCampaignTurnRow(row) : undefined;
	}

	getCampaignTurnByClientId(campaignId: string, clientTurnId: string): CampaignTurnRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM campaign_turns WHERE campaign_id = ? AND client_turn_id = ?")
			.get(campaignId, clientTurnId) as unknown as Record<string, unknown> | undefined;
		return row ? this.mapCampaignTurnRow(row) : undefined;
	}

	insertCampaignTurn(turn: CampaignTurnRecord): CampaignTurnRecord {
		this.db
			.prepare(
				`INSERT INTO campaign_turns (
					turn_id, campaign_id, client_turn_id, turn_index, intent, detected_intent, text,
					base_revision, result_revision, status, assistant_response, delivery_json, error_message, created_at, completed_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				turn.turnId,
				turn.campaignId,
				turn.clientTurnId ?? null,
				turn.turnIndex,
				turn.intent,
				turn.detectedIntent,
				turn.text,
				turn.baseRevision,
				turn.resultRevision ?? null,
				turn.status,
				turn.assistantResponse ?? null,
				turn.delivery ? JSON.stringify(turn.delivery) : null,
				turn.errorMessage ?? null,
				turn.createdAt,
				turn.completedAt ?? null,
			);
		return this.getCampaignTurn(turn.turnId)!;
	}

	updateCampaignTurn(
		turnId: string,
		patch: Partial<
			Pick<
				CampaignTurnRecord,
				"intent" | "status" | "resultRevision" | "assistantResponse" | "delivery" | "errorMessage" | "completedAt"
			>
		>,
	): CampaignTurnRecord {
		const cur = this.getCampaignTurn(turnId);
		if (!cur) {
			throw new Error(`Campaign turn not found: ${turnId}`);
		}
		const hasKey = (k: keyof typeof patch): boolean => Object.hasOwn(patch, k);
		const intent = patch.intent ?? cur.intent;
		const status = patch.status ?? cur.status;
		const resultRevision = hasKey("resultRevision") ? (patch.resultRevision ?? null) : (cur.resultRevision ?? null);
		const assistantResponse = hasKey("assistantResponse")
			? (patch.assistantResponse ?? null)
			: (cur.assistantResponse ?? null);
		const deliveryJson = hasKey("delivery")
			? patch.delivery
				? JSON.stringify(patch.delivery)
				: null
			: cur.delivery
				? JSON.stringify(cur.delivery)
				: null;
		const errorMessage = hasKey("errorMessage") ? (patch.errorMessage ?? null) : (cur.errorMessage ?? null);
		const completedAt = hasKey("completedAt") ? (patch.completedAt ?? null) : (cur.completedAt ?? null);
		this.db
			.prepare(
				`UPDATE campaign_turns
				SET intent = ?, status = ?, result_revision = ?, assistant_response = ?, delivery_json = ?, error_message = ?, completed_at = ?
				WHERE turn_id = ?`,
			)
			.run(intent, status, resultRevision, assistantResponse, deliveryJson, errorMessage, completedAt, turnId);
		return this.getCampaignTurn(turnId)!;
	}

	private buildInitialTurnFallback(campaign: CampaignRecord): CampaignTurnRecord {
		const statusMap: Record<CampaignStatus, CampaignTurnStatus> = {
			draft: "running",
			scouting: "running",
			awaiting_blueprint: "running",
			running: "running",
			verifying: "running",
			completed: "completed",
			failed: "failed",
			cancelled: "cancelled",
			interrupted: "failed",
		};
		return {
			turnId: `trn_${campaign.id}_1`,
			campaignId: campaign.id,
			turnIndex: 1,
			intent: "initial",
			detectedIntent: "change",
			text: campaign.goal,
			baseRevision: 0,
			...(campaign.revision > 0 || campaign.status === "completed" ? { resultRevision: campaign.revision } : {}),
			status: statusMap[campaign.status],
			...(campaign.errorMessage ? { errorMessage: campaign.errorMessage } : {}),
			createdAt: campaign.startedAt ?? campaign.createdAt,
			...(campaign.completedAt ? { completedAt: campaign.completedAt } : {}),
		};
	}

	ensureInitialCampaignTurn(campaign: CampaignRecord): CampaignTurnRecord {
		const existing = this.listCampaignTurns(campaign.id);
		if (existing.length > 0) {
			return existing[0]!;
		}
		return this.insertCampaignTurn(this.buildInitialTurnFallback(campaign));
	}

	isBarracksSeeded(): boolean {
		const row = this.db.prepare("SELECT value FROM meta WHERE key = 'barracks_seeded'").get() as
			| { value: string }
			| undefined;
		return row?.value === "1";
	}

	markBarracksSeeded(): void {
		this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('barracks_seeded', '1')").run();
	}

	listBarracksMembers(): SquadMemberProfile[] {
		const rows = this.db
			.prepare("SELECT profile_json FROM barracks_members ORDER BY sort_order ASC, rowid ASC")
			.all() as unknown as Array<{ profile_json: string }>;
		return rows.map((r) => JSON.parse(r.profile_json) as SquadMemberProfile);
	}

	upsertBarracksMember(member: SquadMemberProfile, sortOrder?: number): void {
		const now = new Date().toISOString();
		this.runInTransaction(() => {
			let resolvedOrder = sortOrder;
			if (resolvedOrder === undefined) {
				const existing = this.db.prepare("SELECT sort_order FROM barracks_members WHERE id = ?").get(member.id) as
					| { sort_order: number }
					| undefined;
				if (existing) {
					resolvedOrder = existing.sort_order;
				} else {
					const maxRow = this.db.prepare("SELECT MAX(sort_order) as max_order FROM barracks_members").get() as
						| { max_order: number | null }
						| undefined;
					resolvedOrder = (maxRow?.max_order ?? -1) + 1;
				}
			}
			this.db
				.prepare(
					"INSERT OR REPLACE INTO barracks_members (id, profile_json, sort_order, updated_at) VALUES (?, ?, ?, ?)",
				)
				.run(member.id, JSON.stringify(member), resolvedOrder, now);
		});
	}

	removeBarracksMember(id: string): boolean {
		const info = this.db.prepare("DELETE FROM barracks_members WHERE id = ?").run(id);
		return Number(info.changes) > 0;
	}

	replaceBarracksMembers(members: readonly SquadMemberProfile[]): void {
		const now = new Date().toISOString();
		this.runInTransaction(() => {
			this.db.prepare("DELETE FROM barracks_members").run();
			const stmt = this.db.prepare(
				"INSERT INTO barracks_members (id, profile_json, sort_order, updated_at) VALUES (?, ?, ?, ?)",
			);
			members.forEach((member, idx) => {
				stmt.run(member.id, JSON.stringify(member), idx, now);
			});
		});
	}

	private mapDecisionRow(row: Record<string, unknown>): DecisionCard {
		return {
			decisionId: String(row.decision_id),
			campaignId: String(row.campaign_id),
			kind: row.kind as DecisionCard["kind"],
			title: String(row.title),
			summary: String(row.summary),
			...(row.sector_id ? { sectorId: String(row.sector_id) } : {}),
			expectedRevision: Number(row.expected_revision),
			actionDigest: String(row.action_digest),
			options: JSON.parse(String(row.options_json)) as DecisionCard["options"],
			status: row.status as DecisionCard["status"],
			...(row.chosen_option_id ? { chosenOptionId: String(row.chosen_option_id) } : {}),
			createdAt: String(row.created_at),
			...(row.resolved_at ? { resolvedAt: String(row.resolved_at) } : {}),
		};
	}

	insertDecision(card: DecisionCard): void {
		this.db
			.prepare(
				`INSERT INTO decisions (
					decision_id, campaign_id, kind, title, summary, sector_id,
					expected_revision, action_digest, options_json, status,
					chosen_option_id, created_at, resolved_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				card.decisionId,
				card.campaignId,
				card.kind,
				card.title,
				card.summary,
				card.sectorId ?? null,
				card.expectedRevision,
				card.actionDigest,
				JSON.stringify(card.options),
				card.status,
				card.chosenOptionId ?? null,
				card.createdAt,
				card.resolvedAt ?? null,
			);
	}

	getDecision(decisionId: string): DecisionCard | undefined {
		const row = this.db.prepare("SELECT * FROM decisions WHERE decision_id = ?").get(decisionId) as unknown as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapDecisionRow(row) : undefined;
	}

	listDecisions(campaignId: string): DecisionCard[] {
		const rows = this.db
			.prepare("SELECT * FROM decisions WHERE campaign_id = ? ORDER BY rowid ASC")
			.all(campaignId) as unknown as Array<Record<string, unknown>>;
		return rows.map((row) => this.mapDecisionRow(row));
	}

	resolveDecisionAtomic(params: {
		campaignId: string;
		decisionId: string;
		expectedRevision: number;
		chosenOptionId: string;
		idempotencyKey?: string;
	}): { status: "resolved" | "idempotent_replay"; decision: DecisionCard } {
		const txResult = this.runInTransaction<
			| { outcome: "resolved" | "idempotent_replay"; decision: DecisionCard }
			| { outcome: "not_found" }
			| { outcome: "invalid"; message: string }
			| { outcome: "conflict"; message: string; expiredDecision?: DecisionCard }
		>(() => {
			const decision = this.getDecision(params.decisionId);
			if (!decision || decision.campaignId !== params.campaignId) {
				return { outcome: "not_found" };
			}

			if (params.idempotencyKey) {
				const idemRow = this.db
					.prepare(
						"SELECT chosen_option_id FROM decision_idempotency WHERE decision_id = ? AND idempotency_key = ?",
					)
					.get(params.decisionId, params.idempotencyKey) as { chosen_option_id: string } | undefined;
				if (idemRow) {
					if (idemRow.chosen_option_id === params.chosenOptionId) {
						return { outcome: "idempotent_replay", decision };
					}
					return {
						outcome: "conflict",
						message: "Idempotency key already used with a different option",
					};
				}
			}

			if (decision.status !== "pending") {
				return { outcome: "conflict", message: `Decision is already ${decision.status}` };
			}

			if (!decision.options.some((o) => o.id === params.chosenOptionId)) {
				return { outcome: "invalid", message: `Unknown option "${params.chosenOptionId}"` };
			}

			const campaign = this.getCampaign(params.campaignId);
			if (!campaign) {
				return { outcome: "not_found" };
			}

			const now = new Date().toISOString();
			if (campaign.revision !== params.expectedRevision || decision.expectedRevision !== params.expectedRevision) {
				let expiredDecision: DecisionCard | undefined;
				if (campaign.revision !== decision.expectedRevision) {
					this.db
						.prepare(
							"UPDATE decisions SET status = 'expired', resolved_at = ? WHERE decision_id = ? AND status = 'pending'",
						)
						.run(now, params.decisionId);
					expiredDecision = this.getDecision(params.decisionId);
				}
				return {
					outcome: "conflict",
					message: `Stale revision (expected ${params.expectedRevision}, decision ${decision.expectedRevision}, live ${campaign.revision})`,
					...(expiredDecision ? { expiredDecision } : {}),
				};
			}

			const updateResult = this.db
				.prepare(
					"UPDATE decisions SET status = 'resolved', chosen_option_id = ?, resolved_at = ? WHERE decision_id = ? AND status = 'pending'",
				)
				.run(params.chosenOptionId, now, params.decisionId);
			if (updateResult.changes === 0) {
				return { outcome: "conflict", message: "Decision is no longer pending" };
			}

			if (params.idempotencyKey) {
				this.db
					.prepare(
						"INSERT INTO decision_idempotency (campaign_id, decision_id, idempotency_key, chosen_option_id, resolved_at) VALUES (?, ?, ?, ?, ?)",
					)
					.run(params.campaignId, params.decisionId, params.idempotencyKey, params.chosenOptionId, now);
			}

			return {
				outcome: "resolved",
				decision: this.getDecision(params.decisionId)!,
			};
		});

		if (txResult.outcome === "not_found") {
			throw new Error("DECISION_NOT_FOUND");
		}
		if (txResult.outcome === "invalid") {
			throw new Error(`DECISION_INVALID:${txResult.message}`);
		}
		if (txResult.outcome === "conflict") {
			const err = new Error(`DECISION_CONFLICT:${txResult.message}`) as Error & { expiredDecision?: DecisionCard };
			if (txResult.expiredDecision) {
				err.expiredDecision = txResult.expiredDecision;
			}
			throw err;
		}
		return {
			status: txResult.outcome,
			decision: txResult.decision,
		};
	}

	expirePendingDecisions(campaignId: string, terminalStatus: "expired" | "cancelled" = "cancelled"): DecisionCard[] {
		return this.runInTransaction(() => {
			const pending = this.db
				.prepare("SELECT decision_id FROM decisions WHERE campaign_id = ? AND status = 'pending'")
				.all(campaignId) as unknown as Array<{ decision_id: string }>;
			if (pending.length === 0) {
				return [];
			}
			const now = new Date().toISOString();
			this.db
				.prepare("UPDATE decisions SET status = ?, resolved_at = ? WHERE campaign_id = ? AND status = 'pending'")
				.run(terminalStatus, now, campaignId);
			return pending.map((p) => this.getDecision(p.decision_id)!).filter(Boolean);
		});
	}

	expireDecisionById(
		decisionId: string,
		terminalStatus: "expired" | "cancelled" = "cancelled",
	): DecisionCard | undefined {
		return this.runInTransaction(() => {
			const existing = this.getDecision(decisionId);
			if (!existing || existing.status !== "pending") {
				return undefined;
			}
			const now = new Date().toISOString();
			this.db
				.prepare("UPDATE decisions SET status = ?, resolved_at = ? WHERE decision_id = ? AND status = 'pending'")
				.run(terminalStatus, now, decisionId);
			return this.getDecision(decisionId);
		});
	}

	private mapFindingRow(row: Record<string, unknown>): VerificationFinding {
		const rawRefs = row.evidence_refs_json
			? (JSON.parse(String(row.evidence_refs_json)) as RedBlueEvidenceRef[])
			: undefined;
		const evidenceLegacyUnknown = !rawRefs && (!row.evidence || !String(row.evidence).trim());
		return {
			findingId: String(row.finding_id),
			campaignId: String(row.campaign_id ?? row.thread_id ?? ""),
			wave: Number(row.wave) as 1 | 2 | 3,
			severity: row.severity as VerificationFinding["severity"],
			...(isRedAuditCategory(row.category) ? { category: row.category } : {}),
			fingerprint: String(row.fingerprint),
			revision: Number(row.revision),
			sectorId: String(row.sector_id),
			filePath: String(row.file_path),
			...(row.line_start !== null && row.line_start !== undefined ? { lineStart: Number(row.line_start) } : {}),
			...(row.line_end !== null && row.line_end !== undefined ? { lineEnd: Number(row.line_end) } : {}),
			summary: String(row.summary),
			evidence: String(row.evidence),
			...(row.verifier_cmd ? { verifierCmd: String(row.verifier_cmd) } : {}),
			status: row.status as VerificationFinding["status"],
			...(row.issue_key ? { issueKey: String(row.issue_key) } : {}),
			...(row.rule_id ? { ruleId: String(row.rule_id) } : {}),
			...(row.source ? { source: String(row.source) as RedBlueWaveSource } : {}),
			...(row.round !== null && row.round !== undefined ? { round: Number(row.round) } : {}),
			...(row.check_run_id ? { checkRunId: String(row.check_run_id) } : {}),
			...(rawRefs ? { evidenceRefs: rawRefs } : {}),
			...(row.verdict ? { verdict: String(row.verdict) as VerificationFinding["verdict"] } : {}),
			...(row.suggested_verifier_cmd ? { suggestedVerifierCmd: String(row.suggested_verifier_cmd) } : {}),
			...(row.clearance_status ? { clearanceStatus: String(row.clearance_status) as RedBlueClearanceStatus } : {}),
			...(row.clearance_note ? { clearanceNote: String(row.clearance_note) } : {}),
			...(row.cleared_at_revision !== null && row.cleared_at_revision !== undefined
				? { clearedAtRevision: Number(row.cleared_at_revision) }
				: {}),
			...(row.cleared_by_check_run_id ? { clearedByCheckRunId: String(row.cleared_by_check_run_id) } : {}),
			...(row.accepted_at ? { acceptedAt: String(row.accepted_at) } : {}),
			...(row.accepted_reason ? { acceptedReason: String(row.accepted_reason) } : {}),
			...(evidenceLegacyUnknown ? { evidenceLegacyUnknown: true } : {}),
		};
	}

	upsertFinding(finding: VerificationFinding): VerificationFinding {
		return this.runInTransaction(() => {
			if (finding.status === "open") {
				const existing = finding.issueKey
					? (this.db
							.prepare(
								"SELECT finding_id FROM findings WHERE campaign_id = ? AND issue_key = ? AND status = 'open' LIMIT 1",
							)
							.get(finding.campaignId, finding.issueKey) as { finding_id: string } | undefined)
					: (this.db
							.prepare(
								"SELECT finding_id FROM findings WHERE campaign_id = ? AND revision = ? AND fingerprint = ? AND status = 'open'",
							)
							.get(finding.campaignId, finding.revision, finding.fingerprint) as
							| { finding_id: string }
							| undefined);
				if (existing) {
					this.db
						.prepare(
							`UPDATE findings
							SET wave = ?, severity = ?, category = COALESCE(?, category), fingerprint = ?, revision = ?, sector_id = ?, file_path = ?, line_start = ?, line_end = ?,
								summary = ?, evidence = ?, verifier_cmd = ?, issue_key = ?, rule_id = ?, source = ?, round = ?,
								check_run_id = ?, evidence_refs_json = ?, verdict = ?, suggested_verifier_cmd = ?,
								clearance_status = ?, clearance_note = ?
							WHERE finding_id = ?`,
						)
						.run(
							finding.wave,
							finding.severity,
							finding.category ?? null,
							finding.fingerprint,
							finding.revision,
							finding.sectorId,
							finding.filePath,
							finding.lineStart ?? null,
							finding.lineEnd ?? null,
							finding.summary,
							finding.evidence,
							finding.verifierCmd ?? null,
							finding.issueKey ?? null,
							finding.ruleId ?? null,
							finding.source ?? null,
							finding.round ?? null,
							finding.checkRunId ?? null,
							finding.evidenceRefs ? JSON.stringify(finding.evidenceRefs) : null,
							finding.verdict ?? null,
							finding.suggestedVerifierCmd ?? null,
							finding.clearanceStatus ?? null,
							finding.clearanceNote ?? null,
							existing.finding_id,
						);
					return { ...finding, findingId: existing.finding_id };
				}
			}
			this.db
				.prepare(
					`INSERT OR REPLACE INTO findings (
						finding_id, campaign_id, wave, severity, category, fingerprint, revision,
						sector_id, file_path, line_start, line_end, summary, evidence, verifier_cmd, status,
						issue_key, rule_id, source, round, check_run_id, evidence_refs_json, verdict,
						suggested_verifier_cmd, clearance_status, clearance_note, cleared_at_revision,
						cleared_by_check_run_id, accepted_at, accepted_reason
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					finding.findingId,
					finding.campaignId,
					finding.wave,
					finding.severity,
					finding.category ?? null,
					finding.fingerprint,
					finding.revision,
					finding.sectorId,
					finding.filePath,
					finding.lineStart ?? null,
					finding.lineEnd ?? null,
					finding.summary,
					finding.evidence,
					finding.verifierCmd ?? null,
					finding.status,
					finding.issueKey ?? null,
					finding.ruleId ?? null,
					finding.source ?? null,
					finding.round ?? null,
					finding.checkRunId ?? null,
					finding.evidenceRefs ? JSON.stringify(finding.evidenceRefs) : null,
					finding.verdict ?? null,
					finding.suggestedVerifierCmd ?? null,
					finding.clearanceStatus ?? null,
					finding.clearanceNote ?? null,
					finding.clearedAtRevision ?? null,
					finding.clearedByCheckRunId ?? null,
					finding.acceptedAt ?? null,
					finding.acceptedReason ?? null,
				);
			return finding;
		});
	}

	listFindings(campaignId: string): VerificationFinding[] {
		const rows = this.db
			.prepare("SELECT * FROM findings WHERE campaign_id = ? ORDER BY rowid ASC")
			.all(campaignId) as unknown as Array<Record<string, unknown>>;
		return rows.map((row) => this.mapFindingRow(row));
	}

	listOpenFindings(campaignId: string, sectorId?: string): VerificationFinding[] {
		const rows = sectorId
			? (this.db
					.prepare(
						"SELECT * FROM findings WHERE campaign_id = ? AND sector_id = ? AND status = 'open' ORDER BY rowid ASC",
					)
					.all(campaignId, sectorId) as unknown as Array<Record<string, unknown>>)
			: (this.db
					.prepare("SELECT * FROM findings WHERE campaign_id = ? AND status = 'open' ORDER BY rowid ASC")
					.all(campaignId) as unknown as Array<Record<string, unknown>>);
		return rows.map((row) => this.mapFindingRow(row));
	}

	markSectorOpenFindingsStatus(
		campaignId: string,
		sectorId: string,
		status: VerificationFinding["status"],
	): VerificationFinding[] {
		return this.runInTransaction(() => {
			const open = this.db
				.prepare("SELECT finding_id FROM findings WHERE campaign_id = ? AND sector_id = ? AND status = 'open'")
				.all(campaignId, sectorId) as unknown as Array<{ finding_id: string }>;
			if (open.length === 0) return [];
			this.db
				.prepare("UPDATE findings SET status = ? WHERE campaign_id = ? AND sector_id = ? AND status = 'open'")
				.run(status, campaignId, sectorId);
			return open
				.map((r) => {
					const row = this.db
						.prepare("SELECT * FROM findings WHERE finding_id = ?")
						.get(r.finding_id) as unknown as Record<string, unknown> | undefined;
					return row ? this.mapFindingRow(row) : undefined;
				})
				.filter((f): f is VerificationFinding => Boolean(f));
		});
	}

	updateCampaignFindingClearance(
		campaignId: string,
		findingId: string,
		patch: {
			status: VerificationFinding["status"];
			clearanceStatus: RedBlueClearanceStatus;
			clearanceNote?: string;
			clearedAtRevision?: number;
			clearedByCheckRunId?: string;
			acceptedAt?: string;
			acceptedReason?: string;
		},
	): VerificationFinding | undefined {
		return this.runInTransaction(() => {
			const res = this.db
				.prepare(
					`UPDATE findings
					SET status = ?, clearance_status = ?, clearance_note = ?, cleared_at_revision = ?,
						cleared_by_check_run_id = ?, accepted_at = ?, accepted_reason = ?
					WHERE campaign_id = ? AND finding_id = ?`,
				)
				.run(
					patch.status,
					patch.clearanceStatus,
					patch.clearanceNote ?? null,
					patch.clearedAtRevision ?? null,
					patch.clearedByCheckRunId ?? null,
					patch.acceptedAt ?? null,
					patch.acceptedReason ?? null,
					campaignId,
					findingId,
				);
			if (Number(res.changes) === 0) return undefined;
			const row = this.db
				.prepare("SELECT * FROM findings WHERE campaign_id = ? AND finding_id = ?")
				.get(campaignId, findingId) as unknown as Record<string, unknown> | undefined;
			return row ? this.mapFindingRow(row) : undefined;
		});
	}

	deleteCampaignFinding(campaignId: string, findingId: string): boolean {
		const res = this.db
			.prepare("DELETE FROM findings WHERE campaign_id = ? AND finding_id = ?")
			.run(campaignId, findingId);
		return Number(res.changes) > 0;
	}

	upsertThreadFinding(threadId: string, finding: VerificationFinding): VerificationFinding {
		const now = new Date().toISOString();
		return this.runInTransaction(() => {
			if (finding.status === "open") {
				const existing = finding.issueKey
					? (this.db
							.prepare(
								"SELECT finding_id, created_at FROM thread_findings WHERE thread_id = ? AND issue_key = ? AND status = 'open' LIMIT 1",
							)
							.get(threadId, finding.issueKey) as { finding_id: string; created_at: string } | undefined)
					: (this.db
							.prepare(
								"SELECT finding_id, created_at FROM thread_findings WHERE thread_id = ? AND revision = ? AND fingerprint = ? AND status = 'open' LIMIT 1",
							)
							.get(threadId, finding.revision, finding.fingerprint) as
							| { finding_id: string; created_at: string }
							| undefined);
				if (existing) {
					this.db
						.prepare(
							`UPDATE thread_findings
							SET wave = ?, severity = ?, category = COALESCE(?, category), fingerprint = ?, revision = ?, sector_id = ?, file_path = ?, line_start = ?, line_end = ?,
								summary = ?, evidence = ?, verifier_cmd = ?, issue_key = ?, rule_id = ?, source = ?, round = ?,
								check_run_id = ?, evidence_refs_json = ?, verdict = ?, suggested_verifier_cmd = ?,
								clearance_status = ?, clearance_note = ?, updated_at = ?
							WHERE finding_id = ?`,
						)
						.run(
							finding.wave,
							finding.severity,
							finding.category ?? null,
							finding.fingerprint,
							finding.revision,
							finding.sectorId,
							finding.filePath,
							finding.lineStart ?? null,
							finding.lineEnd ?? null,
							finding.summary,
							finding.evidence,
							finding.verifierCmd ?? null,
							finding.issueKey ?? null,
							finding.ruleId ?? null,
							finding.source ?? null,
							finding.round ?? null,
							finding.checkRunId ?? null,
							finding.evidenceRefs ? JSON.stringify(finding.evidenceRefs) : null,
							finding.verdict ?? null,
							finding.suggestedVerifierCmd ?? null,
							finding.clearanceStatus ?? null,
							finding.clearanceNote ?? null,
							now,
							existing.finding_id,
						);
					return (
						this.getThreadFinding(threadId, existing.finding_id) ?? { ...finding, findingId: existing.finding_id }
					);
				}
			}
			this.db
				.prepare(
					`INSERT OR REPLACE INTO thread_findings (
						finding_id, thread_id, wave, severity, category, fingerprint, revision, sector_id, file_path, line_start, line_end,
						summary, evidence, verifier_cmd, status, issue_key, rule_id, source, round, check_run_id, evidence_refs_json,
						verdict, suggested_verifier_cmd, clearance_status, clearance_note, cleared_at_revision, cleared_by_check_run_id,
						accepted_at, accepted_reason, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					finding.findingId,
					threadId,
					finding.wave,
					finding.severity,
					finding.category ?? null,
					finding.fingerprint,
					finding.revision,
					finding.sectorId,
					finding.filePath,
					finding.lineStart ?? null,
					finding.lineEnd ?? null,
					finding.summary,
					finding.evidence,
					finding.verifierCmd ?? null,
					finding.status,
					finding.issueKey ?? null,
					finding.ruleId ?? null,
					finding.source ?? null,
					finding.round ?? null,
					finding.checkRunId ?? null,
					finding.evidenceRefs ? JSON.stringify(finding.evidenceRefs) : null,
					finding.verdict ?? null,
					finding.suggestedVerifierCmd ?? null,
					finding.clearanceStatus ?? null,
					finding.clearanceNote ?? null,
					finding.clearedAtRevision ?? null,
					finding.clearedByCheckRunId ?? null,
					finding.acceptedAt ?? null,
					finding.acceptedReason ?? null,
					now,
					now,
				);
			return this.getThreadFinding(threadId, finding.findingId) ?? { ...finding, campaignId: threadId };
		});
	}

	getThreadFinding(threadId: string, findingId: string): VerificationFinding | undefined {
		const row = this.db
			.prepare("SELECT * FROM thread_findings WHERE thread_id = ? AND finding_id = ?")
			.get(threadId, findingId) as unknown as Record<string, unknown> | undefined;
		return row ? this.mapFindingRow(row) : undefined;
	}

	listThreadFindings(threadId: string): VerificationFinding[] {
		const rows = this.db
			.prepare("SELECT * FROM thread_findings WHERE thread_id = ? ORDER BY rowid ASC")
			.all(threadId) as unknown as Array<Record<string, unknown>>;
		return rows.map((row) => this.mapFindingRow(row));
	}

	listOpenThreadFindings(threadId: string): VerificationFinding[] {
		const rows = this.db
			.prepare("SELECT * FROM thread_findings WHERE thread_id = ? AND status = 'open' ORDER BY rowid ASC")
			.all(threadId) as unknown as Array<Record<string, unknown>>;
		return rows.map((row) => this.mapFindingRow(row));
	}

	updateThreadFindingClearance(
		threadId: string,
		findingId: string,
		patch: {
			status: VerificationFinding["status"];
			clearanceStatus: RedBlueClearanceStatus;
			clearanceNote?: string;
			clearedAtRevision?: number;
			clearedByCheckRunId?: string;
			acceptedAt?: string;
			acceptedReason?: string;
		},
	): VerificationFinding | undefined {
		const now = new Date().toISOString();
		return this.runInTransaction(() => {
			const res = this.db
				.prepare(
					`UPDATE thread_findings
					SET status = ?, clearance_status = ?, clearance_note = ?, cleared_at_revision = ?,
						cleared_by_check_run_id = ?, accepted_at = ?, accepted_reason = ?, updated_at = ?
					WHERE thread_id = ? AND finding_id = ?`,
				)
				.run(
					patch.status,
					patch.clearanceStatus,
					patch.clearanceNote ?? null,
					patch.clearedAtRevision ?? null,
					patch.clearedByCheckRunId ?? null,
					patch.acceptedAt ?? null,
					patch.acceptedReason ?? null,
					now,
					threadId,
					findingId,
				);
			if (Number(res.changes) === 0) return undefined;
			return this.getThreadFinding(threadId, findingId);
		});
	}

	private mapRedBlueCheckRunRow(row: Record<string, unknown>): RedBlueCheckRun {
		return {
			...(row.audit_json ? JSON.parse(String(row.audit_json)) : {}),
			checkRunId: String(row.check_run_id),
			conversationId: String(row.conversation_id),
			reviewRunId: String(row.review_run_id),
			round: Number(row.round),
			revision: Number(row.revision),
			source: String(row.source) as RedBlueWaveSource,
			checkKey: String(row.check_key),
			title: String(row.title),
			status: String(row.status) as RedBlueCheckStatus,
			...(row.command ? { command: String(row.command) } : {}),
			...(row.args_json ? { args: JSON.parse(String(row.args_json)) as string[] } : {}),
			...(row.cwd_label ? { cwdLabel: String(row.cwd_label) } : {}),
			...(row.exit_code !== null && row.exit_code !== undefined ? { exitCode: Number(row.exit_code) } : {}),
			...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
			summary: String(row.summary),
			...(row.output_excerpt ? { outputExcerpt: String(row.output_excerpt) } : {}),
			findingIds: row.finding_ids_json ? (JSON.parse(String(row.finding_ids_json)) as string[]) : [],
			startedAt: String(row.started_at),
			...(row.completed_at ? { completedAt: String(row.completed_at) } : {}),
		};
	}

	upsertRedBlueCheckRun(run: RedBlueCheckRun): RedBlueCheckRun {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO red_blue_check_runs (
					check_run_id, conversation_id, review_run_id, round, revision, source, check_key, title, status,
					command, args_json, cwd_label, exit_code, duration_ms, summary, output_excerpt, finding_ids_json,
					started_at, completed_at, audit_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				run.checkRunId,
				run.conversationId,
				run.reviewRunId,
				run.round,
				run.revision,
				run.source,
				run.checkKey,
				run.title,
				run.status,
				run.command ?? null,
				run.args ? JSON.stringify(run.args) : null,
				run.cwdLabel ?? null,
				run.exitCode ?? null,
				run.durationMs ?? null,
				run.summary,
				run.outputExcerpt ?? null,
				JSON.stringify(run.findingIds),
				run.startedAt,
				run.completedAt ?? null,
				run.runtimeEvidence || run.staging
					? JSON.stringify({ runtimeEvidence: run.runtimeEvidence, staging: run.staging })
					: null,
			);
		return run;
	}

	listRedBlueCheckRuns(conversationId: string, limit = 100): RedBlueCheckRun[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM (SELECT *, rowid AS event_order FROM red_blue_check_runs WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?) ORDER BY event_order",
			)
			.all(conversationId, Math.max(1, limit)) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapRedBlueCheckRunRow(r));
	}

	private mapRedBlueMessageRow(row: Record<string, unknown>): RedBlueArenaMessage {
		return {
			messageId: String(row.message_id),
			conversationId: String(row.conversation_id),
			...(row.review_run_id ? { reviewRunId: String(row.review_run_id) } : {}),
			...(row.turn_id ? { turnId: String(row.turn_id) } : {}),
			side: String(row.side) as RedBlueArenaMessage["side"],
			...(row.phase ? { phase: String(row.phase) as RedBlueArenaMessage["phase"] } : {}),
			...(row.reply_to_finding_id ? { replyToFindingId: String(row.reply_to_finding_id) } : {}),
			...(row.attempt_id ? { attemptId: String(row.attempt_id) } : {}),
			...(row.before_revision !== null && row.before_revision !== undefined
				? { beforeRevision: Number(row.before_revision) }
				: {}),
			...(row.after_revision !== null && row.after_revision !== undefined
				? { afterRevision: Number(row.after_revision) }
				: {}),
			...(row.diff_ref_json ? { diffRef: JSON.parse(String(row.diff_ref_json)) as DiffEvidenceRef } : {}),
			...(row.source ? { source: String(row.source) as RedBlueWaveSource } : {}),
			...(row.check_run_id ? { checkRunId: String(row.check_run_id) } : {}),
			...(row.finding_id ? { findingId: String(row.finding_id) } : {}),
			...(row.issue_key ? { issueKey: String(row.issue_key) } : {}),
			...(row.severity ? { severity: String(row.severity) as RedBlueArenaMessage["severity"] } : {}),
			...(row.round !== null && row.round !== undefined ? { round: Number(row.round) } : {}),
			...(row.revision !== null && row.revision !== undefined ? { revision: Number(row.revision) } : {}),
			...(row.verdict ? { verdict: String(row.verdict) as RedBlueArenaMessage["verdict"] } : {}),
			text: String(row.text),
			...(row.evidence_refs_json
				? { evidenceRefs: JSON.parse(String(row.evidence_refs_json)) as RedBlueEvidenceRef[] }
				: {}),
			createdAt: String(row.created_at),
		};
	}

	appendRedBlueMessage(msg: RedBlueArenaMessage): RedBlueArenaMessage {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO red_blue_messages (
					message_id, conversation_id, review_run_id, turn_id, side, phase, reply_to_finding_id, attempt_id,
					before_revision, after_revision, diff_ref_json, source, check_run_id, finding_id, issue_key,
					severity, round, revision, verdict, text, evidence_refs_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				msg.messageId,
				msg.conversationId,
				msg.reviewRunId ?? null,
				msg.turnId ?? null,
				msg.side,
				msg.phase ?? null,
				msg.replyToFindingId ?? null,
				msg.attemptId ?? null,
				msg.beforeRevision ?? null,
				msg.afterRevision ?? null,
				msg.diffRef ? JSON.stringify(msg.diffRef) : null,
				msg.source ?? null,
				msg.checkRunId ?? null,
				msg.findingId ?? null,
				msg.issueKey ?? null,
				msg.severity ?? null,
				msg.round ?? null,
				msg.revision ?? null,
				msg.verdict ?? null,
				msg.text,
				msg.evidenceRefs ? JSON.stringify(msg.evidenceRefs) : null,
				msg.createdAt,
			);
		return msg;
	}

	listRedBlueMessages(conversationId: string, limit = 200): RedBlueArenaMessage[] {
		const rows = this.db
			.prepare("SELECT * FROM red_blue_messages WHERE conversation_id = ? ORDER BY rowid ASC LIMIT ?")
			.all(conversationId, Math.max(1, limit)) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapRedBlueMessageRow(r));
	}

	deleteConversationRedBlueData(conversationId: string): void {
		this.db.prepare("DELETE FROM red_blue_check_runs WHERE conversation_id = ?").run(conversationId);
		this.db.prepare("DELETE FROM runtime_probe_receipts WHERE owner_id=?").run(conversationId);
		this.db.prepare("DELETE FROM red_blue_messages WHERE conversation_id = ?").run(conversationId);
	}

	markFindingsStatus(campaignId: string, findingIds: readonly string[], status: VerificationFinding["status"]): void {
		if (findingIds.length === 0) return;
		this.runInTransaction(() => {
			const stmt = this.db.prepare("UPDATE findings SET status = ? WHERE campaign_id = ? AND finding_id = ?");
			for (const id of findingIds) {
				stmt.run(status, campaignId, id);
			}
		});
	}

	getSnapshot(campaignId: string, activePowerSlots = 0): CampaignSnapshot | undefined {
		return this.runInReadTransaction(() => {
			const campaign = this.getCampaign(campaignId);
			if (!campaign) return undefined;
			const totals = this.getBudgetTotals(campaignId);
			const remainingTokens = Math.max(0, campaign.maxTokens - totals.committedTokens - totals.reservedTokens);
			const remainingCostUsd = Math.max(
				0,
				Number((campaign.maxCostUsd - totals.committedCostUsd - totals.reservedCostUsd).toFixed(6)),
			);
			const maxPowerSlots = Math.max(1, campaign.maxConcurrency);
			const budget: BudgetState = {
				campaignId,
				maxTokens: campaign.maxTokens,
				maxCostUsd: campaign.maxCostUsd,
				committedTokens: totals.committedTokens,
				reservedTokens: totals.reservedTokens,
				remainingTokens,
				committedCostUsd: totals.committedCostUsd,
				reservedCostUsd: totals.reservedCostUsd,
				remainingCostUsd,
				workerSpentTokens: totals.workerSpentTokens,
				workerSpentCostUsd: totals.workerSpentCostUsd,
				activePowerSlots,
				maxPowerSlots,
				lowPower: activePowerSlots / maxPowerSlots >= 0.8,
			};

			const sectors = this.listSectors(campaignId);
			const visibility: Record<string, SectorVisibility> = {};
			for (const sec of sectors) {
				visibility[sec.sectorId] =
					sec.status === "pending" ? "shrouded" : sec.status === "ready" ? "scouted" : "visible";
			}

			const persistedTurns = this.listCampaignTurns(campaignId);
			const turns = persistedTurns.length > 0 ? persistedTurns : [this.buildInitialTurnFallback(campaign)];
			const projectId = campaign.source?.kind === "mount" ? campaign.source.workspaceId : campaign.workspaceId;
			const projectBuildings =
				projectId && this.getWorkspace(projectId) ? this.listProjectBuildings(projectId) : undefined;
			const lastSeq = this.getLastSeq(campaignId);
			const modules = this.getModuleTelemetryList(campaignId);

			return {
				v: 1,
				campaignId,
				seq: lastSeq,
				campaign,
				lastSeq,
				sectors,
				modules,
				leases: this.listLeases(campaignId, true),
				budget,
				fog: this.getFogTotals(campaignId),
				decisions: this.listDecisions(campaignId),
				findings: this.listFindings(campaignId),
				...(campaign.source ? { source: campaign.source } : {}),
				usage: this.getCampaignUsageSummary(campaignId),
				sectorUsage: this.getSectorUsageMap(campaignId),
				phaseUsage: this.getPhaseUsageMap(campaignId),
				turnUsage: this.getTurnUsageMap(campaignId),
				turns,
				...(projectBuildings ? { projectBuildings } : {}),
				visibility,
				streamIds: this.listTerminalStreamIds(campaignId),
			};
		});
	}

	private mapProjectBuildingRow(row: Record<string, unknown>): ProjectBuildingRecord {
		return {
			projectId: String(row.project_id),
			buildingId: String(row.building_id),
			label: String(row.label),
			kind: String(row.kind) as ProjectBuildingKind,
			primaryPath: String(row.primary_path),
			paths: JSON.parse(String(row.paths_json || "[]")) as string[],
			gridCol: Number(row.grid_col),
			gridRow: Number(row.grid_row),
			...(row.last_session_id ? { lastSessionId: String(row.last_session_id) } : {}),
			...(row.last_session_kind ? { lastSessionKind: String(row.last_session_kind) as "rts" | "normal" } : {}),
			lastRevision: Number(row.last_revision ?? 0),
			status: (row.status ? String(row.status) : "stable") as ProjectBuildingRecord["status"],
			revisionHistory: JSON.parse(String(row.revision_history_json || "[]")) as ProjectBuildingRevisionEntry[],
			updatedAt: String(row.updated_at),
		};
	}

	listProjectBuildings(projectId: string): ProjectBuildingRecord[] {
		const rows = this.db
			.prepare(
				`SELECT * FROM project_buildings
				WHERE project_id = ?
				ORDER BY grid_row ASC, grid_col ASC, building_id ASC`,
			)
			.all(projectId) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapProjectBuildingRow(r));
	}

	registerProjectBuilding(input: {
		projectId: string;
		primaryPath: string;
		paths?: readonly string[];
		label?: string;
		kind?: ProjectBuildingKind;
		sessionId: string;
		sessionKind: "rts" | "normal";
		revision?: number;
		summary?: string;
		status?: ProjectBuildingRecord["status"];
	}): ProjectBuildingRecord | undefined {
		const normPrimary = input.primaryPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
		if (!normPrimary || normPrimary === ".rts-campaign.json" || !this.getWorkspace(input.projectId)) {
			return undefined;
		}
		const buildingId = deriveBuildingId(normPrimary);
		const now = new Date().toISOString();

		return this.runInTransaction(() => {
			const existingRow = this.db
				.prepare("SELECT * FROM project_buildings WHERE project_id = ? AND building_id = ?")
				.get(input.projectId, buildingId) as Record<string, unknown> | undefined;

			const existing = existingRow ? this.mapProjectBuildingRow(existingRow) : undefined;
			const mergedPaths = [
				...new Set([
					...(existing?.paths ?? []),
					normPrimary,
					...(input.paths ?? []).map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "").trim()).filter(Boolean),
				]),
			];

			let gridCol = existing?.gridCol ?? 0;
			let gridRow = existing?.gridRow ?? 0;
			if (!existing) {
				const occupiedRows = this.db
					.prepare("SELECT grid_col, grid_row FROM project_buildings WHERE project_id = ?")
					.all(input.projectId) as Array<{ grid_col: number; grid_row: number }>;
				const occupied = new Set(occupiedRows.map((o) => `${o.grid_col}:${o.grid_row}`));
				let slot = 0;
				while (true) {
					const c = slot % 3;
					const r = Math.floor(slot / 3);
					if (!occupied.has(`${c}:${r}`)) {
						gridCol = c;
						gridRow = r;
						break;
					}
					slot += 1;
				}
			}

			const nextEntry: ProjectBuildingRevisionEntry = {
				sessionId: input.sessionId,
				sessionKind: input.sessionKind,
				...(input.revision !== undefined ? { revision: input.revision } : {}),
				...(input.summary ? { summary: input.summary } : {}),
				at: now,
			};
			const prevHist = existing?.revisionHistory ?? [];
			const lastHist = prevHist[prevHist.length - 1];
			const sameTail =
				lastHist && lastHist.sessionId === nextEntry.sessionId && lastHist.revision === nextEntry.revision;
			const revisionHistory = sameTail ? [...prevHist.slice(0, -1), nextEntry] : [...prevHist, nextEntry].slice(-20);

			const nextRecord: ProjectBuildingRecord = {
				projectId: input.projectId,
				buildingId,
				label: input.label?.trim() || existing?.label || defaultBuildingLabel(normPrimary),
				kind: input.kind ?? existing?.kind ?? classifyBuildingKind(normPrimary),
				primaryPath: normPrimary,
				paths: mergedPaths,
				gridCol,
				gridRow,
				lastSessionId: input.sessionId,
				lastSessionKind: input.sessionKind,
				lastRevision: input.revision ?? existing?.lastRevision ?? 0,
				status: input.status ?? "stable",
				revisionHistory,
				updatedAt: now,
			};

			this.db
				.prepare(
					`INSERT OR REPLACE INTO project_buildings (
						project_id, building_id, label, kind, primary_path, paths_json,
						grid_col, grid_row, last_session_id, last_session_kind, last_revision,
						revision_history_json, status, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					nextRecord.projectId,
					nextRecord.buildingId,
					nextRecord.label,
					nextRecord.kind,
					nextRecord.primaryPath,
					JSON.stringify(nextRecord.paths),
					nextRecord.gridCol,
					nextRecord.gridRow,
					nextRecord.lastSessionId ?? null,
					nextRecord.lastSessionKind ?? null,
					nextRecord.lastRevision,
					JSON.stringify(nextRecord.revisionHistory),
					nextRecord.status,
					nextRecord.updatedAt,
				);

			return nextRecord;
		});
	}

	// -----------------------------------------------------------------------
	// Milestone 1: Desktop Workspaces & Persistent Threads
	// -----------------------------------------------------------------------

	reconcileOrphanedRuntimeState(options?: ReconcileRuntimeOptions): BootReconciliationReport {
		const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
		const now = new Date().toISOString();
		const liveCampaignIds = new Set<string>();
		const indeterminateCampaignIds = new Set<string>();

		// 1. Acquire per-owner SQLite lock probes BEFORE starting the main-database transaction
		// so lock acquisition order never nests inside SQLite write transactions.
		const preActiveThreads = this.db
			.prepare(
				"SELECT thread_id, owner_id, owner_pid, owner_generation FROM threads WHERE status IN ('running', 'waiting_approval') OR owner_id IS NOT NULL",
			)
			.all() as unknown as Array<{
			thread_id: string;
			owner_id: string | null;
			owner_pid: number | null;
			owner_generation: number | null;
		}>;
		const preActiveCampaigns = this.db
			.prepare(
				"SELECT id, owner_id, owner_pid, owner_generation FROM campaigns WHERE status IN ('scouting', 'awaiting_blueprint', 'running', 'verifying')",
			)
			.all() as unknown as Array<{
			id: string;
			owner_id: string | null;
			owner_pid: number | null;
			owner_generation: number | null;
		}>;

		const forceRecoverSet = new Set(options?.forceRecoverOwnerIds ?? []);
		const ownerProbeCache = new Map<string, OwnerLockProbeResult>();
		const heldProbeReleases: Array<() => void> = [];

		const probeOwner = (ownerId: string): OwnerLockProbeResult => {
			const cached = ownerProbeCache.get(ownerId);
			if (cached) return cached;
			const result = options?.locksDir
				? probeOwnerLockForTakeover(options.locksDir, ownerId)
				: { status: "missing" as const };
			ownerProbeCache.set(ownerId, result);
			if (result.status === "acquired") {
				heldProbeReleases.push(result.release);
			}
			return result;
		};

		const threadDecisionMap = new Map<
			string,
			{ decision: "recover" | "live" | "indeterminate"; generation: number }
		>();
		const campaignDecisionMap = new Map<
			string,
			{ decision: "recover" | "live" | "indeterminate"; generation: number }
		>();

		const classifyRow = (row: {
			owner_id: string | null;
			owner_pid: number | null;
			owner_generation: number | null;
		}): "recover" | "live" | "indeterminate" => {
			const ownerGen = Number(row.owner_generation ?? 0);
			if (!row.owner_id) {
				if (ownerGen >= 1 && !options?.locksDir) {
					return "indeterminate";
				}
				const pidAlive = row.owner_pid !== null && row.owner_pid !== undefined && isPidAlive(Number(row.owner_pid));
				return pidAlive ? "live" : "recover";
			}
			if (options?.currentOwnerId && row.owner_id === options.currentOwnerId) {
				return "recover";
			}
			if (forceRecoverSet.has(row.owner_id)) {
				return "recover";
			}
			if (options?.locksDir) {
				const probe = probeOwner(row.owner_id);
				if (probe.status === "busy") return "live";
				if (probe.status === "acquired") return "recover";
				if (probe.status === "indeterminate") return "indeterminate";
				// Missing lock DB: lock-backed generations (>= 1) are indeterminate; legacy rows (gen === 0) fall back to PID.
				if (ownerGen >= 1) return "indeterminate";
				const pidAlive = row.owner_pid !== null && row.owner_pid !== undefined && isPidAlive(Number(row.owner_pid));
				return pidAlive ? "live" : "recover";
			}
			if (ownerGen >= 1) {
				return "indeterminate";
			}
			const pidAlive = row.owner_pid !== null && row.owner_pid !== undefined && isPidAlive(Number(row.owner_pid));
			return pidAlive ? "live" : "recover";
		};

		let report: BootReconciliationReport;
		try {
			for (const row of preActiveThreads) {
				threadDecisionMap.set(row.thread_id, {
					decision: classifyRow(row),
					generation: Number(row.owner_generation ?? 0),
				});
			}
			for (const row of preActiveCampaigns) {
				campaignDecisionMap.set(row.id, {
					decision: classifyRow(row),
					generation: Number(row.owner_generation ?? 0),
				});
			}

			report = this.runInTransaction(() => {
				const txReport: BootReconciliationReport = {
					recoveredThreads: [],
					recoveredCampaigns: [],
					expiredThreadApprovals: 0,
					expiredCampaignDecisions: 0,
					revokedLeases: 0,
					releasedBudgetReservations: 0,
					syncedGitRevisionCampaigns: [],
					skippedLivePidCampaigns: [],
					skippedLivePidThreads: [],
				};
				const skippedIndeterminateThreads: string[] = [];
				const skippedIndeterminateCampaigns: string[] = [];

				const activeThreads = this.db
					.prepare(
						"SELECT thread_id, owner_id, owner_pid, owner_generation FROM threads WHERE status IN ('running', 'waiting_approval') OR owner_id IS NOT NULL",
					)
					.all() as unknown as Array<{
					thread_id: string;
					owner_id: string | null;
					owner_pid: number | null;
					owner_generation: number | null;
				}>;
				const liveThreadIds = new Set<string>();
				const indeterminateThreadIds = new Set<string>();
				for (const row of activeThreads) {
					const classified = threadDecisionMap.get(row.thread_id);
					const currentGen = Number(row.owner_generation ?? 0);
					// Any row inserted after our pre-transaction probe or changed generation belongs to a concurrent live owner.
					if (!classified || classified.generation !== currentGen) {
						liveThreadIds.add(row.thread_id);
						txReport.skippedLivePidThreads.push(row.thread_id);
						continue;
					}
					if (classified.decision === "live") {
						liveThreadIds.add(row.thread_id);
						txReport.skippedLivePidThreads.push(row.thread_id);
						continue;
					}
					if (classified.decision === "indeterminate") {
						indeterminateThreadIds.add(row.thread_id);
						skippedIndeterminateThreads.push(row.thread_id);
						continue;
					}
					const res = this.db
						.prepare(
							`UPDATE threads
							SET status = 'interrupted',
								run_phase = 'recovered',
								recovery_note = '内核重启检测到未完成对话，已安全恢复为可继续状态。',
								last_error = COALESCE(last_error, 'Process restarted while turn was active; safe to resume.'),
								owner_id = NULL,
								owner_pid = NULL,
								owner_generation = owner_generation + 1,
								updated_at = ?
							WHERE thread_id = ? AND (status IN ('running', 'waiting_approval') OR owner_id IS NOT NULL) AND owner_generation = ?`,
						)
						.run(now, row.thread_id, currentGen);
					if (Number(res.changes) === 1) {
						txReport.recoveredThreads.push(row.thread_id);
					} else {
						liveThreadIds.add(row.thread_id);
					}
				}

				// A second kernel may still own a live question. Follow the approval recovery fence.
				const expiredQuestions: ThreadQuestionCard[] = [];
				if (liveThreadIds.size === 0 && indeterminateThreadIds.size === 0) {
					expiredQuestions.push(...this.expirePendingThreadQuestions());
				} else {
					const rows = this.db
						.prepare("SELECT DISTINCT thread_id FROM thread_questions WHERE status = 'pending'")
						.all();
					for (const row of rows) {
						const id = String(row.thread_id);
						if (!liveThreadIds.has(id) && !indeterminateThreadIds.has(id))
							expiredQuestions.push(...this.expirePendingThreadQuestions(id));
					}
				}

				for (const question of expiredQuestions)
					this.appendThreadEvent(question.threadId, "thread.question.resolved", { question });

				const pendingApprovals = this.db
					.prepare("SELECT decision_id, thread_id FROM thread_approvals WHERE status = 'pending'")
					.all() as unknown as Array<{ decision_id: string; thread_id: string }>;
				for (const app of pendingApprovals) {
					if (liveThreadIds.has(app.thread_id) || indeterminateThreadIds.has(app.thread_id)) continue;
					const threadRow = this.db.prepare("SELECT status FROM threads WHERE thread_id = ?").get(app.thread_id) as
						| { status: string }
						| undefined;
					if (threadRow && (threadRow.status === "running" || threadRow.status === "waiting_approval")) {
						continue;
					}
					const res = this.db
						.prepare(
							"UPDATE thread_approvals SET status = 'expired', resolved_at = COALESCE(resolved_at, ?) WHERE decision_id = ? AND status = 'pending'",
						)
						.run(now, app.decision_id);
					txReport.expiredThreadApprovals += Number(res.changes);
				}

				const activeCampaigns = this.db
					.prepare(
						"SELECT id, owner_id, owner_pid, owner_generation FROM campaigns WHERE status IN ('scouting', 'awaiting_blueprint', 'running', 'verifying')",
					)
					.all() as unknown as Array<{
					id: string;
					owner_id: string | null;
					owner_pid: number | null;
					owner_generation: number | null;
				}>;
				for (const row of activeCampaigns) {
					const classified = campaignDecisionMap.get(row.id);
					const currentGen = Number(row.owner_generation ?? 0);
					if (!classified || classified.generation !== currentGen) {
						liveCampaignIds.add(row.id);
						txReport.skippedLivePidCampaigns.push(row.id);
						continue;
					}
					if (classified.decision === "live") {
						liveCampaignIds.add(row.id);
						txReport.skippedLivePidCampaigns.push(row.id);
						continue;
					}
					if (classified.decision === "indeterminate") {
						indeterminateCampaignIds.add(row.id);
						skippedIndeterminateCampaigns.push(row.id);
						continue;
					}
					const res = this.db
						.prepare(
							`UPDATE campaigns
							SET status = 'interrupted',
								run_phase = 'recovered',
								recovery_note = '内核重启检测到中断战役，已回收租约并释放未结算预留额度，可继续推进。',
								error_message = COALESCE(error_message, '内核重启或进程中断，战役已安全停止，可重新推进。'),
								owner_id = NULL,
								owner_pid = NULL,
								owner_generation = owner_generation + 1,
								updated_at = ?
							WHERE id = ? AND status IN ('scouting', 'awaiting_blueprint', 'running', 'verifying') AND owner_generation = ?`,
						)
						.run(now, row.id, currentGen);
					if (Number(res.changes) === 1) {
						txReport.recoveredCampaigns.push(row.id);
					} else {
						liveCampaignIds.add(row.id);
					}
				}

				const runningTurns = this.db
					.prepare("SELECT turn_id, campaign_id FROM campaign_turns WHERE status = 'running'")
					.all() as unknown as Array<{ turn_id: string; campaign_id: string }>;
				for (const turn of runningTurns) {
					if (liveCampaignIds.has(turn.campaign_id) || indeterminateCampaignIds.has(turn.campaign_id)) continue;
					const campRow = this.db.prepare("SELECT status FROM campaigns WHERE id = ?").get(turn.campaign_id) as
						| { status: string }
						| undefined;
					if (campRow && ["scouting", "awaiting_blueprint", "running", "verifying"].includes(campRow.status)) {
						continue;
					}
					this.db
						.prepare(
							`UPDATE campaign_turns
							SET status = 'failed',
								error_message = COALESCE(error_message, '内核重启或进程中断，本轮执行已停止。'),
								completed_at = COALESCE(completed_at, ?)
							WHERE turn_id = ? AND status = 'running'`,
						)
						.run(now, turn.turn_id);
				}

				const pendingDecisions = this.db
					.prepare("SELECT decision_id, campaign_id FROM decisions WHERE status = 'pending'")
					.all() as unknown as Array<{ decision_id: string; campaign_id: string }>;
				for (const dec of pendingDecisions) {
					if (liveCampaignIds.has(dec.campaign_id) || indeterminateCampaignIds.has(dec.campaign_id)) continue;
					const campRow = this.db.prepare("SELECT status FROM campaigns WHERE id = ?").get(dec.campaign_id) as
						| { status: string }
						| undefined;
					if (campRow && ["scouting", "awaiting_blueprint", "running", "verifying"].includes(campRow.status)) {
						continue;
					}
					const res = this.db
						.prepare(
							"UPDATE decisions SET status = 'expired', resolved_at = COALESCE(resolved_at, ?) WHERE decision_id = ? AND status = 'pending'",
						)
						.run(now, dec.decision_id);
					txReport.expiredCampaignDecisions += Number(res.changes);
				}

				const activeLeases = this.db
					.prepare("SELECT lease_id, campaign_id FROM leases WHERE revoked = 0")
					.all() as unknown as Array<{ lease_id: string; campaign_id: string }>;
				for (const lease of activeLeases) {
					if (liveCampaignIds.has(lease.campaign_id) || indeterminateCampaignIds.has(lease.campaign_id)) continue;
					const campRow = this.db.prepare("SELECT status FROM campaigns WHERE id = ?").get(lease.campaign_id) as
						| { status: string }
						| undefined;
					if (!campRow || ["interrupted", "failed", "cancelled", "completed", "draft"].includes(campRow.status)) {
						const res = this.db
							.prepare("UPDATE leases SET revoked = 1 WHERE lease_id = ? AND revoked = 0")
							.run(lease.lease_id);
						txReport.revokedLeases += Number(res.changes);
					}
				}

				const reservedRows = this.db
					.prepare("SELECT reservation_id, campaign_id FROM budget_ledger WHERE status = 'reserved'")
					.all() as unknown as Array<{ reservation_id: string; campaign_id: string }>;
				for (const ledger of reservedRows) {
					if (liveCampaignIds.has(ledger.campaign_id) || indeterminateCampaignIds.has(ledger.campaign_id))
						continue;
					const campRow = this.db.prepare("SELECT status FROM campaigns WHERE id = ?").get(ledger.campaign_id) as
						| { status: string }
						| undefined;
					if (!campRow || ["interrupted", "failed", "cancelled", "completed", "draft"].includes(campRow.status)) {
						const res = this.db
							.prepare(
								"UPDATE budget_ledger SET status = 'released', settled_at = COALESCE(settled_at, ?) WHERE reservation_id = ? AND status = 'reserved'",
							)
							.run(now, ledger.reservation_id);
						txReport.releasedBudgetReservations += Number(res.changes);
					}
				}

				if (skippedIndeterminateThreads.length > 0) {
					txReport.skippedIndeterminateThreads = skippedIndeterminateThreads;
				}
				if (skippedIndeterminateCampaigns.length > 0) {
					txReport.skippedIndeterminateCampaigns = skippedIndeterminateCampaigns;
				}
				return txReport;
			});
		} finally {
			for (const release of heldProbeReleases) {
				release();
			}
		}

		// Perform external Git tag inspection outside the SQLite recovery transaction so slow or throwing readers never roll back runtime recovery.
		if (options?.workspaceGitTagReader) {
			const allCampaigns = this.db
				.prepare("SELECT id, revision, workspace_dir FROM campaigns")
				.all() as unknown as Array<{ id: string; revision: number; workspace_dir: string }>;
			for (const camp of allCampaigns) {
				if (liveCampaignIds.has(camp.id) || indeterminateCampaignIds.has(camp.id)) continue;
				let gitRev: number | null = null;
				try {
					gitRev = options.workspaceGitTagReader(camp.workspace_dir);
				} catch {
					continue;
				}
				if (gitRev === null || !Number.isInteger(gitRev) || gitRev < 0 || gitRev === Number(camp.revision)) {
					continue;
				}
				if (gitRev > Number(camp.revision)) {
					const syncRes = this.db
						.prepare(
							`UPDATE campaigns
							SET revision = ?,
								recovery_note = CASE
									WHEN recovery_note IS NULL THEN '启动对账已同步 Git 提交版本与数据库修订号。'
									WHEN instr(recovery_note, 'Git 提交版本') = 0 THEN recovery_note || '（已同步 Git 提交版本）'
									ELSE recovery_note
								END,
								updated_at = ?
							WHERE id = ? AND owner_id IS NULL AND revision = ?`,
						)
						.run(gitRev, now, camp.id, camp.revision);
					if (Number(syncRes.changes) === 1) {
						report.syncedGitRevisionCampaigns.push({
							campaignId: camp.id,
							previousRevision: Number(camp.revision),
							syncedRevision: gitRev,
						});
					}
				} else {
					const divergenceText = "Git 标签版本落后于数据库修订号，请核查工作区状态。";
					this.db
						.prepare(
							`UPDATE campaigns
							SET recovery_note = CASE
									WHEN recovery_note IS NULL THEN ?
									ELSE recovery_note || ' ' || ?
								END,
								updated_at = ?
							WHERE id = ? AND owner_id IS NULL AND (recovery_note IS NULL OR instr(recovery_note, ?) = 0)`,
						)
						.run(divergenceText, divergenceText, now, camp.id, divergenceText);
				}
			}
		}

		return report;
	}

	claimThreadOwnership(
		threadId: string,
		claim: {
			ownerId: string;
			ownerPid: number;
			status: ThreadStatus;
			runPhase: string;
			title?: string;
			recoveryNote?: string | null;
			lastError?: string | null;
			incrementUserTurns?: boolean;
		},
	): { thread: ThreadRecord; ownerGeneration: number } {
		return this.runInTransaction(() => {
			const row = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as
				| Record<string, unknown>
				| undefined;
			if (!row) {
				throw new Error(`Thread not found: ${threadId}`);
			}
			const cur = this.mapThreadRow(row);
			if (cur.status === "running" || cur.status === "waiting_approval" || cur.ownerId) {
				throw new StaleOwnerError(
					`Thread ${threadId} is currently active (status=${cur.status}, owner=${cur.ownerId ?? "none"})`,
				);
			}
			const nextGen = (cur.ownerGeneration ?? 0) + 1;
			const nextUsage: ThreadUsageSummary = claim.incrementUserTurns
				? { ...cur.usage, userTurns: (cur.usage.userTurns ?? 0) + 1 }
				: cur.usage;
			const now = new Date().toISOString();
			const res = this.db
				.prepare(
					`UPDATE threads
					SET title = ?,
						status = ?,
						version = ?,
						last_error = ?,
						owner_id = ?,
						owner_pid = ?,
						owner_generation = ?,
						run_phase = ?,
						recovery_note = ?,
						usage_json = ?,
						updated_at = ?
					WHERE thread_id = ? AND status NOT IN ('running', 'waiting_approval') AND owner_id IS NULL AND owner_generation = ?`,
				)
				.run(
					claim.title ?? cur.title,
					claim.status,
					cur.version + 1,
					claim.lastError !== undefined ? claim.lastError : null,
					claim.ownerId,
					claim.ownerPid,
					nextGen,
					claim.runPhase,
					claim.recoveryNote !== undefined ? claim.recoveryNote : null,
					JSON.stringify(nextUsage),
					now,
					threadId,
					cur.ownerGeneration ?? 0,
				);
			if (Number(res.changes) !== 1) {
				throw new StaleOwnerError(`Failed to claim ownership for thread ${threadId}`);
			}
			return { thread: this.getThread(threadId)!, ownerGeneration: nextGen };
		});
	}

	updateOwnedThread(
		threadId: string,
		ownerId: string,
		expectedGeneration: number,
		patch: {
			status?: ThreadStatus;
			runPhase?: string | null;
			sessionFile?: string;
			usage?: ThreadUsageSummary;
			recoveryNote?: string | null;
			lastError?: string | null;
			activeLeafId?: string | null;
			activeLeafPinned?: boolean;
			incrementVersion?: boolean;
			incrementLineageEpoch?: boolean;
		},
	): boolean {
		const sets: string[] = [];
		const vals: Array<string | number | null> = [];
		if (patch.status !== undefined) {
			sets.push("status = ?");
			vals.push(patch.status);
		}
		if (patch.runPhase !== undefined) {
			sets.push("run_phase = ?");
			vals.push(patch.runPhase);
		}
		if (patch.sessionFile !== undefined) {
			sets.push("session_file = ?");
			vals.push(patch.sessionFile);
		}
		if (patch.usage !== undefined) {
			sets.push("usage_json = ?");
			vals.push(JSON.stringify(patch.usage));
		}
		if (patch.recoveryNote !== undefined) {
			sets.push("recovery_note = ?");
			vals.push(patch.recoveryNote);
		}
		if (patch.lastError !== undefined) {
			sets.push("last_error = ?");
			vals.push(patch.lastError);
		}
		if (patch.activeLeafId !== undefined) {
			sets.push("active_leaf_id = ?");
			vals.push(patch.activeLeafId);
		}
		if (patch.activeLeafPinned !== undefined) {
			sets.push("active_leaf_pinned = ?");
			vals.push(patch.activeLeafPinned ? 1 : 0);
		}
		if (patch.incrementVersion) {
			sets.push("version = version + 1");
		}
		if (patch.incrementLineageEpoch) {
			sets.push("lineage_epoch = lineage_epoch + 1");
		}
		sets.push("updated_at = ?");
		vals.push(new Date().toISOString(), threadId, ownerId, expectedGeneration);
		const res = this.db
			.prepare(`UPDATE threads SET ${sets.join(", ")} WHERE thread_id = ? AND owner_id = ? AND owner_generation = ?`)
			.run(...vals);
		return Number(res.changes) === 1;
	}

	releaseOwnedThread(
		threadId: string,
		ownerId: string,
		expectedGeneration: number,
		finalPatch: {
			status: ThreadStatus;
			runPhase?: string | null;
			lastError?: string | null;
			recoveryNote?: string | null;
			activeLeafId?: string | null;
			activeLeafPinned?: boolean;
			incrementVersion?: boolean;
			incrementLineageEpoch?: boolean;
		},
	): boolean {
		const sets: string[] = ["owner_id = NULL", "owner_pid = NULL", "status = ?"];
		const vals: Array<string | number | null> = [finalPatch.status];
		if (finalPatch.runPhase !== undefined) {
			sets.push("run_phase = ?");
			vals.push(finalPatch.runPhase);
		}
		if (finalPatch.lastError !== undefined) {
			sets.push("last_error = ?");
			vals.push(finalPatch.lastError);
		}
		if (finalPatch.recoveryNote !== undefined) {
			sets.push("recovery_note = ?");
			vals.push(finalPatch.recoveryNote);
		}
		if (finalPatch.activeLeafId !== undefined) {
			sets.push("active_leaf_id = ?");
			vals.push(finalPatch.activeLeafId);
		}
		if (finalPatch.activeLeafPinned !== undefined) {
			sets.push("active_leaf_pinned = ?");
			vals.push(finalPatch.activeLeafPinned ? 1 : 0);
		}
		if (finalPatch.incrementVersion) {
			sets.push("version = version + 1");
		}
		if (finalPatch.incrementLineageEpoch) {
			sets.push("lineage_epoch = lineage_epoch + 1");
		}
		sets.push("updated_at = ?");
		vals.push(new Date().toISOString(), threadId, ownerId, expectedGeneration);
		const res = this.db
			.prepare(`UPDATE threads SET ${sets.join(", ")} WHERE thread_id = ? AND owner_id = ? AND owner_generation = ?`)
			.run(...vals);
		return Number(res.changes) === 1;
	}

	claimThreadForDeletion(
		threadId: string,
		ownerId: string,
		ownerPid: number,
	): { thread: ThreadRecord; ownerGeneration: number } | undefined {
		return this.runInTransaction(() => {
			const row = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as
				| Record<string, unknown>
				| undefined;
			if (!row) {
				return undefined;
			}
			const cur = this.mapThreadRow(row);
			if (cur.status === "running" || cur.status === "waiting_approval" || Boolean(cur.ownerId)) {
				throw new StaleOwnerError(
					`Thread ${threadId} is currently active (status=${cur.status}, owner=${cur.ownerId ?? "none"})`,
				);
			}
			const curGen = cur.ownerGeneration ?? 0;
			const nextGen = curGen + 1;
			const now = new Date().toISOString();
			const res = this.db
				.prepare(
					`UPDATE threads
					SET status = 'running',
						run_phase = 'deleting',
						owner_id = ?,
						owner_pid = ?,
						owner_generation = ?,
						version = version + 1,
						updated_at = ?
					WHERE thread_id = ?
						AND status NOT IN ('running', 'waiting_approval')
						AND owner_id IS NULL
						AND owner_generation = ?`,
				)
				.run(ownerId, ownerPid, nextGen, now, threadId, curGen);
			if (Number(res.changes) !== 1) {
				throw new StaleOwnerError(`Failed to acquire deletion claim for thread ${threadId}`);
			}
			return { thread: this.getThread(threadId)!, ownerGeneration: nextGen };
		});
	}

	deleteOwnedThread(threadId: string, ownerId: string, expectedGeneration: number): boolean {
		return this.runInTransaction(() => {
			const info = this.db
				.prepare(
					"DELETE FROM threads WHERE thread_id = ? AND owner_id = ? AND owner_generation = ? AND run_phase = 'deleting'",
				)
				.run(threadId, ownerId, expectedGeneration);
			if (Number(info.changes) === 1) {
				this.deleteConversationRedBlueData(threadId);
				return true;
			}
			return false;
		});
	}

	claimCampaignOwnership(
		campaignId: string,
		claim: {
			ownerId: string;
			ownerPid: number;
			status: CampaignStatus;
			runPhase: string;
			recoveryNote?: string | null;
			errorMessage?: string | null;
		},
	): { campaign: CampaignRecord; ownerGeneration: number } {
		return this.runInTransaction(() => {
			const row = this.db.prepare("SELECT * FROM campaigns WHERE id = ?").get(campaignId) as unknown as
				| CampaignRow
				| undefined;
			if (!row) {
				throw new Error(`Campaign not found: ${campaignId}`);
			}
			const curGen = Number(row.owner_generation ?? 0);
			const nextGen = curGen + 1;
			const now = new Date().toISOString();
			const sets: string[] = [
				"owner_id = ?",
				"owner_pid = ?",
				"owner_generation = ?",
				"status = ?",
				"run_phase = ?",
				"updated_at = ?",
			];
			const vals: Array<string | number | null> = [
				claim.ownerId,
				claim.ownerPid,
				nextGen,
				claim.status,
				claim.runPhase,
				now,
			];
			if (claim.recoveryNote !== undefined) {
				sets.push("recovery_note = ?");
				vals.push(claim.recoveryNote);
			}
			if (claim.errorMessage !== undefined) {
				sets.push("error_message = ?");
				vals.push(claim.errorMessage);
			}
			vals.push(campaignId, claim.ownerId, curGen);
			const res = this.db
				.prepare(
					`UPDATE campaigns SET ${sets.join(", ")} WHERE id = ? AND (owner_id IS NULL OR owner_id = ?) AND owner_generation = ?`,
				)
				.run(...vals);
			if (Number(res.changes) !== 1) {
				throw new StaleOwnerError(`Campaign ${campaignId} is currently owned by another active runtime`);
			}
			return { campaign: this.getCampaign(campaignId)!, ownerGeneration: nextGen };
		});
	}

	updateOwnedCampaign(
		campaignId: string,
		ownerId: string,
		expectedGeneration: number,
		patch: {
			status?: CampaignStatus;
			runPhase?: string | null;
			recoveryNote?: string | null;
			errorMessage?: string | null;
		},
	): boolean {
		const sets: string[] = [];
		const vals: Array<string | number | null> = [];
		if (patch.status !== undefined) {
			sets.push("status = ?");
			vals.push(patch.status);
		}
		if (patch.runPhase !== undefined) {
			sets.push("run_phase = ?");
			vals.push(patch.runPhase);
		}
		if (patch.recoveryNote !== undefined) {
			sets.push("recovery_note = ?");
			vals.push(patch.recoveryNote);
		}
		if (patch.errorMessage !== undefined) {
			sets.push("error_message = ?");
			vals.push(patch.errorMessage);
		}
		sets.push("updated_at = ?");
		vals.push(new Date().toISOString(), campaignId, ownerId, expectedGeneration);
		const res = this.db
			.prepare(`UPDATE campaigns SET ${sets.join(", ")} WHERE id = ? AND owner_id = ? AND owner_generation = ?`)
			.run(...vals);
		return Number(res.changes) === 1;
	}

	releaseOwnedCampaign(
		campaignId: string,
		ownerId: string,
		expectedGeneration: number,
		finalPatch: {
			status: CampaignStatus;
			runPhase?: string | null;
			errorMessage?: string | null;
			completedAt?: string;
		},
	): boolean {
		return this.runInTransaction(() => {
			const sets: string[] = ["owner_id = NULL", "owner_pid = NULL", "status = ?"];
			const vals: Array<string | number | null> = [finalPatch.status];
			if (finalPatch.runPhase !== undefined) {
				sets.push("run_phase = ?");
				vals.push(finalPatch.runPhase);
			}
			if (finalPatch.errorMessage !== undefined) {
				sets.push("error_message = ?");
				vals.push(finalPatch.errorMessage);
			}
			sets.push("updated_at = ?");
			vals.push(new Date().toISOString(), campaignId, ownerId, expectedGeneration);
			const res = this.db
				.prepare(`UPDATE campaigns SET ${sets.join(", ")} WHERE id = ? AND owner_id = ? AND owner_generation = ?`)
				.run(...vals);
			if (Number(res.changes) !== 1) {
				return false;
			}
			if (finalPatch.completedAt !== undefined) {
				this.setCampaignM2Meta(campaignId, { completedAt: finalPatch.completedAt });
			}
			return true;
		});
	}

	transitionUnownedCampaignStatus(
		campaignId: string,
		expectedGeneration: number,
		status: CampaignStatus,
		errorMessage?: string,
		completedAt?: string,
	): CampaignRecord | undefined {
		return this.runInTransaction(() => {
			const now = new Date().toISOString();
			const res = this.db
				.prepare(
					`UPDATE campaigns
					SET owner_id = NULL,
						owner_pid = NULL,
						run_phase = ?,
						status = ?,
						error_message = ?,
						updated_at = ?
					WHERE id = ? AND owner_id IS NULL AND owner_generation = ?`,
				)
				.run(status, status, errorMessage ?? null, now, campaignId, expectedGeneration);
			if (Number(res.changes) !== 1) {
				return undefined;
			}
			if (completedAt !== undefined) {
				this.setCampaignM2Meta(campaignId, { completedAt });
			}
			return this.getCampaign(campaignId);
		});
	}

	setThreadRuntimeOwnership(
		threadId: string,
		owner: {
			ownerId?: string | null;
			ownerPid?: number | null;
			runPhase?: string | null;
			recoveryNote?: string | null;
		},
	): void {
		const sets: string[] = [];
		const vals: Array<string | number | null> = [];
		if (owner.ownerId !== undefined) {
			sets.push("owner_id = ?");
			vals.push(owner.ownerId);
		}
		if (owner.ownerPid !== undefined) {
			sets.push("owner_pid = ?");
			vals.push(owner.ownerPid);
		}
		if (owner.runPhase !== undefined) {
			sets.push("run_phase = ?");
			vals.push(owner.runPhase);
		}
		if (owner.recoveryNote !== undefined) {
			sets.push("recovery_note = ?");
			vals.push(owner.recoveryNote);
		}
		if (sets.length === 0) return;
		sets.push("updated_at = ?");
		vals.push(new Date().toISOString(), threadId);
		this.db.prepare(`UPDATE threads SET ${sets.join(", ")} WHERE thread_id = ?`).run(...vals);
	}

	setCampaignRuntimeOwnership(
		campaignId: string,
		owner: {
			ownerId?: string | null;
			ownerPid?: number | null;
			runPhase?: string | null;
			recoveryNote?: string | null;
		},
	): void {
		const sets: string[] = [];
		const vals: Array<string | number | null> = [];
		if (owner.ownerId !== undefined) {
			sets.push("owner_id = ?");
			vals.push(owner.ownerId);
		}
		if (owner.ownerPid !== undefined) {
			sets.push("owner_pid = ?");
			vals.push(owner.ownerPid);
		}
		if (owner.runPhase !== undefined) {
			sets.push("run_phase = ?");
			vals.push(owner.runPhase);
		}
		if (owner.recoveryNote !== undefined) {
			sets.push("recovery_note = ?");
			vals.push(owner.recoveryNote);
		}
		if (sets.length === 0) return;
		sets.push("updated_at = ?");
		vals.push(new Date().toISOString(), campaignId);
		this.db.prepare(`UPDATE campaigns SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
	}

	private mapWorkspaceRow(row: Record<string, unknown>): WorkspaceMountRecord {
		return {
			workspaceId: String(row.workspace_id),
			name: String(row.name),
			rootPath: String(row.root_path),
			kind: row.kind as WorkspaceMountRecord["kind"],
			...(row.git_root ? { gitRoot: String(row.git_root) } : {}),
			...(row.current_branch ? { currentBranch: String(row.current_branch) } : {}),
			...(row.head_commit ? { headCommit: String(row.head_commit) } : {}),
			isDirty: Boolean(row.is_dirty),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	upsertWorkspace(mount: WorkspaceMountRecord): WorkspaceMountRecord {
		this.db
			.prepare(
				`INSERT INTO workspaces (
					workspace_id, name, root_path, kind, git_root, current_branch, head_commit, is_dirty, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(root_path) DO UPDATE SET
					name = excluded.name,
					kind = excluded.kind,
					git_root = excluded.git_root,
					current_branch = excluded.current_branch,
					head_commit = excluded.head_commit,
					is_dirty = excluded.is_dirty,
					updated_at = excluded.updated_at`,
			)
			.run(
				mount.workspaceId,
				mount.name,
				mount.rootPath,
				mount.kind,
				mount.gitRoot ?? null,
				mount.currentBranch ?? null,
				mount.headCommit ?? null,
				mount.isDirty ? 1 : 0,
				mount.createdAt,
				mount.updatedAt,
			);
		const saved = this.db.prepare("SELECT * FROM workspaces WHERE root_path = ?").get(mount.rootPath) as
			| Record<string, unknown>
			| undefined;
		return saved ? this.mapWorkspaceRow(saved) : mount;
	}

	getWorkspace(workspaceId: string): WorkspaceMountRecord | undefined {
		const row = this.db.prepare("SELECT * FROM workspaces WHERE workspace_id = ?").get(workspaceId) as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapWorkspaceRow(row) : undefined;
	}

	listWorkspaces(): WorkspaceMountRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM workspaces WHERE workspace_id != ? ORDER BY updated_at DESC")
			.all(UNBOUND_WORKSPACE_ID) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapWorkspaceRow(r));
	}

	deleteWorkspace(workspaceId: string): boolean {
		if (workspaceId === UNBOUND_WORKSPACE_ID) return false;
		const info = this.db.prepare("DELETE FROM workspaces WHERE workspace_id = ?").run(workspaceId);
		return Number(info.changes) > 0;
	}

	private normalizeStoredThinkingLevel(raw: unknown, fallback: ThinkingLevel): ThinkingLevel {
		if (
			raw === "off" ||
			raw === "minimal" ||
			raw === "low" ||
			raw === "medium" ||
			raw === "high" ||
			raw === "xhigh"
		) {
			return raw;
		}
		return fallback;
	}

	private mapThreadRow(row: Record<string, unknown>): ThreadRecord {
		return {
			...(row.archived_at ? { archivedAt: String(row.archived_at) } : {}),
			threadId: String(row.thread_id),
			workspaceId: String(row.workspace_id),
			title: String(row.title),
			sessionType: row.session_type as ThreadRecord["sessionType"],
			strategy: row.strategy as ThreadRecord["strategy"],
			permissionLevel: row.permission_level as ThreadRecord["permissionLevel"],
			sandboxMode: row.sandbox_mode as ThreadRecord["sandboxMode"],
			mainProviderId: String(row.main_provider_id),
			mainModelId: String(row.main_model_id),
			subProviderId: String(row.sub_provider_id),
			subModelId: String(row.sub_model_id),
			thinkingLevel: this.normalizeStoredThinkingLevel(row.thinking_level, "medium"),
			subThinkingLevel: this.normalizeStoredThinkingLevel(row.sub_thinking_level, "off"),
			redProviderId: row.red_provider_id ? String(row.red_provider_id) : null,
			redModelId: row.red_model_id ? String(row.red_model_id) : null,
			redThinkingLevel: row.red_thinking_level
				? this.normalizeStoredThinkingLevel(row.red_thinking_level, "off")
				: null,
			...(row.critic_provider_id ? { criticProviderId: String(row.critic_provider_id) } : {}),
			...(row.critic_model_id ? { criticModelId: String(row.critic_model_id) } : {}),
			workingDir: String(row.working_dir),
			...(row.worktree_branch ? { worktreeBranch: String(row.worktree_branch) } : {}),
			...(row.base_commit ? { baseCommit: String(row.base_commit) } : {}),
			...(row.baseline_manifest_json
				? {
						baselineId: row.baseline_id ? String(row.baseline_id) : undefined,
						baselineManifestJson: String(row.baseline_manifest_json),
					}
				: {}),
			sessionFile: String(row.session_file),
			status: row.status as ThreadStatus,
			version: Number(row.version),
			...(row.last_error ? { lastError: String(row.last_error) } : {}),
			...(row.owner_id ? { ownerId: String(row.owner_id) } : {}),
			...(row.owner_pid !== null && row.owner_pid !== undefined ? { ownerPid: Number(row.owner_pid) } : {}),
			ownerGeneration: Number(row.owner_generation ?? 0),
			...(row.run_phase ? { runPhase: String(row.run_phase) } : {}),
			...(row.recovery_note ? { recoveryNote: String(row.recovery_note) } : {}),
			activeLeafId:
				row.active_leaf_id === null || row.active_leaf_id === undefined ? null : String(row.active_leaf_id),
			activeLeafPinned: Boolean(row.active_leaf_pinned),
			lineageEpoch: Number(row.lineage_epoch ?? 1),
			redBlueEnabled: Boolean(row.red_blue_enabled),
			revision: Number(row.revision ?? 0),
			lastReviewedRevision: Number(row.last_reviewed_revision ?? 0),
			redBlueRound: Number(row.red_blue_round ?? 0),
			redBlueStatus: (row.red_blue_status ? String(row.red_blue_status) : "idle") as ThreadRedBlueStatus,
			usage: JSON.parse(String(row.usage_json)) as ThreadUsageSummary,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	createThread(thread: ThreadRecord): ThreadRecord {
		const thinkingLevel = this.normalizeStoredThinkingLevel(thread.thinkingLevel, "medium");
		const subThinkingLevel = this.normalizeStoredThinkingLevel(thread.subThinkingLevel, "off");
		const activeLeafId = thread.activeLeafId ?? null;
		const activeLeafPinned = thread.activeLeafPinned ? 1 : 0;
		const lineageEpoch = thread.lineageEpoch ?? 1;
		const redBlueEnabled = thread.redBlueEnabled ? 1 : 0;
		const revision = thread.revision ?? 0;
		const lastReviewedRevision = thread.lastReviewedRevision ?? 0;
		const redBlueRound = thread.redBlueRound ?? 0;
		const redBlueStatus: ThreadRedBlueStatus = thread.redBlueStatus ?? "idle";
		this.db
			.prepare(
				`INSERT INTO threads (
					thread_id, workspace_id, title, session_type, strategy, permission_level, sandbox_mode,
					main_provider_id, main_model_id, sub_provider_id, sub_model_id,
					thinking_level, sub_thinking_level, red_provider_id, red_model_id, red_thinking_level,
					working_dir, worktree_branch, base_commit, baseline_manifest_json,
					session_file, status, version, last_error, owner_id, owner_pid, owner_generation, run_phase, recovery_note,
					active_leaf_id, active_leaf_pinned, lineage_epoch,
					red_blue_enabled, revision, last_reviewed_revision, red_blue_round, red_blue_status,
					usage_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				thread.threadId,
				thread.workspaceId,
				thread.title,
				thread.sessionType,
				thread.strategy,
				thread.permissionLevel,
				thread.sandboxMode,
				thread.mainProviderId,
				thread.mainModelId,
				thread.subProviderId,
				thread.subModelId,
				thinkingLevel,
				subThinkingLevel,
				thread.redProviderId ?? null,
				thread.redModelId ?? null,
				thread.redThinkingLevel ?? null,
				thread.workingDir,
				thread.worktreeBranch ?? null,
				thread.baseCommit ?? null,
				thread.baselineManifestJson ?? null,
				thread.sessionFile,
				thread.status,
				thread.version,
				thread.lastError ?? null,
				thread.ownerId ?? null,
				thread.ownerPid ?? null,
				thread.ownerGeneration ?? 0,
				thread.runPhase ?? null,
				thread.recoveryNote ?? null,
				activeLeafId,
				activeLeafPinned,
				lineageEpoch,
				redBlueEnabled,
				revision,
				lastReviewedRevision,
				redBlueRound,
				redBlueStatus,
				JSON.stringify(thread.usage),
				thread.createdAt,
				thread.updatedAt,
			);
		return {
			...thread,
			thinkingLevel,
			subThinkingLevel,
			activeLeafId,
			activeLeafPinned: Boolean(activeLeafPinned),
			lineageEpoch,
			redBlueEnabled: Boolean(redBlueEnabled),
			revision,
			lastReviewedRevision,
			redBlueRound,
			redBlueStatus,
		};
	}

	updateThreadRedBlueMeta(
		threadId: string,
		patch: Partial<{
			redBlueEnabled: boolean;
			revision: number;
			lastReviewedRevision: number;
			criticProviderId: string;
			criticModelId: string;
			redBlueRound: number;
			redBlueStatus: ThreadRedBlueStatus;
		}>,
	): ThreadRecord | undefined {
		return this.runInTransaction(() => {
			const cur = this.getThread(threadId);
			if (!cur) return undefined;
			const nextEnabled =
				patch.redBlueEnabled !== undefined ? (patch.redBlueEnabled ? 1 : 0) : cur.redBlueEnabled ? 1 : 0;
			const nextRev = patch.revision !== undefined ? patch.revision : (cur.revision ?? 0);
			const nextLastRev =
				patch.lastReviewedRevision !== undefined ? patch.lastReviewedRevision : (cur.lastReviewedRevision ?? 0);
			const nextRound = patch.redBlueRound !== undefined ? patch.redBlueRound : (cur.redBlueRound ?? 0);
			const nextStatus = patch.redBlueStatus !== undefined ? patch.redBlueStatus : (cur.redBlueStatus ?? "idle");
			const now = new Date().toISOString();
			this.db
				.prepare(
					`UPDATE threads
					SET red_blue_enabled = ?,
						revision = ?,
						last_reviewed_revision = ?,
						red_blue_round = ?, critic_provider_id = ?, critic_model_id = ?,
						red_blue_status = ?,
						updated_at = ?
					WHERE thread_id = ?`,
				)
				.run(
					nextEnabled,
					nextRev,
					nextLastRev,
					nextRound,
					patch.criticProviderId ?? cur.criticProviderId ?? null,
					patch.criticModelId ?? cur.criticModelId ?? null,
					nextStatus,
					now,
					threadId,
				);
			return this.getThread(threadId);
		});
	}

	getThreadActivePlan(threadId: string): ThreadPlanState | null {
		const row = this.db.prepare("SELECT active_plan_json FROM threads WHERE thread_id = ?").get(threadId) as
			| { active_plan_json?: string | null }
			| undefined;
		if (!row?.active_plan_json) return null;
		try {
			const parsed = JSON.parse(String(row.active_plan_json)) as ThreadPlanState;
			return parsed && Array.isArray(parsed.steps) ? parsed : null;
		} catch {
			return null;
		}
	}

	setThreadActivePlan(threadId: string, plan: ThreadPlanState | null): void {
		const serialized = plan ? JSON.stringify(plan) : null;
		this.db.prepare("UPDATE threads SET active_plan_json = ? WHERE thread_id = ?").run(serialized, threadId);
	}

	updateUnownedThreadConfig(
		threadId: string,
		expected: { version: number; ownerGeneration: number },
		patch: {
			title: string;
			strategy: ThreadRecord["strategy"];
			permissionLevel: PermissionLevel;
			mainProviderId: string;
			mainModelId: string;
			subProviderId: string;
			subModelId: string;
			thinkingLevel: ThinkingLevel;
			subThinkingLevel: ThinkingLevel;
			redProviderId?: string | null;
			redModelId?: string | null;
			redThinkingLevel?: ThinkingLevel | null;
			updatedAt: string;
		},
	): ThreadRecord | undefined {
		const thinkingLevel = this.normalizeStoredThinkingLevel(patch.thinkingLevel, "medium");
		const subThinkingLevel = this.normalizeStoredThinkingLevel(patch.subThinkingLevel, "off");
		return this.runInTransaction(() => {
			const res = this.db
				.prepare(
					`UPDATE threads
					SET title = ?,
						strategy = ?,
						permission_level = ?,
						main_provider_id = ?,
						main_model_id = ?,
						sub_provider_id = ?,
						sub_model_id = ?,
						thinking_level = ?,
						sub_thinking_level = ?,
						red_provider_id = CASE WHEN ? THEN ? ELSE red_provider_id END,
						red_model_id = CASE WHEN ? THEN ? ELSE red_model_id END,
						red_thinking_level = CASE WHEN ? THEN ? ELSE red_thinking_level END,
						version = version + 1,
						updated_at = ?
					WHERE thread_id = ?
						AND version = ?
						AND owner_generation = ?
						AND owner_id IS NULL
						AND status NOT IN ('running', 'waiting_approval')`,
				)
				.run(
					patch.title,
					patch.strategy,
					patch.permissionLevel,
					patch.mainProviderId,
					patch.mainModelId,
					patch.subProviderId,
					patch.subModelId,
					thinkingLevel,
					subThinkingLevel,
					Number(patch.redProviderId !== undefined),
					patch.redProviderId ?? null,
					Number(patch.redModelId !== undefined),
					patch.redModelId ?? null,
					Number(patch.redThinkingLevel !== undefined),
					patch.redThinkingLevel ?? null,
					patch.updatedAt,
					threadId,
					expected.version,
					expected.ownerGeneration,
				);
			if (Number(res.changes) !== 1) {
				return undefined;
			}
			return this.getThread(threadId);
		});
	}

	bindUnownedThreadWorkspace(
		threadId: string,
		expected: { version: number; ownerGeneration: number },
		patch: {
			workspaceId: string;
			workingDir: string;
			sandboxMode: WorkspaceSandboxMode;
			permissionLevel: PermissionLevel;
			worktreeBranch?: string;
			baseCommit?: string;
			baselineManifestJson?: string;
			updatedAt: string;
		},
	): ThreadRecord | undefined {
		return this.runInTransaction(() => {
			const res = this.db
				.prepare(
					`UPDATE threads
					SET workspace_id = ?,
						working_dir = ?,
						sandbox_mode = ?,
						permission_level = ?,
						worktree_branch = ?,
						base_commit = ?,
						baseline_manifest_json = ?,
						version = version + 1,
						updated_at = ?
					WHERE thread_id = ?
						AND version = ?
						AND owner_generation = ?
						AND owner_id IS NULL
						AND status NOT IN ('running', 'waiting_approval')`,
				)
				.run(
					patch.workspaceId,
					patch.workingDir,
					patch.sandboxMode,
					patch.permissionLevel,
					patch.worktreeBranch ?? null,
					patch.baseCommit ?? null,
					patch.baselineManifestJson ?? null,
					patch.updatedAt,
					threadId,
					expected.version,
					expected.ownerGeneration,
				);
			if (Number(res.changes) !== 1) {
				return undefined;
			}
			return this.getThread(threadId);
		});
	}

	commitOwnedThreadConfigUpdate(
		threadId: string,
		ownerId: string,
		expectedGeneration: number,
		patch: {
			title: string;
			strategy: ThreadRecord["strategy"];
			permissionLevel: PermissionLevel;
			mainProviderId: string;
			mainModelId: string;
			subProviderId: string;
			subModelId: string;
			thinkingLevel: ThinkingLevel;
			subThinkingLevel: ThinkingLevel;
			redProviderId?: string | null;
			redModelId?: string | null;
			redThinkingLevel?: ThinkingLevel | null;
			updatedAt: string;
		},
		finalStatus: ThreadStatus,
	): ThreadRecord | undefined {
		const thinkingLevel = this.normalizeStoredThinkingLevel(patch.thinkingLevel, "medium");
		const subThinkingLevel = this.normalizeStoredThinkingLevel(patch.subThinkingLevel, "off");
		return this.runInTransaction(() => {
			const res = this.db
				.prepare(
					`UPDATE threads
					SET title = ?,
						strategy = ?,
						permission_level = ?,
						main_provider_id = ?,
						main_model_id = ?,
						sub_provider_id = ?,
						sub_model_id = ?,
						thinking_level = ?,
						sub_thinking_level = ?,
						red_provider_id = CASE WHEN ? THEN ? ELSE red_provider_id END,
						red_model_id = CASE WHEN ? THEN ? ELSE red_model_id END,
						red_thinking_level = CASE WHEN ? THEN ? ELSE red_thinking_level END,
						status = ?,
						run_phase = ?,
						owner_id = NULL,
						owner_pid = NULL,
						version = version + 1,
						updated_at = ?
					WHERE thread_id = ?
						AND owner_id = ?
						AND owner_generation = ?
						AND run_phase = 'configuring'`,
				)
				.run(
					patch.title,
					patch.strategy,
					patch.permissionLevel,
					patch.mainProviderId,
					patch.mainModelId,
					patch.subProviderId,
					patch.subModelId,
					thinkingLevel,
					subThinkingLevel,
					Number(patch.redProviderId !== undefined),
					patch.redProviderId ?? null,
					Number(patch.redModelId !== undefined),
					patch.redModelId ?? null,
					Number(patch.redThinkingLevel !== undefined),
					patch.redThinkingLevel ?? null,
					finalStatus,
					finalStatus,
					patch.updatedAt,
					threadId,
					ownerId,
					expectedGeneration,
				);
			if (Number(res.changes) !== 1) {
				return undefined;
			}
			return this.getThread(threadId);
		});
	}

	saveThreadUsage(threadId: string, usage: ThreadUsageSummary): void {
		this.db.prepare("UPDATE threads SET usage_json = ? WHERE thread_id = ?").run(JSON.stringify(usage), threadId);
	}

	saveThread(thread: ThreadRecord): ThreadRecord {
		const thinkingLevel = this.normalizeStoredThinkingLevel(thread.thinkingLevel, "medium");
		const subThinkingLevel = this.normalizeStoredThinkingLevel(thread.subThinkingLevel, "off");
		return this.runInTransaction(() => {
			const res = this.db
				.prepare(
					`UPDATE threads
					SET title = ?,
						session_type = ?,
						strategy = ?,
						permission_level = ?,
						sandbox_mode = ?,
						main_provider_id = ?,
						main_model_id = ?,
						sub_provider_id = ?,
						sub_model_id = ?,
						thinking_level = ?,
						sub_thinking_level = ?, red_provider_id = ?, red_model_id = ?, red_thinking_level = ?,
						working_dir = ?,
						worktree_branch = ?,
						base_commit = ?,
						baseline_manifest_json = ?,
						session_file = ?,
						last_error = ?,
						recovery_note = ?,
						usage_json = ?,
						version = version + 1,
						updated_at = ?
					WHERE thread_id = ?
						AND version = ?
						AND owner_generation = ?
						AND owner_id IS NULL
						AND status NOT IN ('running', 'waiting_approval')`,
				)
				.run(
					thread.title,
					thread.sessionType,
					thread.strategy,
					thread.permissionLevel,
					thread.sandboxMode,
					thread.mainProviderId,
					thread.mainModelId,
					thread.subProviderId,
					thread.subModelId,
					thinkingLevel,
					subThinkingLevel,
					thread.redProviderId ?? null,
					thread.redModelId ?? null,
					thread.redThinkingLevel ?? null,
					thread.workingDir,
					thread.worktreeBranch ?? null,
					thread.baseCommit ?? null,
					thread.baselineManifestJson ?? null,
					thread.sessionFile,
					thread.lastError ?? null,
					thread.recoveryNote ?? null,
					JSON.stringify(thread.usage),
					thread.updatedAt,
					thread.threadId,
					thread.version,
					thread.ownerGeneration ?? 0,
				);
			if (Number(res.changes) !== 1) {
				throw new StaleOwnerError(
					`Thread ${thread.threadId} was deleted or its state/ownership changed concurrently`,
				);
			}
			return this.getThread(thread.threadId)!;
		});
	}

	getThread(threadId: string): ThreadRecord | undefined {
		const row = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapThreadRow(row) : undefined;
	}

	renameThread(threadId: string, title: string, reason?: string): ThreadRecord | undefined {
		return this.runInTransaction(() => {
			this.db
				.prepare("UPDATE threads SET title=?, updated_at=? WHERE thread_id=?")
				.run(title, new Date().toISOString(), threadId);
			const thread = this.getThread(threadId);
			if (thread) this.auditThread(thread, "rename", { reason });
			return thread;
		});
	}
	listThreads(workspaceId?: string, limit = -1, options: { includeArchived?: boolean } = {}): ThreadRecord[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM threads WHERE (? IS NULL OR workspace_id=?) AND (? OR archived_at IS NULL) ORDER BY updated_at DESC,thread_id LIMIT ?",
			)
			.all(workspaceId ?? null, workspaceId ?? null, Number(options.includeArchived ?? false), limit);
		return rows.map((row) => this.mapThreadRow(row));
	}
	auditThread(
		t: Pick<ThreadRecord, "threadId" | "workspaceId" | "title">,
		action: string,
		meta: { reason?: string; decisionId?: string | null; chosenOptionId?: string | null } = {},
	) {
		this.db
			.prepare(
				"INSERT INTO thread_audit_log(thread_id,workspace_id,action,title_snapshot,reason,decision_id,chosen_option_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
			)
			.run(
				t.threadId,
				t.workspaceId,
				action,
				t.title,
				meta.reason ?? null,
				meta.decisionId ?? null,
				meta.chosenOptionId ?? null,
				new Date().toISOString(),
			);
	}
	listThreadAudit(workspaceId?: string, limit = 100) {
		return this.db
			.prepare(
				"SELECT id,thread_id AS threadId,workspace_id AS workspaceId,title_snapshot AS titleSnapshot,action,reason,decision_id AS decisionId,chosen_option_id AS chosenOptionId,created_at AS createdAt FROM thread_audit_log WHERE (? IS NULL OR workspace_id=?) ORDER BY id DESC LIMIT ?",
			)
			.all(workspaceId ?? null, workspaceId ?? null, Math.min(500, Math.max(1, limit)));
	}
	archiveThread(id: string, archive: boolean, reason?: string) {
		return this.runInTransaction(() => {
			const t = this.getThread(id);
			if (!t) return undefined;
			const now = new Date().toISOString();
			this.db
				.prepare("UPDATE threads SET archived_at=?,updated_at=? WHERE thread_id=?")
				.run(archive ? now : null, now, id);
			this.auditThread(t, archive ? "archive" : "unarchive", { reason });
			return this.getThread(id);
		});
	}
	purgeExpiredTrash(
		cleanup: (
			id: string,
			backup: string,
			workspaceId: string,
			workingDir: string,
			mode: string,
			branch: string | undefined,
		) => void,
	) {
		this.runInTransaction(() => {
			const now = new Date().toISOString();
			const rows = this.db
				.prepare(
					"SELECT thread_id,session_file,workspace_id,json_extract(snapshot_json,'$.threads[0].working_dir') AS working_dir,json_extract(snapshot_json,'$.threads[0].sandbox_mode') AS mode,json_extract(snapshot_json,'$.threads[0].worktree_branch') AS branch FROM thread_trash WHERE recoverable_until<=?",
				)
				.all(now);
			for (const row of rows) {
				if (this.getThread(String(row.thread_id))) continue;
				cleanup(
					String(row.thread_id),
					String(row.session_file),
					String(row.workspace_id),
					String(row.working_dir),
					String(row.mode),
					row.branch ? String(row.branch) : undefined,
				);
				this.db.prepare("DELETE FROM thread_trash WHERE thread_id=?").run(row.thread_id);
			}
		});
	}
	listTrash(workspaceId?: string) {
		return this.db
			.prepare(
				"SELECT thread_id AS threadId,workspace_id AS workspaceId,title,title AS titleSnapshot,deleted_at AS deletedAt,recoverable_until AS recoverableUntil FROM thread_trash WHERE recoverable_until>? AND (? IS NULL OR workspace_id=?) ORDER BY deleted_at DESC",
			)
			.all(new Date().toISOString(), workspaceId ?? null, workspaceId ?? null);
	}
	saveThreadTrash(
		thread: ThreadRecord,
		until: string,
		meta: { reason?: string; decisionId?: string | null; chosenOptionId?: string | null },
		backupPath: string,
	) {
		const snapshot: Record<string, unknown> = {};
		for (const [table, col] of trashTables)
			snapshot[table] = this.db.prepare(`SELECT * FROM ${table} WHERE ${col}=?`).all(thread.threadId);
		this.db
			.prepare("INSERT INTO thread_trash VALUES(?,?,?,?,?,?,?)")
			.run(
				thread.threadId,
				thread.workspaceId,
				thread.title,
				new Date().toISOString(),
				until,
				backupPath,
				JSON.stringify(snapshot),
			);
		this.auditThread(thread, "delete", meta);
	}
	restoreThread(id: string, restoreFiles: (backup: string, thread: ThreadRecord) => void, reason?: string) {
		return this.runInTransaction(() => {
			const row = this.db
				.prepare("SELECT snapshot_json,session_file FROM thread_trash WHERE thread_id=? AND recoverable_until>?")
				.get(id, new Date().toISOString());
			if (!row) return undefined;
			const snapshot = JSON.parse(String(row.snapshot_json)) as Record<
				string,
				Record<string, string | number | null>[]
			>;
			for (const [table] of trashTables)
				for (const record of snapshot[table] ?? []) {
					if (table === "threads")
						Object.assign(record, {
							owner_id: null,
							owner_pid: null,
							run_phase: "idle",
							status: "idle",
							archived_at: null,
							updated_at: new Date().toISOString(),
						});
					const columns = Object.keys(record);
					this.db
						.prepare(
							`INSERT INTO ${table} (${columns.map((c) => '"' + c.replaceAll('"', '""') + '"').join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
						)
						.run(...Object.values(record));
				}
			const thread = this.getThread(id)!;
			restoreFiles(String(row.session_file), thread);
			this.auditThread(thread, "restore", { reason });
			this.db.prepare("DELETE FROM thread_trash WHERE thread_id=?").run(id);
			return thread;
		});
	}

	deleteThread(threadId: string): boolean {
		return this.runInTransaction(() => {
			const info = this.db.prepare("DELETE FROM threads WHERE thread_id = ?").run(threadId);
			if (Number(info.changes) > 0) {
				this.deleteConversationRedBlueData(threadId);
				return true;
			}
			return false;
		});
	}

	private sanitizeAttachmentMeta(att: ThreadAttachmentRecord): ThreadAttachmentRecord {
		return {
			attachmentId: att.attachmentId,
			threadId: att.threadId,
			...(att.messageId ? { messageId: att.messageId } : {}),
			mimeType: att.mimeType,
			width: att.width,
			height: att.height,
			byteLength: att.byteLength,
			sha256: att.sha256,
			...(att.originalName ? { originalName: att.originalName } : {}),
			createdAt: att.createdAt,
		};
	}

	private mapThreadAttachmentRow(row: Record<string, unknown>): StoredThreadAttachmentRecord {
		return {
			attachmentId: String(row.attachment_id),
			threadId: String(row.thread_id),
			...(row.message_id ? { messageId: String(row.message_id) } : {}),
			mimeType: String(row.mime_type) as SupportedImageMimeType,
			width: Number(row.width),
			height: Number(row.height),
			byteLength: Number(row.byte_length),
			sha256: String(row.sha256),
			...(row.original_name ? { originalName: String(row.original_name) } : {}),
			storageRelPath: String(row.storage_rel_path),
			createdAt: String(row.created_at),
		};
	}

	saveThreadAttachment(record: StoredThreadAttachmentRecord): ThreadAttachmentRecord {
		this.db
			.prepare(
				`INSERT INTO thread_attachments (
					attachment_id, thread_id, message_id, mime_type, width, height,
					byte_length, sha256, original_name, storage_rel_path, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				record.attachmentId,
				record.threadId,
				record.messageId ?? null,
				record.mimeType,
				record.width,
				record.height,
				record.byteLength,
				record.sha256,
				record.originalName ?? null,
				record.storageRelPath,
				record.createdAt,
			);
		return this.sanitizeAttachmentMeta(record);
	}

	getThreadAttachment(threadId: string, attachmentId: string): StoredThreadAttachmentRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM thread_attachments WHERE thread_id = ? AND attachment_id = ?")
			.get(threadId, attachmentId) as Record<string, unknown> | undefined;
		return row ? this.mapThreadAttachmentRow(row) : undefined;
	}

	getThreadAttachmentById(attachmentId: string): StoredThreadAttachmentRecord | undefined {
		const row = this.db.prepare("SELECT * FROM thread_attachments WHERE attachment_id = ?").get(attachmentId) as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapThreadAttachmentRow(row) : undefined;
	}

	listThreadAttachments(threadId: string): StoredThreadAttachmentRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM thread_attachments WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC")
			.all(threadId) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapThreadAttachmentRow(r));
	}

	bindThreadAttachmentsToMessage(
		threadId: string,
		attachmentIds: readonly string[],
		messageId: string,
	): ThreadAttachmentRecord[] {
		if (attachmentIds.length === 0) return [];
		return this.runInTransaction(() => {
			const seen = new Set<string>();
			const bound: ThreadAttachmentRecord[] = [];
			for (const id of attachmentIds) {
				if (seen.has(id)) {
					throw new Error(`Duplicate attachmentId "${id}"`);
				}
				seen.add(id);
				const existing = this.getThreadAttachmentById(id);
				if (!existing) {
					throw new Error(`Attachment not found: ${id}`);
				}
				if (existing.threadId !== threadId) {
					throw new Error(`Attachment "${id}" does not belong to thread "${threadId}"`);
				}
				if (existing.messageId) {
					throw new Error(`Attachment "${id}" is already attached to another message`);
				}
			}
			const updateStmt = this.db.prepare(
				"UPDATE thread_attachments SET message_id = ? WHERE attachment_id = ? AND thread_id = ? AND message_id IS NULL",
			);
			for (const id of attachmentIds) {
				const res = updateStmt.run(messageId, id, threadId);
				if (Number(res.changes) !== 1) {
					throw new Error(`Attachment "${id}" changed concurrently while binding to message "${messageId}"`);
				}
				const updated = this.getThreadAttachment(threadId, id);
				if (!updated) {
					throw new Error(`Attachment "${id}" disappeared while binding`);
				}
				bound.push(this.sanitizeAttachmentMeta(updated));
			}
			return bound;
		});
	}

	deleteUnattachedThreadAttachment(threadId: string, attachmentId: string): StoredThreadAttachmentRecord | undefined {
		return this.runInTransaction(() => {
			const existing = this.getThreadAttachment(threadId, attachmentId);
			if (!existing || existing.messageId) {
				return undefined;
			}
			const res = this.db
				.prepare("DELETE FROM thread_attachments WHERE thread_id = ? AND attachment_id = ? AND message_id IS NULL")
				.run(threadId, attachmentId);
			return Number(res.changes) === 1 ? existing : undefined;
		});
	}

	listAbandonedThreadAttachments(cutoffIso: string): StoredThreadAttachmentRecord[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM thread_attachments WHERE message_id IS NULL AND created_at < ? ORDER BY created_at ASC",
			)
			.all(cutoffIso) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapThreadAttachmentRow(r));
	}

	deleteThreadAttachmentRow(attachmentId: string): boolean {
		const res = this.db
			.prepare("DELETE FROM thread_attachments WHERE attachment_id = ? AND message_id IS NULL")
			.run(attachmentId);
		return Number(res.changes) > 0;
	}

	private mapThreadMessageRow(r: Record<string, unknown>): ThreadMessageRecord {
		return {
			messageId: String(r.message_id),
			threadId: String(r.thread_id),
			...(r.client_turn_id ? { clientTurnId: String(r.client_turn_id) } : {}),
			...(r.turn_id ? { turnId: String(r.turn_id) } : {}),
			...(r.reply_to_finding_id ? { replyToFindingId: String(r.reply_to_finding_id) } : {}),
			role: r.role as ThreadMessageRecord["role"],
			content: String(r.content),
			...(r.thinking ? { thinking: String(r.thinking) } : {}),
			...(r.attachments_json ? { attachments: JSON.parse(String(r.attachments_json)) } : {}),
			...(r.tool_calls_json ? { toolCalls: JSON.parse(String(r.tool_calls_json)) } : {}),
			...(r.delivery_json ? { delivery: JSON.parse(String(r.delivery_json)) as TurnDeliverySummary } : {}),
			...(r.usage_json ? { usage: JSON.parse(String(r.usage_json)) } : {}),
			createdAt: String(r.created_at),
		};
	}

	getThreadMessage(messageId: string): ThreadMessageRecord | undefined {
		const row = this.db.prepare("SELECT * FROM thread_messages WHERE message_id = ?").get(messageId) as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapThreadMessageRow(row) : undefined;
	}

	saveThreadMessage(msg: ThreadMessageRecord): ThreadMessageRecord {
		const cleanAttachments =
			msg.attachments && msg.attachments.length > 0
				? msg.attachments.map((att) => this.sanitizeAttachmentMeta(att))
				: undefined;
		this.db
			.prepare(
				`INSERT INTO thread_messages (
					message_id, thread_id, client_turn_id, turn_id, reply_to_finding_id, role, content, thinking, attachments_json, tool_calls_json, delivery_json, usage_json, created_at, archived_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
			)
			.run(
				msg.messageId,
				msg.threadId,
				msg.clientTurnId ?? null,
				msg.turnId ?? null,
				msg.replyToFindingId ?? null,
				msg.role,
				msg.content,
				msg.thinking ?? null,
				cleanAttachments ? JSON.stringify(cleanAttachments) : null,
				msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
				msg.delivery ? JSON.stringify(msg.delivery) : null,
				msg.usage ? JSON.stringify(msg.usage) : null,
				msg.createdAt,
			);
		return cleanAttachments ? { ...msg, attachments: cleanAttachments } : msg;
	}

	saveThreadMessageIfAbsent(msg: ThreadMessageRecord): ThreadMessageRecord {
		const existing = this.getThreadMessage(msg.messageId);
		if (existing) {
			return existing;
		}
		const cleanAttachments =
			msg.attachments && msg.attachments.length > 0
				? msg.attachments.map((att) => this.sanitizeAttachmentMeta(att))
				: undefined;
		this.db
			.prepare(
				`INSERT OR IGNORE INTO thread_messages (
					message_id, thread_id, client_turn_id, turn_id, reply_to_finding_id, role, content, thinking, attachments_json, tool_calls_json, delivery_json, usage_json, created_at, archived_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
			)
			.run(
				msg.messageId,
				msg.threadId,
				msg.clientTurnId ?? null,
				msg.turnId ?? null,
				msg.replyToFindingId ?? null,
				msg.role,
				msg.content,
				msg.thinking ?? null,
				cleanAttachments ? JSON.stringify(cleanAttachments) : null,
				msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
				msg.delivery ? JSON.stringify(msg.delivery) : null,
				msg.usage ? JSON.stringify(msg.usage) : null,
				msg.createdAt,
			);
		return (
			this.getThreadMessage(msg.messageId) ?? (cleanAttachments ? { ...msg, attachments: cleanAttachments } : msg)
		);
	}

	updateThreadMessageDelivery(
		messageId: string,
		delivery: TurnDeliverySummary,
		fallbackContentIfEmpty?: string,
	): ThreadMessageRecord | undefined {
		return this.runInTransaction(() => {
			const existing = this.getThreadMessage(messageId);
			if (!existing) return undefined;
			const nextContent =
				!existing.content.trim() && fallbackContentIfEmpty ? fallbackContentIfEmpty : existing.content;
			this.db
				.prepare("UPDATE thread_messages SET delivery_json = ?, content = ? WHERE message_id = ?")
				.run(JSON.stringify(delivery), nextContent, messageId);
			return this.getThreadMessage(messageId);
		});
	}

	saveThreadUserMessageWithAttachments(
		msg: ThreadMessageRecord,
		attachmentIds?: readonly string[],
	): ThreadMessageRecord {
		return this.runInTransaction(() => {
			const bound =
				attachmentIds && attachmentIds.length > 0
					? this.bindThreadAttachmentsToMessage(msg.threadId, attachmentIds, msg.messageId)
					: undefined;
			const finalMsg: ThreadMessageRecord = bound && bound.length > 0 ? { ...msg, attachments: bound } : msg;
			return this.saveThreadMessage(finalMsg);
		});
	}

	recordQueuedTurnAcceptance(
		threadId: string,
		ownerId: string,
		expectedGeneration: number,
		userMsg: ThreadMessageRecord,
		attachmentIds?: readonly string[],
	): { thread: ThreadRecord; userMsg: ThreadMessageRecord } | undefined {
		return this.runInTransaction(() => {
			const row = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as
				| Record<string, unknown>
				| undefined;
			if (!row) {
				return undefined;
			}
			const cur = this.mapThreadRow(row);
			if (cur.ownerId !== ownerId || cur.ownerGeneration !== expectedGeneration) {
				return undefined;
			}
			const nextUsage: ThreadUsageSummary = {
				...cur.usage,
				userTurns: (cur.usage.userTurns ?? 0) + 1,
			};
			const now = new Date().toISOString();
			const res = this.db
				.prepare(
					`UPDATE threads
					SET usage_json = ?, updated_at = ?
					WHERE thread_id = ? AND owner_id = ? AND owner_generation = ?`,
				)
				.run(JSON.stringify(nextUsage), now, threadId, ownerId, expectedGeneration);
			if (Number(res.changes) !== 1) {
				return undefined;
			}
			const savedUserMsg = this.saveThreadUserMessageWithAttachments(userMsg, attachmentIds);
			return { thread: this.getThread(threadId)!, userMsg: savedUserMsg };
		});
	}

	hasThreadClientTurn(threadId: string, clientTurnId: string): boolean {
		const row = this.db
			.prepare(
				"SELECT 1 as ok FROM thread_messages WHERE thread_id = ? AND client_turn_id = ? AND archived_at IS NULL LIMIT 1",
			)
			.get(threadId, clientTurnId) as { ok?: number } | undefined;
		return Boolean(row?.ok);
	}

	listThreadMessages(threadId: string, includeArchived = false): ThreadMessageRecord[] {
		const rows = (includeArchived
			? this.db.prepare("SELECT * FROM thread_messages WHERE thread_id = ? ORDER BY rowid ASC").all(threadId)
			: this.db
					.prepare("SELECT * FROM thread_messages WHERE thread_id = ? AND archived_at IS NULL ORDER BY rowid ASC")
					.all(threadId)) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapThreadMessageRow(r));
	}

	archiveThreadMessagesFromTurn(
		threadId: string,
		turnIds: readonly string[],
		targetUserMessageId: string | undefined,
		archivedAt: string,
	): number {
		return this.runInTransaction(() => {
			let archived = 0;
			if (targetUserMessageId) {
				const anchor = this.db
					.prepare(
						"SELECT rowid as rid FROM thread_messages WHERE thread_id = ? AND message_id = ? AND archived_at IS NULL LIMIT 1",
					)
					.get(threadId, targetUserMessageId) as { rid?: number } | undefined;
				if (anchor?.rid !== undefined) {
					const res = this.db
						.prepare(
							"UPDATE thread_messages SET archived_at = ? WHERE thread_id = ? AND archived_at IS NULL AND rowid >= ?",
						)
						.run(archivedAt, threadId, Number(anchor.rid));
					archived += Number(res.changes);
				}
			}
			if (turnIds.length > 0) {
				const placeholders = turnIds.map(() => "?").join(", ");
				const res = this.db
					.prepare(
						`UPDATE thread_messages SET archived_at = ? WHERE thread_id = ? AND archived_at IS NULL AND turn_id IN (${placeholders})`,
					)
					.run(archivedAt, threadId, ...turnIds);
				archived += Number(res.changes);
			}
			return archived;
		});
	}

	insertThreadQuestion(card: ThreadQuestionCard): void {
		this.db
			.prepare(`INSERT INTO thread_questions
			(question_id, thread_id, turn_id, payload_json, status, created_at, answered_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`)
			.run(
				card.questionId,
				card.threadId,
				card.turnId ?? null,
				JSON.stringify(card),
				card.status,
				card.createdAt,
				card.answeredAt ?? null,
			);
	}

	listThreadQuestions(threadId: string): ThreadQuestionCard[] {
		return this.db
			.prepare("SELECT payload_json FROM thread_questions WHERE thread_id = ? ORDER BY created_at, rowid")
			.all(threadId)
			.map((row) => JSON.parse(String(row.payload_json)) as ThreadQuestionCard);
	}

	listPendingThreadQuestions(threadId: string): ThreadQuestionCard[] {
		return this.db
			.prepare(
				"SELECT payload_json FROM thread_questions WHERE thread_id = ? AND status = 'pending' ORDER BY created_at, rowid",
			)
			.all(threadId)
			.map((row) => JSON.parse(String(row.payload_json)) as ThreadQuestionCard);
	}

	getThreadQuestion(threadId: string, questionId: string): ThreadQuestionCard | undefined {
		const row = this.db
			.prepare("SELECT payload_json FROM thread_questions WHERE thread_id = ? AND question_id = ?")
			.get(threadId, questionId);
		return row ? (JSON.parse(String(row.payload_json)) as ThreadQuestionCard) : undefined;
	}

	private finishThreadQuestion(question: ThreadQuestionCard): void {
		this.db
			.prepare(
				"UPDATE thread_questions SET payload_json = ?, status = ?, answered_at = ? WHERE question_id = ? AND status = 'pending'",
			)
			.run(JSON.stringify(question), question.status, question.answeredAt ?? null, question.questionId);
	}

	resolveThreadQuestionAtomic(params: ThreadQuestionAnswerInput & { threadId: string; questionId: string }): {
		question: ThreadQuestionCard;
		alreadyResolved: boolean;
	} {
		return this.runInTransaction(() => {
			const card = this.getThreadQuestion(params.threadId, params.questionId);
			if (!card) throw new Error(`Not found: question ${params.questionId} on thread ${params.threadId}`);
			if (card.status !== "pending") return { question: card, alreadyResolved: true };
			const question: ThreadQuestionCard = {
				...card,
				status: params.dismissed ? "dismissed" : "answered",
				answeredAt: new Date().toISOString(),
				...(!params.dismissed && params.selectedOptionIds?.length
					? { selectedOptionIds: params.selectedOptionIds }
					: {}),
				...(!params.dismissed && params.customText ? { customText: params.customText } : {}),
			};
			this.finishThreadQuestion(question);
			return { question, alreadyResolved: false };
		});
	}

	expirePendingThreadQuestions(threadId?: string): ThreadQuestionCard[] {
		return this.runInTransaction(() => {
			const pending =
				threadId === undefined
					? this.db
							.prepare(
								"SELECT payload_json FROM thread_questions WHERE status = 'pending' ORDER BY created_at, rowid",
							)
							.all()
							.map((row) => JSON.parse(String(row.payload_json)) as ThreadQuestionCard)
					: this.listPendingThreadQuestions(threadId);
			const answeredAt = new Date().toISOString();
			return pending.map((card) => {
				const expired: ThreadQuestionCard = { ...card, status: "expired", answeredAt };
				this.finishThreadQuestion(expired);
				return expired;
			});
		});
	}

	saveThreadApproval(card: ThreadApprovalCard): ThreadApprovalCard {
		this.db
			.prepare(
				`INSERT INTO thread_approvals (
					decision_id, thread_id, kind, title, summary, command, action_context_json, options_json, status, chosen_option_id, created_at, resolved_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				card.decisionId,
				card.threadId,
				card.kind,
				card.title,
				card.summary,
				card.command ?? null,
				card.actionContext ? JSON.stringify(card.actionContext) : null,
				JSON.stringify(card.options),
				card.status,
				card.chosenOptionId ?? null,
				card.createdAt,
				card.resolvedAt ?? null,
			);
		return card;
	}

	cancelThreadApproval(threadId: string, decisionId: string): ThreadApprovalCard | undefined {
		const now = new Date().toISOString();
		const res = this.db
			.prepare(
				`UPDATE thread_approvals
				SET status = 'cancelled', resolved_at = ?
				WHERE decision_id = ? AND thread_id = ? AND status = 'pending'`,
			)
			.run(now, decisionId, threadId);
		if (Number(res.changes) !== 1) {
			return undefined;
		}
		return this.listThreadApprovals(threadId).find((c) => c.decisionId === decisionId);
	}

	getThreadApproval(threadId: string, decisionId: string): ThreadApprovalCard | undefined {
		const r = this.db
			.prepare("SELECT * FROM thread_approvals WHERE decision_id = ? AND thread_id = ?")
			.get(decisionId, threadId) as Record<string, unknown> | undefined;
		if (!r) return undefined;
		const actionContext = parseActionContextJson(r.action_context_json);
		return {
			decisionId: String(r.decision_id),
			threadId: String(r.thread_id),
			kind: r.kind as ThreadApprovalCard["kind"],
			title: String(r.title),
			summary: String(r.summary),
			...(r.command ? { command: String(r.command) } : {}),
			...(actionContext ? { actionContext } : {}),
			options: JSON.parse(String(r.options_json)) as ThreadApprovalCard["options"],
			status: r.status as ThreadApprovalCard["status"],
			...(r.chosen_option_id ? { chosenOptionId: String(r.chosen_option_id) } : {}),
			createdAt: String(r.created_at),
			...(r.resolved_at ? { resolvedAt: String(r.resolved_at) } : {}),
		};
	}

	listThreadApprovals(threadId: string): ThreadApprovalCard[] {
		const rows = this.db
			.prepare("SELECT * FROM thread_approvals WHERE thread_id = ? ORDER BY rowid ASC")
			.all(threadId) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => {
			const actionContext = parseActionContextJson(r.action_context_json);
			return {
				decisionId: String(r.decision_id),
				threadId: String(r.thread_id),
				kind: r.kind as ThreadApprovalCard["kind"],
				title: String(r.title),
				summary: String(r.summary),
				...(r.command ? { command: String(r.command) } : {}),
				...(actionContext ? { actionContext } : {}),
				options: JSON.parse(String(r.options_json)) as ThreadApprovalCard["options"],
				status: r.status as ThreadApprovalCard["status"],
				...(r.chosen_option_id ? { chosenOptionId: String(r.chosen_option_id) } : {}),
				createdAt: String(r.created_at),
				...(r.resolved_at ? { resolvedAt: String(r.resolved_at) } : {}),
			};
		});
	}

	private mapApprovalRuleRow(row: Record<string, unknown>): ApprovalRuleRecord {
		const shellKind =
			row.shell_kind === "powershell" || row.shell_kind === "bash"
				? (row.shell_kind as ApprovalShellKind)
				: undefined;
		const signatureVersion = Number(row.signature_version ?? 1);
		return {
			ruleId: String(row.rule_id),
			workspaceId: String(row.workspace_id),
			...(row.thread_id ? { threadId: String(row.thread_id) } : {}),
			scope: row.scope as ApprovalRuleRecord["scope"],
			...(shellKind ? { shellKind } : {}),
			signatureVersion,
			executable: String(row.executable),
			commandPattern: String(row.command_pattern),
			workingDir: String(row.working_dir),
			permissionLevel: row.permission_level as PermissionLevel,
			sandboxMode: row.sandbox_mode as WorkspaceSandboxMode,
			createdAt: String(row.created_at),
			...(row.last_used_at ? { lastUsedAt: String(row.last_used_at) } : {}),
			useCount: Number(row.use_count ?? 0),
		};
	}

	listApprovalRules(workspaceId: string): ApprovalRuleRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM approval_rules WHERE workspace_id = ? ORDER BY created_at DESC")
			.all(workspaceId) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapApprovalRuleRow(r));
	}

	createApprovalRule(rule: ApprovalRuleRecord): ApprovalRuleRecord {
		const shellKind = rule.shellKind;
		if (shellKind !== "powershell" && shellKind !== "bash") {
			throw new Error("Approval rules require an explicit shellKind ('powershell' | 'bash')");
		}
		const signatureVersion = rule.signatureVersion ?? CURRENT_APPROVAL_RULE_VERSION;
		return this.runInTransaction(() => {
			const existing = this.listApprovalRules(rule.workspaceId).find(
				(candidate) =>
					candidate.scope === rule.scope &&
					(candidate.threadId ?? undefined) === (rule.threadId ?? undefined) &&
					candidate.shellKind === shellKind &&
					candidate.signatureVersion === signatureVersion &&
					candidate.executable === rule.executable &&
					candidate.commandPattern === rule.commandPattern &&
					canonicalizeApprovalWorkingDir(candidate.workingDir) ===
						canonicalizeApprovalWorkingDir(rule.workingDir) &&
					candidate.permissionLevel === rule.permissionLevel &&
					candidate.sandboxMode === rule.sandboxMode,
			);
			if (existing) {
				this.db
					.prepare("UPDATE approval_rules SET last_used_at = COALESCE(?, last_used_at) WHERE rule_id = ?")
					.run(rule.lastUsedAt ?? null, existing.ruleId);
				const refreshed = this.db.prepare("SELECT * FROM approval_rules WHERE rule_id = ?").get(existing.ruleId) as
					| Record<string, unknown>
					| undefined;
				return refreshed ? this.mapApprovalRuleRow(refreshed) : existing;
			}
			this.db
				.prepare(
					`INSERT INTO approval_rules (
						rule_id, workspace_id, thread_id, scope, shell_kind, signature_version, executable, command_pattern,
						working_dir, permission_level, sandbox_mode, created_at, last_used_at, use_count
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					rule.ruleId,
					rule.workspaceId,
					rule.threadId ?? null,
					rule.scope,
					shellKind,
					signatureVersion,
					rule.executable,
					rule.commandPattern,
					rule.workingDir,
					rule.permissionLevel,
					rule.sandboxMode,
					rule.createdAt,
					rule.lastUsedAt ?? null,
					rule.useCount,
				);
			return { ...rule, signatureVersion };
		});
	}

	deleteApprovalRule(ruleId: string): boolean {
		const info = this.db.prepare("DELETE FROM approval_rules WHERE rule_id = ?").run(ruleId);
		return Number(info.changes) > 0;
	}

	findMatchingApprovalRule(query: {
		workspaceId: string;
		threadId: string;
		workingDir: string;
		permissionLevel: PermissionLevel;
		sandboxMode: WorkspaceSandboxMode;
		shellKind: ApprovalShellKind;
		command: string;
		expectedOwner?: { ownerId: string; ownerGeneration: number; workspaceRoot?: string };
	}): ApprovalRuleRecord | undefined {
		const signature = parseCommandForApproval(query.command, query.shellKind);
		if (!signature.reusable) return undefined;
		return this.runInTransaction(() => {
			if (query.expectedOwner) {
				const threadRow = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(query.threadId) as
					| Record<string, unknown>
					| undefined;
				if (!threadRow) {
					return undefined;
				}
				const liveThread = this.mapThreadRow(threadRow);
				if (
					liveThread.ownerId !== query.expectedOwner.ownerId ||
					liveThread.ownerGeneration !== query.expectedOwner.ownerGeneration ||
					liveThread.workspaceId !== query.workspaceId ||
					liveThread.permissionLevel !== query.permissionLevel ||
					liveThread.sandboxMode !== query.sandboxMode ||
					canonicalizeApprovalWorkingDir(liveThread.workingDir) !==
						canonicalizeApprovalWorkingDir(query.expectedOwner.workspaceRoot ?? query.workingDir)
				) {
					return undefined;
				}
			}
			const candidates = this.db
				.prepare(
					"SELECT * FROM approval_rules WHERE workspace_id = ? AND executable = ? AND shell_kind = ? AND command_pattern = ? AND signature_version = ? ORDER BY created_at DESC",
				)
				.all(
					query.workspaceId,
					signature.executable,
					query.shellKind,
					signature.commandPattern,
					CURRENT_APPROVAL_RULE_VERSION,
				) as unknown as Array<Record<string, unknown>>;
			for (const row of candidates) {
				const rule = this.mapApprovalRuleRow(row);
				if (doesApprovalRuleMatch(rule, { ...query, signature })) {
					const now = new Date().toISOString();
					this.db
						.prepare("UPDATE approval_rules SET use_count = use_count + 1, last_used_at = ? WHERE rule_id = ?")
						.run(now, rule.ruleId);
					return { ...rule, useCount: rule.useCount + 1, lastUsedAt: now };
				}
			}
			return undefined;
		});
	}

	resolveThreadApprovalAtomic(params: { threadId: string; decisionId: string; chosenOptionId: string }): {
		approval: ThreadApprovalCard;
		createdRule?: ApprovalRuleRecord;
	} {
		return this.runInTransaction(() => {
			const row = this.db
				.prepare("SELECT * FROM thread_approvals WHERE decision_id = ?")
				.get(params.decisionId) as unknown as Record<string, unknown> | undefined;
			if (!row || String(row.thread_id) !== params.threadId) {
				throw new Error(`Approval card not found: ${params.decisionId}`);
			}
			const rowThreadId = String(row.thread_id);
			const boundCtx: ThreadApprovalActionContext | undefined = parseActionContextJson(row.action_context_json);
			const card: ThreadApprovalCard = {
				decisionId: String(row.decision_id),
				threadId: rowThreadId,
				kind: row.kind as ThreadApprovalCard["kind"],
				title: String(row.title),
				summary: String(row.summary),
				...(row.command ? { command: String(row.command) } : {}),
				...(boundCtx ? { actionContext: boundCtx } : {}),
				options: JSON.parse(String(row.options_json)) as ThreadApprovalCard["options"],
				status: row.status as ThreadApprovalCard["status"],
				...(row.chosen_option_id ? { chosenOptionId: String(row.chosen_option_id) } : {}),
				createdAt: String(row.created_at),
				...(row.resolved_at ? { resolvedAt: String(row.resolved_at) } : {}),
			};
			if (!card.options.some((o) => o.id === params.chosenOptionId)) {
				throw new Error(`Unknown approval option "${params.chosenOptionId}" for decision ${params.decisionId}`);
			}
			if (card.status !== "pending") {
				throw new ApprovalConflictError(`Approval ${params.decisionId} is already ${card.status}`);
			}

			const thrRow = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(rowThreadId) as
				| Record<string, unknown>
				| undefined;
			const currentThread = thrRow ? this.mapThreadRow(thrRow) : undefined;
			const nsRow = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(OWNER_LOCK_NAMESPACE_META_KEY) as
				| { value?: unknown }
				| undefined;
			const storedNamespace = typeof nsRow?.value === "string" && nsRow.value.length > 0 ? nsRow.value : undefined;
			let boundOwnerId: string | undefined;
			if (this.ownerLease && !this.ownerLease.isReleased()) {
				const expectedDir = storedNamespace ?? this.expectedLocksDir;
				if (
					expectedDir &&
					canonicalLockPath(this.ownerLease.lockPath) ===
						canonicalLockPath(join(expectedDir, `${this.ownerLease.ownerId}.sqlite`))
				) {
					boundOwnerId = this.ownerLease.ownerId;
				}
			}
			if (boundCtx?.ownerId || currentThread?.ownerId) {
				if (!boundOwnerId) {
					throw new ApprovalConflictError(`Approval ${params.decisionId} requires an active runtime owner lease`);
				}
				if (boundCtx?.ownerId && boundCtx.ownerId !== boundOwnerId) {
					throw new ApprovalConflictError(
						`Approval ${params.decisionId} belongs to active runtime owner ${boundCtx.ownerId}; cannot resolve from ${boundOwnerId}`,
					);
				}
				if (currentThread?.ownerId && currentThread.ownerId !== boundOwnerId) {
					throw new ApprovalConflictError(
						`Thread ${rowThreadId} is owned by ${currentThread.ownerId}; cannot resolve approval from ${boundOwnerId}`,
					);
				}
			}

			if (
				(card.kind === "shell_command" || card.kind === "patch_delete" || card.kind === "session_delete") &&
				params.chosenOptionId !== "deny"
			) {
				if (!boundCtx || boundCtx.kind !== card.kind) {
					throw new ApprovalConflictError(
						`Approval ${params.decisionId} has no bound action context and requires a fresh request`,
					);
				}
				if (boundCtx.kind === "shell_command" && card.command && boundCtx.command !== card.command) {
					throw new ApprovalConflictError(
						`Approval ${params.decisionId} bound command does not match card command`,
					);
				}
				if (!currentThread) {
					throw new ApprovalConflictError(`Thread not found for approval ${params.decisionId}`);
				}
				if (
					typeof boundCtx.ownerId !== "string" ||
					!boundCtx.ownerId ||
					typeof boundCtx.ownerGeneration !== "number" ||
					!Number.isSafeInteger(boundCtx.ownerGeneration) ||
					boundCtx.ownerGeneration < 1
				) {
					throw new ApprovalConflictError(
						`Approval ${params.decisionId} is missing an owner generation binding and requires a fresh request`,
					);
				}
				if (
					currentThread.ownerId !== boundCtx.ownerId ||
					currentThread.ownerGeneration !== boundCtx.ownerGeneration
				) {
					throw new ApprovalConflictError(
						`Thread ownership changed since approval ${params.decisionId} was requested; please retry command`,
					);
				}
				if (!doesActionContextMatchThread(boundCtx, currentThread)) {
					throw new ApprovalConflictError(
						`Thread context changed since approval ${params.decisionId} was requested; please retry command`,
					);
				}
			}

			const now = new Date().toISOString();
			const updateRes = this.db
				.prepare(
					"UPDATE thread_approvals SET status = 'resolved', chosen_option_id = ?, resolved_at = ? WHERE decision_id = ? AND thread_id = ? AND status = 'pending'",
				)
				.run(params.chosenOptionId, now, params.decisionId, rowThreadId);
			if (Number(updateRes.changes) !== 1) {
				throw new ApprovalConflictError(`Approval ${params.decisionId} is already ${card.status}`);
			}

			const resolved: ThreadApprovalCard = {
				...card,
				status: "resolved",
				chosenOptionId: params.chosenOptionId,
				resolvedAt: now,
			};

			let createdRule: ApprovalRuleRecord | undefined;
			if (
				(params.chosenOptionId === "allow_session" || params.chosenOptionId === "allow_workspace") &&
				boundCtx?.kind === "shell_command"
			) {
				const sig = parseCommandForApproval(boundCtx.command, boundCtx.shellKind);
				if (sig.reusable) {
					const scope = params.chosenOptionId === "allow_session" ? "session" : "workspace";
					createdRule = this.createApprovalRule({
						ruleId: `aprrule_${randomUUID().slice(0, 8)}`,
						workspaceId: boundCtx.workspaceId,
						...(scope === "session" ? { threadId: rowThreadId } : {}),
						scope,
						shellKind: boundCtx.shellKind,
						signatureVersion: CURRENT_APPROVAL_RULE_VERSION,
						executable: sig.executable,
						commandPattern: sig.commandPattern,
						workingDir: boundCtx.workingDir,
						permissionLevel: boundCtx.permissionLevel,
						sandboxMode: boundCtx.sandboxMode,
						createdAt: now,
						lastUsedAt: now,
						useCount: 1,
					});
				}
			}

			return { approval: resolved, ...(createdRule ? { createdRule } : {}) };
		});
	}

	private extractEventTurnId(data: unknown): string | undefined {
		if (!data || typeof data !== "object") return undefined;
		const rec = data as {
			turnId?: unknown;
			message?: { turnId?: unknown };
			turn?: { turnId?: unknown };
			question?: { turnId?: unknown };
		};
		if (typeof rec.turnId === "string" && rec.turnId.trim()) return rec.turnId.trim();
		if (typeof rec.question?.turnId === "string" && rec.question.turnId.trim()) return rec.question.turnId.trim();
		if (rec.message && typeof rec.message.turnId === "string" && rec.message.turnId.trim()) {
			return rec.message.turnId.trim();
		}
		if (rec.turn && typeof rec.turn.turnId === "string" && rec.turn.turnId.trim()) {
			return rec.turn.turnId.trim();
		}
		return undefined;
	}

	private mapConversationEventRow(r: Record<string, unknown>): ConversationEventEnvelope {
		const turnId = typeof r.turn_id === "string" && r.turn_id.trim() ? r.turn_id : undefined;
		return {
			v: 1,
			conversationId: String(r.conversation_id),
			...(turnId ? { turnId } : {}),
			seq: Number(r.seq),
			eventId: String(r.event_id),
			kind: String(r.kind),
			origin: {
				kind: r.origin_kind as ConversationOriginKind,
				id: String(r.origin_id),
				seq: Number(r.origin_seq),
			},
			at: String(r.at),
			data: JSON.parse(String(r.data_json)),
		};
	}

	appendConversationEvent(params: {
		conversationId: string;
		originKind: ConversationOriginKind;
		originId: string;
		originSeq: number;
		kind: string;
		data: unknown;
		at: string;
		turnId?: string;
		retentionCap?: number;
	}): ConversationEventEnvelope | undefined {
		return this.runInTransaction(() => {
			const existing = this.db
				.prepare(
					"SELECT 1 as ok FROM conversation_events WHERE conversation_id = ? AND origin_kind = ? AND origin_id = ? AND origin_seq = ? LIMIT 1",
				)
				.get(params.conversationId, params.originKind, params.originId, params.originSeq) as
				| { ok?: number }
				| undefined;
			if (existing?.ok) {
				return undefined;
			}
			this.db
				.prepare(
					`INSERT INTO conversation_event_cursors (conversation_id, last_seq, min_retained_seq)
					VALUES (?, 1, 1)
					ON CONFLICT(conversation_id) DO UPDATE SET last_seq = conversation_event_cursors.last_seq + 1`,
				)
				.run(params.conversationId);
			const cur = this.db
				.prepare("SELECT last_seq, min_retained_seq FROM conversation_event_cursors WHERE conversation_id = ?")
				.get(params.conversationId) as { last_seq: number; min_retained_seq: number };
			const seq = Number(cur.last_seq);
			const eventId = `cevt_${params.originKind}_${params.originId}_${params.originSeq}`;
			const turnId = params.turnId?.trim() || this.extractEventTurnId(params.data);
			const insertInfo = this.db
				.prepare(
					`INSERT OR IGNORE INTO conversation_events (
						conversation_id, seq, event_id, turn_id, origin_kind, origin_id, origin_seq, at, kind, data_json
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					params.conversationId,
					seq,
					eventId,
					turnId ?? null,
					params.originKind,
					params.originId,
					params.originSeq,
					params.at,
					params.kind,
					JSON.stringify(params.data),
				);
			if (Number(insertInfo.changes) === 0) {
				return undefined;
			}
			if (params.retentionCap !== undefined && params.retentionCap > 0) {
				const minAllowed = Math.max(1, seq - Math.floor(params.retentionCap) + 1);
				if (minAllowed > Number(cur.min_retained_seq)) {
					this.db
						.prepare("DELETE FROM conversation_events WHERE conversation_id = ? AND seq < ?")
						.run(params.conversationId, minAllowed);
					this.db
						.prepare("UPDATE conversation_event_cursors SET min_retained_seq = ? WHERE conversation_id = ?")
						.run(minAllowed, params.conversationId);
				}
			}
			return {
				v: 1,
				conversationId: params.conversationId,
				...(turnId ? { turnId } : {}),
				seq,
				eventId,
				kind: params.kind,
				origin: {
					kind: params.originKind,
					id: params.originId,
					seq: params.originSeq,
				},
				at: params.at,
				data: params.data,
			};
		});
	}

	getConversationEventByOrigin(
		conversationId: string,
		originKind: ConversationOriginKind,
		originId: string,
		originSeq: number,
	): ConversationEventEnvelope | undefined {
		const row = this.db
			.prepare(
				"SELECT * FROM conversation_events WHERE conversation_id = ? AND origin_kind = ? AND origin_id = ? AND origin_seq = ? LIMIT 1",
			)
			.get(conversationId, originKind, originId, originSeq) as Record<string, unknown> | undefined;
		return row ? this.mapConversationEventRow(row) : undefined;
	}

	getConversationEventCursor(conversationId: string): { latestSeq: number; minRetainedSeq: number } {
		const row = this.db
			.prepare("SELECT last_seq, min_retained_seq FROM conversation_event_cursors WHERE conversation_id = ?")
			.get(conversationId) as { last_seq?: number; min_retained_seq?: number } | undefined;
		if (row && typeof row.last_seq === "number") {
			return {
				latestSeq: Number(row.last_seq),
				minRetainedSeq: Math.max(1, Number(row.min_retained_seq ?? 1)),
			};
		}
		const fallback = this.db
			.prepare("SELECT MAX(seq) as max_seq, MIN(seq) as min_seq FROM conversation_events WHERE conversation_id = ?")
			.get(conversationId) as { max_seq: number | null; min_seq: number | null } | undefined;
		const latestSeq = Number(fallback?.max_seq ?? 0);
		return {
			latestSeq,
			minRetainedSeq: latestSeq > 0 ? Math.max(1, Number(fallback?.min_seq ?? 1)) : 1,
		};
	}

	listConversationEventsAfter(conversationId: string, afterSeq: number, limit?: number): ConversationEventEnvelope[] {
		const sql =
			limit !== undefined && limit > 0
				? "SELECT * FROM conversation_events WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?"
				: "SELECT * FROM conversation_events WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC";
		const rows = (limit !== undefined && limit > 0
			? this.db.prepare(sql).all(conversationId, afterSeq, Math.floor(limit))
			: this.db.prepare(sql).all(conversationId, afterSeq)) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapConversationEventRow(r));
	}

	listConversationEventsInRange(
		conversationId: string,
		afterSeq: number,
		upToSeq: number,
		limit?: number,
	): ConversationEventEnvelope[] {
		const hasLimit = limit !== undefined && limit > 0;
		const sql = hasLimit
			? "SELECT * FROM conversation_events WHERE conversation_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?"
			: "SELECT * FROM conversation_events WHERE conversation_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC";
		const rows = (hasLimit
			? this.db.prepare(sql).all(conversationId, afterSeq, upToSeq, Math.max(1, Math.floor(limit!)))
			: this.db.prepare(sql).all(conversationId, afterSeq, upToSeq)) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapConversationEventRow(r));
	}

	pruneConversationEvents(
		conversationId: string,
		retainLast: number,
	): { deleted: number; minRetainedSeq: number; latestSeq: number } {
		return this.runInTransaction(() => {
			const cur = this.getConversationEventCursor(conversationId);
			if (cur.latestSeq === 0) {
				return { deleted: 0, minRetainedSeq: 1, latestSeq: 0 };
			}
			const keepCount = Math.max(0, Math.floor(retainLast));
			const minAllowed = Math.max(cur.minRetainedSeq, cur.latestSeq - keepCount + 1);
			const res = this.db
				.prepare("DELETE FROM conversation_events WHERE conversation_id = ? AND seq < ?")
				.run(conversationId, minAllowed);
			this.db
				.prepare(
					`INSERT INTO conversation_event_cursors (conversation_id, last_seq, min_retained_seq)
					VALUES (?, ?, ?)
					ON CONFLICT(conversation_id) DO UPDATE SET
						min_retained_seq = MAX(conversation_event_cursors.min_retained_seq, excluded.min_retained_seq)`,
				)
				.run(conversationId, cur.latestSeq, minAllowed);
			return {
				deleted: Number(res.changes),
				minRetainedSeq: minAllowed,
				latestSeq: cur.latestSeq,
			};
		});
	}

	saveThreadApplyJournal(
		thread: ThreadRecord,
		operationId: string,
		mountRoot: string,
		files: ThreadApplyPreimage[],
	): void {
		this.db
			.prepare("INSERT INTO thread_apply_journals VALUES(?,?,?,?,?)")
			.run(thread.threadId, operationId, thread.workspaceId, mountRoot, JSON.stringify(files));
	}

	listThreadApplyJournals(workspaceId?: string) {
		const rows = this.db
			.prepare("SELECT * FROM thread_apply_journals WHERE (? IS NULL OR workspace_id=?)")
			.all(workspaceId ?? null, workspaceId ?? null);
		return rows.map((row) => ({
			threadId: String(row.thread_id),
			operationId: String(row.operation_id),
			mountRoot: String(row.mount_root),
			files: JSON.parse(String(row.preimages)) as ThreadApplyPreimage[],
		}));
	}

	clearThreadApplyJournal(threadId: string, operationId: string): void {
		this.db
			.prepare("DELETE FROM thread_apply_journals WHERE thread_id=? AND operation_id=?")
			.run(threadId, operationId);
	}

	getThreadApplyOp(
		threadId: string,
		operationId: string,
	): { operationId: string; appliedPaths: string[]; createdAt: string } | undefined {
		const row = this.db
			.prepare(
				"SELECT operation_id, applied_paths_json, created_at FROM thread_apply_ops WHERE thread_id = ? AND operation_id = ?",
			)
			.get(threadId, operationId) as
			| { operation_id: string; applied_paths_json: string; created_at: string }
			| undefined;
		if (!row) return undefined;
		return {
			operationId: row.operation_id,
			appliedPaths: JSON.parse(row.applied_paths_json) as string[],
			createdAt: row.created_at,
		};
	}

	recordThreadApplyOp(threadId: string, operationId: string, appliedPaths: readonly string[]): void {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT OR IGNORE INTO thread_apply_ops (thread_id, operation_id, applied_paths_json, created_at)
				VALUES (?, ?, ?, ?)`,
			)
			.run(threadId, operationId, JSON.stringify([...appliedPaths]), now);
	}

	appendThreadEvent<T>(
		threadId: string,
		kind: ThreadEventKind,
		data: T,
		retentionCap?: number,
	): ThreadEventEnvelope<T> {
		return this.runInTransaction(() => {
			const at = new Date().toISOString();
			this.db
				.prepare(
					`INSERT INTO thread_event_cursors (thread_id, last_seq, min_retained_seq)
					VALUES (?, 1, 1)
					ON CONFLICT(thread_id) DO UPDATE SET last_seq = thread_event_cursors.last_seq + 1`,
				)
				.run(threadId);
			const cur = this.db
				.prepare("SELECT last_seq, min_retained_seq FROM thread_event_cursors WHERE thread_id = ?")
				.get(threadId) as { last_seq: number; min_retained_seq: number };
			const seq = Number(cur.last_seq);
			this.db
				.prepare("INSERT INTO thread_events (thread_id, thread_seq, at, kind, data_json) VALUES (?, ?, ?, ?, ?)")
				.run(threadId, seq, at, kind, JSON.stringify(data));
			if (retentionCap !== undefined && retentionCap > 0) {
				const minAllowed = Math.max(1, seq - retentionCap + 1);
				if (minAllowed > Number(cur.min_retained_seq)) {
					this.db
						.prepare("DELETE FROM thread_events WHERE thread_id = ? AND thread_seq < ?")
						.run(threadId, minAllowed);
					this.db
						.prepare("UPDATE thread_event_cursors SET min_retained_seq = ? WHERE thread_id = ?")
						.run(minAllowed, threadId);
				}
			}
			this.appendConversationEvent({
				conversationId: threadId,
				originKind: "thread",
				originId: threadId,
				originSeq: seq,
				kind,
				data,
				at,
				turnId: this.extractEventTurnId(data),
				retentionCap,
			});
			return {
				v: 1,
				seq,
				threadId,
				at,
				kind,
				data,
			};
		});
	}

	getThreadEventCursor(threadId: string): { latestSeq: number; minRetainedSeq: number } {
		const row = this.db
			.prepare("SELECT last_seq, min_retained_seq FROM thread_event_cursors WHERE thread_id = ?")
			.get(threadId) as { last_seq?: number; min_retained_seq?: number } | undefined;
		if (row && typeof row.last_seq === "number") {
			return {
				latestSeq: Number(row.last_seq),
				minRetainedSeq: Math.max(1, Number(row.min_retained_seq ?? 1)),
			};
		}
		const fallback = this.db
			.prepare(
				"SELECT MAX(thread_seq) as max_seq, MIN(thread_seq) as min_seq FROM thread_events WHERE thread_id = ?",
			)
			.get(threadId) as { max_seq: number | null; min_seq: number | null } | undefined;
		const latestSeq = Number(fallback?.max_seq ?? 0);
		return {
			latestSeq,
			minRetainedSeq: latestSeq > 0 ? Math.max(1, Number(fallback?.min_seq ?? 1)) : 1,
		};
	}

	listThreadEventsAfter(threadId: string, afterSeq: number, limit?: number): ThreadEventEnvelope[] {
		const sql =
			limit !== undefined && limit > 0
				? "SELECT * FROM thread_events WHERE thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?"
				: "SELECT * FROM thread_events WHERE thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC";
		const rows = (limit !== undefined && limit > 0
			? this.db.prepare(sql).all(threadId, afterSeq, Math.floor(limit))
			: this.db.prepare(sql).all(threadId, afterSeq)) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			v: 1,
			seq: Number(r.thread_seq),
			threadId: String(r.thread_id),
			at: String(r.at),
			kind: r.kind as ThreadEventKind,
			data: JSON.parse(String(r.data_json)),
		}));
	}

	listThreadEventsRange(threadId: string, afterSeq: number, upToSeq: number, limit: number): ThreadEventEnvelope[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM thread_events WHERE thread_id = ? AND thread_seq > ? AND thread_seq <= ? ORDER BY thread_seq ASC LIMIT ?",
			)
			.all(threadId, afterSeq, upToSeq, Math.max(1, Math.floor(limit))) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			v: 1,
			seq: Number(r.thread_seq),
			threadId: String(r.thread_id),
			at: String(r.at),
			kind: r.kind as ThreadEventKind,
			data: JSON.parse(String(r.data_json)),
		}));
	}

	pruneThreadEvents(
		threadId: string,
		retainLast: number,
	): { deleted: number; minRetainedSeq: number; latestSeq: number } {
		return this.runInTransaction(() => {
			const cur = this.getThreadEventCursor(threadId);
			if (cur.latestSeq === 0) {
				return { deleted: 0, minRetainedSeq: 1, latestSeq: 0 };
			}
			const keepCount = Math.max(0, Math.floor(retainLast));
			const minAllowed = Math.max(cur.minRetainedSeq, cur.latestSeq - keepCount + 1);
			const res = this.db
				.prepare("DELETE FROM thread_events WHERE thread_id = ? AND thread_seq < ?")
				.run(threadId, minAllowed);
			this.db
				.prepare(
					`INSERT INTO thread_event_cursors (thread_id, last_seq, min_retained_seq)
					VALUES (?, ?, ?)
					ON CONFLICT(thread_id) DO UPDATE SET
						min_retained_seq = MAX(thread_event_cursors.min_retained_seq, excluded.min_retained_seq)`,
				)
				.run(threadId, cur.latestSeq, minAllowed);
			this.pruneConversationEvents(threadId, retainLast);
			return {
				deleted: Number(res.changes),
				minRetainedSeq: minAllowed,
				latestSeq: cur.latestSeq,
			};
		});
	}

	getLastThreadSeq(threadId: string): number {
		return this.getThreadEventCursor(threadId).latestSeq;
	}

	saveEcosystemBundle(workspaceKey: string, record: EcosystemPluginBundleRecord): EcosystemPluginBundleRecord {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT OR REPLACE INTO ecosystem_bundles (bundle_id, workspace_key, record_json, updated_at)
				VALUES (?, ?, ?, ?)`,
			)
			.run(record.bundleId, workspaceKey, JSON.stringify(record), now);
		return record;
	}

	getEcosystemBundle(bundleId: string): EcosystemPluginBundleRecord | undefined {
		const row = this.db.prepare("SELECT record_json FROM ecosystem_bundles WHERE bundle_id = ?").get(bundleId) as
			| { record_json?: unknown }
			| undefined;
		return typeof row?.record_json === "string"
			? (JSON.parse(row.record_json) as EcosystemPluginBundleRecord)
			: undefined;
	}

	listEcosystemBundles(workspaceKey?: string): EcosystemPluginBundleRecord[] {
		const rows = workspaceKey
			? (this.db
					.prepare(
						"SELECT record_json FROM ecosystem_bundles WHERE workspace_key = ? OR workspace_key = '*' ORDER BY updated_at ASC",
					)
					.all(workspaceKey) as unknown as Array<{ record_json: string }>)
			: (this.db
					.prepare("SELECT record_json FROM ecosystem_bundles ORDER BY updated_at ASC")
					.all() as unknown as Array<{
					record_json: string;
				}>);
		return rows.map((r) => JSON.parse(r.record_json) as EcosystemPluginBundleRecord);
	}

	deleteEcosystemBundle(bundleId: string): boolean {
		const res = this.db.prepare("DELETE FROM ecosystem_bundles WHERE bundle_id = ?").run(bundleId);
		return Number(res.changes) > 0;
	}

	private mapEcosystemTrustGrantRow(row: Record<string, unknown>): EcosystemTrustGrantRecord {
		return {
			grantId: String(row.grant_id),
			workspaceKey: String(row.workspace_key),
			resourceKind: row.resource_kind as EcosystemTrustGrantRecord["resourceKind"],
			resourceId: String(row.resource_id),
			launchSpecDigest: String(row.launch_spec_digest),
			...(row.bundle_revision ? { bundleRevision: String(row.bundle_revision) } : {}),
			allowedEnvKeys: JSON.parse(String(row.allowed_env_keys_json)) as string[],
			confirmedSummary: String(row.confirmed_summary),
			grantedAt: String(row.granted_at),
			...(row.revoked_at ? { revokedAt: String(row.revoked_at) } : {}),
		};
	}

	grantEcosystemTrust(params: {
		workspaceKey: string;
		resourceKind: EcosystemTrustGrantRecord["resourceKind"];
		resourceId: string;
		launchSpecDigest: string;
		bundleRevision?: string;
		allowedEnvKeys: readonly string[];
		confirmedSummary: string;
	}): EcosystemTrustGrantRecord {
		return this.runInTransaction(() => {
			const now = new Date().toISOString();
			this.db
				.prepare(
					`UPDATE ecosystem_trust_grants
					SET revoked_at = ?
					WHERE workspace_key = ? AND resource_kind = ? AND resource_id = ? AND revoked_at IS NULL`,
				)
				.run(now, params.workspaceKey, params.resourceKind, params.resourceId);

			const grant: EcosystemTrustGrantRecord = {
				grantId: `ecogrant_${randomUUID().slice(0, 12)}`,
				workspaceKey: params.workspaceKey,
				resourceKind: params.resourceKind,
				resourceId: params.resourceId,
				launchSpecDigest: params.launchSpecDigest,
				...(params.bundleRevision ? { bundleRevision: params.bundleRevision } : {}),
				allowedEnvKeys: [...params.allowedEnvKeys],
				confirmedSummary: params.confirmedSummary,
				grantedAt: now,
			};

			this.db
				.prepare(
					`INSERT INTO ecosystem_trust_grants (
						grant_id, workspace_key, resource_kind, resource_id, launch_spec_digest, bundle_revision,
						allowed_env_keys_json, confirmed_summary, granted_at, revoked_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
				)
				.run(
					grant.grantId,
					grant.workspaceKey,
					grant.resourceKind,
					grant.resourceId,
					grant.launchSpecDigest,
					grant.bundleRevision ?? null,
					JSON.stringify(grant.allowedEnvKeys),
					grant.confirmedSummary,
					grant.grantedAt,
				);
			return grant;
		});
	}

	revokeEcosystemTrust(
		workspaceKey: string,
		resourceKind: EcosystemTrustGrantRecord["resourceKind"],
		resourceId: string,
	): boolean {
		const now = new Date().toISOString();
		const res = this.db
			.prepare(
				`UPDATE ecosystem_trust_grants
				SET revoked_at = ?
				WHERE workspace_key = ? AND resource_kind = ? AND resource_id = ? AND revoked_at IS NULL`,
			)
			.run(now, workspaceKey, resourceKind, resourceId);
		return Number(res.changes) > 0;
	}

	getActiveEcosystemTrustGrant(
		workspaceKey: string,
		resourceKind: EcosystemTrustGrantRecord["resourceKind"],
		resourceId: string,
	): EcosystemTrustGrantRecord | undefined {
		const row = this.db
			.prepare(
				`SELECT * FROM ecosystem_trust_grants
				WHERE workspace_key = ? AND resource_kind = ? AND resource_id = ? AND revoked_at IS NULL
				ORDER BY rowid DESC LIMIT 1`,
			)
			.get(workspaceKey, resourceKind, resourceId) as Record<string, unknown> | undefined;
		return row ? this.mapEcosystemTrustGrantRow(row) : undefined;
	}

	listEcosystemTrustGrants(workspaceKey?: string): EcosystemTrustGrantRecord[] {
		const rows = workspaceKey
			? (this.db
					.prepare("SELECT * FROM ecosystem_trust_grants WHERE workspace_key = ? ORDER BY rowid DESC")
					.all(workspaceKey) as unknown as Array<Record<string, unknown>>)
			: (this.db.prepare("SELECT * FROM ecosystem_trust_grants ORDER BY rowid DESC").all() as unknown as Array<
					Record<string, unknown>
				>);
		return rows.map((r) => this.mapEcosystemTrustGrantRow(r));
	}

	setEcosystemOverride(
		workspaceKey: string,
		resourceId: string,
		patch: { enabled?: boolean; exposure?: "deferred" | "direct" | "hidden" },
	): EcosystemResourceOverride {
		return this.runInTransaction(() => {
			const existing = this.db
				.prepare("SELECT * FROM ecosystem_overrides WHERE workspace_key = ? AND resource_id = ?")
				.get(workspaceKey, resourceId) as Record<string, unknown> | undefined;
			const nextEnabled =
				patch.enabled !== undefined
					? patch.enabled
					: existing && existing.enabled !== null && existing.enabled !== undefined
						? Number(existing.enabled) === 1
						: undefined;
			const nextExposure =
				patch.exposure !== undefined
					? patch.exposure
					: typeof existing?.exposure === "string"
						? (existing.exposure as EcosystemResourceOverride["exposure"])
						: undefined;
			const updatedAt = new Date().toISOString();
			this.db
				.prepare(
					`INSERT INTO ecosystem_overrides (workspace_key, resource_id, enabled, exposure, updated_at)
					VALUES (?, ?, ?, ?, ?)
					ON CONFLICT(workspace_key, resource_id) DO UPDATE SET
						enabled = excluded.enabled,
						exposure = excluded.exposure,
						updated_at = excluded.updated_at`,
				)
				.run(
					workspaceKey,
					resourceId,
					nextEnabled === undefined ? null : nextEnabled ? 1 : 0,
					nextExposure ?? null,
					updatedAt,
				);
			return {
				workspaceKey,
				resourceId,
				...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
				...(nextExposure !== undefined ? { exposure: nextExposure } : {}),
				updatedAt,
			};
		});
	}

	listEcosystemOverrides(workspaceKey: string): EcosystemResourceOverride[] {
		const rows = this.db
			.prepare("SELECT * FROM ecosystem_overrides WHERE workspace_key = ? ORDER BY resource_id ASC")
			.all(workspaceKey) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			workspaceKey: String(r.workspace_key),
			resourceId: String(r.resource_id),
			...(r.enabled !== null && r.enabled !== undefined ? { enabled: Number(r.enabled) === 1 } : {}),
			...(typeof r.exposure === "string" ? { exposure: r.exposure as EcosystemResourceOverride["exposure"] } : {}),
			updatedAt: String(r.updated_at),
		}));
	}

	deleteEcosystemOverride(workspaceKey: string, resourceId: string): boolean {
		const res = this.db
			.prepare("DELETE FROM ecosystem_overrides WHERE workspace_key = ? AND resource_id = ?")
			.run(workspaceKey, resourceId);
		return Number(res.changes) > 0;
	}

	saveEcosystemManifestCache(manifest: EcosystemManifest): EcosystemManifest {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT OR REPLACE INTO ecosystem_manifest_cache (workspace_id, revision, manifest_json, updated_at)
				VALUES (?, ?, ?, ?)`,
			)
			.run(manifest.workspaceId, manifest.revision, JSON.stringify(manifest), now);
		return manifest;
	}

	getEcosystemManifestCache(workspaceId: string): EcosystemManifest | undefined {
		const row = this.db
			.prepare("SELECT manifest_json FROM ecosystem_manifest_cache WHERE workspace_id = ?")
			.get(workspaceId) as { manifest_json?: unknown } | undefined;
		return typeof row?.manifest_json === "string" ? (JSON.parse(row.manifest_json) as EcosystemManifest) : undefined;
	}

	private mapTurnCheckpointRow(row: Record<string, unknown>): TurnCheckpointDetail {
		return {
			checkpointId: String(row.checkpoint_id),
			threadId: String(row.thread_id),
			turnId: String(row.turn_id),
			sequenceIndex: Number(row.sequence_index),
			userMessageId: String(row.user_message_id),
			parentEntryId:
				row.parent_entry_id === null || row.parent_entry_id === undefined ? null : String(row.parent_entry_id),
			firstUserEntryId:
				row.first_user_entry_id === null || row.first_user_entry_id === undefined
					? null
					: String(row.first_user_entry_id),
			headEntryId: row.head_entry_id === null || row.head_entry_id === undefined ? null : String(row.head_entry_id),
			changedPaths: JSON.parse(String(row.changed_paths_json)) as string[],
			coverage: row.coverage as TurnCheckpointCoverage,
			...(row.coverage_reason ? { coverageReason: String(row.coverage_reason) } : {}),
			state: row.state as TurnCheckpointState,
			ownerGeneration: Number(row.owner_generation),
			files: JSON.parse(String(row.files_json)) as TurnFileMutationRecord[],
			createdAt: String(row.created_at),
			...(row.completed_at ? { completedAt: String(row.completed_at) } : {}),
		};
	}

	toPublicTurnCheckpoint(detail: TurnCheckpointDetail): TurnCheckpoint {
		const { files: _files, ...pub } = detail;
		return pub;
	}

	getNextTurnCheckpointSequence(threadId: string): number {
		const row = this.db
			.prepare("SELECT MAX(sequence_index) as max_seq FROM turn_checkpoints WHERE thread_id = ?")
			.get(threadId) as { max_seq: number | null } | undefined;
		return Number(row?.max_seq ?? 0) + 1;
	}

	insertTurnCheckpoint(cp: TurnCheckpointDetail): TurnCheckpointDetail {
		this.db
			.prepare(
				`INSERT INTO turn_checkpoints (
					checkpoint_id, thread_id, turn_id, sequence_index, user_message_id,
					parent_entry_id, first_user_entry_id, head_entry_id,
					changed_paths_json, coverage, coverage_reason, state, owner_generation, files_json,
					created_at, completed_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				cp.checkpointId,
				cp.threadId,
				cp.turnId,
				cp.sequenceIndex,
				cp.userMessageId,
				cp.parentEntryId,
				cp.firstUserEntryId,
				cp.headEntryId,
				JSON.stringify(cp.changedPaths),
				cp.coverage,
				cp.coverageReason ?? null,
				cp.state,
				cp.ownerGeneration,
				JSON.stringify(cp.files),
				cp.createdAt,
				cp.completedAt ?? null,
			);
		return cp;
	}

	getTurnCheckpointByTurnId(threadId: string, turnId: string): TurnCheckpointDetail | undefined {
		const row = this.db
			.prepare("SELECT * FROM turn_checkpoints WHERE thread_id = ? AND turn_id = ?")
			.get(threadId, turnId) as Record<string, unknown> | undefined;
		return row ? this.mapTurnCheckpointRow(row) : undefined;
	}

	updateTurnCheckpoint(
		turnId: string,
		patch: {
			parentEntryId?: string | null;
			firstUserEntryId?: string | null;
			headEntryId?: string | null;
			changedPaths?: string[];
			coverage?: TurnCheckpointCoverage;
			coverageReason?: string | null;
			state?: TurnCheckpointState;
			files?: TurnFileMutationRecord[];
			completedAt?: string | null;
		},
	): TurnCheckpointDetail | undefined {
		return this.runInTransaction(() => {
			const row = this.db.prepare("SELECT * FROM turn_checkpoints WHERE turn_id = ?").get(turnId) as
				| Record<string, unknown>
				| undefined;
			if (!row) return undefined;
			const cur = this.mapTurnCheckpointRow(row);
			const nextParent = patch.parentEntryId !== undefined ? patch.parentEntryId : cur.parentEntryId;
			const nextFirstUser = patch.firstUserEntryId !== undefined ? patch.firstUserEntryId : cur.firstUserEntryId;
			const nextHead = patch.headEntryId !== undefined ? patch.headEntryId : cur.headEntryId;
			const nextChanged = patch.changedPaths ?? cur.changedPaths;
			const nextCoverage = patch.coverage ?? cur.coverage;
			const nextReason = patch.coverageReason !== undefined ? patch.coverageReason : (cur.coverageReason ?? null);
			const nextState = patch.state ?? cur.state;
			const nextFiles = patch.files ?? cur.files;
			const nextCompletedAt = patch.completedAt !== undefined ? patch.completedAt : (cur.completedAt ?? null);
			this.db
				.prepare(
					`UPDATE turn_checkpoints
					SET parent_entry_id = ?,
						first_user_entry_id = ?,
						head_entry_id = ?,
						changed_paths_json = ?,
						coverage = ?,
						coverage_reason = ?,
						state = ?,
						files_json = ?,
						completed_at = ?
					WHERE turn_id = ?`,
				)
				.run(
					nextParent,
					nextFirstUser,
					nextHead,
					JSON.stringify(nextChanged),
					nextCoverage,
					nextReason,
					nextState,
					JSON.stringify(nextFiles),
					nextCompletedAt,
					turnId,
				);
			return this.getTurnCheckpointByTurnId(cur.threadId, turnId);
		});
	}

	listTurnCheckpointDetails(
		threadId: string,
		options?: { states?: readonly TurnCheckpointState[] },
	): TurnCheckpointDetail[] {
		const states = options?.states;
		const rows =
			states && states.length > 0
				? (this.db
						.prepare(
							`SELECT * FROM turn_checkpoints WHERE thread_id = ? AND state IN (${states.map(() => "?").join(", ")}) ORDER BY sequence_index ASC`,
						)
						.all(threadId, ...states) as unknown as Array<Record<string, unknown>>)
				: (this.db
						.prepare("SELECT * FROM turn_checkpoints WHERE thread_id = ? ORDER BY sequence_index ASC")
						.all(threadId) as unknown as Array<Record<string, unknown>>);
		return rows.map((r) => this.mapTurnCheckpointRow(r));
	}

	listTurnCheckpoints(threadId: string, options?: { activeOnly?: boolean }): TurnCheckpoint[] {
		const details = this.listTurnCheckpointDetails(
			threadId,
			options?.activeOnly ? { states: ["active", "completed"] } : { states: ["completed", "active"] },
		);
		return details.map((d) => this.toPublicTurnCheckpoint(d));
	}

	saveTurnMutationReceipts(thread: ThreadRecord, turnId: string): void {
		const cp = this.getTurnCheckpointByTurnId(thread.threadId, turnId);
		const insert = this.db.prepare(`INSERT OR IGNORE INTO thread_mutation_receipts
			(receipt_id, workspace_id, thread_id, turn_id, baseline_id, path, before_hash, after_hash, op, origin, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
		for (const file of cp?.files ?? []) {
			for (const [index, mutation] of (file.mutations ?? []).entries()) {
				if (mutation.beforeHash === mutation.afterHash) continue;
				insert.run(
					JSON.stringify([turnId, file.relPath, index]),
					thread.workspaceId,
					thread.threadId,
					turnId,
					thread.baselineId ?? thread.threadId,
					file.relPath,
					mutation.beforeHash ?? null,
					mutation.afterHash ?? null,
					!mutation.afterHash ? "deleted" : !mutation.beforeHash ? "added" : "modified",
					mutation.origin,
					new Date().toISOString(),
				);
			}
		}
	}

	listArtifacts(thread: ThreadRecord, turnId?: string): TurnDeliveryFileRecord[] {
		const params = [thread.threadId, thread.baselineId ?? thread.threadId];
		if (turnId !== undefined) params.push(turnId);
		const rows = this.db
			.prepare(`SELECT path,before_hash,after_hash FROM thread_mutation_receipts
			WHERE thread_id=? AND baseline_id=? AND state='active' ${turnId === undefined ? "" : "AND turn_id=?"} ORDER BY seq`)
			.all(...params);
		const aggregate = new Map<string, { before: string | null; after: string | null }>();
		for (const row of rows) {
			const path = String(row.path);
			const current = aggregate.get(path);
			if (current) current.after = row.after_hash as string | null;
			else aggregate.set(path, { before: row.before_hash as string | null, after: row.after_hash as string | null });
		}
		const files: TurnDeliveryFileRecord[] = [];
		for (const [path, hashes] of aggregate) {
			if (hashes.before === hashes.after) continue;
			files.push({
				path,
				action: !hashes.after ? "deleted" : !hashes.before ? "added" : "modified",
				location: thread.sandboxMode === "worktree" ? "isolated" : "workspace",
			});
		}
		return files.sort((a, b) => a.path.localeCompare(b.path));
	}

	getRuntimeProbeReceipt(ownerId: string, key: string): string | undefined {
		const row = this.db
			.prepare("SELECT result_json FROM runtime_probe_receipts WHERE owner_id=? AND cache_key=?")
			.get(ownerId, key);
		return row ? String(row.result_json) : undefined;
	}

	saveRuntimeProbeReceipt(ownerId: string, key: string, result: string): void {
		this.db.prepare("INSERT OR REPLACE INTO runtime_probe_receipts VALUES (?, ?, ?)").run(ownerId, key, result);
	}

	getVerificationReceipt(threadId: string, key: string): string | undefined {
		const row = this.db
			.prepare("SELECT receipt_json FROM thread_verification_receipts WHERE thread_id=? AND cache_key=?")
			.get(threadId, key);
		return row ? String(row.receipt_json) : undefined;
	}

	saveVerificationReceipt(threadId: string, key: string, json: string): void {
		this.db
			.prepare(
				"INSERT OR REPLACE INTO thread_verification_receipts SELECT thread_id, ?, ? FROM threads WHERE thread_id=?",
			)
			.run(key, json, threadId);
	}

	getAutoConvergeSetting(): boolean {
		return this.db.prepare("SELECT value FROM meta WHERE key='red_blue_auto_converge'").get()?.value === "1";
	}

	setAutoConvergeSetting(enabled: boolean): void {
		this.db
			.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('red_blue_auto_converge',?)")
			.run(enabled ? "1" : "0");
	}

	getReviewBudget(thread: ThreadRecord, enabled: boolean) {
		const row = this.db.prepare("SELECT * FROM thread_review_budget WHERE thread_id=?").get(thread.threadId);
		return {
			reviewChainId: row ? String(row.chain_id) : undefined,
			revision: row ? Number(row.revision) : (thread.revision ?? 0),
			roundsSpent: Number(row?.rounds_spent ?? 0),
			maxRounds: enabled ? Number(row?.max_rounds ?? 2) : 0,
			cancelled: Boolean(row?.cancelled),
		};
	}

	beginReviewChain(thread: ThreadRecord, restart = false): void {
		this.db
			.prepare(`INSERT INTO thread_review_budget (thread_id,chain_id,revision) VALUES (?,?,?)
			ON CONFLICT(thread_id) ${restart ? "DO UPDATE SET chain_id=excluded.chain_id,revision=excluded.revision,rounds_spent=0,cancelled=0" : "DO NOTHING"}`)
			.run(thread.threadId, randomUUID(), thread.revision ?? 0);
	}

	spendReviewRound(thread: ThreadRecord): boolean {
		this.beginReviewChain(thread);
		return (
			this.db
				.prepare(
					"UPDATE thread_review_budget SET rounds_spent=rounds_spent+1,revision=? WHERE thread_id=? AND rounds_spent<MIN(max_rounds,2) AND cancelled=0",
				)
				.run(thread.revision ?? 0, thread.threadId).changes === 1
		);
	}

	cancelReviewChain(thread: ThreadRecord): void {
		this.beginReviewChain(thread);
		this.db.prepare("UPDATE thread_review_budget SET cancelled=1 WHERE thread_id=?").run(thread.threadId);
	}

	markCheckpointsState(threadId: string, turnIds: readonly string[], state: TurnCheckpointState): number {
		if (turnIds.length === 0) return 0;
		const placeholders = turnIds.map(() => "?").join(", ");
		if (state === "rewound")
			this.db
				.prepare(
					`UPDATE thread_mutation_receipts SET state='rewound' WHERE thread_id=? AND turn_id IN (${placeholders})`,
				)
				.run(threadId, ...turnIds);
		const res = this.db
			.prepare(`UPDATE turn_checkpoints SET state = ? WHERE thread_id = ? AND turn_id IN (${placeholders})`)
			.run(state, threadId, ...turnIds);
		return Number(res.changes);
	}

	pruneCompletedCheckpoints(threadId: string, maxRetained: number): string[] {
		const cap = Math.max(1, Math.floor(maxRetained));
		return this.runInTransaction(() => {
			const completed = this.listTurnCheckpointDetails(threadId, { states: ["completed"] });
			if (completed.length <= cap) {
				return [];
			}
			const excess = completed.slice(0, completed.length - cap);
			const excessIds = excess.map((c) => c.checkpointId);
			const placeholders = excessIds.map(() => "?").join(", ");
			this.db
				.prepare(
					`UPDATE turn_checkpoints SET state = 'superseded', files_json = '[]' WHERE checkpoint_id IN (${placeholders})`,
				)
				.run(...excessIds);
			return excessIds;
		});
	}

	listReferencedCheckpointShas(): Set<string> {
		const rows = this.db
			.prepare("SELECT files_json FROM turn_checkpoints WHERE state IN ('active', 'completed', 'pending_conflict')")
			.all() as Array<{ files_json: string }>;
		const shas = new Set<string>();
		const held = this.db
			.prepare(
				"SELECT json_extract(j.value,'$.files_json') AS files_json FROM thread_trash t,json_each(t.snapshot_json,'$.turn_checkpoints') j WHERE t.recoverable_until>?",
			)
			.all(new Date().toISOString()) as Array<{ files_json: string }>;
		for (const row of [...rows, ...held]) {
			try {
				const files = JSON.parse(row.files_json) as TurnFileMutationRecord[];
				for (const item of files) {
					if (item.firstPreimage.sha256) shas.add(item.firstPreimage.sha256);
					if (item.postimage.sha256) shas.add(item.postimage.sha256);
				}
			} catch {
				// Ignore malformed row
			}
		}
		return shas;
	}

	private mapTurnRewindOpRow(row: Record<string, unknown>): TurnRewindOpRecord {
		return {
			opId: String(row.op_id),
			threadId: String(row.thread_id),
			workspaceId: String(row.workspace_id),
			workingDir: String(row.working_dir),
			targetTurnId: String(row.target_turn_id),
			affectedTurnIds: JSON.parse(String(row.affected_turn_ids_json)) as string[],
			priorLeafId: row.prior_leaf_id === null || row.prior_leaf_id === undefined ? null : String(row.prior_leaf_id),
			targetParentEntryId:
				row.target_parent_entry_id === null || row.target_parent_entry_id === undefined
					? null
					: String(row.target_parent_entry_id),
			targetUserEntryId:
				row.target_user_entry_id === null || row.target_user_entry_id === undefined
					? null
					: String(row.target_user_entry_id),
			ownerId: String(row.owner_id),
			ownerGeneration: Number(row.owner_generation),
			state: row.state as TurnRewindOpState,
			planJson: String(row.plan_json),
			...(row.conflict_paths_json ? { conflictPaths: JSON.parse(String(row.conflict_paths_json)) as string[] } : {}),
			...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	upsertTurnRewindOp(op: TurnRewindOpRecord): TurnRewindOpRecord {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO turn_rewind_ops (
					op_id, thread_id, workspace_id, working_dir, target_turn_id, affected_turn_ids_json,
					prior_leaf_id, target_parent_entry_id, target_user_entry_id, owner_id, owner_generation,
					state, plan_json, conflict_paths_json, error_message, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				op.opId,
				op.threadId,
				op.workspaceId,
				op.workingDir,
				op.targetTurnId,
				JSON.stringify(op.affectedTurnIds),
				op.priorLeafId,
				op.targetParentEntryId,
				op.targetUserEntryId,
				op.ownerId,
				op.ownerGeneration,
				op.state,
				op.planJson,
				op.conflictPaths ? JSON.stringify(op.conflictPaths) : null,
				op.errorMessage ?? null,
				op.createdAt,
				op.updatedAt,
			);
		return op;
	}

	getTurnRewindOp(opId: string): TurnRewindOpRecord | undefined {
		const row = this.db.prepare("SELECT * FROM turn_rewind_ops WHERE op_id = ?").get(opId) as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapTurnRewindOpRow(row) : undefined;
	}

	listNonTerminalRewindOps(threadId?: string): TurnRewindOpRecord[] {
		const rows = threadId
			? (this.db
					.prepare(
						"SELECT * FROM turn_rewind_ops WHERE thread_id = ? AND state NOT IN ('committed', 'rolled_back', 'resolved') ORDER BY created_at ASC",
					)
					.all(threadId) as unknown as Array<Record<string, unknown>>)
			: (this.db
					.prepare(
						"SELECT * FROM turn_rewind_ops WHERE state NOT IN ('committed', 'rolled_back', 'resolved') ORDER BY created_at ASC",
					)
					.all() as unknown as Array<Record<string, unknown>>);
		return rows.map((r) => this.mapTurnRewindOpRow(r));
	}

	getPendingRewindConflict(threadId: string): PendingRewindConflictRecord | null {
		const row = this.db
			.prepare(
				"SELECT * FROM turn_rewind_ops WHERE thread_id = ? AND state = 'pending_conflict' ORDER BY updated_at DESC LIMIT 1",
			)
			.get(threadId) as Record<string, unknown> | undefined;
		if (!row) return null;
		const op = this.mapTurnRewindOpRow(row);
		return {
			opId: op.opId,
			threadId: op.threadId,
			targetTurnId: op.targetTurnId,
			conflictPaths: op.conflictPaths ?? [],
			...(op.errorMessage ? { errorMessage: op.errorMessage } : {}),
			updatedAt: op.updatedAt,
		};
	}

	updateTurnRewindOpState(
		opId: string,
		state: TurnRewindOpState,
		extra?: { conflictPaths?: string[]; errorMessage?: string | null },
	): TurnRewindOpRecord | undefined {
		const now = new Date().toISOString();
		const res = this.db
			.prepare(
				`UPDATE turn_rewind_ops
				SET state = ?,
					conflict_paths_json = COALESCE(?, conflict_paths_json),
					error_message = COALESCE(?, error_message),
					updated_at = ?
				WHERE op_id = ?`,
			)
			.run(
				state,
				extra?.conflictPaths ? JSON.stringify(extra.conflictPaths) : null,
				extra?.errorMessage !== undefined ? extra.errorMessage : null,
				now,
				opId,
			);
		if (Number(res.changes) === 0) return undefined;
		const updated = this.getTurnRewindOp(opId);
		if (updated && state === "pending_conflict") {
			const conflictLabel = (updated.conflictPaths ?? []).join(", ");
			this.db
				.prepare("UPDATE threads SET recovery_note = ?, updated_at = ? WHERE thread_id = ?")
				.run(`Rewind conflict pending (${updated.opId}): ${conflictLabel}`, now, updated.threadId);
		}
		return updated;
	}

	clearThreadPendingRewindConflict(threadId: string, opId: string): boolean {
		return this.runInTransaction(() => {
			const res = this.db
				.prepare(
					"UPDATE turn_rewind_ops SET state = 'resolved', updated_at = ? WHERE thread_id = ? AND op_id = ? AND state = 'pending_conflict'",
				)
				.run(new Date().toISOString(), threadId, opId);
			if (Number(res.changes) !== 1) return false;
			this.db
				.prepare("UPDATE threads SET recovery_note = NULL, updated_at = ? WHERE thread_id = ?")
				.run(new Date().toISOString(), threadId);
			return true;
		});
	}

	private mapCampaignMountRevisionRow(row: Record<string, unknown>): CampaignMountRevisionRecord {
		return {
			applyId: String(row.apply_id),
			operationId: String(row.operation_id),
			campaignId: String(row.campaign_id),
			workspaceId: String(row.workspace_id),
			mountRoot: String(row.mount_root),
			campaignRevision: Number(row.campaign_revision),
			parentApplyId:
				row.parent_apply_id === null || row.parent_apply_id === undefined ? null : String(row.parent_apply_id),
			lineageEpoch: Number(row.lineage_epoch),
			state: row.state === "rolled_back" ? "rolled_back" : "active",
			requestDigest: String(row.request_digest),
			appliedPaths: JSON.parse(String(row.applied_paths_json)) as string[],
			files: JSON.parse(String(row.files_json)) as CampaignMountRevisionFile[],
			createdAt: String(row.created_at),
		};
	}

	insertCampaignMountRevision(rec: CampaignMountRevisionRecord): CampaignMountRevisionRecord {
		this.db
			.prepare(
				`INSERT INTO campaign_mount_revisions (
					apply_id, operation_id, campaign_id, workspace_id, mount_root, campaign_revision,
					parent_apply_id, lineage_epoch, state, request_digest, applied_paths_json, files_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				rec.applyId,
				rec.operationId,
				rec.campaignId,
				rec.workspaceId,
				canonicalLockPath(rec.mountRoot),
				rec.campaignRevision,
				rec.parentApplyId,
				rec.lineageEpoch,
				rec.state,
				rec.requestDigest,
				JSON.stringify(rec.appliedPaths),
				JSON.stringify(rec.files),
				rec.createdAt,
			);
		return rec;
	}

	listCampaignMountRevisions(campaignId: string, options?: { activeOnly?: boolean }): CampaignMountRevisionRecord[] {
		const rows = options?.activeOnly
			? (this.db
					.prepare(
						"SELECT * FROM campaign_mount_revisions WHERE campaign_id = ? AND state = 'active' ORDER BY rowid ASC",
					)
					.all(campaignId) as unknown as Array<Record<string, unknown>>)
			: (this.db
					.prepare("SELECT * FROM campaign_mount_revisions WHERE campaign_id = ? ORDER BY rowid ASC")
					.all(campaignId) as unknown as Array<Record<string, unknown>>);
		return rows.map((r) => this.mapCampaignMountRevisionRow(r));
	}

	getLatestActiveCampaignMountRevision(campaignId: string): CampaignMountRevisionRecord | undefined {
		const row = this.db
			.prepare(
				"SELECT * FROM campaign_mount_revisions WHERE campaign_id = ? AND state = 'active' ORDER BY rowid DESC LIMIT 1",
			)
			.get(campaignId) as Record<string, unknown> | undefined;
		return row ? this.mapCampaignMountRevisionRow(row) : undefined;
	}

	listActiveMountRevisionsForMount(workspaceId: string, mountRoot: string): CampaignMountRevisionRecord[] {
		const canonRoot = canonicalLockPath(mountRoot);
		const rows = this.db
			.prepare(
				"SELECT * FROM campaign_mount_revisions WHERE state = 'active' AND (workspace_id = ? OR mount_root = ?) ORDER BY rowid ASC",
			)
			.all(workspaceId, canonRoot) as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapCampaignMountRevisionRow(r));
	}

	markCampaignMountRevisionsRolledBack(campaignId: string, applyIds: readonly string[]): number {
		if (applyIds.length === 0) return 0;
		const placeholders = applyIds.map(() => "?").join(", ");
		const res = this.db
			.prepare(
				`UPDATE campaign_mount_revisions SET state = 'rolled_back' WHERE campaign_id = ? AND apply_id IN (${placeholders})`,
			)
			.run(campaignId, ...applyIds);
		return Number(res.changes);
	}

	collectLiveCampaignMountBlobShas(): Set<string> {
		const shas = new Set<string>();
		const rows = this.db
			.prepare("SELECT files_json FROM campaign_mount_revisions WHERE state = 'active'")
			.all() as unknown as Array<{ files_json: string }>;
		for (const row of rows) {
			try {
				const files = JSON.parse(row.files_json) as CampaignMountRevisionFile[];
				for (const f of files) {
					if (f.preimage?.sha256) shas.add(f.preimage.sha256);
					if (f.postimage?.sha256) shas.add(f.postimage.sha256);
				}
			} catch {
				// Ignore corrupt row metadata during blob mark sweep.
			}
		}
		return shas;
	}

	private mapCampaignMountOpRow(row: Record<string, unknown>): CampaignMountOpRecord {
		return {
			opId: String(row.op_id),
			kind: row.kind === "rollback" ? "rollback" : "apply",
			campaignId: String(row.campaign_id),
			workspaceId: String(row.workspace_id),
			mountRoot: String(row.mount_root),
			requestDigest: String(row.request_digest),
			state: row.state as CampaignMountOpState,
			planJson: String(row.plan_json),
			...(row.receipt_json ? { receiptJson: String(row.receipt_json) } : {}),
			...(row.conflict_paths_json ? { conflictPaths: JSON.parse(String(row.conflict_paths_json)) as string[] } : {}),
			...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	upsertCampaignMountOp(op: CampaignMountOpRecord): CampaignMountOpRecord {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO campaign_mount_ops (
					op_id, kind, campaign_id, workspace_id, mount_root, request_digest,
					state, plan_json, receipt_json, conflict_paths_json, error_message, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				op.opId,
				op.kind,
				op.campaignId,
				op.workspaceId,
				canonicalLockPath(op.mountRoot),
				op.requestDigest,
				op.state,
				op.planJson,
				op.receiptJson ?? null,
				op.conflictPaths ? JSON.stringify(op.conflictPaths) : null,
				op.errorMessage ?? null,
				op.createdAt,
				op.updatedAt,
			);
		return op;
	}

	getCampaignMountOp(opId: string): CampaignMountOpRecord | undefined {
		const row = this.db.prepare("SELECT * FROM campaign_mount_ops WHERE op_id = ?").get(opId) as
			| Record<string, unknown>
			| undefined;
		return row ? this.mapCampaignMountOpRow(row) : undefined;
	}

	updateCampaignMountOpState(
		opId: string,
		state: CampaignMountOpState,
		extra?: { receiptJson?: string | null; conflictPaths?: string[]; errorMessage?: string | null },
	): CampaignMountOpRecord | undefined {
		const now = new Date().toISOString();
		const res = this.db
			.prepare(
				`UPDATE campaign_mount_ops
				SET state = ?,
					receipt_json = COALESCE(?, receipt_json),
					conflict_paths_json = COALESCE(?, conflict_paths_json),
					error_message = COALESCE(?, error_message),
					updated_at = ?
				WHERE op_id = ?`,
			)
			.run(
				state,
				extra?.receiptJson !== undefined ? extra.receiptJson : null,
				extra?.conflictPaths ? JSON.stringify(extra.conflictPaths) : null,
				extra?.errorMessage !== undefined ? extra.errorMessage : null,
				now,
				opId,
			);
		if (Number(res.changes) === 0) return undefined;
		return this.getCampaignMountOp(opId);
	}

	listNonTerminalCampaignMountOps(): CampaignMountOpRecord[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM campaign_mount_ops WHERE state NOT IN ('committed', 'rolled_back', 'resolved') ORDER BY created_at ASC",
			)
			.all() as unknown as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapCampaignMountOpRow(r));
	}

	listPendingCampaignMountConflicts(filter?: {
		campaignId?: string;
		workspaceId?: string;
		mountRoot?: string;
	}): PendingCampaignMountConflictRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM campaign_mount_ops WHERE state = 'pending_conflict' ORDER BY updated_at DESC")
			.all() as unknown as Array<Record<string, unknown>>;
		const canonRoot = filter?.mountRoot ? canonicalLockPath(filter.mountRoot) : undefined;
		const out: PendingCampaignMountConflictRecord[] = [];
		for (const r of rows) {
			const op = this.mapCampaignMountOpRow(r);
			if (filter?.campaignId && op.campaignId !== filter.campaignId) continue;
			if (filter?.workspaceId || canonRoot) {
				const matchesWs = Boolean(filter?.workspaceId && op.workspaceId === filter.workspaceId);
				const matchesRoot = Boolean(canonRoot && canonicalLockPath(op.mountRoot) === canonRoot);
				if (!matchesWs && !matchesRoot) continue;
			}
			out.push({
				opId: op.opId,
				kind: op.kind,
				campaignId: op.campaignId,
				workspaceId: op.workspaceId,
				mountRoot: op.mountRoot,
				conflictPaths: op.conflictPaths ?? [],
				...(op.errorMessage ? { errorMessage: op.errorMessage } : {}),
				updatedAt: op.updatedAt,
			});
		}
		return out;
	}

	hasPendingThreadRewindConflictOnMount(filter: {
		workspaceId?: string;
		mountRoot?: string;
	}): PendingRewindConflictRecord | null {
		const rows = this.db
			.prepare("SELECT * FROM turn_rewind_ops WHERE state = 'pending_conflict' ORDER BY updated_at DESC")
			.all() as unknown as Array<Record<string, unknown>>;
		const canonRoot = filter.mountRoot ? canonicalLockPath(filter.mountRoot) : undefined;
		for (const r of rows) {
			const op = this.mapTurnRewindOpRow(r);
			const matchesWs = Boolean(filter.workspaceId && op.workspaceId === filter.workspaceId);
			const matchesRoot = Boolean(canonRoot && canonicalLockPath(op.workingDir) === canonRoot);
			if (matchesWs || matchesRoot) {
				return {
					opId: op.opId,
					threadId: op.threadId,
					targetTurnId: op.targetTurnId,
					conflictPaths: op.conflictPaths ?? [],
					...(op.errorMessage ? { errorMessage: op.errorMessage } : {}),
					updatedAt: op.updatedAt,
				};
			}
		}
		return null;
	}

	resolvePendingCampaignMountConflict(opId: string, campaignId?: string): boolean {
		const now = new Date().toISOString();
		const res = campaignId
			? this.db
					.prepare(
						"UPDATE campaign_mount_ops SET state = 'resolved', updated_at = ? WHERE op_id = ? AND campaign_id = ? AND state = 'pending_conflict'",
					)
					.run(now, opId, campaignId)
			: this.db
					.prepare(
						"UPDATE campaign_mount_ops SET state = 'resolved', updated_at = ? WHERE op_id = ? AND state = 'pending_conflict'",
					)
					.run(now, opId);
		return Number(res.changes) === 1;
	}

	close(): void {
		this.db.close();
	}
}
