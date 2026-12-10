import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const VALID_OWNER_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export class StaleOwnerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StaleOwnerError";
	}
}

export type OwnerLockProbeResult =
	| { status: "busy" }
	| { status: "acquired"; release: () => void }
	| { status: "missing" }
	| { status: "indeterminate"; reason: string };

export interface LockHandle {
	release: () => void;
}

function getSqliteErrorCode(error: unknown): number | undefined {
	if (!error || typeof error !== "object") return undefined;
	const errcode = (error as { errcode?: unknown }).errcode;
	return typeof errcode === "number" ? errcode : undefined;
}

function isBusySqliteError(error: unknown): boolean {
	const errcode = getSqliteErrorCode(error);
	if (errcode === 5 || errcode === 6) return true;
	const msg = error instanceof Error ? error.message : String(error);
	return /database is locked|sqlite_busy|sqlite_locked/i.test(msg);
}

function sanitizeOwnerId(ownerId: string): string {
	if (!VALID_OWNER_ID_PATTERN.test(ownerId)) {
		throw new Error(`Invalid runtime ownerId: ${ownerId}`);
	}
	return ownerId;
}

function safeCloseDb(db: DatabaseSync | undefined, rollbackFirst = false): void {
	if (!db) return;
	if (rollbackFirst) {
		try {
			db.exec("ROLLBACK;");
		} catch {
			// Ignore if transaction is already closed.
		}
	}
	try {
		db.close();
	} catch {
		// Ignore close cleanup errors.
	}
}

/**
 * Per-instance SQLite writer lease that stays open across process lifetime.
 * Eliminates raw PID reuse bugs and supports multiple runtimes in one OS process.
 */
export class RuntimeOwnerLock {
	readonly ownerId: string;
	readonly lockPath: string;
	private readonly db: DatabaseSync;
	private released = false;

	private constructor(ownerId: string, lockPath: string, db: DatabaseSync) {
		this.ownerId = ownerId;
		this.lockPath = lockPath;
		this.db = db;
	}

	static acquire(locksDir: string, explicitOwnerId?: string): RuntimeOwnerLock {
		const resolvedDir = resolve(locksDir);
		mkdirSync(resolvedDir, { recursive: true });
		const ownerId = sanitizeOwnerId(explicitOwnerId ?? `rts_${process.pid}_${randomUUID()}`);
		const lockPath = join(resolvedDir, `${ownerId}.sqlite`);
		const db = new DatabaseSync(lockPath);
		try {
			db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0;");
			db.exec(
				`CREATE TABLE IF NOT EXISTS owner_lease (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					owner_id TEXT NOT NULL,
					pid INTEGER NOT NULL,
					acquired_at TEXT NOT NULL
				);`,
			);
			db.prepare("INSERT OR REPLACE INTO owner_lease (id, owner_id, pid, acquired_at) VALUES (1, ?, ?, ?)").run(
				ownerId,
				process.pid,
				new Date().toISOString(),
			);
			db.exec("BEGIN IMMEDIATE;");
			return new RuntimeOwnerLock(ownerId, lockPath, db);
		} catch (error) {
			safeCloseDb(db, true);
			throw error;
		}
	}

	isReleased(): boolean {
		return this.released;
	}

	release(): void {
		if (this.released) return;
		this.released = true;
		safeCloseDb(this.db, true);
	}
}

/**
 * Probes an existing owner lock database without creating or unlinking it.
 * If acquired, caller holds the SQLite write lock until `release()` is invoked.
 */
export function probeOwnerLockForTakeover(locksDir: string, ownerId: string): OwnerLockProbeResult {
	if (!VALID_OWNER_ID_PATTERN.test(ownerId)) {
		return { status: "indeterminate", reason: `Invalid ownerId "${ownerId}"` };
	}
	const lockPath = join(resolve(locksDir), `${ownerId}.sqlite`);
	if (!existsSync(lockPath)) {
		return { status: "missing" };
	}

	const uri = `${pathToFileURL(lockPath).href}?mode=rw`;
	let db: DatabaseSync | undefined;
	let inTx = false;
	try {
		db = new DatabaseSync(uri);
		db.exec("PRAGMA busy_timeout = 0;");
		db.exec("BEGIN IMMEDIATE;");
		inTx = true;
		const row = db.prepare("SELECT owner_id FROM owner_lease WHERE id = 1").get() as
			| { owner_id?: unknown }
			| undefined;
		if (!row || typeof row.owner_id !== "string" || row.owner_id !== ownerId) {
			safeCloseDb(db, true);
			return { status: "indeterminate", reason: `Lock database ${ownerId}.sqlite failed lease verification` };
		}
		const heldDb = db;
		let released = false;
		return {
			status: "acquired",
			release() {
				if (released) return;
				released = true;
				safeCloseDb(heldDb, true);
			},
		};
	} catch (error) {
		safeCloseDb(db, inTx);
		if (isBusySqliteError(error)) {
			return { status: "busy" };
		}
		if (getSqliteErrorCode(error) === 14 && !existsSync(lockPath)) {
			return { status: "missing" };
		}
		const reason = error instanceof Error ? error.message : String(error);
		return { status: "indeterminate", reason };
	}
}

/**
 * Cross-process SQLite writer mutex protecting multi-file patch application and boot recovery.
 */
export function acquirePatchWriterLock(locksDir: string, timeoutMs = 15_000): LockHandle {
	const resolvedDir = resolve(locksDir);
	mkdirSync(resolvedDir, { recursive: true });
	const lockPath = join(resolvedDir, "patch-writer.sqlite");
	const db = new DatabaseSync(lockPath);
	const clampedTimeout = Math.max(0, Math.min(60_000, Math.round(timeoutMs)));
	let inTx = false;
	try {
		db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${clampedTimeout};`);
		db.exec(
			`CREATE TABLE IF NOT EXISTS patch_writer_lock (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				updated_at TEXT NOT NULL
			);`,
		);
		db.prepare("INSERT OR REPLACE INTO patch_writer_lock (id, updated_at) VALUES (1, ?)").run(
			new Date().toISOString(),
		);
		db.exec("BEGIN IMMEDIATE;");
		inTx = true;
		let released = false;
		return {
			release() {
				if (released) return;
				released = true;
				safeCloseDb(db, true);
			},
		};
	} catch (error) {
		safeCloseDb(db, inTx);
		throw error;
	}
}
