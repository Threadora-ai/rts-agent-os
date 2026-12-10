import { createHash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	type Stats,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { acquirePatchWriterLock } from "../state/owner-lock.ts";
import {
	assertNoSymlinkEscape,
	canonicalComparePath,
	PathEscapeError,
	resolveCandidateToRelativeScope,
} from "../workspace/path-guard.ts";

export const MAX_PATCH_OPS = 50;
export const MAX_PATCH_TOTAL_BYTES = 10 * 1024 * 1024;

export class PatchValidationError extends Error {
	override name = "PatchValidationError";
}

export class PatchConflictError extends Error {
	override name = "PatchConflictError";
	readonly conflicts: string[];

	constructor(conflicts: string[], message = "Patch transaction has unresolved conflicts") {
		super(`${message}: ${conflicts.join(", ")}`);
		this.conflicts = conflicts;
	}
}

export class PatchAbortedError extends Error {
	override name = "PatchAbortedError";
}

export type PatchOp =
	| { kind: "replace"; path: string; oldText: string; newText: string }
	| { kind: "create"; path: string; newText: string }
	| { kind: "delete"; path: string; oldText: string };

export interface PatchInput {
	operations: PatchOp[];
}

export interface PatchPreimageSnapshot {
	relPath: string;
	kind: PatchOp["kind"];
	hadOriginal: boolean;
	original?: Buffer;
	originalMode?: number;
	originalIdentity?: { dev: string; ino: string };
}

export interface PatchPostimageSnapshot {
	relPath: string;
	kind: PatchOp["kind"];
	postimageExists: boolean;
	postimage?: Buffer;
	postimageMode?: number;
	postimageIdentity?: { dev: string; ino: string };
}

export interface PatchContext {
	workspaceId: string;
	workingDir: string;
	journalsDir: string;
	locksDir: string;
	kernelPrivateRoot?: string;
	protectedDirs?: readonly string[];
	signal?: AbortSignal;
	approvedDeletePaths?: ReadonlySet<string>;
	confirmDelete?: (relPaths: string[], operations: readonly PatchOp[]) => Promise<boolean>;
	onBeforeApply?: (preimages: ReadonlyArray<PatchPreimageSnapshot>) => void;
	onAfterCommit?: (postimages: ReadonlyArray<PatchPostimageSnapshot>) => void;
	workspaceLookup?: (workspaceId: string) => string | readonly string[] | undefined;
	testBarrier?: (stage: string) => void | Promise<void>;
	testHooks?: {
		forceLinkProbeError?: () => NodeJS.ErrnoException | undefined;
		beforeApplyMutate?: (index: number) => void;
		afterPrivateDirMkdirBeforeIdentity?: () => void;
		afterPrivateStageWriteBeforeIdentity?: (index: number) => void;
		afterPrivateRestoreWriteBeforeIdentity?: (index: number) => void;
		afterCaptureRenameBeforeSync?: (index: number) => void;
		afterCaptureBeforePublish?: (index: number) => void;
		afterEvictBeforeRestore?: (index: number) => void;
		beforeCreateRollbackEvict?: (index: number) => void;
		afterCreateRollbackEvictBeforeUnlink?: (index: number) => void;
		afterEntryMutateBeforeSync?: (index: number) => void;
		afterCommitRenameBeforeSync?: () => void;
		beforeCreateLink?: (index: number) => void;
		forceCreateLinkError?: (index: number) => NodeJS.ErrnoException | undefined;
		afterCreateLinkBeforeUnlink?: (index: number) => void;
		beforeDeleteLink?: (index: number) => void;
		afterDeleteLinkBeforeUnlink?: (index: number) => void;
		beforePreCommitVerify?: () => void;
		afterRestoreStageBeforeLink?: (index: number) => void;
		afterRestoreLinkBeforeUnlink?: (index: number) => void;
		afterRestoreRenameBeforeSync?: (index: number) => void;
	};
}

export interface PatchApplyResult {
	txId: string;
	changedPaths: string[];
}

export type PatchMatchRank = "exact" | "line_endings_and_trailing_ws" | "uniform_indent";

export interface ByteRangeEdit {
	startByte: number;
	endByte: number;
	replacementBytes: Buffer;
	rank: PatchMatchRank;
	matchedStartLine: number;
	matchedEndLine: number;
}

export interface PatchRecoveryOptions {
	journalsDir: string;
	locksDir: string;
	workspaceLookup: (workspaceId: string) => string | readonly string[] | undefined;
	kernelPrivateRoot?: string;
	protectedDirs?: readonly string[];
	testBarrier?: (stage: string) => void | Promise<void>;
	testHooks?: {
		afterPrivateDirMkdirBeforeIdentity?: () => void;
		afterPrivateRestoreWriteBeforeIdentity?: (index: number) => void;
		afterEvictBeforeRestore?: (index: number) => void;
		beforeCreateRollbackEvict?: (index: number) => void;
		afterCreateRollbackEvictBeforeUnlink?: (index: number) => void;
		afterRestoreStageBeforeLink?: (index: number) => void;
		afterRestoreLinkBeforeUnlink?: (index: number) => void;
		afterRestoreRenameBeforeSync?: (index: number) => void;
	};
}

export interface PatchRecoveryResult {
	recovered: string[];
	conflicts: string[];
}

interface FileIdentity {
	dev: string;
	ino: string;
}

interface PatchJournalEntryV1 {
	index: number;
	kind: PatchOp["kind"];
	relPath: string;
	stageName: string;
	originalIdentity?: FileIdentity;
	stageIdentity?: FileIdentity;
	restoreIdentity?: FileIdentity;
	ancestorIdentities?: FileIdentity[];
	hadOriginal: boolean;
	originalMode?: number;
	originalBase64?: string;
	originalSha256?: string;
	postimageSha256?: string;
	postimageMissing: boolean;
}

interface PatchJournalV1 {
	version: 1;
	txId: string;
	workspaceId: string;
	workingDir: string;
	state: "staging" | "prepared" | "committed" | "conflict";
	createdAt: string;
	privateDirName?: string;
	privateDirIdentity?: FileIdentity;
	entries: PatchJournalEntryV1[];
	conflictDetails?: string[];
}

interface AncestorIdentity {
	dirPath: string;
	identity: FileIdentity;
}

interface PlannedOp {
	kind: PatchOp["kind"];
	relPath: string;
	targetPath: string;
	ancestors: AncestorIdentity[];
	original?: Buffer;
	originalMode?: number;
	originalIdentity?: FileIdentity;
	postimage?: Buffer;
	write: ExclusiveWrite;
	captured: boolean;
	published: boolean;
}

interface ExclusiveWrite {
	identity?: FileIdentity;
	bytesWritten: number;
}

interface RecoveryScan {
	recovered: string[];
	conflicts: { txId: string; workspaceId?: string }[];
}

const journalPattern = /^tx-([A-Za-z0-9_-]+)\.json$/;
const draftPattern = /^tx-[A-Za-z0-9_-]+\.json\.tmp-[A-Za-z0-9_-]+$/;
const digestPattern = /^[a-f0-9]{64}$/;
const pathControlPattern = /[\x00-\x1f\x7f-\x9f]/;
const windowsTrailingPattern = /(?:^|\/)[^/]*[ .](?:\/|$)/;
const windowsDevicePattern = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lockQueues = new Map<string, Promise<void>>();

function recoverWorkspaceBeforePlan(
	ctx: PatchContext,
	realWorkingDir: string,
	operations: readonly PatchOp[],
	protectedPaths: readonly string[],
): PlannedOp[] {
	const recovery = recoverJournalsSyncUnderLock({
		journalsDir: ctx.journalsDir,
		locksDir: ctx.locksDir,
		kernelPrivateRoot: ctx.kernelPrivateRoot,
		protectedDirs: ctx.protectedDirs,
		workspaceIdFilter: ctx.workspaceId,
		workspaceLookup: ctx.workspaceLookup ?? ((id) => (id === ctx.workspaceId ? realWorkingDir : undefined)),
	});
	const unresolved = recovery.conflicts
		.filter(({ workspaceId }) => workspaceId === undefined || workspaceId === ctx.workspaceId)
		.map(({ txId }) => txId);
	if (unresolved.length > 0) {
		throw new PatchConflictError(unresolved, "Unresolved patch journals block writes to this workspace");
	}
	return planOperations(operations, realWorkingDir, protectedPaths);
}

export async function applyPatchTransaction(input: PatchInput, ctx: PatchContext): Promise<PatchApplyResult> {
	checkAbort(ctx.signal);
	const operations = validateOperations(input);
	const protectedPaths = getProtectedPaths(ctx);
	const initialRoot = realpathSync.native(resolve(ctx.workingDir));
	const hasUnapprovedDeleteOp = operations.some(
		(op) => op.kind === "delete" && !ctx.approvedDeletePaths?.has(validatedRelativePath(initialRoot, op.path)),
	);

	let preConsentedDeletes:
		| Array<{ relPath: string; originalIdentity: FileIdentity; originalSha256: string }>
		| undefined;
	if (hasUnapprovedDeleteOp) {
		preConsentedDeletes = await withWriterLock(ctx.locksDir, async () => {
			checkAbort(ctx.signal);
			const realWorkingDir = realpathSync.native(resolve(ctx.workingDir));
			const initialPlanned = recoverWorkspaceBeforePlan(ctx, realWorkingDir, operations, protectedPaths);
			return initialPlanned
				.filter(({ kind, relPath }) => kind === "delete" && !ctx.approvedDeletePaths?.has(relPath))
				.map((op) => {
					if (!op.originalIdentity || !op.original) {
						throw new PatchValidationError(`Missing delete target baseline for ${op.relPath}`);
					}
					return {
						relPath: op.relPath,
						originalIdentity: op.originalIdentity,
						originalSha256: sha256(op.original),
					};
				});
		});
		if (preConsentedDeletes.length > 0) {
			checkAbort(ctx.signal);
			if (
				!(await ctx.confirmDelete?.(
					preConsentedDeletes.map((d) => d.relPath),
					input.operations,
				))
			) {
				throw new PatchValidationError("Delete operation rejected: explicit consent required");
			}
			checkAbort(ctx.signal);
		}
	}

	return withWriterLock(
		ctx.locksDir,
		async () => {
			const realWorkingDir = realpathSync.native(resolve(ctx.workingDir));
			const planned = recoverWorkspaceBeforePlan(ctx, realWorkingDir, operations, protectedPaths);
			const unapprovedDeletes = planned.filter(
				({ kind, relPath }) => kind === "delete" && !ctx.approvedDeletePaths?.has(relPath),
			);
			if (unapprovedDeletes.length > 0) {
				if (!preConsentedDeletes || unapprovedDeletes.length !== preConsentedDeletes.length) {
					throw new PatchConflictError(
						unapprovedDeletes.map((d) => d.relPath),
						"Delete plan changed while awaiting delete consent",
					);
				}
				for (const item of unapprovedDeletes) {
					const matched = preConsentedDeletes.find((pre) => pre.relPath === item.relPath);
					if (
						!matched ||
						!item.originalIdentity ||
						!item.original ||
						matched.originalIdentity.dev !== item.originalIdentity.dev ||
						matched.originalIdentity.ino !== item.originalIdentity.ino ||
						matched.originalSha256 !== sha256(item.original)
					) {
						throw new PatchConflictError([item.relPath], "Delete target changed while awaiting delete consent");
					}
				}
			}

			const txId = randomUUID().replace(/-/g, "").slice(0, 16);
			ctx.onBeforeApply?.(
				planned.map((op) => ({
					relPath: op.relPath,
					kind: op.kind,
					hadOriginal: op.original !== undefined,
					original: op.original,
					originalMode: op.originalMode,
					originalIdentity: op.originalIdentity,
				})),
			);
			const journalPath = join(ctx.journalsDir, `tx-${txId}.json`);
			checkAbort(ctx.signal);
			mkdirSync(ctx.journalsDir, { recursive: true });
			if (lstatIfPresent(journalPath)) {
				throw new PatchConflictError([txId], "Patch journal already exists");
			}

			const stagingJournal = buildJournalSnapshot(txId, ctx.workspaceId, realWorkingDir, planned, "staging");
			writeJsonFileAtomic(journalPath, stagingJournal);

			let preparedWritten = false;
			let journal: PatchJournalV1 = stagingJournal;
			try {
				await ctx.testBarrier?.("after_staging_intent");
				checkAbort(ctx.signal);
				stageTransactionEntries(
					txId,
					stagingJournal,
					planned,
					realWorkingDir,
					journalPath,
					protectedPaths,
					ctx.testHooks,
				);
				await ctx.testBarrier?.("after_stage_files_before_prepare");
				checkAbort(ctx.signal);
				journal = buildJournalSnapshot(txId, ctx.workspaceId, realWorkingDir, planned, "prepared", {
					privateDirName: stagingJournal.privateDirName,
					privateDirIdentity: stagingJournal.privateDirIdentity,
				});
				writeJsonFileAtomic(journalPath, journal);
				preparedWritten = true;
			} catch (error) {
				if (!preparedWritten) {
					const cleanupErrors = cleanupStagedFiles(txId, stagingJournal, planned, realWorkingDir, protectedPaths);
					if (cleanupErrors.length > 0) {
						persistConflict(journalPath, stagingJournal, cleanupErrors);
						throw new PatchConflictError(cleanupErrors, `Staging cleanup of patch journal ${txId} conflicted`);
					}
					removeJournal(journalPath);
				}
				throw error;
			}

			let committedPublished = false;
			try {
				await ctx.testBarrier?.("after_prepare");
				for (const entry of journal.entries) {
					checkAbort(ctx.signal);
					applyEntry(journal, entry, planned[entry.index], realWorkingDir, getProtectedPaths(ctx), ctx.testHooks);
					await ctx.testBarrier?.(`after_op:${entry.index}`);
				}
				checkAbort(ctx.signal);
				ctx.testHooks?.beforePreCommitVerify?.();
				verifyPublishedEntriesBeforeCommit(journal, planned, realWorkingDir, getProtectedPaths(ctx));
				writeJsonFileAtomic(journalPath, { ...journal, state: "committed" }, () => {
					committedPublished = true;
					ctx.testHooks?.afterCommitRenameBeforeSync?.();
				});
			} catch (error) {
				if (committedPublished) {
					// Committed journal is already renamed into place; keep applied files and journal intact.
					throw error;
				}
				const details = await rollbackPreparedEntries(journal, planned, realWorkingDir, ctx, journalPath);
				if (details.length > 0) {
					persistConflict(journalPath, journal, details);
					throw new PatchConflictError(details, `Rollback of patch journal ${txId} conflicted`);
				}
				removeJournal(journalPath);
				throw error;
			}

			if (ctx.onAfterCommit) {
				const postimages: PatchPostimageSnapshot[] = planned.map((op) => {
					if (op.kind === "delete") {
						return { relPath: op.relPath, kind: op.kind, postimageExists: false };
					}
					const st = lstatBigIntIfPresent(op.targetPath);
					return {
						relPath: op.relPath,
						kind: op.kind,
						postimageExists: true,
						postimage: op.postimage,
						postimageMode: st ? Number(st.mode & 0o777n) : undefined,
						postimageIdentity: st ? statIdentity(st) : undefined,
					};
				});
				ctx.onAfterCommit(postimages);
			}

			await ctx.testBarrier?.("after_commit_before_cleanup");
			const postCommitProtected = getProtectedPaths(ctx);
			const postCommitPrivDir = verifiedPrivateDirIfPresent(journal, realWorkingDir, postCommitProtected);
			for (const entry of journal.entries) {
				const op = planned[entry.index];
				const targetPath = guardedTarget(realWorkingDir, entry.relPath, postCommitProtected);
				const stagePath = join(dirname(targetPath), entry.stageName);
				if (postCommitPrivDir) {
					if ((entry.kind === "delete" || entry.kind === "replace") && entry.originalIdentity) {
						const capPath = join(postCommitPrivDir, privateCapturedFileName(entry.index));
						cleanStage(capPath, entry.originalIdentity);
					}
					if ((entry.kind === "create" || entry.kind === "replace") && entry.stageIdentity) {
						const privStagePath = join(postCommitPrivDir, privateStageFileName(entry.index));
						cleanStage(privStagePath, entry.stageIdentity);
					}
				}
				if (entry.kind === "delete" && entry.originalIdentity) {
					cleanStage(stagePath, entry.originalIdentity);
					op.write.identity = undefined;
				} else if (op.write.identity) {
					cleanStage(stagePath, op.write.identity);
					op.write.identity = undefined;
				}
			}
			removePrivateDirIfVerified(journal, realWorkingDir, postCommitProtected);
			removeJournal(journalPath);
			return { txId, changedPaths: planned.map(({ relPath }) => relPath) };
		},
		ctx.signal,
	);
}

export async function recoverIncompletePatchTransactions(options: PatchRecoveryOptions): Promise<PatchRecoveryResult> {
	return withWriterLock(options.locksDir, async () => {
		const result = recoverJournalsSyncUnderLock(options);
		if (options.testBarrier) {
			for (const txId of result.recovered) {
				await options.testBarrier(`recover_completed:${txId}`);
			}
		}
		return { recovered: result.recovered, conflicts: result.conflicts.map(({ txId }) => txId) };
	});
}

export function recoverIncompletePatchTransactionsSync(
	options: Omit<PatchRecoveryOptions, "testBarrier">,
): PatchRecoveryResult {
	const lock = acquirePatchWriterLock(options.locksDir);
	try {
		const result = recoverJournalsSyncUnderLock(options);
		return { recovered: result.recovered, conflicts: result.conflicts.map(({ txId }) => txId) };
	} finally {
		lock.release();
	}
}

export async function withWorkspaceWriterLock<T>(
	locksDir: string,
	work: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	return withWriterLock(locksDir, work, signal);
}

export async function acquireWorkspaceWriterLockAsync(locksDir: string, signal?: AbortSignal): Promise<() => void> {
	const key = absoluteKey(physicalPath(locksDir));
	const previous = lockQueues.get(key);
	let advance = () => {};
	const current = new Promise<void>((resolveQueue) => {
		advance = resolveQueue;
	});
	lockQueues.set(key, current);
	let lock: ReturnType<typeof acquirePatchWriterLock> | undefined;
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		try {
			lock?.release();
		} finally {
			advance();
			if (lockQueues.get(key) === current) {
				lockQueues.delete(key);
			}
		}
	};
	try {
		await previous;
		checkAbort(signal);
		lock = acquirePatchWriterLock(locksDir);
		return release;
	} catch (error) {
		release();
		throw error;
	}
}

async function withWriterLock<T>(locksDir: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const key = absoluteKey(physicalPath(locksDir));
	const previous = lockQueues.get(key);
	let advance = () => {};
	const current = new Promise<void>((resolveQueue) => {
		advance = resolveQueue;
	});
	lockQueues.set(key, current);
	try {
		await previous;
		checkAbort(signal);
		const lock = acquirePatchWriterLock(locksDir);
		try {
			return await work();
		} finally {
			lock.release();
		}
	} finally {
		advance();
		if (lockQueues.get(key) === current) {
			lockQueues.delete(key);
		}
	}
}

function checkAbort(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		throw new PatchAbortedError("Patch transaction aborted");
	}
}

function validateOperations(input: unknown): PatchOp[] {
	if (
		!isRecord(input) ||
		!Array.isArray(input.operations) ||
		input.operations.length < 1 ||
		input.operations.length > MAX_PATCH_OPS
	) {
		throw new PatchValidationError(`A patch must contain 1 to ${MAX_PATCH_OPS} operations`);
	}

	const operations: PatchOp[] = [];
	for (const value of input.operations as unknown[]) {
		if (!isRecord(value) || typeof value.path !== "string" || value.path.length === 0) {
			throw new PatchValidationError(`Operation ${operations.length} requires a nonempty string path`);
		}
		const { kind, path, oldText, newText } = value;
		switch (kind) {
			case "replace":
				if (typeof oldText === "string" && oldText.length > 0 && typeof newText === "string") {
					operations.push({ kind, path, oldText, newText });
					continue;
				}
				break;
			case "create":
				if (typeof newText === "string") {
					operations.push({ kind, path, newText });
					continue;
				}
				break;
			case "delete":
				if (typeof oldText === "string") {
					operations.push({ kind, path, oldText });
					continue;
				}
				break;
		}
		throw new PatchValidationError(`Operation ${operations.length} has an invalid kind or text fields`);
	}
	return operations;
}

function safeProcessUmask(): number {
	try {
		return process.umask();
	} catch {
		return 0o077;
	}
}

export function resolvePosixCreateMode(umaskOverride?: number): number {
	const mask = umaskOverride ?? safeProcessUmask();
	return 0o666 & ~mask & 0o777;
}

function captureAncestorIdentities(root: string, relPath: string, rootDev: bigint): AncestorIdentity[] {
	const ancestors: AncestorIdentity[] = [];
	const rootLstat = lstatSync(root, { bigint: true });
	if (!rootLstat.isDirectory() || rootLstat.isSymbolicLink() || rootLstat.dev !== rootDev) {
		throw new PatchValidationError(`Workspace root directory identity invalid for ${relPath}`);
	}
	ancestors.push({ dirPath: root, identity: statIdentity(rootLstat) });
	const parentRel = posix.dirname(relPath);
	if (parentRel !== ".") {
		let cur = root;
		for (const seg of parentRel.split("/")) {
			cur = join(cur, seg);
			const dirStat = lstatSync(cur, { bigint: true });
			if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
				throw new PatchValidationError(`Non-directory or symlink ancestor at ${cur}`);
			}
			if (dirStat.dev !== rootDev) {
				throw new PatchValidationError(`Ancestor directory switched filesystem at ${cur}`);
			}
			ancestors.push({ dirPath: cur, identity: statIdentity(dirStat) });
		}
	}
	return ancestors;
}

function assertAncestorsUnchanged(ancestors: readonly AncestorIdentity[], relPath: string): void {
	for (const anc of ancestors) {
		const stat = lstatBigIntIfPresent(anc.dirPath);
		if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || !sameFileIdentity(stat, anc.identity)) {
			throw new PatchConflictError(
				[relPath],
				`Ancestor directory replaced or missing during patch transaction: ${anc.dirPath}`,
			);
		}
	}
}

function planOperations(operations: readonly PatchOp[], root: string, protectedPaths: readonly string[]): PlannedOp[] {
	const planned: PlannedOp[] = [];
	const seenTargets = new Set<string>();
	const rootStat = statSync(root, { bigint: true });
	let totalBytes = 0;

	for (const op of operations) {
		try {
			const relPath = validatedRelativePath(root, op.path);
			const targetPath = guardedTarget(root, relPath, protectedPaths);
			const targetStat = lstatIfPresent(targetPath);
			const parentPath = assertNoSymlinkEscape(root, posix.dirname(relPath));
			const parentBig = statSync(parentPath, { bigint: true });
			if (!parentBig.isDirectory()) {
				throw new PatchValidationError(`Target parent is not a directory: ${relPath}`);
			}
			if (parentBig.dev !== rootStat.dev) {
				throw new PatchValidationError(
					`Target parent resides on a different filesystem from workspace root: ${relPath}`,
				);
			}
			const ancestors = captureAncestorIdentities(root, relPath, rootStat.dev);
			const physicalKey = canonicalComparePath(
				targetStat
					? realpathSync.native(targetPath)
					: join(realpathSync.native(parentPath), posix.basename(relPath)),
			);
			if (seenTargets.has(physicalKey)) {
				throw new PatchValidationError(`Duplicate physical patch target: ${relPath}`);
			}
			seenTargets.add(physicalKey);

			let original: Buffer | undefined;
			let originalMode: number | undefined;
			let originalIdentity: FileIdentity | undefined;
			let postimage: Buffer | undefined;
			const remaining = MAX_PATCH_TOTAL_BYTES - totalBytes;
			if (op.kind === "create") {
				if (targetStat || existsSync(targetPath)) {
					throw new PatchValidationError(`Create target already exists: ${relPath}`);
				}
				if (op.newText.includes("\0")) {
					throw new PatchValidationError(`Create text contains a NUL byte: ${relPath}`);
				}
				checkByteBudget(Buffer.byteLength(op.newText, "utf8"), remaining);
				postimage = Buffer.from(op.newText, "utf8");
			} else {
				const { buf, file, identity, text } = readRegularUtf8File(targetPath, relPath, remaining);
				original = buf;
				originalMode = file.mode & 0o777;
				originalIdentity = identity;
				if (op.kind === "delete") {
					if (text !== op.oldText) {
						throw new PatchValidationError(`Delete requires an exact full-file match: ${relPath}`);
					}
				} else {
					const edit = resolveReplacement(buf, op.oldText, op.newText, relPath);
					const nextBuf = Buffer.concat([
						buf.subarray(0, edit.startByte),
						edit.replacementBytes,
						buf.subarray(edit.endByte),
					]);
					checkByteBudget(nextBuf.length, remaining - buf.length);
					postimage = nextBuf;
				}
			}
			totalBytes += (original?.length ?? 0) + (postimage?.length ?? 0);
			planned.push({
				kind: op.kind,
				relPath,
				targetPath,
				ancestors,
				original,
				originalMode,
				originalIdentity,
				postimage,
				write: { bytesWritten: 0 },
				captured: false,
				published: false,
			});
		} catch (error) {
			if (error instanceof PatchValidationError) {
				throw error;
			}
			throw new PatchValidationError(`Cannot validate patch path ${op.path}: ${errorMessage(error)}`, {
				cause: error,
			});
		}
	}
	return planned;
}

function validatedRelativePath(root: string, candidate: string): string {
	if (pathControlPattern.test(candidate)) {
		throw new PatchValidationError("Patch path contains control characters");
	}
	const relPath = resolveCandidateToRelativeScope(root, candidate);
	if (relPath === "." || pathControlPattern.test(relPath)) {
		throw new PatchValidationError(`Invalid patch path: ${relPath}`);
	}
	if (
		process.platform === "win32" &&
		(windowsTrailingPattern.test(relPath) ||
			relPath.split("/").some((segment) => /[<>:"|?*]/.test(segment) || windowsDevicePattern.test(segment)))
	) {
		throw new PatchValidationError(`Invalid Windows patch path: ${relPath}`);
	}
	return relPath;
}

interface LinkedPairAllowance {
	otherRelPath: string;
	expectedIdentity?: FileIdentity;
	expectedSha256: string;
}

function guardedTarget(
	root: string,
	relPath: string,
	protectedPaths: readonly string[],
	options?: { allowLinkedPair?: LinkedPairAllowance; allowLinkedPairs?: readonly LinkedPairAllowance[] },
): string {
	const targetPath = assertNoSymlinkEscape(root, relPath, { checkHardLinks: false });
	const rootKey = absoluteKey(root);
	const targetKey = absoluteKey(physicalPath(targetPath));
	if (targetKey === rootKey || !targetKey.startsWith(`${rootKey}/`)) {
		throw new PatchValidationError(`Patch target is outside the workspace: ${relPath}`);
	}
	for (const key of protectedPaths) {
		if (targetKey === key || targetKey.startsWith(`${key}/`) || key.startsWith(`${targetKey}/`)) {
			throw new PatchValidationError(`Patch target overlaps kernel storage: ${relPath}`);
		}
	}
	const stat = lstatBigIntIfPresent(targetPath);
	if (stat?.isFile() && stat.nlink > 1n) {
		const pairs: LinkedPairAllowance[] = [
			...(options?.allowLinkedPair ? [options.allowLinkedPair] : []),
			...(options?.allowLinkedPairs ?? []),
		];
		if (pairs.length === 0 || stat.nlink !== 2n) {
			throw new PathEscapeError(`Hard-linked file (nlink=${stat.nlink}) rejected at ${relPath}`);
		}
		let matchedValidPair = false;
		for (const pair of pairs) {
			const otherPath = assertNoSymlinkEscape(root, pair.otherRelPath, { checkHardLinks: false });
			const otherKey = absoluteKey(physicalPath(otherPath));
			if (otherKey === rootKey || !otherKey.startsWith(`${rootKey}/`)) {
				throw new PatchValidationError(`Linked pair path is outside the workspace: ${pair.otherRelPath}`);
			}
			for (const key of protectedPaths) {
				if (otherKey === key || otherKey.startsWith(`${key}/`) || key.startsWith(`${otherKey}/`)) {
					throw new PatchValidationError(`Linked pair path overlaps kernel storage: ${pair.otherRelPath}`);
				}
			}
			const otherStat = lstatBigIntIfPresent(otherPath);
			if (
				!otherStat ||
				!otherStat.isFile() ||
				otherStat.isSymbolicLink() ||
				otherStat.nlink !== 2n ||
				otherStat.dev !== stat.dev ||
				otherStat.ino !== stat.ino
			) {
				continue;
			}
			if (pair.expectedIdentity && !sameFileIdentity(stat, pair.expectedIdentity)) {
				continue;
			}
			const currentBytes = readRegularFileWithMaxLinks(targetPath, MAX_PATCH_TOTAL_BYTES, 2n);
			if (sha256(currentBytes.buf) === pair.expectedSha256) {
				matchedValidPair = true;
				break;
			}
		}
		if (!matchedValidPair) {
			throw new PatchValidationError(`Invalid or unverified hard-linked pair at ${relPath}`);
		}
	}
	return targetPath;
}

function getProtectedPaths(options: {
	journalsDir: string;
	locksDir: string;
	kernelPrivateRoot?: string;
	protectedDirs?: readonly string[];
}): string[] {
	const paths = [options.journalsDir, options.locksDir, ...(options.protectedDirs ?? [])];
	if (options.kernelPrivateRoot !== undefined) {
		paths.push(options.kernelPrivateRoot);
	}
	return paths.flatMap((p) => [absoluteKey(resolve(p)), absoluteKey(physicalPath(p))]);
}

function absoluteKey(p: string): string {
	return canonicalComparePath(p).replaceAll("\\", "/").replace(/\/+$/, "");
}

function physicalPath(p: string): string {
	const absolute = resolve(p);
	const suffix: string[] = [];
	let current = absolute;
	for (;;) {
		try {
			return join(realpathSync.native(current), ...suffix);
		} catch (error) {
			const parent = dirname(current);
			if (!hasErrorCode(error, "ENOENT") || parent === current || lstatIfPresent(current)) {
				throw error;
			}
			suffix.unshift(basename(current));
			current = parent;
		}
	}
}

function readRegularUtf8File(
	filePath: string,
	relPath: string,
	byteLimit: number,
): { buf: Buffer; file: Stats; identity: FileIdentity; text: string } {
	const { buf, file, identity } = readRegularFile(filePath, byteLimit);
	if (buf.includes(0)) {
		throw new PatchValidationError(`Target contains a NUL byte: ${relPath}`);
	}
	try {
		return { buf, file, identity, text: utf8.decode(buf) };
	} catch (error) {
		throw new PatchValidationError(`Target is not valid UTF-8: ${relPath}`, { cause: error });
	}
}

interface OriginalLine {
	lineNumber: number;
	content: string;
	eol: "\r\n" | "\n" | "\r" | "";
	startByte: number;
	contentEndByte: number;
	endByte: number;
}

const MAX_REPORTED_CANDIDATE_LINES = 10;

function trimTrailingSpacesAndTabs(line: string): string {
	return line.replace(/[ \t]+$/u, "");
}

function isBlankLineContent(line: string): boolean {
	return /^[ \t]*$/u.test(line);
}

function splitLeadingIndent(line: string): { ws: string; body: string } {
	const m = /^([ \t]*)([\s\S]*)$/u.exec(line);
	return { ws: m ? m[1] : "", body: m ? m[2] : line };
}

function formatCandidateLines(lineNumbers: readonly number[]): string {
	if (lineNumbers.length <= MAX_REPORTED_CANDIDATE_LINES) {
		return `line(s) ${lineNumbers.join(", ")}`;
	}
	const head = lineNumbers.slice(0, MAX_REPORTED_CANDIDATE_LINES).join(", ");
	return `line(s) ${head} (+${lineNumbers.length - MAX_REPORTED_CANDIDATE_LINES} more)`;
}

function countLineNumberAtCharOffset(text: string, charOffset: number, startCharOffset: number): number {
	let line = 1;
	for (let i = startCharOffset; i < charOffset; i += 1) {
		const ch = text[i];
		if (ch === "\r") {
			line += 1;
			if (i + 1 < charOffset && text[i + 1] === "\n") {
				i += 1;
			}
		} else if (ch === "\n") {
			line += 1;
		}
	}
	return line;
}

function buildOriginalLines(text: string, hasBom: boolean): OriginalLine[] {
	const lines: OriginalLine[] = [];
	const initialChar = hasBom ? 1 : 0;
	let lineStartChar = initialChar;
	let lineStartByte = hasBom ? 3 : 0;
	let lineNumber = 1;

	for (let i = initialChar; i < text.length; i += 1) {
		const ch = text[i];
		if (ch !== "\r" && ch !== "\n") {
			continue;
		}
		let eol: "\r\n" | "\n" | "\r" = "\n";
		let eolChars = 1;
		if (ch === "\r") {
			if (i + 1 < text.length && text[i + 1] === "\n") {
				eol = "\r\n";
				eolChars = 2;
			} else {
				eol = "\r";
			}
		}
		const content = text.slice(lineStartChar, i);
		const contentBytes = Buffer.byteLength(content, "utf8");
		const contentEndByte = lineStartByte + contentBytes;
		const endByte = contentEndByte + eolChars;
		lines.push({
			lineNumber,
			content,
			eol,
			startByte: lineStartByte,
			contentEndByte,
			endByte,
		});
		lineStartChar = i + eolChars;
		lineStartByte = endByte;
		lineNumber += 1;
		if (eolChars === 2) {
			i += 1;
		}
	}

	if (lineStartChar < text.length) {
		const content = text.slice(lineStartChar);
		const contentBytes = Buffer.byteLength(content, "utf8");
		const contentEndByte = lineStartByte + contentBytes;
		lines.push({
			lineNumber,
			content,
			eol: "",
			startByte: lineStartByte,
			contentEndByte,
			endByte: contentEndByte,
		});
	}

	return lines;
}

function splitNormalizedTemplate(raw: string): { lines: string[]; hasTrailingEol: boolean } {
	const norm = raw.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
	const hasTrailingEol = norm.endsWith("\n");
	if (raw.length === 0) {
		return { lines: [], hasTrailingEol: false };
	}
	const trimmed = hasTrailingEol ? norm.slice(0, -1) : norm;
	return { lines: trimmed.split("\n"), hasTrailingEol };
}

function resolveLocalEol(
	windowLines: readonly OriginalLine[],
	allLines: readonly OriginalLine[],
	newText: string,
): "\r\n" | "\n" | "\r" {
	for (const line of windowLines) {
		if (line.eol !== "") return line.eol;
	}
	for (const line of allLines) {
		if (line.eol !== "") return line.eol;
	}
	return newText.includes("\r\n") ? "\r\n" : "\n";
}

function buildWindowEdit(params: {
	windowLines: readonly OriginalLine[];
	replacementLines: readonly string[];
	oldHasTrailingEol: boolean;
	newHasTrailingEol: boolean;
	isEmptyReplacement: boolean;
	localEol: "\r\n" | "\n" | "\r";
	rank: PatchMatchRank;
}): ByteRangeEdit {
	const { windowLines, replacementLines, oldHasTrailingEol, newHasTrailingEol, isEmptyReplacement, localEol, rank } =
		params;
	const first = windowLines[0];
	const last = windowLines[windowLines.length - 1];

	let startByte: number;
	let endByte: number;
	let textOut: string;

	if (last.eol !== "") {
		startByte = first.startByte;
		endByte = oldHasTrailingEol ? last.endByte : last.contentEndByte;
		textOut = isEmptyReplacement ? "" : replacementLines.join(localEol) + (newHasTrailingEol ? localEol : "");
	} else {
		startByte = first.startByte;
		endByte = last.contentEndByte;
		const appendEol = !isEmptyReplacement && !oldHasTrailingEol && newHasTrailingEol;
		textOut = isEmptyReplacement ? "" : replacementLines.join(localEol) + (appendEol ? localEol : "");
	}

	return {
		startByte,
		endByte,
		replacementBytes: Buffer.from(textOut, "utf8"),
		rank,
		matchedStartLine: first.lineNumber,
		matchedEndLine: last.lineNumber,
	};
}

/**
 * Resolve a deterministic ranked replacement range against raw UTF-8 file bytes.
 * Ranks: 1) exact match, 2) CRLF/LF + trailing space/tab tolerance, 3) uniform leading-indent offset.
 * Multi-candidate ambiguity at any rank rejects immediately without falling through.
 */
export function resolveReplacement(
	originalBytes: Buffer,
	oldText: string,
	newText: string,
	relPath = "<buffer>",
): ByteRangeEdit {
	if (oldText.length === 0) {
		throw new PatchValidationError(`Replace oldText must not be empty: ${relPath}`);
	}
	if (originalBytes.includes(0) || oldText.includes("\0") || newText.includes("\0")) {
		throw new PatchValidationError(`Target or replacement contains a NUL byte: ${relPath}`);
	}

	let text: string;
	try {
		text = utf8.decode(originalBytes);
	} catch (error) {
		throw new PatchValidationError(`Target is not valid UTF-8: ${relPath}`, { cause: error });
	}

	const hasBom =
		originalBytes.length >= 3 && originalBytes[0] === 0xef && originalBytes[1] === 0xbb && originalBytes[2] === 0xbf;
	const lineStartCharOffset = hasBom ? 1 : 0;

	// Rank 1: Exact substring match (with full overlapping scan)
	const exactOffsets: number[] = [];
	let searchFrom = 0;
	while (searchFrom <= text.length - oldText.length) {
		const hit = text.indexOf(oldText, searchFrom);
		if (hit < 0) break;
		exactOffsets.push(hit);
		searchFrom = hit + 1;
	}

	if (exactOffsets.length === 1) {
		const hit = exactOffsets[0];
		const startByte = Buffer.byteLength(text.slice(0, hit), "utf8");
		const endByte = startByte + Buffer.byteLength(oldText, "utf8");
		const matchedStartLine = countLineNumberAtCharOffset(text, hit, lineStartCharOffset);
		const matchedEndLine = countLineNumberAtCharOffset(text, hit + oldText.length, lineStartCharOffset);
		return {
			startByte,
			endByte,
			replacementBytes: Buffer.from(newText, "utf8"),
			rank: "exact",
			matchedStartLine,
			matchedEndLine,
		};
	}

	if (exactOffsets.length > 1) {
		const candLines = exactOffsets.map((off) => countLineNumberAtCharOffset(text, off, lineStartCharOffset));
		throw new PatchValidationError(
			`Replace text has multiple matches, including possible overlaps (${formatCandidateLines(candLines)}): ${relPath}`,
		);
	}

	// Fuzzy ranks reject empty or whitespace-only anchors.
	if (/^\s*$/u.test(oldText)) {
		throw new PatchValidationError(
			`Replace text was not found (whitespace-only anchor cannot use fuzzy matching): ${relPath}`,
		);
	}

	const originalLines = buildOriginalLines(text, hasBom);
	const oldParsed = splitNormalizedTemplate(oldText);
	const newParsed = splitNormalizedTemplate(newText);
	const isEmptyReplacement = newText.length === 0;
	const windowLen = oldParsed.lines.length;

	if (windowLen === 0 || windowLen > originalLines.length) {
		throw new PatchValidationError(`Replace text was not found: ${relPath}`);
	}

	// Rank 2: Normalized line endings + trailing spaces/tabs tolerance
	const rank2Starts: number[] = [];
	for (let start = 0; start <= originalLines.length - windowLen; start += 1) {
		let matchesAll = true;
		for (let k = 0; k < windowLen; k += 1) {
			if (
				trimTrailingSpacesAndTabs(originalLines[start + k].content) !==
				trimTrailingSpacesAndTabs(oldParsed.lines[k])
			) {
				matchesAll = false;
				break;
			}
		}
		if (matchesAll) {
			rank2Starts.push(start);
		}
	}

	if (rank2Starts.length === 1) {
		const start = rank2Starts[0];
		const windowLines = originalLines.slice(start, start + windowLen);
		const localEol = resolveLocalEol(windowLines, originalLines, newText);
		return buildWindowEdit({
			windowLines,
			replacementLines: newParsed.lines,
			oldHasTrailingEol: oldParsed.hasTrailingEol,
			newHasTrailingEol: newParsed.hasTrailingEol,
			isEmptyReplacement,
			localEol,
			rank: "line_endings_and_trailing_ws",
		});
	}

	if (rank2Starts.length > 1) {
		const candLines = rank2Starts.map((idx) => originalLines[idx].lineNumber);
		throw new PatchValidationError(
			`Replace text matched multiple locations after line-ending/trailing-whitespace normalization (${formatCandidateLines(candLines)}): ${relPath}`,
		);
	}

	// Rank 3: Single uniform leading-indent prefix added or removed across all non-blank lines
	interface Rank3Candidate {
		start: number;
		dir: "add" | "remove";
		prefix: string;
	}
	const rank3Candidates: Rank3Candidate[] = [];

	for (let start = 0; start <= originalLines.length - windowLen; start += 1) {
		let matchesWindow = true;
		let expectedDir: "add" | "remove" | undefined;
		let expectedPrefix: string | undefined;
		let sawNonBlank = false;

		for (let k = 0; k < windowLen; k += 1) {
			const origTrim = trimTrailingSpacesAndTabs(originalLines[start + k].content);
			const oldTrim = trimTrailingSpacesAndTabs(oldParsed.lines[k]);
			const origBlank = isBlankLineContent(origTrim);
			const oldBlank = isBlankLineContent(oldTrim);

			if (origBlank !== oldBlank) {
				matchesWindow = false;
				break;
			}
			if (origBlank && oldBlank) {
				continue;
			}

			sawNonBlank = true;
			const origParts = splitLeadingIndent(origTrim);
			const oldParts = splitLeadingIndent(oldTrim);
			if (origParts.body !== oldParts.body) {
				matchesWindow = false;
				break;
			}

			let dir: "add" | "remove";
			let prefix: string;
			if (origParts.ws.length > oldParts.ws.length && origParts.ws.endsWith(oldParts.ws)) {
				dir = "add";
				prefix = origParts.ws.slice(0, origParts.ws.length - oldParts.ws.length);
			} else if (oldParts.ws.length > origParts.ws.length && oldParts.ws.endsWith(origParts.ws)) {
				dir = "remove";
				prefix = oldParts.ws.slice(0, oldParts.ws.length - origParts.ws.length);
			} else {
				matchesWindow = false;
				break;
			}

			if (expectedDir === undefined) {
				expectedDir = dir;
				expectedPrefix = prefix;
			} else if (expectedDir !== dir || expectedPrefix !== prefix) {
				matchesWindow = false;
				break;
			}
		}

		if (matchesWindow && sawNonBlank && expectedDir && expectedPrefix) {
			rank3Candidates.push({ start, dir: expectedDir, prefix: expectedPrefix });
		}
	}

	if (rank3Candidates.length === 1) {
		const cand = rank3Candidates[0];
		const windowLines = originalLines.slice(cand.start, cand.start + windowLen);
		const localEol = resolveLocalEol(windowLines, originalLines, newText);
		const shiftedLines = isEmptyReplacement
			? []
			: newParsed.lines.map((line) => {
					if (isBlankLineContent(line)) {
						return line;
					}
					if (cand.dir === "add") {
						return `${cand.prefix}${line}`;
					}
					return line.startsWith(cand.prefix) ? line.slice(cand.prefix.length) : line;
				});
		return buildWindowEdit({
			windowLines,
			replacementLines: shiftedLines,
			oldHasTrailingEol: oldParsed.hasTrailingEol,
			newHasTrailingEol: newParsed.hasTrailingEol,
			isEmptyReplacement,
			localEol,
			rank: "uniform_indent",
		});
	}

	if (rank3Candidates.length > 1) {
		const candLines = rank3Candidates.map((cand) => originalLines[cand.start].lineNumber);
		throw new PatchValidationError(
			`Replace text matched multiple locations after uniform-indent normalization (${formatCandidateLines(candLines)}): ${relPath}`,
		);
	}

	throw new PatchValidationError(`Replace text was not found: ${relPath}`);
}

function readRegularFile(filePath: string, byteLimit: number): { buf: Buffer; file: Stats; identity: FileIdentity } {
	return readRegularFileWithMaxLinks(filePath, byteLimit, 1n);
}

function readRegularFileWithMaxLinks(
	filePath: string,
	byteLimit: number,
	maxLinks: bigint,
): { buf: Buffer; file: Stats; identity: FileIdentity } {
	const before = lstatSync(filePath);
	const beforeBig = lstatSync(filePath, { bigint: true });
	requireRegularFile(beforeBig, filePath, maxLinks);
	checkByteBudget(before.size, byteLimit);
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const file = fstatSync(fd);
		const fileBig = fstatSync(fd, { bigint: true });
		requireRegularFile(fileBig, filePath, maxLinks);
		if (beforeBig.dev !== fileBig.dev || beforeBig.ino !== fileBig.ino) {
			throw new Error(`File changed before it could be read: ${filePath}`);
		}
		checkByteBudget(file.size, byteLimit);
		const buf = Buffer.allocUnsafe(file.size);
		let offset = 0;
		while (offset < buf.length) {
			const size = readSync(fd, buf, offset, buf.length - offset, null);
			if (size === 0) {
				break;
			}
			offset += size;
		}
		const after = fstatSync(fd);
		const afterBig = fstatSync(fd, { bigint: true });
		requireRegularFile(afterBig, filePath, maxLinks);
		if (
			offset !== buf.length ||
			after.size !== file.size ||
			after.mtimeMs !== file.mtimeMs ||
			after.ctimeMs !== file.ctimeMs
		) {
			throw new Error(`File changed while being read: ${filePath}`);
		}
		return { buf, file, identity: statIdentity(fileBig) };
	} finally {
		closeSync(fd);
	}
}

function requireRegularFile(stat: BigIntStats | Stats, filePath: string, maxLinks: bigint | number = 1n): void {
	const nlink = BigInt(stat.nlink);
	const max = BigInt(maxLinks);
	if (!stat.isFile() || stat.isSymbolicLink() || nlink > max) {
		throw new PatchValidationError(`Expected a regular file with at most ${max} link(s): ${filePath}`);
	}
}

function checkByteBudget(size: number, remaining: number): void {
	if (size > remaining) {
		throw new PatchValidationError(`Patch exceeds the ${MAX_PATCH_TOTAL_BYTES}-byte original and postimage limit`);
	}
}

function restoreStageName(txId: string, index: number): string {
	return `.rts-restore-${txId}-${index}`;
}

function privateDirNameFor(txId: string): string {
	return `.rts-tx-${txId}`;
}

function privateStageFileName(index: number): string {
	return `stage-${index}`;
}

function privateCapturedFileName(index: number): string {
	return `captured-${index}`;
}

function privateEvictedFileName(index: number): string {
	return `evicted-${index}`;
}

function privateRestoreFileName(index: number): string {
	return `restore-${index}`;
}

const PRIVATE_PROBE_A = "probe-a";
const PRIVATE_PROBE_B = "probe-b";

function probeNoReplaceLinkSupport(privDir: string, testHooks?: PatchContext["testHooks"]): void {
	const probeA = join(privDir, PRIVATE_PROBE_A);
	const probeB = join(privDir, PRIVATE_PROBE_B);
	try {
		writeExclusive(probeA, Buffer.alloc(0), 0o600);
		fsyncDirectory(privDir);
		const forcedProbeErr = testHooks?.forceLinkProbeError?.();
		if (forcedProbeErr) {
			throw forcedProbeErr;
		}
		linkSync(probeA, probeB);
		let rejectedOverwrite = false;
		try {
			linkSync(probeA, probeB);
		} catch (secondErr) {
			rejectedOverwrite = hasErrorCode(secondErr, "EEXIST");
			if (!rejectedOverwrite) {
				throw secondErr;
			}
		}
		if (!rejectedOverwrite) {
			throw new Error("Filesystem linkSync did not reject existing destination");
		}
	} catch (error) {
		if (error instanceof PatchConflictError) {
			throw error;
		}
		throw new PatchConflictError(
			[".rts-tx"],
			`Filesystem does not support atomic no-replace hard links: ${errorMessage(error)}`,
		);
	} finally {
		if (lstatBigIntIfPresent(probeB)) {
			try {
				unlinkSync(probeB);
			} catch {
				// Best-effort probe cleanup; staging cleanup verifies emptiness.
			}
		}
		if (lstatBigIntIfPresent(probeA)) {
			try {
				unlinkSync(probeA);
			} catch {
				// Best-effort probe cleanup; staging cleanup verifies emptiness.
			}
		}
		fsyncDirectory(privDir);
	}
}

function cleanupProbeFilesInVerifiedPrivDir(privDir: string): void {
	const probeA = join(privDir, PRIVATE_PROBE_A);
	const probeB = join(privDir, PRIVATE_PROBE_B);
	const statA = lstatBigIntIfPresent(probeA);
	const statB = lstatBigIntIfPresent(probeB);
	if (!statA && !statB) {
		return;
	}
	if (statA && statB) {
		if (
			!statA.isFile() ||
			statA.isSymbolicLink() ||
			!statB.isFile() ||
			statB.isSymbolicLink() ||
			statA.size !== 0n ||
			statB.size !== 0n ||
			statA.nlink !== 2n ||
			statB.nlink !== 2n ||
			statA.dev !== statB.dev ||
			statA.ino !== statB.ino
		) {
			throw new PatchValidationError(`Unexpected probe link state inside private staging directory: ${privDir}`);
		}
		unlinkSync(probeB);
		unlinkSync(probeA);
		fsyncDirectory(privDir);
		return;
	}
	const presentPath = statA ? probeA : probeB;
	const presentStat = (statA ?? statB)!;
	if (!presentStat.isFile() || presentStat.isSymbolicLink() || presentStat.size !== 0n || presentStat.nlink !== 1n) {
		throw new PatchValidationError(`Unexpected probe file state inside private staging directory: ${presentPath}`);
	}
	unlinkSync(presentPath);
	fsyncDirectory(privDir);
}

function abandonIncompletePrivateFile(filePath: string, privDir: string): void {
	const stat = lstatBigIntIfPresent(filePath);
	if (!stat) {
		return;
	}
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(MAX_PATCH_TOTAL_BYTES)) {
		throw new PatchValidationError(`Cannot abandon unexpected private file state: ${filePath}`);
	}
	unlinkSync(filePath);
	fsyncDirectory(privDir);
}

function restoreCapturedForeignTarget(capturedPath: string, targetPath: string): void {
	try {
		linkSync(capturedPath, targetPath);
		fsyncDirectory(dirname(targetPath));
		unlinkSync(capturedPath);
		fsyncDirectory(dirname(capturedPath));
	} catch {
		// On EEXIST or other race, preserve both targetPath and capturedPath in privDir for conflict reporting.
	}
}

function ensurePrivateDir(
	journal: PatchJournalV1,
	root: string,
	protectedPaths: readonly string[],
	journalPath?: string,
	testHooks?: Pick<NonNullable<PatchContext["testHooks"]>, "afterPrivateDirMkdirBeforeIdentity">,
): string {
	const privName = privateDirNameFor(journal.txId);
	const privPath = guardedTarget(root, privName, protectedPaths);
	if (journal.privateDirIdentity) {
		if (journal.privateDirName && journal.privateDirName !== privName) {
			throw new PatchConflictError([privName], "Unexpected private staging directory name in journal");
		}
		const stat = lstatBigIntIfPresent(privPath);
		if (
			!stat ||
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			!sameFileIdentity(stat, journal.privateDirIdentity)
		) {
			throw new PatchConflictError([privName], "Transaction private staging directory identity mismatch");
		}
		return privPath;
	}
	if (lstatBigIntIfPresent(privPath)) {
		throw new PatchConflictError([privName], "Transaction private staging directory already exists");
	}
	journal.privateDirName = privName;
	if (journalPath) {
		writeJsonFileAtomic(journalPath, journal);
	}
	mkdirSync(privPath, { mode: 0o700 });
	fsyncDirectory(root);
	testHooks?.afterPrivateDirMkdirBeforeIdentity?.();
	const createdStat = lstatSync(privPath, { bigint: true });
	if (!createdStat.isDirectory() || createdStat.isSymbolicLink()) {
		throw new PatchConflictError([privName], "Created private staging path is not a directory");
	}
	journal.privateDirIdentity = statIdentity(createdStat);
	if (journalPath) {
		writeJsonFileAtomic(journalPath, journal);
	}
	return privPath;
}

function verifiedPrivateDirIfPresent(
	journal: PatchJournalV1,
	root: string,
	protectedPaths: readonly string[],
	options?: { allowEmptyUnidentified?: boolean },
): string | undefined {
	if (!journal.privateDirName) {
		return undefined;
	}
	const privPath = guardedTarget(root, journal.privateDirName, protectedPaths);
	const stat = lstatBigIntIfPresent(privPath);
	if (!stat) {
		return undefined;
	}
	if (!journal.privateDirIdentity) {
		if (
			options?.allowEmptyUnidentified &&
			stat.isDirectory() &&
			!stat.isSymbolicLink() &&
			(process.platform === "win32" || (stat.mode & 0o077n) === 0n) &&
			readdirSync(privPath).length === 0
		) {
			return privPath;
		}
		throw new Error(`Transaction private staging directory missing identity; preserving ${journal.privateDirName}`);
	}
	if (!stat.isDirectory() || stat.isSymbolicLink() || !sameFileIdentity(stat, journal.privateDirIdentity)) {
		throw new Error(`Transaction private staging directory identity mismatch; preserving ${journal.privateDirName}`);
	}
	return privPath;
}

function removePrivateDirIfVerified(
	journal: PatchJournalV1,
	root: string,
	protectedPaths: readonly string[],
	options?: { allowEmptyUnidentified?: boolean },
): void {
	const privPath = verifiedPrivateDirIfPresent(journal, root, protectedPaths, options);
	if (!privPath) {
		return;
	}
	if (readdirSync(privPath).length > 0) {
		throw new Error(`Transaction private staging directory is not empty; preserving ${journal.privateDirName}`);
	}
	rmdirSync(privPath);
	fsyncDirectory(root);
}

function stageTransactionEntries(
	txId: string,
	stagingJournal: PatchJournalV1,
	planned: readonly PlannedOp[],
	root: string,
	journalPath: string,
	protectedPaths: readonly string[],
	testHooks?: PatchContext["testHooks"],
): void {
	const targetKeys = new Set(planned.map(({ targetPath }) => absoluteKey(physicalPath(targetPath))));
	const privDir = ensurePrivateDir(stagingJournal, root, protectedPaths, journalPath, testHooks);
	probeNoReplaceLinkSupport(privDir, testHooks);
	for (let index = 0; index < planned.length; index++) {
		const op = planned[index];
		const stageName = `.rts-stage-${txId}-${index}`;
		const stagePath = join(dirname(op.targetPath), stageName);
		const restorePath = join(dirname(op.targetPath), restoreStageName(txId, index));
		if (
			targetKeys.has(absoluteKey(physicalPath(stagePath))) ||
			targetKeys.has(absoluteKey(physicalPath(restorePath))) ||
			lstatIfPresent(stagePath) ||
			lstatIfPresent(restorePath)
		) {
			throw new PatchValidationError(`Patch staging path is already in use: ${stagePath}`);
		}
		if (op.kind === "create" || op.kind === "replace") {
			const privStagePath = join(privDir, privateStageFileName(index));
			writeExclusive(privStagePath, requiredPostimage(op), 0o600, op.write);
			fsyncDirectory(privDir);
			testHooks?.afterPrivateStageWriteBeforeIdentity?.(index);
			stagingJournal.entries[index].stageIdentity = op.write.identity;
			writeJsonFileAtomic(journalPath, stagingJournal);
		}
	}
}

function cleanupStagedFiles(
	txId: string,
	stagingJournal: PatchJournalV1,
	planned: readonly PlannedOp[],
	root: string,
	protectedPaths: readonly string[],
): string[] {
	const errors: string[] = [];
	let privDir: string | undefined;
	try {
		privDir = verifiedPrivateDirIfPresent(stagingJournal, root, protectedPaths, {
			allowEmptyUnidentified: true,
		});
	} catch (error) {
		errors.push(`${stagingJournal.privateDirName ?? ".rts-tx"}: ${errorMessage(error)}`);
		return errors;
	}
	if (privDir && stagingJournal.privateDirIdentity) {
		try {
			cleanupProbeFilesInVerifiedPrivDir(privDir);
		} catch (error) {
			errors.push(`${stagingJournal.privateDirName ?? ".rts-tx"}: ${errorMessage(error)}`);
		}
	}
	for (let index = planned.length - 1; index >= 0; index--) {
		const op = planned[index];
		if (op.kind !== "create" && op.kind !== "replace") continue;
		try {
			const targetPath = guardedTarget(root, op.relPath, protectedPaths);
			const stagePath = join(dirname(targetPath), `.rts-stage-${txId}-${index}`);
			if (privDir && stagingJournal.privateDirIdentity) {
				const privStagePath = join(privDir, privateStageFileName(index));
				if (lstatBigIntIfPresent(privStagePath)) {
					const expectedId = op.write.identity ?? stagingJournal.entries[index]?.stageIdentity;
					if (expectedId) {
						const postSha = stagingJournal.entries[index]?.postimageSha256;
						cleanStage(
							privStagePath,
							expectedId,
							postSha
								? {
										targetPath: stagePath,
										expectedIdentity: expectedId,
										expectedSha256: postSha,
									}
								: undefined,
						);
					} else {
						abandonIncompletePrivateFile(privStagePath, privDir);
					}
				}
			}
			if (op.write.identity) {
				cleanStage(stagePath, op.write.identity);
				op.write.identity = undefined;
			}
		} catch (error) {
			errors.push(`${op.relPath}: ${errorMessage(error)}`);
		}
	}
	try {
		removePrivateDirIfVerified(stagingJournal, root, protectedPaths, { allowEmptyUnidentified: true });
	} catch (error) {
		errors.push(`${stagingJournal.privateDirName ?? ".rts-tx"}: ${errorMessage(error)}`);
	}
	return errors;
}

function buildJournalSnapshot(
	txId: string,
	workspaceId: string,
	root: string,
	planned: readonly PlannedOp[],
	state: "staging" | "prepared",
	privateDir?: { privateDirName?: string; privateDirIdentity?: FileIdentity },
): PatchJournalV1 {
	if (workspaceId.length === 0) {
		throw new PatchValidationError("Patch workspace ID must be nonempty");
	}
	const privDirName = privateDir?.privateDirName ?? privateDirNameFor(txId);
	if (state === "staging" && lstatIfPresent(join(root, privDirName))) {
		throw new PatchValidationError(`Transaction private staging path already exists: ${privDirName}`);
	}
	const targetKeys = new Set(planned.map(({ targetPath }) => absoluteKey(physicalPath(targetPath))));
	const entries = planned.map((op, index): PatchJournalEntryV1 => {
		const stageName = `.rts-stage-${txId}-${index}`;
		const stagePath = join(dirname(op.targetPath), stageName);
		const restorePath = join(dirname(op.targetPath), restoreStageName(txId, index));
		if (op.relPath === privDirName || op.relPath.startsWith(`${privDirName}/`)) {
			throw new PatchValidationError(`Patch target overlaps transaction private directory: ${op.relPath}`);
		}
		if (
			targetKeys.has(absoluteKey(physicalPath(stagePath))) ||
			targetKeys.has(absoluteKey(physicalPath(restorePath)))
		) {
			throw new PatchValidationError(`Patch staging path aliases a patch target: ${stagePath}`);
		}
		if (state === "staging" && (lstatIfPresent(stagePath) || lstatIfPresent(restorePath))) {
			throw new PatchValidationError(`Patch staging path is already in use: ${stagePath}`);
		}
		if (op.kind !== "create" && !op.originalIdentity) {
			throw new PatchValidationError(`Missing original filesystem identity for ${op.kind} operation: ${op.relPath}`);
		}
		if (state === "prepared" && (op.kind === "create" || op.kind === "replace") && !op.write.identity) {
			throw new PatchValidationError(`Missing staged filesystem identity for ${op.kind} operation: ${op.relPath}`);
		}
		return {
			index,
			kind: op.kind,
			relPath: op.relPath,
			stageName,
			...(op.originalIdentity ? { originalIdentity: op.originalIdentity } : {}),
			...(state === "prepared" && (op.kind === "create" || op.kind === "replace") && op.write.identity
				? { stageIdentity: op.write.identity }
				: {}),
			ancestorIdentities: op.ancestors.map((a) => a.identity),
			hadOriginal: op.original !== undefined,
			...(op.originalMode !== undefined ? { originalMode: op.originalMode } : {}),
			originalBase64: op.original?.toString("base64"),
			originalSha256: op.original && sha256(op.original),
			postimageSha256: op.postimage && sha256(op.postimage),
			postimageMissing: op.kind === "delete",
		};
	});
	return {
		version: 1,
		txId,
		workspaceId,
		workingDir: root,
		state,
		createdAt: new Date().toISOString(),
		...(privateDir?.privateDirName ? { privateDirName: privateDir.privateDirName } : {}),
		...(privateDir?.privateDirIdentity ? { privateDirIdentity: privateDir.privateDirIdentity } : {}),
		entries,
	};
}

function verifyRegularSingleLinkDigest(
	filePath: string,
	expectedIdentity: FileIdentity | undefined,
	expectedSha256: string | undefined,
): boolean {
	const stat = lstatBigIntIfPresent(filePath);
	if (
		!stat ||
		!stat.isFile() ||
		stat.isSymbolicLink() ||
		stat.nlink !== 1n ||
		!expectedIdentity ||
		!expectedSha256 ||
		!sameFileIdentity(stat, expectedIdentity)
	) {
		return false;
	}
	try {
		return sha256(readRegularFile(filePath, MAX_PATCH_TOTAL_BYTES).buf) === expectedSha256;
	} catch {
		return false;
	}
}

function sameTwoLinkVerifiedPair(
	statA: BigIntStats,
	pathB: string,
	expectedIdentity: FileIdentity | undefined,
	expectedSha256: string | undefined,
): boolean {
	const statB = lstatBigIntIfPresent(pathB);
	if (
		!statB ||
		!statA.isFile() ||
		statA.isSymbolicLink() ||
		statA.nlink !== 2n ||
		!statB.isFile() ||
		statB.isSymbolicLink() ||
		statB.nlink !== 2n ||
		statA.dev !== statB.dev ||
		statA.ino !== statB.ino ||
		!expectedIdentity ||
		!expectedSha256 ||
		!sameFileIdentity(statA, expectedIdentity)
	) {
		return false;
	}
	try {
		return sha256(readRegularFileWithMaxLinks(pathB, MAX_PATCH_TOTAL_BYTES, 2n).buf) === expectedSha256;
	} catch {
		return false;
	}
}

function verifyStageObject(
	stagePath: string,
	relPath: string,
	expectedIdentity: FileIdentity | undefined,
	expectedSha256: string | undefined,
): void {
	if (!verifyRegularSingleLinkDigest(stagePath, expectedIdentity, expectedSha256)) {
		throw new PatchConflictError([relPath], "Pre-staged patch file changed or missing before apply");
	}
}

function applyEntry(
	journal: PatchJournalV1,
	entry: PatchJournalEntryV1,
	op: PlannedOp,
	root: string,
	protectedPaths: readonly string[],
	testHooks?: PatchContext["testHooks"],
): void {
	testHooks?.beforeApplyMutate?.(entry.index);
	assertAncestorsUnchanged(op.ancestors, entry.relPath);
	const targetPath = guardedTarget(root, entry.relPath, protectedPaths);
	const parent = dirname(targetPath);
	const privDir = verifiedPrivateDirIfPresent(journal, root, protectedPaths);
	if (!privDir) {
		throw new PatchConflictError([entry.relPath], "Transaction private staging directory missing during apply");
	}
	const privStagePath = join(privDir, privateStageFileName(entry.index));
	const privCapturedPath = join(privDir, privateCapturedFileName(entry.index));

	if (entry.kind === "create") {
		verifyStageObject(privStagePath, entry.relPath, entry.stageIdentity, entry.postimageSha256);
		if (lstatIfPresent(targetPath)) {
			throw new PatchConflictError([entry.relPath], "Create target appeared during patch apply");
		}
		if (process.platform !== "win32") {
			chmodSync(privStagePath, resolvePosixCreateMode());
		}
		testHooks?.beforeCreateLink?.(entry.index);
		assertAncestorsUnchanged(op.ancestors, entry.relPath);
		try {
			const forcedErr = testHooks?.forceCreateLinkError?.(entry.index);
			if (forcedErr) {
				throw forcedErr;
			}
			linkSync(privStagePath, targetPath);
			op.published = true;
		} catch (error) {
			if (hasErrorCode(error, "EEXIST")) {
				throw new PatchConflictError([entry.relPath], "Create target appeared during patch apply");
			}
			throw new PatchConflictError(
				[entry.relPath],
				`Atomic no-replace create publication failed: ${errorMessage(error)}`,
			);
		}
		assertAncestorsUnchanged(op.ancestors, entry.relPath);
		testHooks?.afterCreateLinkBeforeUnlink?.(entry.index);
		unlinkSync(privStagePath);
		fsyncDirectory(privDir);
		op.write.identity = undefined;
		testHooks?.afterEntryMutateBeforeSync?.(entry.index);
		fsyncDirectory(parent);
		return;
	}

	assertOriginal(entry, targetPath);
	if (entry.kind === "delete") {
		testHooks?.beforeDeleteLink?.(entry.index);
		assertAncestorsUnchanged(op.ancestors, entry.relPath);
		if (lstatBigIntIfPresent(privCapturedPath)) {
			throw new PatchConflictError([entry.relPath], "Delete capture path already exists before apply");
		}
		try {
			renameSync(targetPath, privCapturedPath);
		} catch (error) {
			throw new PatchConflictError([entry.relPath], `Atomic delete capture move failed: ${errorMessage(error)}`);
		}
		op.captured = true;
		op.write.identity = entry.originalIdentity;
		testHooks?.afterCaptureRenameBeforeSync?.(entry.index);
		fsyncDirectory(parent);
		fsyncDirectory(privDir);
		if (!verifyRegularSingleLinkDigest(privCapturedPath, entry.originalIdentity, entry.originalSha256)) {
			restoreCapturedForeignTarget(privCapturedPath, targetPath);
			if (!lstatBigIntIfPresent(privCapturedPath)) {
				op.captured = false;
				op.write.identity = undefined;
			}
			throw new PatchConflictError(
				[entry.relPath],
				"Target modified externally before delete capture; preserving editor file",
			);
		}
		op.published = true;
		testHooks?.afterCaptureBeforePublish?.(entry.index);
		testHooks?.afterDeleteLinkBeforeUnlink?.(entry.index);
		if (lstatBigIntIfPresent(targetPath)) {
			throw new PatchConflictError(
				[entry.relPath],
				"Target reappeared concurrently during delete; preserving both target and backup",
			);
		}
	} else {
		verifyStageObject(privStagePath, entry.relPath, entry.stageIdentity, entry.postimageSha256);
		assertOriginal(entry, guardedTarget(root, entry.relPath, protectedPaths));
		assertAncestorsUnchanged(op.ancestors, entry.relPath);
		if (lstatBigIntIfPresent(privCapturedPath)) {
			throw new PatchConflictError([entry.relPath], "Replace capture path already exists before apply");
		}
		try {
			renameSync(targetPath, privCapturedPath);
		} catch (error) {
			throw new PatchConflictError([entry.relPath], `Atomic replace capture move failed: ${errorMessage(error)}`);
		}
		op.captured = true;
		testHooks?.afterCaptureRenameBeforeSync?.(entry.index);
		fsyncDirectory(parent);
		fsyncDirectory(privDir);
		if (!verifyRegularSingleLinkDigest(privCapturedPath, entry.originalIdentity, entry.originalSha256)) {
			restoreCapturedForeignTarget(privCapturedPath, targetPath);
			if (!lstatBigIntIfPresent(privCapturedPath)) {
				op.captured = false;
			}
			throw new PatchConflictError(
				[entry.relPath],
				"Target modified externally before replace capture; preserving editor file",
			);
		}
		op.published = true;
		testHooks?.afterCaptureBeforePublish?.(entry.index);
		assertAncestorsUnchanged(op.ancestors, entry.relPath);
		verifyStageObject(privStagePath, entry.relPath, entry.stageIdentity, entry.postimageSha256);
		if (process.platform !== "win32") {
			chmodSync(privStagePath, entry.originalMode ?? 0o600);
		}
		try {
			linkSync(privStagePath, targetPath);
		} catch (error) {
			if (hasErrorCode(error, "EEXIST")) {
				throw new PatchConflictError(
					[entry.relPath],
					"Replace target reappeared before publication; preserving both target and backup",
				);
			}
			throw new PatchConflictError(
				[entry.relPath],
				`Atomic no-replace replace publication failed: ${errorMessage(error)}`,
			);
		}
		assertAncestorsUnchanged(op.ancestors, entry.relPath);
		fsyncDirectory(parent);
		unlinkSync(privStagePath);
		fsyncDirectory(privDir);
		op.write.identity = undefined;
	}
	testHooks?.afterEntryMutateBeforeSync?.(entry.index);
	fsyncDirectory(parent);
}

function verifyPublishedEntriesBeforeCommit(
	journal: PatchJournalV1,
	planned: readonly PlannedOp[],
	root: string,
	protectedPaths: readonly string[],
): void {
	const privDir = verifiedPrivateDirIfPresent(journal, root, protectedPaths);
	if (!privDir) {
		throw new PatchConflictError([".rts-tx"], "Transaction private staging directory missing prior to commit");
	}
	for (const entry of journal.entries) {
		assertAncestorsUnchanged(planned[entry.index].ancestors, entry.relPath);
		const targetPath = guardedTarget(root, entry.relPath, protectedPaths);
		const privCapturedPath = join(privDir, privateCapturedFileName(entry.index));
		if (entry.kind === "delete") {
			if (lstatBigIntIfPresent(targetPath)) {
				throw new PatchConflictError([entry.relPath], "Deleted target reappeared prior to commit");
			}
			if (!verifyRegularSingleLinkDigest(privCapturedPath, entry.originalIdentity, entry.originalSha256)) {
				throw new PatchConflictError([entry.relPath], "Deleted stage backup changed prior to commit");
			}
		} else {
			if (
				entry.kind === "replace" &&
				!verifyRegularSingleLinkDigest(privCapturedPath, entry.originalIdentity, entry.originalSha256)
			) {
				throw new PatchConflictError([entry.relPath], "Replaced original capture backup changed prior to commit");
			}
			if (!verifyRegularSingleLinkDigest(targetPath, entry.stageIdentity, entry.postimageSha256)) {
				throw new PatchConflictError([entry.relPath], "Published target modified or replaced prior to commit");
			}
		}
	}
}

function requiredPostimage(op: PlannedOp): Buffer {
	if (op.postimage === undefined) {
		throw new PatchValidationError(`Missing planned postimage: ${op.relPath}`);
	}
	return op.postimage;
}

function assertOriginal(entry: PatchJournalEntryV1, targetPath: string): void {
	try {
		const current = readRegularFile(targetPath, MAX_PATCH_TOTAL_BYTES);
		if (
			(!entry.originalIdentity ||
				(current.identity.dev === entry.originalIdentity.dev &&
					current.identity.ino === entry.originalIdentity.ino)) &&
			sha256(current.buf) === entry.originalSha256
		) {
			return;
		}
	} catch (error) {
		throw new PatchConflictError(
			[entry.relPath],
			`Cannot verify original during patch apply: ${errorMessage(error)}`,
		);
	}
	throw new PatchConflictError([entry.relPath], "Target modified externally during patch apply");
}

function buildRecoveryLinkedPairAllowances(
	journal: PatchJournalV1,
	entry: PatchJournalEntryV1,
	relPath: string,
): {
	targetPairs: LinkedPairAllowance[];
	stagePairs: LinkedPairAllowance[];
	privStagePairs: LinkedPairAllowance[];
	privCapturedPairs: LinkedPairAllowance[];
	privRestorePairs: LinkedPairAllowance[];
} {
	const stageRelPath = posix.join(posix.dirname(relPath), entry.stageName);
	const targetPairs: LinkedPairAllowance[] = [];
	const stagePairs: LinkedPairAllowance[] = [];
	const privStagePairs: LinkedPairAllowance[] = [];
	const privCapturedPairs: LinkedPairAllowance[] = [];
	const privRestorePairs: LinkedPairAllowance[] = [];
	const privDirName = journal.privateDirName;

	if (entry.kind === "create" && entry.stageIdentity && entry.postimageSha256) {
		targetPairs.push({
			otherRelPath: stageRelPath,
			expectedIdentity: entry.stageIdentity,
			expectedSha256: entry.postimageSha256,
		});
		stagePairs.push({
			otherRelPath: relPath,
			expectedIdentity: entry.stageIdentity,
			expectedSha256: entry.postimageSha256,
		});
		if (privDirName) {
			const privStageRel = posix.join(privDirName, privateStageFileName(entry.index));
			targetPairs.push({
				otherRelPath: privStageRel,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
			privStagePairs.push({
				otherRelPath: relPath,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
			stagePairs.push({
				otherRelPath: privStageRel,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
			privStagePairs.push({
				otherRelPath: stageRelPath,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
		}
	} else if (entry.kind === "delete" && entry.originalIdentity && entry.originalSha256) {
		targetPairs.push({
			otherRelPath: stageRelPath,
			expectedIdentity: entry.originalIdentity,
			expectedSha256: entry.originalSha256,
		});
		stagePairs.push({
			otherRelPath: relPath,
			expectedIdentity: entry.originalIdentity,
			expectedSha256: entry.originalSha256,
		});
		if (privDirName) {
			const privCapturedRel = posix.join(privDirName, privateCapturedFileName(entry.index));
			targetPairs.push({
				otherRelPath: privCapturedRel,
				expectedIdentity: entry.originalIdentity,
				expectedSha256: entry.originalSha256,
			});
			privCapturedPairs.push({
				otherRelPath: relPath,
				expectedIdentity: entry.originalIdentity,
				expectedSha256: entry.originalSha256,
			});
		}
	} else if (entry.kind === "replace") {
		if (privDirName && entry.stageIdentity && entry.postimageSha256) {
			const privStageRel = posix.join(privDirName, privateStageFileName(entry.index));
			targetPairs.push({
				otherRelPath: privStageRel,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
			privStagePairs.push({
				otherRelPath: relPath,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
			stagePairs.push({
				otherRelPath: privStageRel,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
			privStagePairs.push({
				otherRelPath: stageRelPath,
				expectedIdentity: entry.stageIdentity,
				expectedSha256: entry.postimageSha256,
			});
		}
		if (privDirName && entry.originalIdentity && entry.originalSha256) {
			const privCapturedRel = posix.join(privDirName, privateCapturedFileName(entry.index));
			targetPairs.push({
				otherRelPath: privCapturedRel,
				expectedIdentity: entry.originalIdentity,
				expectedSha256: entry.originalSha256,
			});
			privCapturedPairs.push({
				otherRelPath: relPath,
				expectedIdentity: entry.originalIdentity,
				expectedSha256: entry.originalSha256,
			});
		}
		if (privDirName && entry.restoreIdentity && entry.originalSha256) {
			const privRestoreRel = posix.join(privDirName, privateRestoreFileName(entry.index));
			targetPairs.push({
				otherRelPath: privRestoreRel,
				expectedIdentity: entry.restoreIdentity,
				expectedSha256: entry.originalSha256,
			});
			privRestorePairs.push({
				otherRelPath: relPath,
				expectedIdentity: entry.restoreIdentity,
				expectedSha256: entry.originalSha256,
			});
		}
	}
	return { targetPairs, stagePairs, privStagePairs, privCapturedPairs, privRestorePairs };
}

async function rollbackPreparedEntries(
	journal: PatchJournalV1,
	planned: readonly PlannedOp[],
	root: string,
	ctx: PatchContext,
	journalPath: string,
): Promise<string[]> {
	const details: string[] = [];
	const protectedPaths = getProtectedPaths(ctx);
	const privDir = verifiedPrivateDirIfPresent(journal, root, protectedPaths, {
		allowEmptyUnidentified: true,
	});
	for (let index = journal.entries.length - 1; index >= 0; index--) {
		const entry = journal.entries[index];
		const op = planned[index];
		const hasPrivCapture = Boolean(privDir && lstatBigIntIfPresent(join(privDir, privateCapturedFileName(index))));
		const hasPrivStage = Boolean(privDir && lstatBigIntIfPresent(join(privDir, privateStageFileName(index))));
		if (!op.published && !op.captured && !op.write.identity && !hasPrivCapture && !hasPrivStage) {
			continue;
		}
		try {
			await ctx.testBarrier?.(`before_rollback_op:${index}`);
			assertAncestorsUnchanged(op.ancestors, entry.relPath);
			const { targetPairs } = buildRecoveryLinkedPairAllowances(journal, entry, entry.relPath);
			const targetPath = guardedTarget(root, entry.relPath, protectedPaths, { allowLinkedPairs: targetPairs });
			const stagePath = join(dirname(targetPath), entry.stageName);
			if (entry.kind !== "delete" && (op.write.identity || hasPrivStage)) {
				const stageAllowedPair: AllowedCleanStagePair | undefined = entry.postimageSha256
					? {
							targetPath,
							expectedIdentity: entry.stageIdentity,
							expectedSha256: entry.postimageSha256,
						}
					: undefined;
				if (privDir) {
					const privStagePath = join(privDir, privateStageFileName(index));
					if (lstatBigIntIfPresent(privStagePath)) {
						cleanStage(privStagePath, op.write.identity ?? entry.stageIdentity, stageAllowedPair);
					}
				}
				if (lstatBigIntIfPresent(stagePath)) {
					cleanStage(stagePath, op.write.identity ?? entry.stageIdentity, stageAllowedPair);
				}
				op.write.identity = undefined;
			}
			if (op.published || op.captured) {
				restoreEntryToOriginal(
					journal,
					entry,
					targetPath,
					op.original,
					ctx.testHooks,
					journalPath,
					root,
					protectedPaths,
					op.ancestors,
				);
				op.captured = false;
				if (entry.kind === "delete") {
					op.write.identity = undefined;
				}
			}
		} catch (error) {
			details.push(`${entry.relPath}: ${errorMessage(error)}`);
		}
	}
	if (details.length === 0) {
		try {
			removePrivateDirIfVerified(journal, root, protectedPaths, { allowEmptyUnidentified: true });
		} catch (error) {
			details.push(`${journal.privateDirName ?? ".rts-tx"}: ${errorMessage(error)}`);
		}
	}
	return details;
}

function restoreEntryToOriginal(
	journal: PatchJournalV1,
	entry: PatchJournalEntryV1,
	targetPath: string,
	original: Buffer | undefined,
	testHooks: PatchRecoveryOptions["testHooks"] | undefined,
	journalPath: string,
	root: string,
	protectedPaths: readonly string[],
	ancestors: readonly AncestorIdentity[],
): void {
	assertAncestorsUnchanged(ancestors, entry.relPath);
	const parent = dirname(targetPath);
	const stagePath = join(parent, entry.stageName);
	const restoreMode = entry.originalMode ?? 0o600;
	const existingPrivDir = verifiedPrivateDirIfPresent(journal, root, protectedPaths, {
		allowEmptyUnidentified: true,
	});
	const privCapturedPath = existingPrivDir ? join(existingPrivDir, privateCapturedFileName(entry.index)) : undefined;
	switch (entry.kind) {
		case "create": {
			const privEvictedPath = existingPrivDir
				? join(existingPrivDir, privateEvictedFileName(entry.index))
				: undefined;
			if (privEvictedPath && lstatBigIntIfPresent(privEvictedPath)) {
				if (!verifyRegularSingleLinkDigest(privEvictedPath, entry.stageIdentity, entry.postimageSha256)) {
					assertAncestorsUnchanged(ancestors, entry.relPath);
					if (!lstatBigIntIfPresent(targetPath)) {
						restoreCapturedForeignTarget(privEvictedPath, targetPath);
					}
					throw new Error("Create evicted backup does not match transaction identity; preserving editor file");
				}
				unlinkSync(privEvictedPath);
				if (existingPrivDir) {
					fsyncDirectory(existingPrivDir);
				}
				break;
			}
			const current = lstatBigIntIfPresent(targetPath);
			if (!current) {
				return;
			}
			if (!entry.stageIdentity) {
				throw new Error("Cannot verify create target provenance without journaled stageIdentity");
			}
			if (!verifyRegularSingleLinkDigest(targetPath, entry.stageIdentity, entry.postimageSha256)) {
				throw new Error("Create target does not match transaction staging identity; preserving destination");
			}
			const privDirForEvict = ensurePrivateDir(journal, root, protectedPaths, journalPath, testHooks);
			const evictPath = join(privDirForEvict, privateEvictedFileName(entry.index));
			if (lstatBigIntIfPresent(evictPath)) {
				throw new Error("Create eviction path already exists; preserving destination");
			}
			testHooks?.beforeCreateRollbackEvict?.(entry.index);
			assertAncestorsUnchanged(ancestors, entry.relPath);
			renameSync(targetPath, evictPath);
			fsyncDirectory(parent);
			fsyncDirectory(privDirForEvict);
			if (!verifyRegularSingleLinkDigest(evictPath, entry.stageIdentity, entry.postimageSha256)) {
				assertAncestorsUnchanged(ancestors, entry.relPath);
				restoreCapturedForeignTarget(evictPath, targetPath);
				throw new Error("Create target was modified externally before rollback eviction; preserving editor file");
			}
			testHooks?.afterCreateRollbackEvictBeforeUnlink?.(entry.index);
			unlinkSync(evictPath);
			fsyncDirectory(privDirForEvict);
			break;
		}
		case "delete": {
			const current = lstatBigIntIfPresent(targetPath);
			const legacyStageBig = lstatBigIntIfPresent(stagePath);
			const privCapturedBig = privCapturedPath ? lstatBigIntIfPresent(privCapturedPath) : undefined;
			if (legacyStageBig && privCapturedBig) {
				throw new Error("Both private capture and workspace delete stage exist; preserving workspace state");
			}
			const backupPath = privCapturedBig ? privCapturedPath! : stagePath;
			const backupBig = privCapturedBig ?? legacyStageBig;
			if (current && !backupBig) {
				const digest = sha256(readRegularFile(targetPath, MAX_PATCH_TOTAL_BYTES).buf);
				if (
					(!entry.originalIdentity || sameFileIdentity(current, entry.originalIdentity)) &&
					digest === entry.originalSha256
				) {
					return;
				}
				throw new Error("Target was modified externally and cannot be overwritten");
			}
			if (!current && backupBig) {
				if (!verifyRegularSingleLinkDigest(backupPath, entry.originalIdentity, entry.originalSha256)) {
					if (privCapturedBig) {
						assertAncestorsUnchanged(ancestors, entry.relPath);
						restoreCapturedForeignTarget(backupPath, targetPath);
					}
					throw new Error("Deleted stage backup identity or digest mismatch; preserving editor file");
				}
				testHooks?.afterRestoreStageBeforeLink?.(entry.index);
				assertAncestorsUnchanged(ancestors, entry.relPath);
				try {
					linkSync(backupPath, targetPath);
				} catch (error) {
					if (hasErrorCode(error, "EEXIST")) {
						throw new Error("Target reappeared before delete rollback; preserving both target and stage");
					}
					throw error;
				}
				assertAncestorsUnchanged(ancestors, entry.relPath);
				fsyncDirectory(parent);
				testHooks?.afterRestoreLinkBeforeUnlink?.(entry.index);
				unlinkSync(backupPath);
				if (privCapturedBig && existingPrivDir) {
					fsyncDirectory(existingPrivDir);
				}
				break;
			}
			if (current && backupBig) {
				if (sameTwoLinkVerifiedPair(current, backupPath, entry.originalIdentity, entry.originalSha256)) {
					assertAncestorsUnchanged(ancestors, entry.relPath);
					unlinkSync(backupPath);
					if (privCapturedBig && existingPrivDir) {
						fsyncDirectory(existingPrivDir);
					}
					break;
				}
			}
			if (!current && !backupBig) {
				throw new Error("Target disappeared externally without transaction delete stage; preserving absence");
			}
			throw new Error("Both target and transaction delete stage exist; preserving workspace state");
		}
		case "replace": {
			const legacyRestorePath = join(parent, restoreStageName(journal.txId, entry.index));
			if (lstatBigIntIfPresent(legacyRestorePath)) {
				cleanStage(legacyRestorePath, entry.restoreIdentity);
			}
			const privEvictedPath = existingPrivDir
				? join(existingPrivDir, privateEvictedFileName(entry.index))
				: undefined;
			const privRestorePath = existingPrivDir
				? join(existingPrivDir, privateRestoreFileName(entry.index))
				: undefined;
			const current = lstatBigIntIfPresent(targetPath);

			// 0. Recover interrupted 2-link restore before unlinkSync(restoreSourcePath).
			if (current && current.nlink === 2n) {
				const pairedSource =
					privCapturedPath &&
					sameTwoLinkVerifiedPair(current, privCapturedPath, entry.originalIdentity, entry.originalSha256)
						? privCapturedPath
						: privRestorePath &&
								sameTwoLinkVerifiedPair(current, privRestorePath, entry.restoreIdentity, entry.originalSha256)
							? privRestorePath
							: undefined;
				if (!pairedSource) {
					throw new Error("Unexpected hard-linked target during replace rollback; preserving workspace state");
				}
				assertAncestorsUnchanged(ancestors, entry.relPath);
				unlinkSync(pairedSource);
				if (existingPrivDir) {
					fsyncDirectory(existingPrivDir);
				}
				if (privEvictedPath && lstatBigIntIfPresent(privEvictedPath)) {
					if (!verifyRegularSingleLinkDigest(privEvictedPath, entry.stageIdentity, entry.postimageSha256)) {
						throw new Error("Evicted postimage backup mismatch; preserving evicted file");
					}
					unlinkSync(privEvictedPath);
					if (existingPrivDir) {
						fsyncDirectory(existingPrivDir);
					}
				}
				fsyncDirectory(parent);
				return;
			}

			// 1. Check already-restored single-link target.
			if (current) {
				const currentDigest = sha256(readRegularFile(targetPath, MAX_PATCH_TOTAL_BYTES).buf);
				if (
					current.isFile() &&
					!current.isSymbolicLink() &&
					current.nlink === 1n &&
					currentDigest === entry.originalSha256 &&
					((entry.originalIdentity && sameFileIdentity(current, entry.originalIdentity)) ||
						(entry.restoreIdentity && sameFileIdentity(current, entry.restoreIdentity)))
				) {
					if (privCapturedPath && lstatBigIntIfPresent(privCapturedPath)) {
						if (!(entry.restoreIdentity && sameFileIdentity(current, entry.restoreIdentity))) {
							throw new Error(
								"Captured original backup still exists alongside original target; preserving both",
							);
						}
						cleanStage(privCapturedPath, entry.originalIdentity);
					}
					if (privRestorePath && lstatBigIntIfPresent(privRestorePath) && existingPrivDir) {
						if (entry.restoreIdentity) {
							cleanStage(privRestorePath, entry.restoreIdentity);
						} else {
							abandonIncompletePrivateFile(privRestorePath, existingPrivDir);
						}
					}
					if (privEvictedPath && lstatBigIntIfPresent(privEvictedPath)) {
						if (!verifyRegularSingleLinkDigest(privEvictedPath, entry.stageIdentity, entry.postimageSha256)) {
							throw new Error("Evicted postimage backup mismatch; preserving evicted file");
						}
						unlinkSync(privEvictedPath);
						if (existingPrivDir) {
							fsyncDirectory(existingPrivDir);
						}
					}
					fsyncDirectory(parent);
					return;
				}
			}

			// 2. Check existing verified private capture or prior eviction backup before touching workspace target.
			const hasVerifiedPreEvicted = Boolean(
				privEvictedPath &&
					lstatBigIntIfPresent(privEvictedPath) &&
					(() => {
						if (!verifyRegularSingleLinkDigest(privEvictedPath, entry.stageIdentity, entry.postimageSha256)) {
							if (!current) {
								assertAncestorsUnchanged(ancestors, entry.relPath);
								restoreCapturedForeignTarget(privEvictedPath, targetPath);
							}
							throw new Error("Evicted postimage backup mismatch; preserving editor file");
						}
						return true;
					})(),
			);
			const hasValidCaptured = Boolean(
				privCapturedPath &&
					lstatBigIntIfPresent(privCapturedPath) &&
					(() => {
						if (!verifyRegularSingleLinkDigest(privCapturedPath, entry.originalIdentity, entry.originalSha256)) {
							if (!current && !hasVerifiedPreEvicted) {
								assertAncestorsUnchanged(ancestors, entry.relPath);
								restoreCapturedForeignTarget(privCapturedPath, targetPath);
							}
							throw new Error("Captured original backup mismatch; preserving editor file");
						}
						return true;
					})(),
			);

			if (!current) {
				if (!hasVerifiedPreEvicted && !hasValidCaptured) {
					throw new Error("Replace target is missing during rollback");
				}
			} else if (hasVerifiedPreEvicted) {
				throw new Error("Replace target reappeared after rollback eviction; preserving both target and backup");
			} else {
				if (!entry.stageIdentity) {
					throw new Error("Cannot verify replace target provenance without journaled stageIdentity");
				}
				if (!verifyRegularSingleLinkDigest(targetPath, entry.stageIdentity, entry.postimageSha256)) {
					throw new Error("Replace target was modified externally; preserving destination");
				}
				const privDirForEvict = ensurePrivateDir(journal, root, protectedPaths, journalPath, testHooks);
				const evictPath = join(privDirForEvict, privateEvictedFileName(entry.index));
				if (lstatBigIntIfPresent(evictPath)) {
					throw new Error("Replace eviction path already exists; preserving both target and backup");
				}
				assertAncestorsUnchanged(ancestors, entry.relPath);
				renameSync(targetPath, evictPath);
				fsyncDirectory(parent);
				fsyncDirectory(privDirForEvict);
				if (!verifyRegularSingleLinkDigest(evictPath, entry.stageIdentity, entry.postimageSha256)) {
					assertAncestorsUnchanged(ancestors, entry.relPath);
					restoreCapturedForeignTarget(evictPath, targetPath);
					throw new Error(
						"Replace target was modified externally before rollback eviction; preserving editor file",
					);
				}
				testHooks?.afterEvictBeforeRestore?.(entry.index);
			}

			// 3. Publish verified restore source onto targetPath using no-replace linkSync.
			const privDir = ensurePrivateDir(journal, root, protectedPaths, journalPath, testHooks);
			const capturedPath = join(privDir, privateCapturedFileName(entry.index));
			const evictedPath = join(privDir, privateEvictedFileName(entry.index));
			const restorePath = join(privDir, privateRestoreFileName(entry.index));
			let restoreSourcePath: string;
			if (hasValidCaptured) {
				if (lstatBigIntIfPresent(restorePath)) {
					if (entry.restoreIdentity) {
						cleanStage(restorePath, entry.restoreIdentity);
					} else {
						abandonIncompletePrivateFile(restorePath, privDir);
					}
				}
				restoreSourcePath = capturedPath;
			} else {
				if (lstatBigIntIfPresent(restorePath)) {
					if (!entry.restoreIdentity) {
						abandonIncompletePrivateFile(restorePath, privDir);
					} else {
						verifyStageObject(restorePath, entry.relPath, entry.restoreIdentity, entry.originalSha256);
					}
				}
				if (!lstatBigIntIfPresent(restorePath)) {
					if (!original) {
						throw new Error("Missing original bytes for replaced target");
					}
					const restoreWrite: ExclusiveWrite = { bytesWritten: 0 };
					writeExclusive(restorePath, original, 0o600, restoreWrite);
					fsyncDirectory(privDir);
					testHooks?.afterPrivateRestoreWriteBeforeIdentity?.(entry.index);
					entry.restoreIdentity = restoreWrite.identity;
					writeJsonFileAtomic(journalPath, journal);
				}
				verifyStageObject(restorePath, entry.relPath, entry.restoreIdentity, entry.originalSha256);
				if (process.platform !== "win32") {
					chmodSync(restorePath, restoreMode);
				}
				restoreSourcePath = restorePath;
			}

			assertAncestorsUnchanged(ancestors, entry.relPath);
			try {
				linkSync(restoreSourcePath, targetPath);
			} catch (error) {
				if (hasErrorCode(error, "EEXIST")) {
					throw new Error(
						"Replace target reappeared before rollback publication; preserving both target and backup",
					);
				}
				throw error;
			}
			assertAncestorsUnchanged(ancestors, entry.relPath);
			fsyncDirectory(parent);
			testHooks?.afterRestoreLinkBeforeUnlink?.(entry.index);
			unlinkSync(restoreSourcePath);
			fsyncDirectory(privDir);
			testHooks?.afterRestoreRenameBeforeSync?.(entry.index);
			if (lstatBigIntIfPresent(evictedPath)) {
				if (!verifyRegularSingleLinkDigest(evictedPath, entry.stageIdentity, entry.postimageSha256)) {
					throw new Error("Evicted postimage backup mismatch; preserving evicted file");
				}
				unlinkSync(evictedPath);
				fsyncDirectory(privDir);
			}
			break;
		}
	}
	fsyncDirectory(parent);
}

function recoverJournalsSyncUnderLock(
	options: Omit<PatchRecoveryOptions, "testBarrier"> & { workspaceIdFilter?: string },
): RecoveryScan {
	const result: RecoveryScan = { recovered: [], conflicts: [] };
	let names: string[];
	try {
		names = readdirSync(options.journalsDir).sort();
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return result;
		}
		throw error;
	}

	for (const name of names) {
		if (draftPattern.test(name)) {
			const draftPath = join(options.journalsDir, name);
			const file = lstatIfPresent(draftPath);
			if (file?.isFile() && !file.isSymbolicLink() && file.nlink === 1) {
				if (options.workspaceIdFilter !== undefined) {
					try {
						const draftRaw = JSON.parse(utf8.decode(readRegularFile(draftPath, MAX_PATCH_TOTAL_BYTES * 2).buf));
						if (
							isRecord(draftRaw) &&
							typeof draftRaw.workspaceId === "string" &&
							draftRaw.workspaceId.length > 0 &&
							draftRaw.workspaceId !== options.workspaceIdFilter
						) {
							continue;
						}
					} catch {
						// Unparseable truncated draft from an aborted write; safe to remove.
					}
				}
				removeJournal(draftPath);
			}
		}
	}

	for (const name of names) {
		const txId = journalPattern.exec(name)?.[1];
		if (!txId) {
			if (name.startsWith("tx-") && name.endsWith(".json")) {
				result.conflicts.push({ txId: name });
			}
			continue;
		}

		const journalPath = join(options.journalsDir, name);
		let raw: unknown;
		let journal: PatchJournalV1;
		try {
			raw = JSON.parse(utf8.decode(readRegularFile(journalPath, MAX_PATCH_TOTAL_BYTES * 2).buf));
			if (
				options.workspaceIdFilter !== undefined &&
				isRecord(raw) &&
				typeof raw.workspaceId === "string" &&
				raw.workspaceId.length > 0 &&
				raw.workspaceId !== options.workspaceIdFilter
			) {
				continue;
			}
			journal = validateJournal(raw, txId);
		} catch (error) {
			if (isRecord(raw) && raw.version === 1 && raw.txId === txId && raw.state !== "conflict") {
				persistConflict(journalPath, raw, [errorMessage(error)]);
			}
			result.conflicts.push({
				txId,
				workspaceId:
					isRecord(raw) && typeof raw.workspaceId === "string" && raw.workspaceId ? raw.workspaceId : undefined,
			});
			continue;
		}
		if (journal.state === "conflict") {
			result.conflicts.push({ txId, workspaceId: journal.workspaceId });
			continue;
		}

		try {
			const root = trustedRecoveryRoot(options.workspaceLookup(journal.workspaceId), journal.workingDir);
			const protectedPaths = getProtectedPaths(options);
			const entries = validateRecoveryPaths(journal, root, protectedPaths);
			const privDir = verifiedPrivateDirIfPresent(journal, root, protectedPaths, {
				allowEmptyUnidentified: true,
			});
			if (journal.state === "staging" && privDir && journal.privateDirIdentity) {
				cleanupProbeFilesInVerifiedPrivDir(privDir);
			}
			const entryErrors: string[] = [];
			for (let index = entries.length - 1; index >= 0; index--) {
				const { entry, original, targetPath, stagePath, ancestors } = entries[index];
				try {
					assertAncestorsUnchanged(ancestors, entry.relPath);
					if (journal.state === "staging") {
						if (entry.kind === "delete") {
							if (lstatBigIntIfPresent(stagePath)) {
								throw new Error("Unexpected delete stage file during staging recovery");
							}
							if (privDir && lstatBigIntIfPresent(join(privDir, privateCapturedFileName(entry.index)))) {
								throw new Error("Unexpected delete capture file during staging recovery");
							}
						} else {
							if (privDir && journal.privateDirIdentity) {
								const privStagePath = join(privDir, privateStageFileName(entry.index));
								if (lstatBigIntIfPresent(privStagePath)) {
									if (entry.stageIdentity) {
										const privPair: AllowedCleanStagePair | undefined = entry.postimageSha256
											? {
													targetPath: stagePath,
													expectedIdentity: entry.stageIdentity,
													expectedSha256: entry.postimageSha256,
												}
											: undefined;
										cleanStage(privStagePath, entry.stageIdentity, privPair);
									} else {
										abandonIncompletePrivateFile(privStagePath, privDir);
									}
								}
							}
							if (lstatBigIntIfPresent(stagePath)) {
								cleanStage(stagePath, entry.stageIdentity);
							}
						}
					} else if (journal.state === "committed") {
						if (privDir) {
							if ((entry.kind === "delete" || entry.kind === "replace") && entry.originalIdentity) {
								const privCaptured = join(privDir, privateCapturedFileName(entry.index));
								if (lstatBigIntIfPresent(privCaptured)) {
									cleanStage(privCaptured, entry.originalIdentity);
								}
							}
							if ((entry.kind === "create" || entry.kind === "replace") && entry.stageIdentity) {
								const privStage = join(privDir, privateStageFileName(entry.index));
								if (lstatBigIntIfPresent(privStage)) {
									cleanStage(privStage, entry.stageIdentity);
								}
							}
						}
						const expectedId = entry.kind === "delete" ? entry.originalIdentity : entry.stageIdentity;
						if (lstatBigIntIfPresent(stagePath)) {
							cleanStage(stagePath, expectedId);
						}
					} else {
						const allowedPair: AllowedCleanStagePair | undefined = entry.postimageSha256
							? {
									targetPath,
									expectedIdentity: entry.stageIdentity,
									expectedSha256: entry.postimageSha256,
								}
							: undefined;
						if (entry.kind !== "delete") {
							if (privDir && journal.privateDirIdentity) {
								const privStagePath = join(privDir, privateStageFileName(entry.index));
								if (lstatBigIntIfPresent(privStagePath)) {
									cleanStage(privStagePath, entry.stageIdentity, allowedPair);
								}
							}
							if (lstatBigIntIfPresent(stagePath)) {
								cleanStage(stagePath, entry.stageIdentity, allowedPair);
							}
						}
						restoreEntryToOriginal(
							journal,
							entry,
							targetPath,
							original,
							options.testHooks,
							journalPath,
							root,
							protectedPaths,
							ancestors,
						);
					}
				} catch (error) {
					entryErrors.push(`${entry.relPath}: ${errorMessage(error)}`);
				}
			}
			if (entryErrors.length > 0) {
				throw new Error(entryErrors.join("; "));
			}
			removePrivateDirIfVerified(journal, root, protectedPaths, { allowEmptyUnidentified: true });
		} catch (error) {
			persistConflict(journalPath, journal, [errorMessage(error)]);
			result.conflicts.push({ txId, workspaceId: journal.workspaceId });
			continue;
		}

		removeJournal(journalPath);
		result.recovered.push(txId);
	}
	return result;
}

function validateJournal(raw: unknown, txId: string): PatchJournalV1 {
	if (
		!isRecord(raw) ||
		raw.version !== 1 ||
		raw.txId !== txId ||
		typeof raw.workspaceId !== "string" ||
		raw.workspaceId.length === 0 ||
		typeof raw.workingDir !== "string" ||
		raw.workingDir.length === 0 ||
		(raw.state !== "staging" && raw.state !== "prepared" && raw.state !== "committed" && raw.state !== "conflict") ||
		typeof raw.createdAt !== "string" ||
		!Number.isFinite(Date.parse(raw.createdAt)) ||
		!Array.isArray(raw.entries) ||
		raw.entries.length < 1 ||
		raw.entries.length > MAX_PATCH_OPS ||
		(raw.conflictDetails !== undefined &&
			(!Array.isArray(raw.conflictDetails) ||
				raw.conflictDetails.some((detail: unknown) => typeof detail !== "string")))
	) {
		throw new PatchValidationError(`Invalid version 1 patch journal: ${txId}`);
	}
	const state = raw.state as PatchJournalV1["state"];
	let privateDirName: string | undefined;
	if (raw.privateDirName !== undefined) {
		if (raw.privateDirName !== privateDirNameFor(txId)) {
			throw new PatchValidationError(`Invalid privateDirName in patch journal: ${txId}`);
		}
		privateDirName = raw.privateDirName;
	}
	let privateDirIdentity: FileIdentity | undefined;
	if (raw.privateDirIdentity !== undefined) {
		if (!privateDirName) {
			throw new PatchValidationError(`Unexpected privateDirIdentity without privateDirName in journal: ${txId}`);
		}
		privateDirIdentity = validateJournalIdentityField(raw.privateDirIdentity, "privateDirIdentity", txId, 0);
	}
	const entries = (raw.entries as unknown[]).map((entry, index) => validateJournalEntry(entry, txId, index, state));
	return {
		version: 1,
		txId,
		workspaceId: raw.workspaceId,
		workingDir: raw.workingDir,
		state,
		createdAt: raw.createdAt,
		...(privateDirName ? { privateDirName } : {}),
		...(privateDirIdentity ? { privateDirIdentity } : {}),
		entries,
	};
}

function validateJournalIdentityField(raw: unknown, fieldName: string, txId: string, index: number): FileIdentity {
	if (
		!isRecord(raw) ||
		typeof raw.dev !== "string" ||
		!/^\d+$/.test(raw.dev) ||
		typeof raw.ino !== "string" ||
		!/^\d+$/.test(raw.ino)
	) {
		throw new PatchValidationError(`Invalid ${fieldName} in patch journal ${txId}, entry ${index}`);
	}
	return { dev: raw.dev, ino: raw.ino };
}

function validateJournalEntry(
	raw: unknown,
	txId: string,
	index: number,
	state: PatchJournalV1["state"],
): PatchJournalEntryV1 {
	if (
		!isRecord(raw) ||
		raw.index !== index ||
		(raw.kind !== "replace" && raw.kind !== "create" && raw.kind !== "delete") ||
		typeof raw.relPath !== "string" ||
		raw.relPath.length === 0 ||
		raw.stageName !== `.rts-stage-${txId}-${index}` ||
		raw.hadOriginal !== (raw.kind !== "create") ||
		raw.postimageMissing !== (raw.kind === "delete")
	) {
		throw new PatchValidationError(`Invalid entry ${index} in patch journal ${txId}`);
	}

	const {
		kind,
		relPath,
		stageName,
		originalIdentity,
		stageIdentity,
		restoreIdentity,
		ancestorIdentities,
		originalMode,
		originalBase64,
		originalSha256,
		postimageSha256,
	} = raw;
	const hadOriginal = kind !== "create";
	const postimageMissing = kind === "delete";
	const parentRel = posix.dirname(relPath);
	const expectedAncestorCount = parentRel === "." ? 1 : 1 + parentRel.split("/").length;
	let validatedAncestorIdentities: FileIdentity[] | undefined;
	if (ancestorIdentities !== undefined) {
		if (!Array.isArray(ancestorIdentities) || ancestorIdentities.length !== expectedAncestorCount) {
			throw new PatchValidationError(`Invalid ancestorIdentities in patch journal ${txId}, entry ${index}`);
		}
		validatedAncestorIdentities = ancestorIdentities.map((id) =>
			validateJournalIdentityField(id, "ancestorIdentities", txId, index),
		);
	}

	let validatedOriginalIdentity: FileIdentity | undefined;
	if (originalIdentity !== undefined) {
		if (!hadOriginal) {
			throw new PatchValidationError(`Unexpected originalIdentity in patch journal ${txId}, entry ${index}`);
		}
		validatedOriginalIdentity = validateJournalIdentityField(originalIdentity, "originalIdentity", txId, index);
	} else if (hadOriginal && state !== "conflict") {
		throw new PatchValidationError(`Missing originalIdentity in patch journal ${txId}, entry ${index}`);
	}

	let validatedStageIdentity: FileIdentity | undefined;
	if (stageIdentity !== undefined) {
		if (kind !== "create" && kind !== "replace") {
			throw new PatchValidationError(`Invalid stageIdentity kind in patch journal ${txId}, entry ${index}`);
		}
		validatedStageIdentity = validateJournalIdentityField(stageIdentity, "stageIdentity", txId, index);
	} else if ((kind === "create" || kind === "replace") && (state === "prepared" || state === "committed")) {
		throw new PatchValidationError(`Missing stageIdentity in patch journal ${txId}, entry ${index}`);
	}

	let validatedRestoreIdentity: FileIdentity | undefined;
	if (restoreIdentity !== undefined) {
		if (kind !== "replace") {
			throw new PatchValidationError(`Invalid restoreIdentity in patch journal ${txId}, entry ${index}`);
		}
		validatedRestoreIdentity = validateJournalIdentityField(restoreIdentity, "restoreIdentity", txId, index);
	}

	if (
		originalMode !== undefined &&
		(!hadOriginal ||
			typeof originalMode !== "number" ||
			!Number.isSafeInteger(originalMode) ||
			originalMode < 0 ||
			originalMode > 0o777)
	) {
		throw new PatchValidationError(`Invalid original mode in patch journal ${txId}, entry ${index}`);
	}
	if (
		(hadOriginal
			? typeof originalBase64 !== "string" ||
				typeof originalSha256 !== "string" ||
				!digestPattern.test(originalSha256)
			: originalBase64 !== undefined || originalSha256 !== undefined) ||
		(postimageMissing
			? postimageSha256 !== undefined
			: typeof postimageSha256 !== "string" || !digestPattern.test(postimageSha256))
	) {
		throw new PatchValidationError(`Invalid image metadata in patch journal ${txId}, entry ${index}`);
	}
	return {
		index,
		kind,
		relPath,
		stageName,
		...(validatedOriginalIdentity ? { originalIdentity: validatedOriginalIdentity } : {}),
		...(validatedStageIdentity ? { stageIdentity: validatedStageIdentity } : {}),
		...(validatedRestoreIdentity ? { restoreIdentity: validatedRestoreIdentity } : {}),
		...(validatedAncestorIdentities ? { ancestorIdentities: validatedAncestorIdentities } : {}),
		hadOriginal,
		postimageMissing,
		...(typeof originalMode === "number" ? { originalMode } : {}),
		originalBase64: typeof originalBase64 === "string" ? originalBase64 : undefined,
		originalSha256: typeof originalSha256 === "string" ? originalSha256 : undefined,
		postimageSha256: typeof postimageSha256 === "string" ? postimageSha256 : undefined,
	};
}

function trustedRecoveryRoot(candidate: string | readonly string[] | undefined, journalWorkingDir?: string): string {
	if (!journalWorkingDir) {
		throw new PatchValidationError("Patch journal is missing workingDir");
	}
	const candidates = typeof candidate === "string" ? [candidate] : Array.isArray(candidate) ? [...candidate] : [];
	const verified: string[] = [];
	for (const raw of candidates) {
		try {
			if (!raw) continue;
			const absolute = resolve(raw);
			const real = realpathSync.native(absolute);
			const file = lstatSync(absolute);
			if (file.isDirectory() && !file.isSymbolicLink() && statSync(real).isDirectory()) {
				verified.push(real);
			}
		} catch {
			// Skip invalid candidate roots.
		}
	}
	if (verified.length === 0) {
		throw new PatchValidationError("Untrusted or missing workspace root");
	}
	const targetKeys = new Set<string>([absoluteKey(resolve(journalWorkingDir))]);
	try {
		targetKeys.add(absoluteKey(realpathSync.native(resolve(journalWorkingDir))));
	} catch {
		// Compare against resolved lexical key if realpath fails.
	}
	const matched = verified.find((root) => targetKeys.has(absoluteKey(root)));
	if (matched) {
		return matched;
	}
	throw new PatchValidationError(`No trusted workspace root matches patch journal workingDir: ${journalWorkingDir}`);
}

function validateRecoveryPaths(
	journal: PatchJournalV1,
	root: string,
	protectedPaths: readonly string[],
): {
	entry: PatchJournalEntryV1;
	original?: Buffer;
	targetPath: string;
	stagePath: string;
	ancestors: AncestorIdentity[];
}[] {
	const targets = new Set<string>();
	const stages = new Set<string>();
	const rootStat = statSync(root, { bigint: true });
	if (journal.privateDirName) {
		const privDirPath = guardedTarget(root, journal.privateDirName, protectedPaths);
		stages.add(absoluteKey(physicalPath(privDirPath)));
	}
	let totalBytes = 0;
	const entries = journal.entries.map((entry) => {
		const relPath = validatedRelativePath(root, entry.relPath);
		if (relPath !== entry.relPath) {
			throw new PatchValidationError(`Journal path is not a normalized relative path: ${entry.relPath}`);
		}
		const stageRelPath = posix.join(posix.dirname(relPath), entry.stageName);
		const restoreRelPath = posix.join(posix.dirname(relPath), restoreStageName(journal.txId, entry.index));
		const { targetPairs, stagePairs, privStagePairs, privCapturedPairs, privRestorePairs } =
			buildRecoveryLinkedPairAllowances(journal, entry, relPath);
		const targetPath = guardedTarget(root, relPath, protectedPaths, { allowLinkedPairs: targetPairs });
		const stagePath = guardedTarget(root, stageRelPath, protectedPaths, { allowLinkedPairs: stagePairs });
		const restorePath = guardedTarget(root, restoreRelPath, protectedPaths);
		const parentRel = posix.dirname(relPath);
		const expectedDirs = [
			root,
			...(parentRel === "."
				? []
				: parentRel.split("/").map((_, idx, segs) => join(root, ...segs.slice(0, idx + 1)))),
		];
		const ancestors =
			entry.ancestorIdentities && entry.ancestorIdentities.length === expectedDirs.length
				? expectedDirs.map((dirPath, idx) => ({ dirPath, identity: entry.ancestorIdentities![idx] }))
				: captureAncestorIdentities(root, relPath, rootStat.dev);
		if (journal.privateDirName) {
			guardedTarget(root, posix.join(journal.privateDirName, privateStageFileName(entry.index)), protectedPaths, {
				allowLinkedPairs: privStagePairs,
			});
			guardedTarget(root, posix.join(journal.privateDirName, privateCapturedFileName(entry.index)), protectedPaths, {
				allowLinkedPairs: privCapturedPairs,
			});
			guardedTarget(root, posix.join(journal.privateDirName, privateEvictedFileName(entry.index)), protectedPaths);
			guardedTarget(root, posix.join(journal.privateDirName, privateRestoreFileName(entry.index)), protectedPaths, {
				allowLinkedPairs: privRestorePairs,
			});
		}
		const targetKey = absoluteKey(physicalPath(targetPath));
		const stageKey = absoluteKey(physicalPath(stagePath));
		const restoreKey = absoluteKey(physicalPath(restorePath));
		if (targets.has(targetKey) || stages.has(stageKey) || stages.has(restoreKey) || stageKey === restoreKey) {
			throw new PatchValidationError(`Duplicate physical target or staging path: ${relPath}`);
		}
		targets.add(targetKey);
		stages.add(stageKey);
		stages.add(restoreKey);

		let original: Buffer | undefined;
		if (entry.originalBase64 !== undefined) {
			const remaining = MAX_PATCH_TOTAL_BYTES - totalBytes;
			checkByteBudget(entry.originalBase64.length, Math.ceil(remaining / 3) * 4);
			original = Buffer.from(entry.originalBase64, "base64");
			checkByteBudget(original.length, remaining);
			if (original.toString("base64") !== entry.originalBase64 || sha256(original) !== entry.originalSha256) {
				throw new PatchValidationError(`Original bytes or digest are invalid: ${relPath}`);
			}
			totalBytes += original.length;
		}
		return { entry, original, targetPath, stagePath, ancestors };
	});
	for (const stage of stages) {
		if (targets.has(stage)) {
			throw new PatchValidationError(`Journal staging path aliases a patch target: ${stage}`);
		}
	}
	return entries;
}

interface AllowedCleanStagePair {
	targetPath: string;
	expectedIdentity?: FileIdentity;
	expectedSha256: string;
}

function cleanStage(stagePath: string, ownedIdentity?: FileIdentity, allowedPair?: AllowedCleanStagePair): void {
	const current = lstatBigIntIfPresent(stagePath);
	if (!current) {
		return;
	}
	if (!current.isFile() || current.isSymbolicLink()) {
		throw new PatchValidationError(`Expected a regular staging file: ${stagePath}`);
	}
	if (current.nlink === 2n && allowedPair) {
		const targetStat = lstatBigIntIfPresent(allowedPair.targetPath);
		if (
			!targetStat ||
			!targetStat.isFile() ||
			targetStat.isSymbolicLink() ||
			targetStat.nlink !== 2n ||
			targetStat.dev !== current.dev ||
			targetStat.ino !== current.ino
		) {
			throw new PatchValidationError(`Staging path hardlink mismatch: ${stagePath}`);
		}
		if (allowedPair.expectedIdentity && !sameFileIdentity(current, allowedPair.expectedIdentity)) {
			throw new PatchValidationError(`Staging path hardlink identity mismatch: ${stagePath}`);
		}
		const stagedBytes = readRegularFileWithMaxLinks(stagePath, MAX_PATCH_TOTAL_BYTES, 2n);
		if (sha256(stagedBytes.buf) !== allowedPair.expectedSha256) {
			throw new PatchValidationError(`Staging path hardlink digest mismatch: ${stagePath}`);
		}
	} else {
		if (current.nlink > 1n) {
			throw new PatchValidationError(`Expected a regular file with one link: ${stagePath}`);
		}
		if (!ownedIdentity) {
			throw new PatchValidationError(`Cannot remove staging file without verified provenance: ${stagePath}`);
		}
		if (!sameFileIdentity(current, ownedIdentity)) {
			throw new Error(`Staging path identity does not match transaction provenance: ${stagePath}`);
		}
	}
	unlinkSync(stagePath);
	fsyncDirectory(dirname(stagePath));
}

function persistConflict(journalPath: string, journal: object, details: string[]): void {
	writeJsonFileAtomic(journalPath, { ...journal, state: "conflict", conflictDetails: details });
}

const WIN32_TRANSIENT_JOURNAL_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function runWithWin32JournalRetry<T>(fn: () => T): T {
	if (process.platform !== "win32") {
		return fn();
	}
	const waitBuf = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			return fn();
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (!code || !WIN32_TRANSIENT_JOURNAL_CODES.has(code) || attempt === 4) {
				throw error;
			}
			Atomics.wait(waitBuf, 0, 0, 15 * (attempt + 1));
		}
	}
	return fn();
}

function writeJsonFileAtomic(filePath: string, data: object, onAfterRenameBeforeDirSync?: () => void): void {
	const tempPath = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
	const write: ExclusiveWrite = { bytesWritten: 0 };
	try {
		writeExclusive(tempPath, Buffer.from(JSON.stringify(data), "utf8"), 0o600, write);
		runWithWin32JournalRetry(() => renameSync(tempPath, filePath));
	} catch (error) {
		if (write.identity) {
			try {
				cleanStage(tempPath, write.identity);
			} catch {
				// Unpublished draft can be cleaned on next recovery pass.
			}
		}
		throw error;
	}
	onAfterRenameBeforeDirSync?.();
	fsyncDirectory(dirname(filePath));
}

function writeExclusive(
	filePath: string,
	bytes: Buffer,
	mode: number,
	write: ExclusiveWrite = { bytesWritten: 0 },
): void {
	const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
	try {
		write.identity = statIdentity(fstatSync(fd, { bigint: true }));
		while (write.bytesWritten < bytes.length) {
			const size = writeSync(fd, bytes, write.bytesWritten, bytes.length - write.bytesWritten, null);
			if (size === 0) {
				throw new Error(`Write made no progress: ${filePath}`);
			}
			write.bytesWritten += size;
		}
		if (process.platform !== "win32") {
			fchmodSync(fd, mode);
		}
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function removeJournal(filePath: string): void {
	runWithWin32JournalRetry(() => unlinkSync(filePath));
	fsyncDirectory(dirname(filePath));
}

const WIN32_UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EBADF", "EISDIR", "EPERM"]);
const POSIX_UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

function fsyncDirectory(dirPath: string): void {
	const fd =
		process.platform === "win32"
			? (() => {
					try {
						return openSync(dirPath, "r");
					} catch (error) {
						const code = (error as NodeJS.ErrnoException | undefined)?.code;
						if (code && WIN32_UNSUPPORTED_DIR_FSYNC_CODES.has(code)) {
							return undefined;
						}
						throw error;
					}
				})()
			: openSync(dirPath, "r");
	if (fd === undefined) {
		return;
	}
	let syncError: unknown;
	try {
		try {
			fsyncSync(fd);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			const ignored =
				process.platform === "win32" ? WIN32_UNSUPPORTED_DIR_FSYNC_CODES : POSIX_UNSUPPORTED_DIR_FSYNC_CODES;
			if (!code || !ignored.has(code)) {
				syncError = error;
			}
		}
	} finally {
		closeSync(fd);
	}
	if (syncError !== undefined) {
		throw syncError;
	}
}

function lstatIfPresent(filePath: string): Stats | undefined {
	try {
		return lstatSync(filePath);
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return undefined;
		}
		throw error;
	}
}

function lstatBigIntIfPresent(filePath: string): BigIntStats | undefined {
	try {
		return lstatSync(filePath, { bigint: true });
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return undefined;
		}
		throw error;
	}
}

function statIdentity(stat: BigIntStats): FileIdentity {
	return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function sameFileIdentity(stat: BigIntStats, identity: FileIdentity): boolean {
	return stat.dev.toString() === identity.dev && stat.ino.toString() === identity.ino;
}

function sha256(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
	return isRecord(error) && error.code === code;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
