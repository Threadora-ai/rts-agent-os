import { randomUUID } from "node:crypto";
import type { BattlefieldEventEnvelope, MineLease } from "../contracts/types.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import { normalizeRelativeScope, pathsOverlap } from "./path-guard.ts";

export class LeaseConflictError extends Error {
	readonly conflictingLease: MineLease;

	constructor(message: string, conflictingLease: MineLease) {
		super(message);
		this.name = "LeaseConflictError";
		this.conflictingLease = conflictingLease;
	}
}

export class FenceInvalidError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FenceInvalidError";
	}
}

export type EventEmitterFn = (event: BattlefieldEventEnvelope) => void;

export class MineLeaseStore {
	private readonly store: SqliteStore;
	private readonly onEvent?: EventEmitterFn;

	constructor(store: SqliteStore, onEvent?: EventEmitterFn) {
		this.store = store;
		this.onEvent = onEvent;
	}

	private emitLeaseEvent(
		campaignId: string,
		action: "claimed" | "renewed" | "revoked" | "expired",
		lease: MineLease,
	): void {
		const env = this.store.appendEvent(campaignId, "lease.changed", { action, lease });
		this.onEvent?.(env);
	}

	claim(
		campaignId: string,
		runId: string,
		sectorId: string,
		writeRoots: readonly string[],
		ttlMs = 120_000,
		nowMs = Date.now(),
	): MineLease {
		if (!writeRoots || writeRoots.length === 0) {
			throw new Error("MineLeaseStore.claim requires at least one write root");
		}
		if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
			throw new Error("MineLeaseStore.claim requires positive ttlMs");
		}

		const canonicalRoots = [...new Set(writeRoots.map((root) => normalizeRelativeScope(root)))];

		const result = this.store.runInTransaction(() => {
			const expired = this.store.revokeExpiredLeases(campaignId, nowMs);
			const activeLeases = this.store.listLeases(campaignId, true);

			for (const active of activeLeases) {
				for (const requestedRoot of canonicalRoots) {
					for (const activeRoot of active.canonicalRoots) {
						if (pathsOverlap(requestedRoot, activeRoot)) {
							throw new LeaseConflictError(
								`Write root "${requestedRoot}" overlaps active lease ${active.leaseId} (sector "${active.sectorId}", root "${activeRoot}")`,
								active,
							);
						}
					}
				}
			}

			const fenceToken = this.store.nextFenceToken();
			const lease: MineLease = {
				leaseId: randomUUID(),
				campaignId,
				runId,
				sectorId,
				canonicalRoots,
				fenceToken,
				issuedAtMs: nowMs,
				expiresAtMs: nowMs + ttlMs,
				revoked: false,
			};
			this.store.insertLease(lease);
			return { expired, lease };
		});

		for (const exp of result.expired) {
			this.emitLeaseEvent(campaignId, "expired", exp);
		}
		this.emitLeaseEvent(campaignId, "claimed", result.lease);
		return result.lease;
	}

	renew(leaseId: string, fenceToken: number, ttlMs = 120_000, nowMs = Date.now()): MineLease {
		if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
			throw new Error("MineLeaseStore.renew requires positive ttlMs");
		}
		const updated = this.store.runInTransaction(() => {
			const existing = this.store.getLease(leaseId);
			if (!existing) {
				throw new FenceInvalidError(`Lease ${leaseId} does not exist`);
			}
			if (existing.revoked) {
				throw new FenceInvalidError(`Lease ${leaseId} has been revoked`);
			}
			if (existing.fenceToken !== fenceToken) {
				throw new FenceInvalidError(`Stale fence token ${fenceToken} for lease ${leaseId}`);
			}
			if (existing.expiresAtMs <= nowMs) {
				this.store.revokeLease(leaseId);
				throw new FenceInvalidError(`Lease ${leaseId} expired before renewal`);
			}
			const nextExpiry = nowMs + ttlMs;
			this.store.updateLeaseExpiry(leaseId, nextExpiry);
			return { ...existing, expiresAtMs: nextExpiry };
		});

		this.emitLeaseEvent(updated.campaignId, "renewed", updated);
		return updated;
	}

	verifyFence(leaseId: string, fenceToken: number, nowMs = Date.now()): MineLease {
		const existing = this.store.getLease(leaseId);
		if (!existing) {
			throw new FenceInvalidError(`Lease ${leaseId} not found`);
		}
		if (existing.revoked) {
			throw new FenceInvalidError(`Lease ${leaseId} is revoked`);
		}
		if (existing.fenceToken !== fenceToken) {
			throw new FenceInvalidError(
				`Fence token mismatch for lease ${leaseId}: expected ${existing.fenceToken}, got ${fenceToken}`,
			);
		}
		if (existing.expiresAtMs <= nowMs) {
			this.store.revokeLease(leaseId);
			this.emitLeaseEvent(existing.campaignId, "expired", { ...existing, revoked: true });
			throw new FenceInvalidError(`Lease ${leaseId} expired at ${existing.expiresAtMs}`);
		}
		return existing;
	}

	revoke(leaseId: string): MineLease | undefined {
		const existing = this.store.getLease(leaseId);
		if (!existing) return undefined;
		if (!existing.revoked) {
			this.store.revokeLease(leaseId);
			const revoked = { ...existing, revoked: true };
			this.emitLeaseEvent(existing.campaignId, "revoked", revoked);
			return revoked;
		}
		return existing;
	}

	listActiveLeases(campaignId: string, nowMs = Date.now()): MineLease[] {
		const expired = this.store.revokeExpiredLeases(campaignId, nowMs);
		for (const exp of expired) {
			this.emitLeaseEvent(campaignId, "expired", exp);
		}
		return this.store.listLeases(campaignId, true);
	}
}
