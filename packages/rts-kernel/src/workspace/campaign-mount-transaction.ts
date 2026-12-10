import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	CampaignApplyConflict,
	CampaignApplyResult,
	CampaignMountRecoveryReport,
	CampaignMountRevisionFile,
	CampaignMountRevisionRecord,
	CampaignRecord,
	CampaignRollbackBlockReason,
	CampaignRollbackFilePreview,
	CampaignRollbackPreview,
	CampaignRollbackReceipt,
	TurnFileSnapshotMeta,
} from "../contracts/types.ts";
import { acquireWorkspaceWriterLockAsync } from "../harness/patch-transaction.ts";
import { acquirePatchWriterLock } from "../state/owner-lock.ts";
import type { CampaignMountOpRecord, SqliteStore } from "../state/sqlite-store.ts";
import {
	CampaignApplyConflictError,
	collectCampaignCurrentFiles,
	inspectDestinationSafety,
	matchesPrefixSet,
	matchesSkippedOrExcluded,
} from "./campaign-baseline.ts";
import {
	assertNoSymlinkEscape,
	canonicalComparePath,
	normalizeRelativeScope,
	resolveCandidateToRelativeScope,
} from "./path-guard.ts";

export type CampaignMountErrorCode =
	| "stale_base"
	| "stale_head"
	| "operation_id_conflict"
	| "pending_conflict"
	| "external_edit"
	| "unsafe_path"
	| "missing_coverage"
	| "invalid_preview"
	| "campaign_busy"
	| "not_found"
	| "invalid_state";

export class CampaignMountTransactionError extends Error {
	override name = "CampaignMountTransactionError";
	readonly code: CampaignMountErrorCode;
	readonly statusCode: number;
	readonly paths?: string[];
	readonly opId?: string;

	constructor(message: string, code: CampaignMountErrorCode, statusCode: number, paths?: string[], opId?: string) {
		super(message);
		this.code = code;
		this.statusCode = statusCode;
		this.paths = paths;
		this.opId = opId;
	}
}

export class SimulatedMountTxCrashError extends Error {
	override name = "SimulatedMountTxCrashError";
}

export interface CampaignMountTxTestHooks {
	onMountOpStage?: (
		stage: "after_prepared" | "after_first_file" | "after_files_applied",
		opId: string,
	) => void | Promise<void>;
}

export interface ApplyCampaignRevisionInput {
	campaignId: string;
	selectedPaths?: readonly string[];
	force?: boolean;
	expectedMountBase?: string;
	operationId?: string;
	isCampaignBusy?: () => boolean;
}

export interface CampaignMountTransactionManagerOptions {
	opsDir: string;
	locksDir: string;
	store: SqliteStore;
	protectedDirs?: readonly string[];
	testHooks?: CampaignMountTxTestHooks;
}

type MountSource = Extract<NonNullable<CampaignRecord["source"]>, { kind: "mount" }>;
type MountMeta = NonNullable<ReturnType<SqliteStore["getCampaignM2Meta"]>>;

interface Mount {
	campaign: CampaignRecord;
	meta: MountMeta;
	source: MountSource;
	workspaceId: string;
	mountRoot: string;
}

interface FileItem {
	relPath: string;
	before: TurnFileSnapshotMeta;
	target: TurnFileSnapshotMeta;
}

interface ApplyCandidate {
	relPath: string;
	source?: { hash: string; size: number };
}

interface PlanBase {
	opId: string;
	campaignId: string;
	workspaceId: string;
	mountRoot: string;
	requestDigest: string;
	createdAt: string;
	items: FileItem[];
}

interface ApplyPlan extends PlanBase {
	kind: "apply";
	applyId: string;
	campaignRevision: number;
	parentApplyId: string | null;
	lineageEpoch: number;
	appliedPaths: string[];
}

interface RollbackPlan extends PlanBase {
	kind: "rollback";
	expectedHead: string;
	parentApplyId: string | null;
	applyIds: string[];
	revisionIds: number[];
}

type Plan = ApplyPlan | RollbackPlan;

type Journal =
	| { state: "prepared"; plan: Plan }
	| { state: "files_applied"; plan: Plan; postimages: TurnFileSnapshotMeta[] };

interface RollbackSelection {
	previewId: string;
	expiresAt: number;
	campaignId: string;
	workspaceId: string;
	mountRoot: string;
	expectedHead: string;
	parentApplyId: string | null;
	applyIds: string[];
	revisionIds: number[];
	items: FileItem[];
}

interface FileRead {
	meta: TurnFileSnapshotMeta;
	bytes?: Buffer;
}

type MountReceipt =
	| { kind: "apply"; receipt: CampaignApplyResult }
	| { kind: "rollback"; receipt: CampaignRollbackReceipt };

const ABSENT: TurnFileSnapshotMeta = { exists: false };
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEWS = 256;
const SHA256 = /^[a-f0-9]{64}$/;
const OP_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class CampaignMountTransactionManager {
	private readonly opsDir: string;
	private readonly locksDir: string;
	private readonly store: SqliteStore;
	private readonly protectedDirs: readonly string[];
	private readonly testHooks?: CampaignMountTxTestHooks;
	private readonly previews = new Map<string, RollbackSelection>();

	constructor(options: CampaignMountTransactionManagerOptions) {
		this.opsDir = resolve(options.opsDir);
		this.locksDir = options.locksDir;
		this.store = options.store;
		this.protectedDirs = [
			this.opsDir,
			resolve(options.locksDir),
			...(options.protectedDirs ?? []).map((path) => resolve(path)),
		];
		this.testHooks = options.testHooks;
		mkdirSync(join(this.opsDir, "blobs"), { recursive: true });
	}

	async applyCampaignRevision(input: ApplyCampaignRevisionInput): Promise<CampaignApplyResult> {
		checkBusy(input.isCampaignBusy);
		const opId = operationId(input.operationId, "apply");
		const initialCampaign = this.getCampaign(input.campaignId);
		const initial = applyRequest(input, initialCampaign);
		const replay = this.replay(opId, "apply", initial.requestDigest);
		if (replay) return replay;

		const release = await acquireWorkspaceWriterLockAsync(this.locksDir);
		try {
			checkBusy(input.isCampaignBusy);
			const campaign = this.getCampaign(input.campaignId);
			const { selected, requestDigest } = applyRequest(input, campaign);
			const lockedReplay = this.replay(opId, "apply", requestDigest);
			if (lockedReplay) return lockedReplay;

			const mount = this.getMount(campaign);
			this.assertMountAvailable(mount);
			const mountHead = this.mountHead(mount) ?? "initial";
			if (input.expectedMountBase !== undefined && input.expectedMountBase !== mountHead) {
				throw new CampaignMountTransactionError("Mount base changed", "stale_base", 409, undefined, opId);
			}

			const active = this.store.listCampaignMountRevisions(campaign.id, { activeOnly: true });
			const candidates = this.planApply(mount, active, selected, Boolean(input.force));
			const createdAt = new Date().toISOString();
			if (candidates.length === 0) {
				const receipt: CampaignApplyResult = {
					campaignId: campaign.id,
					workspaceId: mount.workspaceId,
					revision: campaign.revision,
					appliedPaths: [],
					appliedAt: createdAt,
					operationId: opId,
					headApplyId: mountHead,
				};
				this.store.upsertCampaignMountOp({
					opId,
					kind: "apply",
					campaignId: campaign.id,
					workspaceId: mount.workspaceId,
					mountRoot: mount.mountRoot,
					requestDigest,
					state: "committed",
					planJson: "{}",
					receiptJson: JSON.stringify(receipt),
					createdAt,
					updatedAt: createdAt,
				});
				return receipt;
			}

			const history = this.store.listCampaignMountRevisions(campaign.id);
			const maxEpoch = history.reduce((max, revision) => Math.max(max, revision.lineageEpoch), 0);
			const plan: ApplyPlan = {
				kind: "apply",
				opId,
				requestDigest,
				campaignId: campaign.id,
				workspaceId: mount.workspaceId,
				mountRoot: mount.mountRoot,
				createdAt,
				applyId: newId("apply"),
				campaignRevision: campaign.revision,
				parentApplyId: active.at(-1)?.applyId ?? null,
				lineageEpoch: Math.max(1, maxEpoch + (history.at(-1)?.state === "rolled_back" ? 1 : 0)),
				appliedPaths: candidates.map(({ relPath }) => relPath),
				items: [],
			};

			for (const { relPath, source, before } of candidates) {
				let target = ABSENT;
				if (source) {
					const stagingPath = assertNoSymlinkEscape(campaign.workspaceDir, relPath, { checkHardLinks: true });
					const staged = readSnapshot(stagingPath, relPath);
					if (!staged.bytes || staged.meta.sha256 !== source.hash || staged.meta.size !== source.size) {
						throw externalEdit([relPath]);
					}
					this.storeSnapshot(staged);
					target = staged.meta;
				}
				const current = this.readMount(mount.mountRoot, relPath);
				if (!sameFileIdentity(current.meta, before)) throw externalEdit([relPath]);
				this.storeSnapshot(current);
				plan.items.push({ relPath, before: current.meta, target });
			}

			const result = await this.run(plan);
			if (result.kind !== "apply") throw invalidState("Unexpected apply receipt");
			return result.receipt;
		} finally {
			release();
		}
	}

	previewRollback(campaignId: string, firstTarget: string | number): CampaignRollbackPreview {
		this.evictPreviews();
		let mount: Mount;
		try {
			mount = this.getMount(this.getCampaign(campaignId));
			this.assertMountAvailable(mount);
		} catch (error) {
			if (
				error instanceof CampaignMountTransactionError &&
				(error.code === "not_found" || error.code === "pending_conflict" || error.code === "unsafe_path")
			) {
				return blocked(campaignId, error.code, error.paths ?? [], error.message);
			}
			throw error;
		}

		const active = this.store.listCampaignMountRevisions(campaignId, { activeOnly: true });
		if (
			mount.source.appliedRevision !== undefined &&
			!active.some((revision) => revision.campaignRevision === mount.source.appliedRevision)
		) {
			return blocked(campaignId, "missing_coverage", [], "Applied revision lacks durable preimage history");
		}
		const targetText = String(firstTarget);
		const targetRev =
			typeof firstTarget === "number" ? firstTarget : /^\d+$/.test(targetText) ? Number(targetText) : NaN;
		const targetIndex = active.findIndex(
			(revision) =>
				revision.applyId === targetText || (Number.isInteger(targetRev) && revision.campaignRevision === targetRev),
		);
		const head = active.at(-1);
		const target = active[targetIndex];
		if (!head || !target) return blocked(campaignId, "not_found");
		if (this.mountHead(mount) !== head.applyId) return blocked(campaignId, "stale_head");

		const suffix = active.slice(targetIndex);
		const pathsByKey = new Map<string, FileItem>();
		for (const revision of suffix) {
			for (const file of revision.files) {
				const key = canonicalComparePath(file.relPath);
				const prior = pathsByKey.get(key);
				if (prior && !sameFileContents(prior.before, file.preimage)) {
					return blocked(campaignId, "external_edit", [file.relPath]);
				}
				pathsByKey.set(key, {
					relPath: file.relPath,
					before: file.postimage,
					target: prior?.target ?? file.preimage,
				});
			}
		}

		const items = [...pathsByKey.values()];
		const paths: CampaignRollbackFilePreview[] = [];
		for (const item of items) {
			try {
				if (!sameFileContents(this.readMount(mount.mountRoot, item.relPath).meta, item.before)) {
					return blocked(campaignId, "external_edit", [item.relPath]);
				}
			} catch (error) {
				if (
					error instanceof CampaignMountTransactionError &&
					(error.code === "unsafe_path" || error.code === "external_edit")
				) {
					return blocked(campaignId, error.code, [item.relPath]);
				}
				throw error;
			}
			if (!sameFileContents(item.before, item.target)) {
				paths.push({
					relPath: item.relPath,
					action: !item.before.exists ? "recreate" : !item.target.exists ? "delete" : "restore",
				});
			}
		}

		const previewId = newId("rbprev");
		const revisionIds = suffix.map((revision) => revision.campaignRevision);
		const applyIds = suffix.map((revision) => revision.applyId);
		if (this.previews.size >= MAX_PREVIEWS) {
			const oldest = this.previews.keys().next().value;
			if (oldest !== undefined) this.previews.delete(oldest);
		}
		this.previews.set(previewId, {
			previewId,
			expiresAt: Date.now() + PREVIEW_TTL_MS,
			campaignId,
			workspaceId: mount.workspaceId,
			mountRoot: mount.mountRoot,
			expectedHead: head.applyId,
			parentApplyId: target.parentApplyId,
			revisionIds,
			applyIds,
			items,
		});
		return {
			kind: "ready",
			previewId,
			campaignId,
			expectedHead: head.applyId,
			revisionIds: [...revisionIds],
			applyIds: [...applyIds],
			paths,
		};
	}

	async executeRollback(
		campaignId: string,
		previewId: string,
		operationIdInput?: string,
		isCampaignBusy?: () => boolean,
	): Promise<CampaignRollbackReceipt> {
		const opId = operationId(operationIdInput, "rb");
		checkBusy(isCampaignBusy);
		const requestDigest = digest(["rollback", campaignId, previewId]);
		const replay = this.replay(opId, "rollback", requestDigest);
		if (replay) return replay;

		const release = await acquireWorkspaceWriterLockAsync(this.locksDir);
		try {
			checkBusy(isCampaignBusy);
			const lockedReplay = this.replay(opId, "rollback", requestDigest);
			if (lockedReplay) return lockedReplay;
			const mount = this.getMount(this.getCampaign(campaignId));
			this.assertMountAvailable(mount);
			this.evictPreviews();

			const preview = this.previews.get(previewId);
			if (!preview || preview.campaignId !== campaignId) {
				throw new CampaignMountTransactionError(
					"Rollback preview is missing or expired",
					"invalid_preview",
					409,
					undefined,
					opId,
				);
			}
			if (
				preview.workspaceId !== mount.workspaceId ||
				pathKey(preview.mountRoot) !== pathKey(mount.mountRoot) ||
				this.store.getLatestActiveCampaignMountRevision(campaignId)?.applyId !== preview.expectedHead ||
				this.mountHead(mount) !== preview.expectedHead
			) {
				this.previews.delete(previewId);
				throw new CampaignMountTransactionError("Rollback head changed", "stale_head", 409, undefined, opId);
			}

			const items: FileItem[] = [];
			for (const item of preview.items) {
				const current = this.readMount(mount.mountRoot, item.relPath);
				if (!sameFileContents(current.meta, item.before)) throw externalEdit([item.relPath]);
				if (!sameFileContents(item.before, item.target)) {
					this.storeSnapshot(current);
					if (item.target.exists) this.readBlob(item.target);
				}
				items.push({ ...item, before: current.meta });
			}
			const plan: RollbackPlan = {
				kind: "rollback",
				opId,
				requestDigest,
				campaignId,
				workspaceId: mount.workspaceId,
				mountRoot: mount.mountRoot,
				createdAt: new Date().toISOString(),
				expectedHead: preview.expectedHead,
				parentApplyId: preview.parentApplyId,
				applyIds: preview.applyIds,
				revisionIds: preview.revisionIds,
				items,
			};
			const result = await this.run(plan);
			this.previews.delete(previewId);
			if (result.kind !== "rollback") throw invalidState("Unexpected rollback receipt");
			return result.receipt;
		} finally {
			release();
		}
	}

	recoverIncompleteOps(): CampaignMountRecoveryReport {
		const lock = acquirePatchWriterLock(this.locksDir);
		try {
			const report: CampaignMountRecoveryReport = {
				scannedJournals: 0,
				recoveredOps: [],
				rolledBackOps: [],
				conflicts: [],
			};
			const records = new Map(this.store.listNonTerminalCampaignMountOps().map((record) => [record.opId, record]));
			const journals = new Map<string, Journal>();
			if (statIfPresent(this.opsDir)) {
				for (const name of readdirSync(this.opsDir).sort()) {
					const match = /^cm-([A-Za-z0-9_-]{1,128})\.json$/.exec(name);
					const opId = match?.[1];
					if (!opId) continue;
					report.scannedJournals++;
					const record = records.get(opId) ?? this.store.getCampaignMountOp(opId);
					if (record?.state === "pending_conflict") continue;
					if (record && isTerminal(record.state)) {
						this.retireJournal(opId);
						continue;
					}
					const path = this.journalPath(opId);
					const disk = readSnapshot(path, name);
					if (!disk.bytes) throw invalidState(`Missing journal for ${opId}`);
					const journal = parseJournal(disk.bytes.toString("utf8"), opId);
					if (record) assertJournalMatchesRecord(journal, record);
					if (record?.state !== "files_applied" || journal.state === "files_applied") {
						journals.set(opId, journal);
					}
				}
			}

			for (const record of records.values()) {
				if (record.state !== "prepared" && record.state !== "files_applied") continue;
				if (journals.has(record.opId)) continue;
				const journal = parseJournal(record.planJson, record.opId);
				assertJournalMatchesRecord(journal, record);
				if (journal.state !== record.state)
					throw invalidState(`Missing ${record.state} journal for ${record.opId}`);
				journals.set(record.opId, journal);
			}

			const ordered = [...journals.values()].sort(
				(a, b) => a.plan.createdAt.localeCompare(b.plan.createdAt) || a.plan.opId.localeCompare(b.plan.opId),
			);
			for (const journal of ordered) {
				const { plan } = journal;
				this.store.upsertCampaignMountOp(toRecord(journal));
				try {
					const mount = this.getMount(this.getCampaign(plan.campaignId));
					if (mount.workspaceId !== plan.workspaceId || pathKey(mount.mountRoot) !== pathKey(plan.mountRoot)) {
						throw invalidState("Campaign mount changed since the operation was prepared");
					}
					this.assertMountAvailable(mount, plan.opId, false);
					if (journal.state === "prepared") {
						this.restorePrepared(plan.mountRoot, plan.items);
						this.setOpState(plan.opId, "rolled_back");
						report.rolledBackOps.push(plan.opId);
					} else {
						this.validateApplied(journal);
						this.commit(journal);
						report.recoveredOps.push(plan.opId);
					}
					this.retireJournal(plan.opId);
				} catch (error) {
					this.quarantine(plan, error);
				}
			}
			report.conflicts = this.store.listPendingCampaignMountConflicts();
			return report;
		} finally {
			lock.release();
		}
	}

	private getCampaign(campaignId: string): CampaignRecord {
		const campaign = this.store.getCampaign(campaignId);
		if (!campaign) throw new CampaignMountTransactionError("Campaign not found", "not_found", 404);
		return campaign;
	}

	private getMount(campaign: CampaignRecord): Mount {
		const meta = this.store.getCampaignM2Meta(campaign.id);
		const source = meta?.source ?? campaign.source;
		if (!meta || source?.kind !== "mount") {
			throw new CampaignMountTransactionError("Campaign mount not found", "not_found", 404);
		}
		const workspace = this.store.getWorkspace(source.workspaceId);
		if (!workspace) throw new CampaignMountTransactionError("Workspace not found", "not_found", 404);
		if (pathKey(resolve(workspace.rootPath)) !== pathKey(resolve(source.rootPath))) {
			throw new CampaignMountTransactionError("Workspace mount root changed", "unsafe_path", 409);
		}
		return { campaign, meta, source, workspaceId: source.workspaceId, mountRoot: source.rootPath };
	}

	private mountHead(mount: Mount): string | undefined {
		return this.store.listActiveMountRevisionsForMount(mount.workspaceId, mount.mountRoot).at(-1)?.applyId;
	}

	private assertMountAvailable(mount: Mount, opId?: string, checkIncomplete = true): void {
		const filter = { workspaceId: mount.workspaceId, mountRoot: mount.mountRoot };
		const conflict = this.store.listPendingCampaignMountConflicts(filter).find((entry) => entry.opId !== opId);
		const rewind = this.store.hasPendingThreadRewindConflictOnMount(filter);
		const pending = conflict ?? rewind;
		if (pending) {
			throw new CampaignMountTransactionError(
				"Mount has a pending conflict",
				"pending_conflict",
				409,
				pending.conflictPaths,
				pending.opId,
			);
		}
		if (!checkIncomplete) return;
		const incomplete = this.store
			.listNonTerminalCampaignMountOps()
			.find(
				(entry) =>
					entry.workspaceId === mount.workspaceId &&
					pathKey(entry.mountRoot) === pathKey(mount.mountRoot) &&
					entry.opId !== opId,
			);
		if (incomplete) {
			throw new CampaignMountTransactionError(
				"Mount operation requires recovery",
				"pending_conflict",
				409,
				incomplete.conflictPaths,
				incomplete.opId,
			);
		}
	}

	private replay(opId: string, kind: "apply", requestDigest: string): CampaignApplyResult | undefined;
	private replay(opId: string, kind: "rollback", requestDigest: string): CampaignRollbackReceipt | undefined;
	private replay(
		opId: string,
		kind: Plan["kind"],
		requestDigest: string,
	): CampaignApplyResult | CampaignRollbackReceipt | undefined {
		const existing = this.store.getCampaignMountOp(opId);
		if (!existing) return undefined;
		if (
			existing.kind === kind &&
			existing.state === "committed" &&
			existing.requestDigest === requestDigest &&
			existing.receiptJson
		) {
			// The receipt is written by the matching commit branch in the same SQLite transaction.
			return JSON.parse(existing.receiptJson) as CampaignApplyResult | CampaignRollbackReceipt;
		}
		throw new CampaignMountTransactionError(
			"Operation ID already used",
			"operation_id_conflict",
			409,
			undefined,
			opId,
		);
	}

	private planApply(
		mount: Mount,
		active: CampaignMountRevisionRecord[],
		selected: Set<string>,
		force: boolean,
	): (ApplyCandidate & { before: TurnFileSnapshotMeta })[] {
		const expected = new Map<string, { relPath: string; meta: TurnFileSnapshotMeta }>();
		for (const [relPath, entry] of Object.entries(mount.meta.baselineManifest ?? {})) {
			expected.set(canonicalComparePath(relPath), { relPath, meta: { exists: true, sha256: entry.hash } });
		}
		for (const revision of active) {
			for (const file of revision.files) {
				expected.set(canonicalComparePath(file.relPath), { relPath: file.relPath, meta: file.postimage });
			}
		}

		const { entries, symlinkPaths } = collectCampaignCurrentFiles(mount.campaign.workspaceDir);
		const candidates = new Map<string, ApplyCandidate>();
		const conflicts: CampaignApplyConflict[] = [];
		const skipped = new Set(mount.meta.skippedPaths);
		const selectedPath = (relPath: string) => selected.size === 0 || matchesPrefixSet(relPath, selected);
		for (const { relPath } of expected.values()) {
			if (selectedPath(relPath)) candidates.set(canonicalComparePath(relPath), { relPath });
		}
		for (const [relPath, source] of entries) {
			if (selectedPath(relPath)) candidates.set(canonicalComparePath(relPath), { relPath, source });
		}
		for (const relPath of symlinkPaths) {
			if (selectedPath(relPath) || [...selected].some((path) => matchesPrefixSet(path, new Set([relPath])))) {
				conflicts.push({ path: relPath, reason: "symlink_blocked", forceable: false });
			}
		}

		const writes: (ApplyCandidate & { before: TurnFileSnapshotMeta })[] = [];
		for (const [key, candidate] of candidates) {
			const { relPath, source } = candidate;
			const base = expected.get(key)?.meta ?? ABSENT;
			if (source ? base.exists && source.hash === base.sha256 : !base.exists) continue;
			if (matchesSkippedOrExcluded(relPath, skipped)) {
				conflicts.push({ path: relPath, reason: "skipped_source_path", forceable: false });
				continue;
			}

			let current: TurnFileSnapshotMeta;
			try {
				const dest = inspectDestinationSafety(mount.mountRoot, relPath);
				const reason = dest.conflictReason ?? (dest.isDir ? "type_collision" : undefined);
				if (reason) {
					conflicts.push({ path: relPath, reason, forceable: false });
					continue;
				}
				if (source) assertNoSymlinkEscape(mount.campaign.workspaceDir, relPath, { checkHardLinks: true });
				current = this.readMount(mount.mountRoot, relPath).meta;
			} catch (error) {
				if (!(error instanceof CampaignMountTransactionError) || error.code === "unsafe_path") {
					conflicts.push({ path: relPath, reason: "symlink_blocked", forceable: false });
					continue;
				}
				throw error;
			}

			if (!force) {
				if (!base.exists && current.exists) {
					conflicts.push({ path: relPath, reason: "created_externally", forceable: true });
				} else if (base.exists && !current.exists && source) {
					conflicts.push({ path: relPath, reason: "deleted_externally", forceable: true });
				} else if (base.exists && current.exists && current.sha256 !== base.sha256) {
					conflicts.push({ path: relPath, reason: "modified_externally", forceable: true });
				}
			}
			writes.push({ ...candidate, before: current });
		}
		if (conflicts.some((conflict) => !conflict.forceable) || (!force && conflicts.length > 0)) {
			throw new CampaignApplyConflictError(conflicts);
		}
		return writes.sort((a, b) => a.relPath.localeCompare(b.relPath));
	}

	private async run(plan: Plan): Promise<MountReceipt> {
		if (statIfPresent(this.journalPath(plan.opId))) {
			throw new CampaignMountTransactionError(
				"Operation ID already has a journal",
				"operation_id_conflict",
				409,
				undefined,
				plan.opId,
			);
		}
		const prepared: Journal = { state: "prepared", plan };
		this.persistJournal(prepared);
		this.store.upsertCampaignMountOp(toRecord(prepared));

		const attempted: FileItem[] = [];
		let publishingFilesApplied = false;
		try {
			await this.testHooks?.onMountOpStage?.("after_prepared", plan.opId);
			for (const item of plan.items) {
				const current = this.readMount(plan.mountRoot, item.relPath).meta;
				if (!sameFileIdentity(current, item.before)) throw externalEdit([item.relPath]);
				if (plan.kind === "rollback" && sameFileContents(item.before, item.target)) continue;
				attempted.push(item);
				this.writeMount(plan.mountRoot, item.relPath, current, item.target);
				if (attempted.length === 1) await this.testHooks?.onMountOpStage?.("after_first_file", plan.opId);
			}

			const postimages = plan.items.map((item) => {
				const actual = this.readMount(plan.mountRoot, item.relPath).meta;
				if (!sameFileContents(actual, item.target)) throw externalEdit([item.relPath]);
				return actual;
			});
			const applied: Journal = { state: "files_applied", plan, postimages };
			// Once publication starts, only recovery can choose the durable phase after an I/O failure.
			publishingFilesApplied = true;
			this.persistJournal(applied);
			this.store.upsertCampaignMountOp(toRecord(applied));
			await this.testHooks?.onMountOpStage?.("after_files_applied", plan.opId);
			this.validateApplied(applied);

			const result = this.commit(applied);
			this.retireJournal(plan.opId);
			return result;
		} catch (error) {
			if (error instanceof SimulatedMountTxCrashError || publishingFilesApplied) throw error;
			try {
				this.restorePrepared(plan.mountRoot, attempted);
				this.setOpState(plan.opId, "rolled_back");
				this.retireJournal(plan.opId);
			} catch (undoError) {
				this.quarantine(plan, undoError);
			}
			throw error;
		}
	}

	private commit(journal: Extract<Journal, { state: "files_applied" }>): MountReceipt {
		const { plan, postimages } = journal;
		return this.store.runInTransaction(() => {
			const mount = this.getMount(this.getCampaign(plan.campaignId));
			if (mount.workspaceId !== plan.workspaceId || pathKey(mount.mountRoot) !== pathKey(plan.mountRoot)) {
				throw invalidState("Campaign mount changed before commit");
			}
			const head = this.store.getLatestActiveCampaignMountRevision(plan.campaignId);
			if (plan.kind === "apply") {
				if ((head?.applyId ?? null) !== plan.parentApplyId)
					throw invalidState("Campaign apply parent changed before commit");
				const files: CampaignMountRevisionFile[] = plan.items.map((item, index) => ({
					relPath: item.relPath,
					preimage: item.before,
					postimage: postimages[index],
				}));
				this.store.insertCampaignMountRevision({
					applyId: plan.applyId,
					operationId: plan.opId,
					campaignId: plan.campaignId,
					workspaceId: plan.workspaceId,
					mountRoot: plan.mountRoot,
					campaignRevision: plan.campaignRevision,
					parentApplyId: plan.parentApplyId,
					lineageEpoch: plan.lineageEpoch,
					state: "active",
					requestDigest: plan.requestDigest,
					appliedPaths: plan.appliedPaths,
					files,
					createdAt: plan.createdAt,
				});
				this.store.setCampaignM2Meta(plan.campaignId, {
					source: { ...mount.source, appliedRevision: plan.campaignRevision, appliedAt: plan.createdAt },
				});
				const receipt: CampaignApplyResult = {
					campaignId: plan.campaignId,
					workspaceId: plan.workspaceId,
					revision: plan.campaignRevision,
					appliedPaths: plan.appliedPaths,
					appliedAt: plan.createdAt,
					operationId: plan.opId,
					applyId: plan.applyId,
					parentApplyId: plan.parentApplyId,
					headApplyId: plan.applyId,
					lineageEpoch: plan.lineageEpoch,
				};
				this.setOpState(plan.opId, "committed", { receiptJson: JSON.stringify(receipt) });
				return { kind: "apply", receipt };
			}

			if (head?.applyId !== plan.expectedHead || this.mountHead(mount) !== plan.expectedHead) {
				throw new CampaignMountTransactionError("Rollback head changed", "stale_head", 409, undefined, plan.opId);
			}
			const marked = this.store.markCampaignMountRevisionsRolledBack(plan.campaignId, plan.applyIds);
			if (marked !== plan.applyIds.length) throw invalidState("Rollback suffix changed before commit");
			const remaining = this.store.getLatestActiveCampaignMountRevision(plan.campaignId);
			if ((remaining?.applyId ?? null) !== plan.parentApplyId)
				throw invalidState("Rollback parent changed before commit");
			const source = { ...mount.source };
			if (remaining) {
				source.appliedRevision = remaining.campaignRevision;
				source.appliedAt = remaining.createdAt;
			} else {
				delete source.appliedRevision;
				delete source.appliedAt;
			}
			this.store.setCampaignM2Meta(plan.campaignId, { source });
			const receipt: CampaignRollbackReceipt = {
				operationId: plan.opId,
				campaignId: plan.campaignId,
				workspaceId: plan.workspaceId,
				head: plan.parentApplyId,
				rolledBackRevisionIds: plan.revisionIds,
				rolledBackApplyIds: plan.applyIds,
				restoredPaths: plan.items
					.filter((item) => !sameFileContents(item.before, item.target))
					.map((item) => item.relPath),
				rolledBackAt: plan.createdAt,
			};
			this.setOpState(plan.opId, "committed", { receiptJson: JSON.stringify(receipt) });
			return { kind: "rollback", receipt };
		});
	}

	private validateApplied(journal: Extract<Journal, { state: "files_applied" }>): void {
		const drift: string[] = [];
		for (const [index, item] of journal.plan.items.entries()) {
			const current = this.readMount(journal.plan.mountRoot, item.relPath).meta;
			if (!sameFileIdentity(current, journal.postimages[index]) || !sameFileContents(current, item.target)) {
				drift.push(item.relPath);
			}
		}
		if (drift.length > 0) throw externalEdit(drift);
	}

	private restorePrepared(mountRoot: string, items: readonly FileItem[]): void {
		const drift: string[] = [];
		const restore: { item: FileItem; current: TurnFileSnapshotMeta }[] = [];
		for (const item of items) {
			const current = this.readMount(mountRoot, item.relPath).meta;
			// An earlier recovery attempt may already have restored the preimage with a new inode.
			if (sameFileContents(current, item.before)) continue;
			if (!sameFileContents(current, item.target)) {
				drift.push(item.relPath);
			} else {
				restore.push({ item, current });
			}
		}
		if (drift.length > 0) throw externalEdit(drift);
		for (const { item } of restore) {
			if (item.before.exists) this.readBlob(item.before);
		}
		for (const { item, current } of restore.reverse()) {
			this.writeMount(mountRoot, item.relPath, current, item.before);
		}
	}

	private readMount(mountRoot: string, relPath: string): FileRead {
		return readSnapshot(this.safeMountPath(mountRoot, relPath), relPath);
	}

	private safeMountPath(mountRoot: string, relPath: string): string {
		try {
			const scope = normalizeRelativeScope(relPath);
			if (!scope || scope === "." || isAbsolute(scope)) throw unsafePath(relPath);
			const root = resolve(mountRoot);
			if (pathKey(root) !== pathKey(realpathSync.native(root)) || !lstatSync(root).isDirectory()) {
				throw unsafePath(relPath);
			}
			const path = assertNoSymlinkEscape(root, scope, { checkHardLinks: true });
			if (pathKey(path) === pathKey(root) || !containsPath(root, path)) throw unsafePath(relPath);
			const canonical = canonicalExistingPath(path);
			for (const protectedDir of this.protectedDirs) {
				const protectedCanonical = canonicalExistingPath(protectedDir);
				if (containsPath(protectedCanonical, canonical) || containsPath(canonical, protectedCanonical)) {
					throw unsafePath(relPath);
				}
			}
			return path;
		} catch {
			throw unsafePath(relPath);
		}
	}

	private writeMount(
		mountRoot: string,
		relPath: string,
		expected: TurnFileSnapshotMeta,
		target: TurnFileSnapshotMeta,
	): void {
		const path = this.safeMountPath(mountRoot, relPath);
		const verify = () => {
			const current = this.readMount(mountRoot, relPath).meta;
			if (!sameFileIdentity(current, expected)) throw externalEdit([relPath]);
		};
		if (!target.exists) {
			verify();
			if (!expected.exists) return;
			unlinkSync(path);
			syncDirectory(dirname(path));
			pruneMountDirectories(resolve(mountRoot), dirname(path));
			return;
		}
		const bytes = this.readBlob(target);
		ensureDirectory(dirname(path));
		this.safeMountPath(mountRoot, relPath);
		atomicWrite(path, bytes, target.mode, verify);
	}

	private storeSnapshot(snapshot: FileRead): void {
		if (!snapshot.meta.exists) return;
		if (!snapshot.bytes) throw invalidState("Present snapshot has no bytes");
		const path = this.blobPath(snapshot.meta);
		ensureDirectory(dirname(path));
		if (statIfPresent(path)) {
			this.readBlob(snapshot.meta);
			return;
		}
		atomicWrite(path, snapshot.bytes, 0o600);
	}

	private blobPath(snapshot: TurnFileSnapshotMeta): string {
		const sha = snapshot.sha256;
		if (!sha || !SHA256.test(sha)) throw invalidState("Invalid snapshot blob hash");
		mkdirSync(this.opsDir, { recursive: true });
		const relPath = `blobs/${sha.slice(0, 2)}/${sha}`;
		try {
			return assertNoSymlinkEscape(this.opsDir, relPath, { checkHardLinks: true });
		} catch {
			throw invalidState(`Unsafe snapshot blob path for ${sha}`);
		}
	}

	private readBlob(snapshot: TurnFileSnapshotMeta): Buffer {
		try {
			const blob = readSnapshot(this.blobPath(snapshot), snapshot.sha256 ?? "");
			if (blob.bytes && blob.meta.sha256 === snapshot.sha256 && blob.meta.size === snapshot.size) return blob.bytes;
		} catch {
			throw invalidState(`Unreadable snapshot blob ${snapshot.sha256}`);
		}
		throw invalidState(`Missing or corrupt snapshot blob ${snapshot.sha256}`);
	}

	private journalPath(opId: string): string {
		if (!OP_ID.test(opId)) throw invalidState("Invalid persisted operation ID");
		return join(this.opsDir, `cm-${opId}.json`);
	}

	private persistJournal(journal: Journal): void {
		ensureDirectory(this.opsDir);
		atomicWrite(this.journalPath(journal.plan.opId), Buffer.from(JSON.stringify(journal)), 0o600);
	}

	private retireJournal(opId: string): void {
		try {
			unlinkSync(this.journalPath(opId));
			syncDirectory(this.opsDir);
		} catch {
			// A terminal SQLite row makes journal cleanup retryable at the next recovery.
		}
	}

	private setOpState(
		opId: string,
		state: CampaignMountOpRecord["state"],
		extra?: Parameters<SqliteStore["updateCampaignMountOpState"]>[2],
	): void {
		if (!this.store.updateCampaignMountOpState(opId, state, extra))
			throw invalidState(`Missing operation row for ${opId}`);
	}

	private quarantine(plan: Plan, error: unknown): void {
		const paths = error instanceof CampaignMountTransactionError ? error.paths : undefined;
		this.setOpState(plan.opId, "pending_conflict", {
			conflictPaths: paths?.length ? paths : plan.items.map(({ relPath }) => relPath),
			errorMessage: error instanceof Error ? error.message : String(error),
		});
	}

	private evictPreviews(): void {
		const now = Date.now();
		for (const [id, preview] of this.previews) {
			if (preview.expiresAt <= now) this.previews.delete(id);
		}
	}
}

function applyRequest(
	input: ApplyCampaignRevisionInput,
	campaign: CampaignRecord,
): { selected: Set<string>; requestDigest: string } {
	const selected = new Set<string>();
	for (const path of input.selectedPaths ?? []) {
		try {
			selected.add(resolveCandidateToRelativeScope(campaign.workspaceDir, path));
		} catch {
			throw unsafePath(path);
		}
	}
	const requestDigest = digest([
		"apply",
		campaign.id,
		campaign.revision,
		[...selected].sort(),
		Boolean(input.force),
		input.expectedMountBase ?? "",
	]);
	return { selected, requestDigest };
}

function newId(prefix: string): string {
	return `${prefix}_${randomUUID().slice(0, 12)}`;
}

function operationId(value: string | undefined, prefix: string): string {
	const id = value?.trim() || newId(prefix);
	if (!OP_ID.test(id)) {
		throw new CampaignMountTransactionError("Invalid operation ID", "operation_id_conflict", 409, undefined, id);
	}
	return id;
}

function checkBusy(isBusy: (() => boolean) | undefined): void {
	if (isBusy?.()) throw new CampaignMountTransactionError("Campaign is busy", "campaign_busy", 409);
}

function digest(parts: readonly unknown[]): string {
	return sha256(Buffer.from(JSON.stringify(parts)));
}

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function invalidState(message: string): CampaignMountTransactionError {
	return new CampaignMountTransactionError(message, "invalid_state", 500);
}

function unsafePath(path: string): CampaignMountTransactionError {
	return new CampaignMountTransactionError(`Unsafe mount path: ${path}`, "unsafe_path", 409, [path]);
}

function externalEdit(paths: string[]): CampaignMountTransactionError {
	return new CampaignMountTransactionError("Mount files changed externally", "external_edit", 409, paths);
}

function blocked(
	campaignId: string,
	reason: CampaignRollbackBlockReason,
	paths: string[] = [],
	detail?: string,
): CampaignRollbackPreview {
	return { kind: "blocked", campaignId, reason, paths, detail };
}

function sameFileContents(a: TurnFileSnapshotMeta, b: TurnFileSnapshotMeta): boolean {
	return (
		a.exists === b.exists &&
		(!a.exists || (a.sha256 === b.sha256 && a.size === b.size && (process.platform === "win32" || a.mode === b.mode)))
	);
}

function sameFileIdentity(a: TurnFileSnapshotMeta, b: TurnFileSnapshotMeta): boolean {
	return sameFileContents(a, b) && (!a.exists || (a.dev === b.dev && a.ino === b.ino));
}

function sameReadStat(a: BigIntStats, b: BigIntStats): boolean {
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mode === b.mode &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs &&
		a.nlink === b.nlink
	);
}

function readSnapshot(path: string, relPath: string): FileRead {
	const initial = statIfPresent(path);
	if (!initial) return { meta: ABSENT };
	if (!initial.isFile() || initial.nlink !== 1n) throw unsafePath(relPath);
	const fd = openSync(
		path,
		constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK),
	);
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || opened.nlink !== 1n) throw unsafePath(relPath);
		if (!sameReadStat(initial, opened)) throw externalEdit([relPath]);
		const bytes = readFileSync(fd);
		const after = fstatSync(fd, { bigint: true });
		const named = statIfPresent(path);
		if (
			!named ||
			!sameReadStat(opened, after) ||
			!sameReadStat(after, named) ||
			BigInt(bytes.length) !== after.size
		) {
			throw externalEdit([relPath]);
		}
		return {
			meta: {
				exists: true,
				sha256: sha256(bytes),
				size: bytes.length,
				mode: Number(after.mode & 0o7777n),
				dev: String(after.dev),
				ino: String(after.ino),
			},
			bytes,
		};
	} finally {
		closeSync(fd);
	}
}

function statIfPresent(path: string): BigIntStats | undefined {
	return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function hasFsCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function pathKey(path: string): string {
	const absolute = resolve(path);
	return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function containsPath(parent: string, child: string): boolean {
	const suffix = relative(pathKey(parent), pathKey(child));
	return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

function canonicalExistingPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch (error) {
		const parent = dirname(path);
		if (!hasFsCode(error, "ENOENT") || parent === path) throw error;
		return join(canonicalExistingPath(parent), basename(path));
	}
}

function ensureDirectory(path: string): void {
	const existing = statIfPresent(path);
	if (existing) {
		if (!existing.isDirectory()) throw unsafePath(path);
		return;
	}
	const parent = dirname(path);
	if (parent === path) throw unsafePath(path);
	ensureDirectory(parent);
	try {
		mkdirSync(path);
	} catch (error) {
		if (!hasFsCode(error, "EEXIST") || !statIfPresent(path)?.isDirectory()) throw error;
	}
	syncDirectory(parent);
}

function atomicWrite(path: string, bytes: Buffer, mode?: number, beforeRename?: () => void): void {
	const parent = dirname(path);
	const temp = join(parent, `.cm-${randomUUID()}.tmp`);
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, bytes);
			if (process.platform !== "win32" && mode !== undefined) chmodSync(temp, mode);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		beforeRename?.();
		renameSync(temp, path);
		syncDirectory(parent);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// Best-effort temp file cleanup; never mask the primary write error.
		}
		throw error;
	}
}

function syncDirectory(path: string): void {
	if (process.platform === "win32") return;
	const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function pruneMountDirectories(root: string, initial: string): void {
	let path = initial;
	while (pathKey(path) !== pathKey(root) && containsPath(root, path)) {
		if (!statIfPresent(path)?.isDirectory() || pathKey(realpathSync.native(path)) !== pathKey(path)) return;
		try {
			rmdirSync(path);
		} catch (error) {
			if (hasFsCode(error, "ENOTEMPTY") || hasFsCode(error, "EEXIST") || hasFsCode(error, "ENOENT")) return;
			throw error;
		}
		path = dirname(path);
		syncDirectory(path);
	}
}

function toRecord(journal: Journal): CampaignMountOpRecord {
	const { plan } = journal;
	return {
		opId: plan.opId,
		kind: plan.kind,
		campaignId: plan.campaignId,
		workspaceId: plan.workspaceId,
		mountRoot: plan.mountRoot,
		requestDigest: plan.requestDigest,
		state: journal.state,
		planJson: JSON.stringify(journal),
		createdAt: plan.createdAt,
		updatedAt: new Date().toISOString(),
	};
}

function isTerminal(state: CampaignMountOpRecord["state"]): boolean {
	return state === "committed" || state === "rolled_back" || state === "resolved";
}

function assertJournalMatchesRecord(journal: Journal, record: CampaignMountOpRecord): void {
	const { plan } = journal;
	if (
		plan.opId !== record.opId ||
		plan.kind !== record.kind ||
		plan.campaignId !== record.campaignId ||
		plan.workspaceId !== record.workspaceId ||
		pathKey(plan.mountRoot) !== pathKey(record.mountRoot) ||
		plan.requestDigest !== record.requestDigest
	) {
		throw invalidState(`Journal does not match operation ${record.opId}`);
	}
}

function parseJournal(json: string, opId: string): Journal {
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		throw invalidState(`Unreadable journal for ${opId}`);
	}
	if (
		!isObject(value) ||
		(value.state !== "prepared" && value.state !== "files_applied") ||
		!isPlan(value.plan, opId)
	) {
		throw invalidState(`Invalid journal for ${opId}`);
	}
	if (value.state === "prepared") return { state: value.state, plan: value.plan };
	if (
		!Array.isArray(value.postimages) ||
		value.postimages.length !== value.plan.items.length ||
		!value.postimages.every(isSnapshot)
	) {
		throw invalidState(`Invalid postimages for ${opId}`);
	}
	return { state: value.state, plan: value.plan, postimages: value.postimages };
}

function isPlan(value: unknown, opId: string): value is Plan {
	if (
		!isObject(value) ||
		value.opId !== opId ||
		!OP_ID.test(opId) ||
		typeof value.campaignId !== "string" ||
		typeof value.workspaceId !== "string" ||
		typeof value.mountRoot !== "string" ||
		!isAbsolute(value.mountRoot) ||
		typeof value.requestDigest !== "string" ||
		!SHA256.test(value.requestDigest) ||
		typeof value.createdAt !== "string" ||
		(value.parentApplyId !== null && typeof value.parentApplyId !== "string") ||
		!Array.isArray(value.items) ||
		!value.items.every(isFileItem)
	) {
		return false;
	}
	const rawItems = value.items;
	const keys = new Set(rawItems.map((item) => canonicalComparePath(item.relPath)));
	if (keys.size !== rawItems.length) return false;
	if (value.kind === "apply") {
		return (
			typeof value.applyId === "string" &&
			isNonnegativeInteger(value.campaignRevision) &&
			isNonnegativeInteger(value.lineageEpoch) &&
			isStringArray(value.appliedPaths) &&
			value.appliedPaths.length === rawItems.length &&
			value.appliedPaths.every((path, index) => path === rawItems[index].relPath)
		);
	}
	return (
		value.kind === "rollback" &&
		typeof value.expectedHead === "string" &&
		isStringArray(value.applyIds) &&
		value.applyIds.length > 0 &&
		value.applyIds.at(-1) === value.expectedHead &&
		Array.isArray(value.revisionIds) &&
		value.revisionIds.length === value.applyIds.length &&
		value.revisionIds.every(isNonnegativeInteger)
	);
}

function isFileItem(value: unknown): value is FileItem {
	return isObject(value) && typeof value.relPath === "string" && isSnapshot(value.before) && isSnapshot(value.target);
}

function isSnapshot(value: unknown): value is TurnFileSnapshotMeta {
	return (
		isObject(value) &&
		(value.exists === false ||
			(value.exists === true &&
				typeof value.sha256 === "string" &&
				SHA256.test(value.sha256) &&
				isNonnegativeInteger(value.size) &&
				isNonnegativeInteger(value.mode) &&
				value.mode <= 0o7777 &&
				typeof value.dev === "string" &&
				typeof value.ino === "string"))
	);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}

function isNonnegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
