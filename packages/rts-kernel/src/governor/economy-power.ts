import { randomUUID } from "node:crypto";
import type { BudgetReservation, BudgetState } from "../contracts/types.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { EventEmitterFn } from "../workspace/mine-leases.ts";

export class BudgetExhaustedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BudgetExhaustedError";
	}
}

export class PowerOverloadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PowerOverloadError";
	}
}

export interface ReserveBudgetInput {
	campaignId: string;
	workerId: string;
	sectorId: string;
	estimatedTokens: number;
	estimatedCostUsd: number;
	workerSharePct?: number;
}

export class EconomyPowerGovernor {
	private readonly store: SqliteStore;
	private readonly onEvent?: EventEmitterFn;
	private readonly activeSlots = new Map<string, number>();
	private readonly slotWaiters = new Map<string, Array<() => void>>();
	private readonly rpmWindows = new Map<string, number[]>();
	private readonly maxRpmPerCampaign: number;

	constructor(store: SqliteStore, onEvent?: EventEmitterFn, options?: { maxRpmPerCampaign?: number }) {
		this.store = store;
		this.onEvent = onEvent;
		this.maxRpmPerCampaign = options?.maxRpmPerCampaign ?? 120;
	}

	private emitBudget(campaignId: string): BudgetState {
		const state = this.getBudgetState(campaignId);
		const env = this.store.appendEvent(campaignId, "budget.changed", state);
		this.onEvent?.(env);
		return state;
	}

	getActiveSlots(campaignId: string): number {
		return this.activeSlots.get(campaignId) ?? 0;
	}

	getBudgetState(campaignId: string): BudgetState {
		const snap = this.store.getSnapshot(campaignId, this.getActiveSlots(campaignId));
		if (!snap) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		return snap.budget;
	}

	reserve(input: ReserveBudgetInput): BudgetReservation {
		if (!Number.isFinite(input.estimatedTokens) || input.estimatedTokens < 0) {
			throw new Error("estimatedTokens must be a finite non-negative number");
		}
		if (!Number.isFinite(input.estimatedCostUsd) || input.estimatedCostUsd < 0) {
			throw new Error("estimatedCostUsd must be a finite non-negative number");
		}

		const reservation = this.store.runInTransaction(() => {
			const campaign = this.store.getCampaign(input.campaignId);
			if (!campaign) {
				throw new Error(`Campaign not found: ${input.campaignId}`);
			}
			const totals = this.store.getBudgetTotals(input.campaignId);
			const totalUsedTokens = totals.committedTokens + totals.reservedTokens;
			const totalUsedCostUsd = totals.committedCostUsd + totals.reservedCostUsd;

			if (totalUsedTokens + input.estimatedTokens > campaign.maxTokens) {
				throw new BudgetExhaustedError(
					`Token budget exceeded: used+reserved=${totalUsedTokens}, requested=${input.estimatedTokens}, max=${campaign.maxTokens}`,
				);
			}
			if (totalUsedCostUsd + input.estimatedCostUsd > campaign.maxCostUsd + 1e-9) {
				throw new BudgetExhaustedError(
					`Cost budget exceeded: used+reserved=$${totalUsedCostUsd.toFixed(4)}, requested=$${input.estimatedCostUsd.toFixed(4)}, max=$${campaign.maxCostUsd.toFixed(4)}`,
				);
			}

			if (input.workerSharePct !== undefined && input.workerSharePct > 0 && input.workerSharePct <= 100) {
				const workerCapTokens = Math.ceil((campaign.maxTokens * input.workerSharePct) / 100);
				const workerReservedTokens = this.store
					.listReservations(input.campaignId)
					.filter((r) => r.workerId === input.workerId && r.status === "reserved")
					.reduce((acc, r) => acc + r.estimatedTokens, 0);
				const workerCommittedTokens = totals.workerSpentTokens[input.workerId] ?? 0;
				if (workerCommittedTokens + workerReservedTokens + input.estimatedTokens > workerCapTokens) {
					throw new BudgetExhaustedError(
						`Worker "${input.workerId}" share cap exceeded (${input.workerSharePct}% = ${workerCapTokens} tokens)`,
					);
				}
			}

			const created: BudgetReservation = {
				reservationId: randomUUID(),
				campaignId: input.campaignId,
				workerId: input.workerId,
				sectorId: input.sectorId,
				estimatedTokens: input.estimatedTokens,
				estimatedCostUsd: input.estimatedCostUsd,
				actualTokens: null,
				actualCostUsd: null,
				status: "reserved",
				createdAt: new Date().toISOString(),
			};
			this.store.insertReservation(created);
			return created;
		});

		this.emitBudget(input.campaignId);
		return reservation;
	}

	settle(reservationId: string, actualTokens: number, actualCostUsd: number): BudgetReservation {
		const res = this.store.runInTransaction(() => {
			const existing = this.store.getReservation(reservationId);
			if (!existing) {
				throw new Error(`Budget reservation not found: ${reservationId}`);
			}
			if (existing.status !== "reserved") {
				return existing;
			}
			const safeTokens = Math.max(0, Math.round(actualTokens));
			const safeCost = Math.max(0, Number(actualCostUsd.toFixed(6)));
			const settledAt = new Date().toISOString();
			this.store.settleReservationRow(reservationId, "settled", safeTokens, safeCost, settledAt);
			return {
				...existing,
				status: "settled" as const,
				actualTokens: safeTokens,
				actualCostUsd: safeCost,
				settledAt,
			};
		});

		this.emitBudget(res.campaignId);
		return res;
	}

	release(reservationId: string): BudgetReservation {
		const res = this.store.runInTransaction(() => {
			const existing = this.store.getReservation(reservationId);
			if (!existing) {
				throw new Error(`Budget reservation not found: ${reservationId}`);
			}
			if (existing.status !== "reserved") {
				return existing;
			}
			const settledAt = new Date().toISOString();
			this.store.settleReservationRow(reservationId, "released", 0, 0, settledAt);
			return {
				...existing,
				status: "released" as const,
				actualTokens: 0,
				actualCostUsd: 0,
				settledAt,
			};
		});

		this.emitBudget(res.campaignId);
		return res;
	}

	extendBudget(campaignId: string, addTokens: number, addCostUsd: number): BudgetState {
		if (!Number.isFinite(addTokens) || addTokens < 0) {
			throw new Error("addTokens must be a finite non-negative number");
		}
		if (!Number.isFinite(addCostUsd) || addCostUsd < 0) {
			throw new Error("addCostUsd must be a finite non-negative number");
		}
		this.store.runInTransaction(() => {
			const campaign = this.store.getCampaign(campaignId);
			if (!campaign) {
				throw new Error(`Campaign not found: ${campaignId}`);
			}
			const newMaxTokens = campaign.maxTokens + Math.max(0, Math.round(addTokens));
			const newMaxCostUsd = Number((campaign.maxCostUsd + Math.max(0, addCostUsd)).toFixed(6));
			this.store.updateCampaignBudgetLimits(campaignId, newMaxTokens, newMaxCostUsd);
		});
		return this.emitBudget(campaignId);
	}

	async acquirePowerSlot(campaignId: string, signal?: AbortSignal): Promise<() => void> {
		const campaign = this.store.getCampaign(campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		const maxSlots = Math.max(1, campaign.maxConcurrency);

		const waitForSlot = async (): Promise<void> => {
			while ((this.activeSlots.get(campaignId) ?? 0) >= maxSlots) {
				if (signal?.aborted) {
					throw new PowerOverloadError("Aborted while waiting for power slot");
				}
				await new Promise<void>((resolve, reject) => {
					const queue = this.slotWaiters.get(campaignId) ?? [];
					const onWake = (): void => {
						signal?.removeEventListener("abort", onAbort);
						resolve();
					};
					const onAbort = (): void => {
						const idx = queue.indexOf(onWake);
						if (idx >= 0) queue.splice(idx, 1);
						reject(new PowerOverloadError("Aborted while waiting for power slot"));
					};
					queue.push(onWake);
					this.slotWaiters.set(campaignId, queue);
					signal?.addEventListener("abort", onAbort, { once: true });
				});
			}
		};

		await waitForSlot();
		this.activeSlots.set(campaignId, (this.activeSlots.get(campaignId) ?? 0) + 1);
		this.emitBudget(campaignId);

		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = Math.max(0, (this.activeSlots.get(campaignId) ?? 1) - 1);
			this.activeSlots.set(campaignId, next);
			const waiters = this.slotWaiters.get(campaignId);
			const wake = waiters?.shift();
			if (wake) wake();
			if (this.store.getCampaign(campaignId)) {
				this.emitBudget(campaignId);
			}
		};
	}

	checkRateLimit(campaignId: string, nowMs = Date.now()): void {
		const cutoff = nowMs - 60_000;
		const stamps = (this.rpmWindows.get(campaignId) ?? []).filter((t) => t > cutoff);
		if (stamps.length >= this.maxRpmPerCampaign) {
			throw new PowerOverloadError(
				`Campaign RPM throttle exceeded (${stamps.length}/${this.maxRpmPerCampaign} requests in last 60s)`,
			);
		}
		stamps.push(nowMs);
		this.rpmWindows.set(campaignId, stamps);
	}
}

export class WorkerWatchdog {
	private readonly idleTimeoutMs: number;
	private readonly maxRuntimeMs: number;
	private readonly onTrigger: (reason: string) => void;
	private startedAt: number;
	private lastActivityAt: number;
	private pausedAt: number | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private triggered = false;

	constructor(options: {
		idleTimeoutMs: number;
		maxRuntimeMs: number;
		onTrigger: (reason: string) => void;
		checkIntervalMs?: number;
	}) {
		this.idleTimeoutMs = options.idleTimeoutMs;
		this.maxRuntimeMs = options.maxRuntimeMs;
		this.onTrigger = options.onTrigger;
		this.startedAt = Date.now();
		this.lastActivityAt = this.startedAt;

		const interval = Math.max(25, options.checkIntervalMs ?? 250);
		this.timer = setInterval(() => this.evaluate(Date.now()), interval);
		this.timer.unref?.();
	}

	touch(nowMs = Date.now()): void {
		this.lastActivityAt = nowMs;
	}

	pause(nowMs = Date.now()): void {
		if (this.pausedAt === undefined) {
			this.pausedAt = nowMs;
		}
	}

	resume(nowMs = Date.now()): void {
		if (this.pausedAt !== undefined) {
			const delta = Math.max(0, nowMs - this.pausedAt);
			this.startedAt += delta;
			this.lastActivityAt += delta;
			this.pausedAt = undefined;
		}
	}

	evaluate(nowMs = Date.now()): void {
		if (this.triggered || this.pausedAt !== undefined) return;
		if (nowMs - this.lastActivityAt >= this.idleTimeoutMs) {
			this.triggered = true;
			this.stop();
			this.onTrigger(`Watchdog idle timeout (${this.idleTimeoutMs}ms without worker progress)`);
			return;
		}
		if (nowMs - this.startedAt >= this.maxRuntimeMs) {
			this.triggered = true;
			this.stop();
			this.onTrigger(`Watchdog wall-clock limit (${this.maxRuntimeMs}ms) reached`);
		}
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}
}
