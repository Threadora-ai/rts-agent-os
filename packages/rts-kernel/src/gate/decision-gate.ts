import { createHash, randomUUID } from "node:crypto";
import type { DecisionCard } from "../contracts/types.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { EventEmitterFn } from "../workspace/mine-leases.ts";

export class DecisionNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DecisionNotFoundError";
	}
}

export class DecisionConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DecisionConflictError";
	}
}

export class DecisionCancelledError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DecisionCancelledError";
	}
}

export interface RequestDecisionInput {
	campaignId: string;
	kind: DecisionCard["kind"];
	title: string;
	summary: string;
	sectorId?: string;
	expectedRevision?: number;
	actionPayload: unknown;
	options: DecisionCard["options"];
	signal?: AbortSignal;
}

export interface SubmitDecisionInput {
	campaignId: string;
	decisionId: string;
	expectedRevision: number;
	chosenOptionId: string;
	idempotencyKey?: string;
}

interface PendingWaiter {
	campaignId: string;
	resolve: (card: DecisionCard) => void;
	reject: (error: Error) => void;
}

export class CommanderDecisionGate {
	private readonly store: SqliteStore;
	private readonly onEvent?: EventEmitterFn;
	private readonly waiters = new Map<string, PendingWaiter>();

	constructor(store: SqliteStore, onEvent?: EventEmitterFn) {
		this.store = store;
		this.onEvent = onEvent;
	}

	private emitDecision(card: DecisionCard): void {
		const env = this.store.appendEvent(card.campaignId, "decision.changed", { decision: card });
		this.onEvent?.(env);
	}

	async requestDecision(params: RequestDecisionInput): Promise<DecisionCard> {
		if (params.signal?.aborted) {
			throw new DecisionCancelledError("Aborted before requesting decision");
		}
		if (!params.options || params.options.length === 0) {
			throw new Error("Decision card requires at least one option");
		}

		const liveCampaign = this.store.getCampaign(params.campaignId);
		if (!liveCampaign) {
			throw new Error(`Campaign not found: ${params.campaignId}`);
		}

		const expectedRevision = params.expectedRevision ?? liveCampaign.revision;
		const actionDigest = createHash("sha256").update(JSON.stringify(params.actionPayload)).digest("hex").slice(0, 16);
		const card: DecisionCard = {
			decisionId: `dec_${randomUUID().slice(0, 8)}`,
			campaignId: params.campaignId,
			kind: params.kind,
			title: params.title,
			summary: params.summary,
			...(params.sectorId ? { sectorId: params.sectorId } : {}),
			expectedRevision,
			actionDigest,
			options: params.options.map((o) => ({ ...o })),
			status: "pending",
			createdAt: new Date().toISOString(),
		};

		this.store.insertDecision(card);
		this.emitDecision(card);

		return await new Promise<DecisionCard>((resolvePromise, rejectPromise) => {
			const cleanup = (): void => {
				this.waiters.delete(card.decisionId);
				params.signal?.removeEventListener("abort", onAbort);
			};

			const onAbort = (): void => {
				cleanup();
				const updated = this.store.expireDecisionById(card.decisionId, "cancelled");
				if (updated) {
					this.emitDecision(updated);
				}
				rejectPromise(new DecisionCancelledError(`Decision "${card.decisionId}" cancelled`));
			};

			this.waiters.set(card.decisionId, {
				campaignId: params.campaignId,
				resolve: (resolvedCard) => {
					cleanup();
					resolvePromise(resolvedCard);
				},
				reject: (err) => {
					cleanup();
					rejectPromise(err);
				},
			});

			params.signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	submitDecision(params: SubmitDecisionInput): { status: "resolved" | "idempotent_replay"; decision: DecisionCard } {
		try {
			const result = this.store.resolveDecisionAtomic(params);
			if (result.status === "resolved") {
				this.emitDecision(result.decision);
				const waiter = this.waiters.get(params.decisionId);
				if (waiter) {
					waiter.resolve(result.decision);
				}
			}
			return result;
		} catch (error) {
			const errObj = error as Error & { expiredDecision?: DecisionCard };
			if (errObj.expiredDecision) {
				this.emitDecision(errObj.expiredDecision);
				const waiter = this.waiters.get(params.decisionId);
				if (waiter) {
					waiter.reject(new DecisionConflictError(errObj.message));
				}
			}
			const msg = errObj.message ?? String(error);
			if (msg === "DECISION_NOT_FOUND") {
				throw new DecisionNotFoundError(`Decision not found: ${params.decisionId}`);
			}
			if (msg.startsWith("DECISION_CONFLICT:")) {
				throw new DecisionConflictError(msg.slice("DECISION_CONFLICT:".length));
			}
			if (msg.startsWith("DECISION_INVALID:")) {
				throw new Error(msg.slice("DECISION_INVALID:".length));
			}
			throw error;
		}
	}

	cancelCampaignDecisions(campaignId: string, terminalStatus: "cancelled" | "expired" = "cancelled"): DecisionCard[] {
		const updated = this.store.expirePendingDecisions(campaignId, terminalStatus);
		for (const card of updated) {
			this.emitDecision(card);
		}
		for (const [decisionId, waiter] of this.waiters.entries()) {
			if (waiter.campaignId === campaignId) {
				waiter.reject(new DecisionCancelledError(`Decision "${decisionId}" ${terminalStatus}`));
			}
		}
		return updated;
	}
}
