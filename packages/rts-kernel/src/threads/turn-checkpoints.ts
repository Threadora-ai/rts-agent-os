import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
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
	writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type {
	ControlledMutation,
	PendingRewindConflictRecord,
	RewindRecoveryReport,
	ThreadDiffFile,
	TurnCheckpoint,
	TurnCheckpointDetail,
	TurnFileMutationRecord,
	TurnFileSnapshotMeta,
	TurnRewindConflict,
	TurnRewindFilePreview,
	TurnRewindPreview,
} from "../contracts/types.ts";
import type { PatchPostimageSnapshot, PatchPreimageSnapshot } from "../harness/patch-transaction.ts";
import { acquirePatchWriterLock, StaleOwnerError } from "../state/owner-lock.ts";
import type { SqliteStore, TurnRewindOpRecord } from "../state/sqlite-store.ts";
import { assertNoSymlinkEscape, canonicalComparePath, normalizeRelativeScope } from "../workspace/path-guard.ts";
import type { ThreadEventLog } from "./thread-event-log.ts";

export const DEFAULT_MAX_RETAINED_CHECKPOINTS = 20;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const REWIND_JOURNAL_RE = /^rw-([A-Za-z0-9_-]+)\.json$/;

export type TurnRewindErrorCode =
	| "checkpoint_not_found"
	| "incomplete_coverage"
	| "pending_conflict"
	| "thread_busy"
	| "invalid_state";

export class TurnRewindError extends Error {
	readonly code: TurnRewindErrorCode;
	readonly statusCode: number;
	readonly blockedTurnIds?: string[];
	readonly blockedReasons?: string[];

	constructor(
		message: string,
		code: TurnRewindErrorCode,
		statusCode = 409,
		extra?: { blockedTurnIds?: string[]; blockedReasons?: string[] },
	) {
		super(message);
		this.name = "TurnRewindError";
		this.code = code;
		this.statusCode = statusCode;
		this.blockedTurnIds = extra?.blockedTurnIds;
		this.blockedReasons = extra?.blockedReasons;
	}
}

export class TurnRewindConflictError extends Error {
	readonly code: "external_edit_conflict" | "pending_rewind_conflict";
	readonly statusCode = 409;
	readonly conflicts: TurnRewindConflict[];
	readonly opId?: string;
	readonly pendingConflict: boolean;

	constructor(
		conflicts: TurnRewindConflict[],
		message = "Workspace rewind blocked due to external modifications",
		extra?: { opId?: string; pendingConflict?: boolean },
	) {
		const paths = conflicts.map((c) => `${c.relPath} (${c.reason})`).join(", ");
		super(paths ? `${message}: ${paths}` : message);
		this.name = "TurnRewindConflictError";
		this.conflicts = conflicts;
		this.opId = extra?.opId;
		this.pendingConflict = Boolean(extra?.pendingConflict);
		this.code = this.pendingConflict ? "pending_rewind_conflict" : "external_edit_conflict";
	}
}

export class SimulatedRewindCrashError extends Error {
	override name = "SimulatedRewindCrashError";
}

export interface TurnCheckpointTestHooks {
	onRewindStage?: (
		stage: "after_prepared" | "after_files_applied" | "after_tree_navigated",
		opId: string,
	) => Promise<void> | void;
	beforeRestoreItem?: (relPath: string, stage: "forward" | "rollback") => Promise<void> | void;
}

export interface TurnCheckpointManagerOptions {
	checkpointsDir: string;
	locksDir: string;
	store: SqliteStore;
	eventLog: ThreadEventLog;
	protectedDirs: readonly string[];
	maxRetainedTurns?: number;
	testHooks?: TurnCheckpointTestHooks;
}

export interface RewindPlanItem {
	relPath: string;
	workingDir: string;
	inversePreimage: TurnFileSnapshotMeta;
	expectedPostimage: TurnFileSnapshotMeta;
	recoveryImage: TurnFileSnapshotMeta;
}

interface RewindOperationJournal {
	version: 1;
	opId: string;
	threadId: string;
	workspaceId: string;
	workingDir: string;
	targetTurnId: string;
	affectedTurnIds: string[];
	targetUserMessageId: string;
	priorLeafId: string | null;
	targetParentEntryId: string | null;
	targetUserEntryId: string | null;
	ownerId: string;
	ownerGeneration: number;
	state: "prepared" | "files_applied" | "tree_navigated" | "committed" | "pending_conflict";
	items: RewindPlanItem[];
	conflictPaths?: string[];
	errorMessage?: string;
	createdAt: string;
	updatedAt: string;
}

export interface ExecuteRewindInput {
	threadId: string;
	targetTurnId: string;
	ownerId: string;
	ownerGeneration: number;
	session: AgentSession;
	computeDiff: () => ThreadDiffFile[];
}

export interface ExecuteRewindOutput {
	opId: string;
	threadId: string;
	targetTurnId: string;
	rewoundTurnIds: string[];
	restoredPaths: string[];
	activeLeafId: string | null;
	lineageEpoch: number;
	disposeSessionRequired: boolean;
}

function sha256Hex(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function sameFileSnapshotMeta(a: TurnFileSnapshotMeta, b: TurnFileSnapshotMeta): boolean {
	if (a.exists !== b.exists) return false;
	if (!a.exists && !b.exists) return true;
	return a.sha256 === b.sha256;
}

function fsyncDirectoryBestEffort(dirPath: string): void {
	let fd: number | undefined;
	try {
		fd = openSync(dirPath, "r");
		fsyncSync(fd);
	} catch {
		// Ignore directory fsync failures on platforms/filesystems without dir fd fsync (e.g. Windows).
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error.
			}
		}
	}
}

function writeBufferAtomic(targetPath: string, bytes: Buffer, mode?: number): void {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	const fd = openSync(tmpPath, "w", 0o600);
	try {
		let offset = 0;
		while (offset < bytes.length) {
			offset += writeSync(fd, bytes, offset, bytes.length - offset);
		}
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	if (mode !== undefined && process.platform !== "win32") {
		try {
			chmodSync(tmpPath, mode);
		} catch {
			// Best effort mode restoration.
		}
	}
	renameSync(tmpPath, targetPath);
	fsyncDirectoryBestEffort(dir);
}

function writeJsonAtomic(targetPath: string, value: unknown): void {
	writeBufferAtomic(targetPath, Buffer.from(JSON.stringify(value, null, 2), "utf8"));
}

function resolveProtectedKeys(protectedDirs: readonly string[]): string[] {
	return protectedDirs.flatMap((p) => {
		const keys = [canonicalComparePath(resolve(p))];
		try {
			keys.push(canonicalComparePath(realpathSync.native(resolve(p))));
		} catch {
			// Ignore non-existent protected dirs.
		}
		return keys;
	});
}

function overlapsProtectedDirs(targetAbs: string, protectedKeys: readonly string[]): boolean {
	const cmp = canonicalComparePath(resolve(targetAbs));
	const cmpPrefix = cmp.endsWith(sep) ? cmp : `${cmp}${sep}`;
	for (const pKey of protectedKeys) {
		const pPrefix = pKey.endsWith(sep) ? pKey : `${pKey}${sep}`;
		if (cmp === pKey || cmp.startsWith(pPrefix) || pKey.startsWith(cmpPrefix)) {
			return true;
		}
	}
	return false;
}

export class TurnCheckpointManager {
	private readonly checkpointsDir: string;
	private readonly blobsDir: string;
	private readonly rewindsDir: string;
	private readonly locksDir: string;
	private readonly store: SqliteStore;
	private readonly eventLog: ThreadEventLog;
	private readonly protectedDirs: readonly string[];
	private readonly maxRetainedTurns: number;
	private readonly testHooks?: TurnCheckpointTestHooks;

	constructor(options: TurnCheckpointManagerOptions) {
		this.checkpointsDir = resolve(options.checkpointsDir);
		this.blobsDir = join(this.checkpointsDir, "blobs");
		this.rewindsDir = join(this.checkpointsDir, "rewinds");
		this.locksDir = resolve(options.locksDir);
		this.store = options.store;
		this.eventLog = options.eventLog;
		this.protectedDirs = [this.checkpointsDir, ...options.protectedDirs];
		this.maxRetainedTurns =
			options.maxRetainedTurns !== undefined && options.maxRetainedTurns > 0
				? Math.floor(options.maxRetainedTurns)
				: DEFAULT_MAX_RETAINED_CHECKPOINTS;
		this.testHooks = options.testHooks;
		mkdirSync(this.blobsDir, { recursive: true });
		mkdirSync(this.rewindsDir, { recursive: true });
	}

	private blobPath(sha256: string): string {
		if (!SHA256_HEX_RE.test(sha256)) {
			throw new TurnRewindError(`Invalid checkpoint blob digest: ${sha256}`, "invalid_state", 500);
		}
		return join(this.blobsDir, sha256.slice(0, 2), sha256);
	}

	private rewindJournalPath(opId: string): string {
		return join(this.rewindsDir, `rw-${opId}.json`);
	}

	storeBlob(bytes: Buffer): string {
		const sha = sha256Hex(bytes);
		const target = this.blobPath(sha);
		if (existsSync(target)) {
			const existing = readFileSync(target);
			if (existing.length === bytes.length && sha256Hex(existing) === sha) {
				return sha;
			}
		}
		writeBufferAtomic(target, bytes, 0o600);
		return sha;
	}

	readBlob(sha256: string): Buffer {
		const target = this.blobPath(sha256);
		if (!existsSync(target)) {
			throw new TurnRewindError(`Missing checkpoint blob ${sha256}`, "invalid_state", 500);
		}
		const bytes = readFileSync(target);
		if (sha256Hex(bytes) !== sha256) {
			throw new TurnRewindError(`Corrupted checkpoint blob ${sha256}`, "invalid_state", 500);
		}
		return bytes;
	}

	captureDiskSnapshot(
		workingDir: string,
		rawRelPath: string,
		preCaptured?: {
			exists: boolean;
			bytes?: Buffer;
			mode?: number;
			identity?: { dev: string; ino: string };
		},
	): TurnFileSnapshotMeta {
		const relPath = normalizeRelativeScope(rawRelPath);
		if (relPath === ".") {
			throw new TurnRewindError("Cannot checkpoint workspace root '.'", "invalid_state", 400);
		}
		const targetAbs = assertNoSymlinkEscape(workingDir, relPath, { checkHardLinks: true });
		const protectedKeys = resolveProtectedKeys(this.protectedDirs);
		if (overlapsProtectedDirs(targetAbs, protectedKeys)) {
			throw new TurnRewindError(`Target overlaps protected kernel directory: ${relPath}`, "invalid_state", 403);
		}
		if (preCaptured !== undefined) {
			if (!preCaptured.exists) {
				return { exists: false };
			}
			const bytes = preCaptured.bytes ?? Buffer.alloc(0);
			const sha256 = this.storeBlob(bytes);
			return {
				exists: true,
				sha256,
				size: bytes.length,
				...(preCaptured.mode !== undefined ? { mode: preCaptured.mode } : {}),
				...(preCaptured.identity ? { dev: preCaptured.identity.dev, ino: preCaptured.identity.ino } : {}),
			};
		}

		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(targetAbs, { bigint: true });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") {
				return { exists: false };
			}
			throw error;
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new TurnRewindError(`Unsupported non-regular file at ${relPath}`, "invalid_state", 409);
		}
		const bytes = readFileSync(targetAbs);
		const sha256 = this.storeBlob(bytes);
		return {
			exists: true,
			sha256,
			size: bytes.length,
			mode: Number(st.mode & 0o777n),
			dev: st.dev.toString(),
			ino: st.ino.toString(),
		};
	}

	beginTurn(params: {
		threadId: string;
		turnId: string;
		userMessageId: string;
		parentEntryId: string | null;
		ownerGeneration: number;
	}): TurnCheckpointDetail {
		const now = new Date().toISOString();
		const detail: TurnCheckpointDetail = {
			checkpointId: `chk_${randomUUID().slice(0, 12)}`,
			threadId: params.threadId,
			turnId: params.turnId,
			sequenceIndex: this.store.getNextTurnCheckpointSequence(params.threadId),
			userMessageId: params.userMessageId,
			parentEntryId: params.parentEntryId,
			firstUserEntryId: null,
			headEntryId: params.parentEntryId,
			changedPaths: [],
			coverage: "complete",
			state: "active",
			ownerGeneration: params.ownerGeneration,
			files: [],
			createdAt: now,
		};
		return this.store.insertTurnCheckpoint(detail);
	}

	recordPreimageBeforeWrite(
		threadId: string,
		turnId: string,
		workingDir: string,
		rawRelPath: string,
		preCaptured?: PatchPreimageSnapshot,
	): void {
		const relPath = normalizeRelativeScope(rawRelPath);
		const cp = this.store.getTurnCheckpointByTurnId(threadId, turnId);
		if (!cp || cp.state !== "active") return;
		const cmpRel = canonicalComparePath(relPath);
		const existing = cp.files.find((f) => canonicalComparePath(f.relPath) === cmpRel);
		const preMeta = preCaptured
			? this.captureDiskSnapshot(workingDir, relPath, {
					exists: preCaptured.hadOriginal,
					bytes: preCaptured.original,
					mode: preCaptured.originalMode,
					identity: preCaptured.originalIdentity,
				})
			: this.captureDiskSnapshot(workingDir, relPath);
		if (existing) {
			existing.operationBefore = preMeta;
			this.store.updateTurnCheckpoint(turnId, { files: cp.files });
			return;
		}
		const nextFiles: TurnFileMutationRecord[] = [
			...cp.files,
			{
				relPath,
				firstPreimage: preMeta,
				operationBefore: preMeta,
				postimage: preMeta,
				mutationCount: 0,
			},
		];
		const changedPaths = nextFiles
			.filter((f) => f.mutationCount > 0 || !sameFileSnapshotMeta(f.firstPreimage, f.postimage))
			.map((f) => f.relPath)
			.sort();
		this.store.updateTurnCheckpoint(turnId, { files: nextFiles, changedPaths });
	}

	recordPostimageAfterWrite(
		threadId: string,
		turnId: string,
		workingDir: string,
		rawRelPath: string,
		postCaptured?: PatchPostimageSnapshot,
		origin?: ControlledMutation["origin"],
	): void {
		const relPath = normalizeRelativeScope(rawRelPath);
		const cp = this.store.getTurnCheckpointByTurnId(threadId, turnId);
		if (!cp || cp.state !== "active") return;
		const cmpRel = canonicalComparePath(relPath);
		const postMeta = postCaptured
			? this.captureDiskSnapshot(workingDir, relPath, {
					exists: postCaptured.postimageExists,
					bytes: postCaptured.postimage,
					mode: postCaptured.postimageMode,
					identity: postCaptured.postimageIdentity,
				})
			: this.captureDiskSnapshot(workingDir, relPath);

		const nextFiles: TurnFileMutationRecord[] = [];
		let found = false;
		for (const item of cp.files) {
			if (canonicalComparePath(item.relPath) === cmpRel) {
				found = true;
				const before = item.operationBefore;
				const mutations = item.mutations ?? [];
				if (origin && before && before.sha256 !== postMeta.sha256) {
					mutations.push({ origin, beforeHash: before.sha256, afterHash: postMeta.sha256 });
				}
				const mutated = !sameFileSnapshotMeta(item.postimage, postMeta);
				const nextCount = mutated ? item.mutationCount + 1 : item.mutationCount;
				if (nextCount > 0 || !sameFileSnapshotMeta(item.firstPreimage, postMeta)) {
					nextFiles.push({
						relPath: item.relPath,
						firstPreimage: item.firstPreimage,
						mutations,
						postimage: postMeta,
						mutationCount: Math.max(
							nextCount,
							sameFileSnapshotMeta(item.firstPreimage, postMeta) ? nextCount : 1,
						),
					});
				}
			} else {
				nextFiles.push(item);
			}
		}
		if (!found) {
			nextFiles.push({
				relPath,
				firstPreimage: postMeta,
				postimage: postMeta,
				mutationCount: 0,
			});
		}
		const changedPaths = nextFiles
			.filter((f) => f.mutationCount > 0 || !sameFileSnapshotMeta(f.firstPreimage, f.postimage))
			.map((f) => f.relPath)
			.sort();
		this.store.updateTurnCheckpoint(turnId, { files: nextFiles, changedPaths });
	}

	markIncompleteCoverage(threadId: string, turnId: string, reason: string): TurnCheckpoint | undefined {
		const cp = this.store.getTurnCheckpointByTurnId(threadId, turnId);
		if (!cp || cp.state !== "active") return undefined;
		if (cp.coverage === "incomplete") {
			return this.store.toPublicTurnCheckpoint(cp);
		}
		const updated = this.store.updateTurnCheckpoint(turnId, {
			coverage: "incomplete",
			coverageReason: reason,
		});
		return updated ? this.store.toPublicTurnCheckpoint(updated) : undefined;
	}

	finalizeTurnInStore(params: {
		threadId: string;
		turnId: string;
		firstUserEntryId: string | null;
		headEntryId: string | null;
	}): TurnCheckpoint | undefined {
		const cp = this.store.getTurnCheckpointByTurnId(params.threadId, params.turnId);
		if (!cp) return undefined;
		const completedAt = new Date().toISOString();
		const updated = this.store.updateTurnCheckpoint(params.turnId, {
			state: "completed",
			firstUserEntryId: params.firstUserEntryId,
			headEntryId: params.headEntryId,
			completedAt,
		});
		this.store.pruneCompletedCheckpoints(params.threadId, this.maxRetainedTurns);
		return updated ? this.store.toPublicTurnCheckpoint(updated) : undefined;
	}

	listCheckpoints(threadId: string): TurnCheckpoint[] {
		return this.store.listTurnCheckpoints(threadId);
	}

	getPendingRewindConflict(threadId: string): PendingRewindConflictRecord | null {
		return this.store.getPendingRewindConflict(threadId);
	}

	buildRewindPlan(
		threadId: string,
		targetTurnId: string,
	): {
		preview: TurnRewindPreview;
		targetCheckpoint?: TurnCheckpointDetail;
		suffix: TurnCheckpointDetail[];
		items: RewindPlanItem[];
	} {
		const thread = this.store.getThread(threadId);
		if (!thread) {
			throw new TurnRewindError(`Thread not found: ${threadId}`, "checkpoint_not_found", 404);
		}
		const pending = this.store.getPendingRewindConflict(threadId);
		if (pending) {
			return {
				preview: {
					threadId,
					targetTurnId,
					canRewind: false,
					reason: "pending_conflict",
					affectedTurnIds: [],
					affectedFiles: [],
					conflicts: pending.conflictPaths.map((relPath) => ({
						relPath,
						reason: "recovery_conflict",
						detail: pending.errorMessage ?? `Pending unresolved rewind operation ${pending.opId}`,
					})),
				},
				suffix: [],
				items: [],
			};
		}

		const completed = this.store.listTurnCheckpointDetails(threadId, { states: ["completed"] });
		const targetIdx = completed.findIndex((cp) => cp.turnId === targetTurnId);
		if (targetIdx === -1) {
			return {
				preview: {
					threadId,
					targetTurnId,
					canRewind: false,
					reason: "checkpoint_not_found",
					affectedTurnIds: [],
					affectedFiles: [],
					conflicts: [],
				},
				suffix: [],
				items: [],
			};
		}

		const targetCheckpoint = completed[targetIdx]!;
		const suffix = completed.slice(targetIdx);
		const affectedTurnIds = suffix.map((c) => c.turnId);

		// Compose one net edit per path from earliest firstPreimage to latest postimage across the suffix.
		const composed = new Map<
			string,
			{
				relPath: string;
				inversePreimage: TurnFileSnapshotMeta;
				expectedPostimage: TurnFileSnapshotMeta;
				interTurnConflict?: TurnRewindConflict;
			}
		>();

		for (const cp of suffix) {
			for (const fileRec of cp.files) {
				if (fileRec.mutationCount === 0 && sameFileSnapshotMeta(fileRec.firstPreimage, fileRec.postimage)) {
					continue;
				}
				const key = canonicalComparePath(fileRec.relPath);
				const prev = composed.get(key);
				if (!prev) {
					composed.set(key, {
						relPath: fileRec.relPath,
						inversePreimage: fileRec.firstPreimage,
						expectedPostimage: fileRec.postimage,
					});
				} else {
					if (!sameFileSnapshotMeta(fileRec.firstPreimage, prev.expectedPostimage)) {
						prev.interTurnConflict = {
							relPath: prev.relPath,
							reason: "inter_turn_external_edit",
							detail: `File changed outside kernel between turns before turn ${cp.turnId}`,
						};
					}
					prev.expectedPostimage = fileRec.postimage;
				}
			}
		}

		const affectedFiles: TurnRewindFilePreview[] = [];
		const conflicts: TurnRewindConflict[] = [];
		const items: RewindPlanItem[] = [];

		for (const entry of composed.values()) {
			let action: TurnRewindFilePreview["action"] = "unchanged";
			if (!entry.inversePreimage.exists && entry.expectedPostimage.exists) {
				action = "delete_created";
			} else if (entry.inversePreimage.exists && !entry.expectedPostimage.exists) {
				action = "restore_deleted";
			} else if (!sameFileSnapshotMeta(entry.inversePreimage, entry.expectedPostimage)) {
				action = "restore_modified";
			}
			affectedFiles.push({
				relPath: entry.relPath,
				action,
				preimageExists: entry.inversePreimage.exists,
				postimageExists: entry.expectedPostimage.exists,
			});

			if (entry.interTurnConflict) {
				conflicts.push(entry.interTurnConflict);
			}

			let recoveryMeta: TurnFileSnapshotMeta = { exists: false };
			try {
				recoveryMeta = this.captureDiskSnapshot(thread.workingDir, entry.relPath);
				if (!sameFileSnapshotMeta(recoveryMeta, entry.expectedPostimage)) {
					const reason: TurnRewindConflict["reason"] =
						!recoveryMeta.exists && entry.expectedPostimage.exists
							? "file_deleted_externally"
							: recoveryMeta.exists && !entry.expectedPostimage.exists
								? "file_created_externally"
								: "file_modified_externally";
					conflicts.push({
						relPath: entry.relPath,
						reason,
						detail: `Disk state differs from recorded postimage for ${entry.relPath}`,
					});
				}
			} catch (err) {
				conflicts.push({
					relPath: entry.relPath,
					reason: "unsafe_path",
					detail: err instanceof Error ? err.message : String(err),
				});
			}

			items.push({
				relPath: entry.relPath,
				workingDir: thread.workingDir,
				inversePreimage: entry.inversePreimage,
				expectedPostimage: entry.expectedPostimage,
				recoveryImage: recoveryMeta,
			});
		}

		const blocked = suffix.filter((cp) => cp.coverage !== "complete");
		if (blocked.length > 0) {
			return {
				preview: {
					threadId,
					targetTurnId,
					canRewind: false,
					reason: "incomplete_coverage",
					affectedTurnIds,
					affectedFiles,
					conflicts,
					blockedTurnIds: blocked.map((b) => b.turnId),
					blockedReasons: blocked.map((b) => b.coverageReason ?? `Turn ${b.turnId} executed an opaque tool`),
				},
				targetCheckpoint,
				suffix,
				items,
			};
		}

		if (conflicts.length > 0) {
			return {
				preview: {
					threadId,
					targetTurnId,
					canRewind: false,
					reason: "external_conflict",
					affectedTurnIds,
					affectedFiles,
					conflicts,
				},
				targetCheckpoint,
				suffix,
				items,
			};
		}

		const threadBusy = thread.status === "running" || thread.status === "waiting_approval" || Boolean(thread.ownerId);
		return {
			preview: {
				threadId,
				targetTurnId,
				canRewind: !threadBusy,
				...(threadBusy ? { reason: "thread_busy" as const } : {}),
				affectedTurnIds,
				affectedFiles,
				conflicts: [],
			},
			targetCheckpoint,
			suffix,
			items,
		};
	}

	private inspectDiskAgainstExpected(
		workingDir: string,
		relPath: string,
		expected: TurnFileSnapshotMeta,
		checkFileIdentity: boolean,
	): { matches: boolean; reason?: TurnRewindConflict["reason"]; detail?: string } {
		try {
			const cleanRel = normalizeRelativeScope(relPath);
			const targetAbs = assertNoSymlinkEscape(workingDir, cleanRel, { checkHardLinks: true });
			const protectedKeys = resolveProtectedKeys(this.protectedDirs);
			if (overlapsProtectedDirs(targetAbs, protectedKeys)) {
				return { matches: false, reason: "unsafe_path", detail: `Protected directory overlap: ${cleanRel}` };
			}
			let st: ReturnType<typeof lstatSync> | undefined;
			try {
				st = lstatSync(targetAbs, { bigint: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					return {
						matches: false,
						reason: "unsafe_path",
						detail: error instanceof Error ? error.message : String(error),
					};
				}
			}
			if (!st) {
				return expected.exists
					? { matches: false, reason: "file_deleted_externally", detail: `Missing file: ${cleanRel}` }
					: { matches: true };
			}
			if (!expected.exists) {
				return { matches: false, reason: "file_created_externally", detail: `Unexpected file: ${cleanRel}` };
			}
			if (st.isSymbolicLink() || !st.isFile()) {
				return { matches: false, reason: "unsafe_path", detail: `Non-regular file at ${cleanRel}` };
			}
			if (checkFileIdentity && expected.dev && expected.ino) {
				if (st.dev.toString() !== expected.dev || st.ino.toString() !== expected.ino) {
					return {
						matches: false,
						reason: "file_modified_externally",
						detail: `File identity changed on disk for ${cleanRel}`,
					};
				}
			}
			const actualSha = sha256Hex(readFileSync(targetAbs));
			if (actualSha !== expected.sha256) {
				return {
					matches: false,
					reason: "file_modified_externally",
					detail: `File content hash mismatch on disk for ${cleanRel}`,
				};
			}
			return { matches: true };
		} catch (err) {
			return {
				matches: false,
				reason: "unsafe_path",
				detail: err instanceof Error ? err.message : String(err),
			};
		}
	}

	private applyConditionalFileState(
		item: RewindPlanItem,
		expectedCurrent: TurnFileSnapshotMeta,
		desiredTarget: TurnFileSnapshotMeta,
		checkFileIdentity: boolean,
	): { applied: boolean; conflict?: TurnRewindConflict } {
		const check = this.inspectDiskAgainstExpected(item.workingDir, item.relPath, expectedCurrent, checkFileIdentity);
		if (!check.matches) {
			return {
				applied: false,
				conflict: {
					relPath: item.relPath,
					reason: check.reason ?? "file_modified_externally",
					detail: check.detail,
				},
			};
		}
		if (sameFileSnapshotMeta(expectedCurrent, desiredTarget)) {
			return { applied: false };
		}
		const cleanRel = normalizeRelativeScope(item.relPath);
		const targetAbs = assertNoSymlinkEscape(item.workingDir, cleanRel, { checkHardLinks: true });
		if (!desiredTarget.exists) {
			if (existsSync(targetAbs)) {
				unlinkSync(targetAbs);
				fsyncDirectoryBestEffort(dirname(targetAbs));
			}
			return { applied: true };
		}
		if (!desiredTarget.sha256) {
			return {
				applied: false,
				conflict: {
					relPath: item.relPath,
					reason: "recovery_conflict",
					detail: `Missing blob digest for ${item.relPath}`,
				},
			};
		}
		const bytes = this.readBlob(desiredTarget.sha256);
		writeBufferAtomic(targetAbs, bytes, desiredTarget.mode);
		return { applied: true };
	}

	private async rollbackItems(
		appliedItems: readonly RewindPlanItem[],
	): Promise<{ ok: boolean; conflicts: TurnRewindConflict[] }> {
		const conflicts: TurnRewindConflict[] = [];
		for (let i = appliedItems.length - 1; i >= 0; i -= 1) {
			const item = appliedItems[i]!;
			await this.testHooks?.beforeRestoreItem?.(item.relPath, "rollback");
			const res = this.applyConditionalFileState(item, item.inversePreimage, item.recoveryImage, false);
			if (res.conflict) {
				conflicts.push({
					...res.conflict,
					reason: "recovery_conflict",
				});
			}
		}
		return { ok: conflicts.length === 0, conflicts };
	}

	private rollbackItemsSync(
		items: readonly RewindPlanItem[],
		mode: "prepared" | "partial",
	): { ok: boolean; conflictPaths: string[]; errorMessage?: string } {
		const conflictPaths: string[] = [];
		let firstError: string | undefined;
		for (let i = items.length - 1; i >= 0; i -= 1) {
			const item = items[i]!;
			const alreadyRecovered = this.inspectDiskAgainstExpected(
				item.workingDir,
				item.relPath,
				item.recoveryImage,
				false,
			);
			if (alreadyRecovered.matches) {
				continue;
			}
			const matchesApplied = this.inspectDiskAgainstExpected(
				item.workingDir,
				item.relPath,
				item.inversePreimage,
				false,
			);
			if (matchesApplied.matches) {
				const res = this.applyConditionalFileState(item, item.inversePreimage, item.recoveryImage, false);
				if (res.conflict) {
					conflictPaths.push(item.relPath);
					firstError = firstError ?? res.conflict.detail;
				}
				continue;
			}
			if (mode === "prepared" || mode === "partial") {
				conflictPaths.push(item.relPath);
				firstError = firstError ?? alreadyRecovered.detail ?? `Unexpected state recovering ${item.relPath}`;
			}
		}
		return { ok: conflictPaths.length === 0, conflictPaths, errorMessage: firstError };
	}

	private async navigateSessionToParent(
		session: AgentSession,
		targetParentEntryId: string | null,
		targetUserEntryId: string | null,
	): Promise<{ priorLeafId: string | null; disposeSessionRequired: boolean }> {
		const priorLeafId = session.sessionManager.getLeafId();
		if (targetParentEntryId === priorLeafId) {
			return { priorLeafId, disposeSessionRequired: false };
		}

		let navigatedViaApi = false;
		if (targetParentEntryId === null) {
			if (targetUserEntryId) {
				const targetEntry = session.sessionManager.getEntry(targetUserEntryId);
				if (targetEntry && targetEntry.type === "message" && targetEntry.message.role === "user") {
					const navRes = await session.navigateTree(targetUserEntryId, { summarize: false });
					if (navRes.cancelled) {
						throw new TurnRewindError("Session tree navigation was cancelled by extension", "invalid_state", 409);
					}
					navigatedViaApi = true;
				}
			}
			if (session.sessionManager.getLeafId() !== null) {
				session.sessionManager.resetLeaf();
				return { priorLeafId, disposeSessionRequired: true };
			}
			return { priorLeafId, disposeSessionRequired: !navigatedViaApi };
		}

		const parentEntry = session.sessionManager.getEntry(targetParentEntryId);
		if (
			parentEntry &&
			!(parentEntry.type === "message" && parentEntry.message.role === "user") &&
			parentEntry.type !== "custom_message"
		) {
			const navRes = await session.navigateTree(targetParentEntryId, { summarize: false });
			if (navRes.cancelled) {
				throw new TurnRewindError("Session tree navigation was cancelled by extension", "invalid_state", 409);
			}
			if (session.sessionManager.getLeafId() === targetParentEntryId) {
				return { priorLeafId, disposeSessionRequired: false };
			}
		}

		if (targetUserEntryId) {
			const userEntry = session.sessionManager.getEntry(targetUserEntryId);
			if (userEntry && userEntry.parentId === targetParentEntryId) {
				const navRes = await session.navigateTree(targetUserEntryId, { summarize: false });
				if (navRes.cancelled) {
					throw new TurnRewindError("Session tree navigation was cancelled by extension", "invalid_state", 409);
				}
				if (session.sessionManager.getLeafId() === targetParentEntryId) {
					return { priorLeafId, disposeSessionRequired: false };
				}
			}
		}

		session.sessionManager.branch(targetParentEntryId);
		return { priorLeafId, disposeSessionRequired: true };
	}

	async executeRewind(input: ExecuteRewindInput): Promise<ExecuteRewindOutput> {
		const recovery = this.recoverInterruptedRewindsUnderLockSync(input.threadId);
		if (recovery.conflicts.length > 0) {
			const first = recovery.conflicts[0]!;
			throw new TurnRewindConflictError(
				first.conflictPaths.map((relPath) => ({
					relPath,
					reason: "recovery_conflict",
					detail: first.errorMessage,
				})),
				`Interrupted rewind ${first.opId} left workspace conflict requiring resolution`,
				{ opId: first.opId, pendingConflict: true },
			);
		}

		const threadBefore = this.store.getThread(input.threadId);
		if (!threadBefore) {
			throw new TurnRewindError(`Thread not found: ${input.threadId}`, "checkpoint_not_found", 404);
		}

		const { preview, targetCheckpoint, suffix, items } = this.buildPlanAssumingOwned(
			input.threadId,
			input.targetTurnId,
		);
		if (!targetCheckpoint || preview.reason === "checkpoint_not_found") {
			throw new TurnRewindError(`Checkpoint not found for turn: ${input.targetTurnId}`, "checkpoint_not_found", 404);
		}
		if (preview.reason === "pending_conflict") {
			throw new TurnRewindConflictError(preview.conflicts, "Thread has an unresolved rewind conflict", {
				pendingConflict: true,
			});
		}
		if (preview.reason === "incomplete_coverage") {
			throw new TurnRewindError(
				`Whole-turn rewind unavailable: opaque tool writes occurred in turn(s) ${(preview.blockedTurnIds ?? []).join(", ")}`,
				"incomplete_coverage",
				409,
				{ blockedTurnIds: preview.blockedTurnIds, blockedReasons: preview.blockedReasons },
			);
		}
		if (preview.conflicts.length > 0) {
			throw new TurnRewindConflictError(preview.conflicts);
		}

		// Verify ownership generation fence before writing durable journal.
		const ownedNow = this.store.getThread(input.threadId);
		if (!ownedNow || ownedNow.ownerId !== input.ownerId || ownedNow.ownerGeneration !== input.ownerGeneration) {
			throw new StaleOwnerError(`Lost ownership fence before preparing rewind for thread ${input.threadId}`);
		}

		const opId = `rw_${randomUUID().slice(0, 12)}`;
		const journalPath = this.rewindJournalPath(opId);
		const priorLeafId = input.session.sessionManager.getLeafId();
		const targetParentEntryId = targetCheckpoint.parentEntryId;
		const targetUserEntryId = targetCheckpoint.firstUserEntryId;
		const now = new Date().toISOString();

		const journal: RewindOperationJournal = {
			version: 1,
			opId,
			threadId: input.threadId,
			workspaceId: threadBefore.workspaceId,
			workingDir: threadBefore.workingDir,
			targetTurnId: input.targetTurnId,
			affectedTurnIds: suffix.map((c) => c.turnId),
			targetUserMessageId: targetCheckpoint.userMessageId,
			priorLeafId,
			targetParentEntryId,
			targetUserEntryId,
			ownerId: input.ownerId,
			ownerGeneration: input.ownerGeneration,
			state: "prepared",
			items,
			createdAt: now,
			updatedAt: now,
		};

		const opRecord: TurnRewindOpRecord = {
			opId,
			threadId: input.threadId,
			workspaceId: threadBefore.workspaceId,
			workingDir: threadBefore.workingDir,
			targetTurnId: input.targetTurnId,
			affectedTurnIds: journal.affectedTurnIds,
			priorLeafId,
			targetParentEntryId,
			targetUserEntryId,
			ownerId: input.ownerId,
			ownerGeneration: input.ownerGeneration,
			state: "prepared",
			planJson: JSON.stringify(journal),
			createdAt: now,
			updatedAt: now,
		};

		writeJsonAtomic(journalPath, journal);
		this.store.upsertTurnRewindOp(opRecord);
		await this.testHooks?.onRewindStage?.("after_prepared", opId);

		const appliedItems: RewindPlanItem[] = [];
		const restoredPaths: string[] = [];
		let treeRestored = false;
		let disposeSessionRequired = false;

		try {
			for (const item of items) {
				await this.testHooks?.beforeRestoreItem?.(item.relPath, "forward");
				const res = this.applyConditionalFileState(item, item.expectedPostimage, item.inversePreimage, true);
				if (res.conflict) {
					throw new TurnRewindConflictError([res.conflict]);
				}
				if (res.applied) {
					appliedItems.push(item);
					restoredPaths.push(item.relPath);
				}
			}

			journal.state = "files_applied";
			journal.updatedAt = new Date().toISOString();
			writeJsonAtomic(journalPath, journal);
			this.store.updateTurnRewindOpState(opId, "files_applied");
			await this.testHooks?.onRewindStage?.("after_files_applied", opId);

			const navRes = await this.navigateSessionToParent(input.session, targetParentEntryId, targetUserEntryId);
			treeRestored = true;
			disposeSessionRequired = navRes.disposeSessionRequired;

			journal.state = "tree_navigated";
			journal.updatedAt = new Date().toISOString();
			writeJsonAtomic(journalPath, journal);
			this.store.updateTurnRewindOpState(opId, "tree_navigated");
			await this.testHooks?.onRewindStage?.("after_tree_navigated", opId);

			let newLineageEpoch = (threadBefore.lineageEpoch ?? 1) + 1;
			this.eventLog.commitAndPublish((append) => {
				const archivedAt = new Date().toISOString();
				const archived = this.store.releaseOwnedThread(input.threadId, input.ownerId, input.ownerGeneration, {
					status: "idle",
					runPhase: "idle",
					lastError: null,
					recoveryNote: null,
					activeLeafId: targetParentEntryId,
					activeLeafPinned: true,
					incrementVersion: true,
					incrementLineageEpoch: true,
				});
				if (!archived) {
					throw new StaleOwnerError(`Lost ownership fence while committing rewind ${opId}`);
				}
				this.store.markCheckpointsState(input.threadId, journal.affectedTurnIds, "rewound");
				this.store.archiveThreadMessagesFromTurn(
					input.threadId,
					journal.affectedTurnIds,
					targetCheckpoint.userMessageId,
					archivedAt,
				);
				this.store.updateTurnRewindOpState(opId, "committed");
				const updatedThread = this.store.getThread(input.threadId)!;
				newLineageEpoch = updatedThread.lineageEpoch ?? newLineageEpoch;
				append(input.threadId, "thread.rewound", {
					opId,
					threadId: input.threadId,
					targetTurnId: input.targetTurnId,
					rewoundTurnIds: journal.affectedTurnIds,
					restoredPaths,
					activeLeafId: targetParentEntryId,
					lineageEpoch: newLineageEpoch,
				});
				append(input.threadId, "thread.diff.changed", {
					diff: input.computeDiff(),
				});
				append(input.threadId, "thread.state", {
					thread: updatedThread,
				});
			});

			try {
				if (existsSync(journalPath)) {
					unlinkSync(journalPath);
				}
			} catch {
				// Best effort cleanup; committed state is durable in SQLite.
			}
			this.gcUnreferencedBlobs();

			return {
				opId,
				threadId: input.threadId,
				targetTurnId: input.targetTurnId,
				rewoundTurnIds: journal.affectedTurnIds,
				restoredPaths,
				activeLeafId: targetParentEntryId,
				lineageEpoch: newLineageEpoch,
				disposeSessionRequired,
			};
		} catch (error) {
			if (error instanceof SimulatedRewindCrashError) {
				throw error;
			}
			if (treeRestored) {
				try {
					if (priorLeafId === null) {
						input.session.sessionManager.resetLeaf();
					} else if (input.session.sessionManager.getEntry(priorLeafId)) {
						input.session.sessionManager.branch(priorLeafId);
					}
					disposeSessionRequired = true;
				} catch {
					// Best effort tree rollback; reload session on next turn if needed.
				}
			}

			const rollback = await this.rollbackItems(appliedItems);
			if (!rollback.ok) {
				const conflictPaths = rollback.conflicts.map((c) => c.relPath);
				const msg = rollback.conflicts.map((c) => c.detail ?? c.relPath).join("; ");
				journal.state = "pending_conflict";
				journal.conflictPaths = conflictPaths;
				journal.errorMessage = msg;
				journal.updatedAt = new Date().toISOString();
				writeJsonAtomic(journalPath, journal);
				this.store.updateTurnRewindOpState(opId, "pending_conflict", {
					conflictPaths,
					errorMessage: msg,
				});
				this.store.releaseOwnedThread(input.threadId, input.ownerId, input.ownerGeneration, {
					status: "error",
					runPhase: "error",
					lastError: `Rewind rollback conflicted on: ${conflictPaths.join(", ")}`,
					recoveryNote: `Rewind operation ${opId} pending conflict resolution on: ${conflictPaths.join(", ")}`,
				});
				throw new TurnRewindConflictError(rollback.conflicts, "Rewind rollback hit external file conflicts", {
					opId,
					pendingConflict: true,
				});
			}

			this.store.updateTurnRewindOpState(opId, "rolled_back", {
				errorMessage: error instanceof Error ? error.message : String(error),
			});
			try {
				if (existsSync(journalPath)) {
					unlinkSync(journalPath);
				}
			} catch {
				// Ignore cleanup error.
			}
			this.gcUnreferencedBlobs();
			throw error;
		}
	}

	private buildPlanAssumingOwned(
		threadId: string,
		targetTurnId: string,
	): {
		preview: TurnRewindPreview;
		targetCheckpoint?: TurnCheckpointDetail;
		suffix: TurnCheckpointDetail[];
		items: RewindPlanItem[];
	} {
		const res = this.buildRewindPlan(threadId, targetTurnId);
		if (res.preview.reason === "thread_busy") {
			return {
				...res,
				preview: {
					...res.preview,
					canRewind: true,
					reason: undefined,
				},
			};
		}
		return res;
	}

	recoverInterruptedRewindsSync(threadIdFilter?: string): RewindRecoveryReport {
		const lock = acquirePatchWriterLock(this.locksDir);
		try {
			return this.recoverInterruptedRewindsUnderLockSync(threadIdFilter);
		} finally {
			lock.release();
		}
	}

	recoverInterruptedRewindsUnderLockSync(threadIdFilter?: string): RewindRecoveryReport {
		const report: RewindRecoveryReport = {
			rolledBack: [],
			rolledForward: [],
			cleanedJournals: [],
			conflicts: [],
		};
		mkdirSync(this.rewindsDir, { recursive: true });
		const entries = readdirSync(this.rewindsDir).sort();
		const seenOpIds = new Set<string>();

		for (const fileName of entries) {
			if (!REWIND_JOURNAL_RE.test(fileName)) continue;
			const fullPath = join(this.rewindsDir, fileName);
			let journal: RewindOperationJournal;
			try {
				journal = JSON.parse(readFileSync(fullPath, "utf8")) as RewindOperationJournal;
			} catch {
				continue;
			}
			if (threadIdFilter && journal.threadId !== threadIdFilter) continue;
			seenOpIds.add(journal.opId);
			this.recoverSingleJournal(journal, fullPath, report);
		}

		// Also recover any SQLite non-terminal rewind ops whose journal file might not have been linked yet or cleaned early.
		const dbOps = this.store.listNonTerminalRewindOps(threadIdFilter);
		for (const op of dbOps) {
			if (seenOpIds.has(op.opId)) continue;
			try {
				const parsed = JSON.parse(op.planJson) as RewindOperationJournal;
				parsed.state =
					op.state === "prepared" ||
					op.state === "files_applied" ||
					op.state === "tree_navigated" ||
					op.state === "committed" ||
					op.state === "pending_conflict"
						? op.state
						: "prepared";
				parsed.conflictPaths = op.conflictPaths;
				parsed.errorMessage = op.errorMessage;
				this.recoverSingleJournal(parsed, this.rewindJournalPath(op.opId), report);
			} catch {
				// Ignore malformed planJson.
			}
		}

		this.gcUnreferencedBlobs();
		return report;
	}

	private recoverSingleJournal(
		journal: RewindOperationJournal,
		journalPath: string,
		report: RewindRecoveryReport,
	): void {
		const dbOp = this.store.getTurnRewindOp(journal.opId);
		const effectiveState =
			dbOp?.state === "committed" || dbOp?.state === "rolled_back" || dbOp?.state === "resolved"
				? dbOp.state
				: journal.state;

		if (effectiveState === "committed" || effectiveState === "rolled_back" || effectiveState === "resolved") {
			if (existsSync(journalPath)) {
				unlinkSync(journalPath);
				report.cleanedJournals.push(journal.opId);
			}
			return;
		}

		if (effectiveState === "pending_conflict") {
			const conflict: PendingRewindConflictRecord = {
				opId: journal.opId,
				threadId: journal.threadId,
				targetTurnId: journal.targetTurnId,
				conflictPaths: dbOp?.conflictPaths ?? journal.conflictPaths ?? [],
				...(dbOp?.errorMessage || journal.errorMessage
					? { errorMessage: dbOp?.errorMessage ?? journal.errorMessage }
					: {}),
				updatedAt: dbOp?.updatedAt ?? journal.updatedAt,
			};
			report.conflicts.push(conflict);
			return;
		}

		if (!dbOp) {
			this.store.upsertTurnRewindOp({
				opId: journal.opId,
				threadId: journal.threadId,
				workspaceId: journal.workspaceId,
				workingDir: journal.workingDir,
				targetTurnId: journal.targetTurnId,
				affectedTurnIds: journal.affectedTurnIds,
				priorLeafId: journal.priorLeafId,
				targetParentEntryId: journal.targetParentEntryId,
				targetUserEntryId: journal.targetUserEntryId,
				ownerId: journal.ownerId,
				ownerGeneration: journal.ownerGeneration,
				state: journal.state,
				planJson: JSON.stringify(journal),
				createdAt: journal.createdAt,
				updatedAt: journal.updatedAt,
			});
		}

		if (effectiveState === "prepared") {
			const rb = this.rollbackItemsSync(journal.items, "prepared");
			if (!rb.ok) {
				this.persistRecoveryPendingConflict(journal, journalPath, rb.conflictPaths, rb.errorMessage, report);
				return;
			}
			this.eventLog.commitAndPublish((append) => {
				this.store.updateTurnRewindOpState(journal.opId, "rolled_back", {
					errorMessage: "Rolled back interrupted prepared rewind during recovery",
				});
				const thr = this.store.getThread(journal.threadId);
				if (thr?.ownerId && thr.runPhase === "rewinding") {
					this.store.releaseOwnedThread(journal.threadId, thr.ownerId, thr.ownerGeneration ?? 0, {
						status: "idle",
						runPhase: "idle",
						lastError: null,
						recoveryNote: null,
					});
					const updated = this.store.getThread(journal.threadId);
					if (updated) {
						append(journal.threadId, "thread.state", { thread: updated });
					}
				}
			});
			if (existsSync(journalPath)) {
				unlinkSync(journalPath);
			}
			report.rolledBack.push(journal.opId);
			return;
		}

		// files_applied or tree_navigated -> verify inversePreimages match on disk, then roll forward SQLite lineage!
		const conflictPaths: string[] = [];
		let firstErr: string | undefined;
		for (const item of journal.items) {
			const check = this.inspectDiskAgainstExpected(item.workingDir, item.relPath, item.inversePreimage, false);
			if (!check.matches) {
				conflictPaths.push(item.relPath);
				firstErr = firstErr ?? check.detail;
			}
		}
		if (conflictPaths.length > 0) {
			this.persistRecoveryPendingConflict(journal, journalPath, conflictPaths, firstErr, report);
			return;
		}

		this.eventLog.commitAndPublish((append) => {
			const archivedAt = new Date().toISOString();
			const thr = this.store.getThread(journal.threadId);
			if (!thr) return;
			const nextEpoch = (thr.lineageEpoch ?? 1) + 1;
			if (thr.ownerId) {
				this.store.releaseOwnedThread(journal.threadId, thr.ownerId, thr.ownerGeneration ?? 0, {
					status: "idle",
					runPhase: "idle",
					lastError: null,
					recoveryNote: null,
					activeLeafId: journal.targetParentEntryId,
					activeLeafPinned: true,
					incrementVersion: true,
					incrementLineageEpoch: true,
				});
			} else {
				const claimed = this.store.claimThreadOwnership(journal.threadId, {
					ownerId: "rewind_recovery",
					ownerPid: process.pid,
					status: "running",
					runPhase: "recovering_rewind",
				});
				this.store.releaseOwnedThread(journal.threadId, "rewind_recovery", claimed.ownerGeneration, {
					status: "idle",
					runPhase: "idle",
					lastError: null,
					recoveryNote: null,
					activeLeafId: journal.targetParentEntryId,
					activeLeafPinned: true,
					incrementVersion: true,
					incrementLineageEpoch: true,
				});
			}
			this.store.markCheckpointsState(journal.threadId, journal.affectedTurnIds, "rewound");
			this.store.archiveThreadMessagesFromTurn(
				journal.threadId,
				journal.affectedTurnIds,
				journal.targetUserMessageId,
				archivedAt,
			);
			this.store.updateTurnRewindOpState(journal.opId, "committed");
			const updated = this.store.getThread(journal.threadId);
			if (updated) {
				append(journal.threadId, "thread.rewound", {
					opId: journal.opId,
					threadId: journal.threadId,
					targetTurnId: journal.targetTurnId,
					rewoundTurnIds: journal.affectedTurnIds,
					restoredPaths: journal.items.map((i) => i.relPath),
					activeLeafId: journal.targetParentEntryId,
					lineageEpoch: updated.lineageEpoch ?? nextEpoch,
				});
				append(journal.threadId, "thread.state", { thread: updated });
			}
		});
		if (existsSync(journalPath)) {
			unlinkSync(journalPath);
		}
		report.rolledForward.push(journal.opId);
	}

	private persistRecoveryPendingConflict(
		journal: RewindOperationJournal,
		journalPath: string,
		conflictPaths: string[],
		errorMessage: string | undefined,
		report: RewindRecoveryReport,
	): void {
		const updatedAt = new Date().toISOString();
		journal.state = "pending_conflict";
		journal.conflictPaths = conflictPaths;
		journal.errorMessage = errorMessage;
		journal.updatedAt = updatedAt;
		writeJsonAtomic(journalPath, journal);
		this.store.updateTurnRewindOpState(journal.opId, "pending_conflict", {
			conflictPaths,
			errorMessage: errorMessage ?? null,
		});
		const thr = this.store.getThread(journal.threadId);
		if (thr?.ownerId && thr.runPhase === "rewinding") {
			this.store.releaseOwnedThread(journal.threadId, thr.ownerId, thr.ownerGeneration ?? 0, {
				status: "error",
				runPhase: "error",
				lastError: `Rewind recovery conflict on: ${conflictPaths.join(", ")}`,
				recoveryNote: `Rewind conflict pending (${journal.opId}): ${conflictPaths.join(", ")}`,
			});
		}
		report.conflicts.push({
			opId: journal.opId,
			threadId: journal.threadId,
			targetTurnId: journal.targetTurnId,
			conflictPaths,
			...(errorMessage ? { errorMessage } : {}),
			updatedAt,
		});
	}

	resolvePendingConflict(threadId: string, opId: string): boolean {
		const ok = this.store.clearThreadPendingRewindConflict(threadId, opId);
		if (!ok) return false;
		const jp = this.rewindJournalPath(opId);
		try {
			if (existsSync(jp)) unlinkSync(jp);
		} catch {
			// Ignore.
		}
		this.gcUnreferencedBlobs();
		return true;
	}

	gcUnreferencedBlobs(): number {
		const referenced = this.store.listReferencedCheckpointShas();
		for (const op of this.store.listNonTerminalRewindOps()) {
			try {
				const parsed = JSON.parse(op.planJson) as RewindOperationJournal;
				for (const item of parsed.items ?? []) {
					if (item.inversePreimage.sha256) referenced.add(item.inversePreimage.sha256);
					if (item.expectedPostimage.sha256) referenced.add(item.expectedPostimage.sha256);
					if (item.recoveryImage.sha256) referenced.add(item.recoveryImage.sha256);
				}
			} catch {
				// Ignore malformed planJson.
			}
		}
		if (existsSync(this.rewindsDir)) {
			for (const fileName of readdirSync(this.rewindsDir)) {
				if (!REWIND_JOURNAL_RE.test(fileName)) continue;
				try {
					const parsed = JSON.parse(
						readFileSync(join(this.rewindsDir, fileName), "utf8"),
					) as RewindOperationJournal;
					for (const item of parsed.items ?? []) {
						if (item.inversePreimage.sha256) referenced.add(item.inversePreimage.sha256);
						if (item.expectedPostimage.sha256) referenced.add(item.expectedPostimage.sha256);
						if (item.recoveryImage.sha256) referenced.add(item.recoveryImage.sha256);
					}
				} catch {
					// Ignore malformed journal.
				}
			}
		}

		let removed = 0;
		if (!existsSync(this.blobsDir)) return removed;
		for (const prefix of readdirSync(this.blobsDir)) {
			const bucketDir = join(this.blobsDir, prefix);
			let bucketFiles: string[] = [];
			try {
				bucketFiles = readdirSync(bucketDir);
			} catch {
				continue;
			}
			for (const sha of bucketFiles) {
				if (!SHA256_HEX_RE.test(sha)) continue;
				if (!referenced.has(sha)) {
					try {
						unlinkSync(join(bucketDir, sha));
						removed += 1;
					} catch {
						// Ignore concurrent unlink.
					}
				}
			}
			try {
				if (readdirSync(bucketDir).length === 0) {
					rmdirSync(bucketDir);
				}
			} catch {
				// Ignore non-empty bucket.
			}
		}
		return removed;
	}
}
