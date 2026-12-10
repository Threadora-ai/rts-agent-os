import type {
	BattlefieldEventEnvelope,
	BattlefieldEventKind,
	BattlefieldUnitState,
	BudgetState,
	CampaignEventBatch,
	CampaignPhaseName,
	CampaignRecord,
	CampaignSnapshot,
	CampaignSnapshotRequiredFrame,
	CampaignSnapshotRequiredReason,
	CampaignStatus,
	CampaignTurnRecord,
	CampaignTurnStatus,
	CampaignUsageSummary,
	DecisionCard,
	FogTotals,
	MineLease,
	ModuleTelemetry,
	PreviewState,
	SectorBlueprint,
	SectorVisibility,
	VerificationFinding,
} from "./contracts/types.ts";
import type { ConversationEventLog } from "./conversation-event-log.ts";
import type { SqliteStore } from "./state/sqlite-store.ts";

export type CampaignLiveEventListener = (event: BattlefieldEventEnvelope) => void;

export interface CampaignSubscriptionSink {
	onBatch: (batch: CampaignEventBatch) => void;
	onSnapshotRequired: (frame: CampaignSnapshotRequiredFrame) => void;
	isClosed?: () => boolean;
	isBackpressured?: () => boolean;
}

export interface CampaignSubscriptionHandle {
	unsubscribe: () => void;
	replayDone: Promise<void>;
}

export interface CampaignEventLogTestHooks {
	onReplayPageYield?: (campaignId: string, pageLastSeq: number) => Promise<void> | void;
}

export interface CampaignEventLogOptions {
	store: SqliteStore;
	conversationEventLog?: ConversationEventLog;
	retentionCap?: number;
	replayPageSize?: number;
	maxSubscriberBuffer?: number;
	onListenerError?: (error: unknown) => void;
	testHooks?: CampaignEventLogTestHooks;
}

interface ActiveCampaignSubscription {
	campaignId: string;
	state: "replaying" | "live";
	highWaterSeq: number;
	lastDeliveredSeq: number;
	liveBuffer: BattlefieldEventEnvelope[];
	active: boolean;
	sink: CampaignSubscriptionSink;
}

export class CampaignEventLog {
	private readonly store: SqliteStore;
	private readonly conversationEventLog?: ConversationEventLog;
	private readonly retentionCap: number;
	private readonly replayPageSize: number;
	private readonly maxSubscriberBuffer: number;
	private readonly onListenerError?: (error: unknown) => void;
	private readonly testHooks?: CampaignEventLogTestHooks;
	private readonly liveListeners = new Set<CampaignLiveEventListener>();
	private readonly campaignSubscribers = new Map<string, Set<ActiveCampaignSubscription>>();
	private commitDepth = 0;
	private stagedCommittedEvents: BattlefieldEventEnvelope[] = [];

	constructor(options: CampaignEventLogOptions) {
		this.store = options.store;
		this.conversationEventLog = options.conversationEventLog;
		this.retentionCap =
			options.retentionCap !== undefined && options.retentionCap > 0 ? Math.floor(options.retentionCap) : 2_000;
		this.replayPageSize =
			options.replayPageSize !== undefined && options.replayPageSize > 0 ? Math.floor(options.replayPageSize) : 100;
		this.maxSubscriberBuffer =
			options.maxSubscriberBuffer !== undefined && options.maxSubscriberBuffer > 0
				? Math.floor(options.maxSubscriberBuffer)
				: 512;
		this.onListenerError = options.onListenerError;
		this.testHooks = options.testHooks;
	}

	subscribeLive(listener: CampaignLiveEventListener): () => void {
		this.liveListeners.add(listener);
		return () => {
			this.liveListeners.delete(listener);
		};
	}

	publish<T>(campaignId: string, kind: BattlefieldEventKind, data: T, revision?: number): BattlefieldEventEnvelope<T> {
		const env = this.store.appendEvent(campaignId, kind, data, revision, this.retentionCap);
		if (this.commitDepth > 0) {
			this.stagedCommittedEvents.push(env as BattlefieldEventEnvelope);
			return env;
		}
		this.dispatchCommittedEvent(env as BattlefieldEventEnvelope);
		return env;
	}

	notifyCommitted(env: BattlefieldEventEnvelope): void {
		if (this.commitDepth > 0) {
			this.stagedCommittedEvents.push(env);
			return;
		}
		this.dispatchCommittedEvent(env);
	}

	commitAndPublish<R>(
		fn: (
			append: <T>(
				campaignId: string,
				kind: BattlefieldEventKind,
				data: T,
				revision?: number,
			) => BattlefieldEventEnvelope<T>,
		) => R,
	): R {
		const isOuter = this.commitDepth === 0;
		if (isOuter) {
			this.stagedCommittedEvents = [];
		}
		this.commitDepth += 1;
		let result: R;
		try {
			result = this.store.runInTransaction(() =>
				fn(<T>(campaignId: string, kind: BattlefieldEventKind, data: T, revision?: number) => {
					const env = this.store.appendEvent(campaignId, kind, data, revision, this.retentionCap);
					this.stagedCommittedEvents.push(env as BattlefieldEventEnvelope);
					return env;
				}),
			);
		} catch (error) {
			if (isOuter) {
				this.stagedCommittedEvents = [];
			}
			this.commitDepth -= 1;
			throw error;
		}
		this.commitDepth -= 1;
		if (isOuter) {
			const toDispatch = this.stagedCommittedEvents;
			this.stagedCommittedEvents = [];
			for (const env of toDispatch) {
				this.dispatchCommittedEvent(env);
			}
		}
		return result;
	}

	pruneRetention(
		campaignId: string,
		retainLast: number,
	): { deleted: number; minRetainedSeq: number; latestSeq: number } {
		return this.store.pruneCampaignEvents(campaignId, retainLast);
	}

	getCursor(campaignId: string): { latestSeq: number; minRetainedSeq: number } {
		return this.store.getCampaignEventCursor(campaignId);
	}

	subscribeCampaign(campaignId: string, afterSeq: number, sink: CampaignSubscriptionSink): CampaignSubscriptionHandle {
		const cursor = this.store.getCampaignEventCursor(campaignId);
		if (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(campaignId, "invalid_cursor", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (afterSeq > cursor.latestSeq) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(campaignId, "future_cursor", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (cursor.latestSeq > 0 && afterSeq < cursor.minRetainedSeq - 1) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(campaignId, "retention_gap", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (sink.isClosed?.()) {
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (sink.isBackpressured?.()) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(campaignId, "buffer_overflow", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}

		const highWaterSeq = cursor.latestSeq;
		const sub: ActiveCampaignSubscription = {
			campaignId,
			state: afterSeq < highWaterSeq ? "replaying" : "live",
			highWaterSeq,
			lastDeliveredSeq: afterSeq,
			liveBuffer: [],
			active: true,
			sink,
		};

		let set = this.campaignSubscribers.get(campaignId);
		if (!set) {
			set = new Set();
			this.campaignSubscribers.set(campaignId, set);
		}
		set.add(sub);

		const unsubscribe = (): void => {
			if (!sub.active) return;
			sub.active = false;
			sub.liveBuffer.length = 0;
			const curSet = this.campaignSubscribers.get(campaignId);
			curSet?.delete(sub);
			if (curSet && curSet.size === 0) {
				this.campaignSubscribers.delete(campaignId);
			}
		};

		if (sub.state === "live") {
			return { unsubscribe, replayDone: Promise.resolve() };
		}

		const replayDone = (async () => {
			try {
				while (sub.active && sub.lastDeliveredSeq < sub.highWaterSeq) {
					if (sub.sink.isClosed?.()) {
						unsubscribe();
						return;
					}
					if (sub.sink.isBackpressured?.()) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getCampaignEventCursor(campaignId);
						unsubscribe();
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(campaignId, "buffer_overflow", requested, cur),
						);
						return;
					}

					const page = this.store.listCampaignEventsRange(
						campaignId,
						sub.lastDeliveredSeq,
						sub.highWaterSeq,
						this.replayPageSize,
					);
					if (page.length === 0) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getCampaignEventCursor(campaignId);
						unsubscribe();
						sub.sink.onSnapshotRequired(this.buildSnapshotRequired(campaignId, "retention_gap", requested, cur));
						return;
					}
					if (page[0]!.seq !== sub.lastDeliveredSeq + 1) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getCampaignEventCursor(campaignId);
						const reason: CampaignSnapshotRequiredReason =
							requested < cur.minRetainedSeq - 1 ? "retention_gap" : "sequence_gap";
						unsubscribe();
						sub.sink.onSnapshotRequired(this.buildSnapshotRequired(campaignId, reason, requested, cur));
						return;
					}
					let expectedSeq = sub.lastDeliveredSeq + 1;
					const contiguousPage: BattlefieldEventEnvelope[] = [];
					let gapAtRequested: number | undefined;
					for (const item of page) {
						if (item.seq !== expectedSeq) {
							gapAtRequested = expectedSeq - 1;
							break;
						}
						contiguousPage.push(item);
						expectedSeq += 1;
					}

					const pageEndSeq = contiguousPage[contiguousPage.length - 1]!.seq;
					try {
						sub.sink.onBatch({
							v: 1,
							kind: "campaign.event.batch",
							campaignId,
							events: contiguousPage,
							replay: true,
							highWaterSeq: sub.highWaterSeq,
							throughSeq: pageEndSeq,
						});
					} catch (err) {
						this.onListenerError?.(err);
						unsubscribe();
						return;
					}

					sub.lastDeliveredSeq = pageEndSeq;
					if (gapAtRequested !== undefined) {
						const cur = this.store.getCampaignEventCursor(campaignId);
						unsubscribe();
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(campaignId, "sequence_gap", gapAtRequested, cur),
						);
						return;
					}
					if (!sub.active) return;
					if (sub.lastDeliveredSeq < sub.highWaterSeq) {
						if (this.testHooks?.onReplayPageYield) {
							await this.testHooks.onReplayPageYield(campaignId, sub.lastDeliveredSeq);
						}
						if (!sub.active) return;
						await new Promise<void>((resolveYield) => setImmediate(resolveYield));
					}
				}

				if (!sub.active) return;
				if (sub.sink.isClosed?.()) {
					unsubscribe();
					return;
				}
				if (sub.liveBuffer.length > 0) {
					if (sub.sink.isBackpressured?.()) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getCampaignEventCursor(campaignId);
						unsubscribe();
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(campaignId, "buffer_overflow", requested, cur),
						);
						return;
					}
					const drained: BattlefieldEventEnvelope[] = [];
					for (const env of sub.liveBuffer) {
						if (env.seq <= sub.lastDeliveredSeq) {
							continue;
						}
						const expected = drained.length > 0 ? drained[drained.length - 1]!.seq + 1 : sub.lastDeliveredSeq + 1;
						if (env.seq !== expected) {
							const requested = expected - 1;
							const cur = this.store.getCampaignEventCursor(campaignId);
							unsubscribe();
							sub.sink.onSnapshotRequired(
								this.buildSnapshotRequired(campaignId, "sequence_gap", requested, cur),
							);
							return;
						}
						drained.push(env);
					}
					sub.liveBuffer.length = 0;
					if (drained.length > 0) {
						const endSeq = drained[drained.length - 1]!.seq;
						try {
							sub.sink.onBatch({
								v: 1,
								kind: "campaign.event.batch",
								campaignId,
								events: drained,
								replay: false,
								highWaterSeq: endSeq,
								throughSeq: endSeq,
							});
						} catch (err) {
							this.onListenerError?.(err);
							unsubscribe();
							return;
						}
						sub.lastDeliveredSeq = endSeq;
					}
				}
				if (sub.active) {
					sub.state = "live";
				}
			} catch (err) {
				this.onListenerError?.(err);
				unsubscribe();
			}
		})();

		return { unsubscribe, replayDone };
	}

	subscribeAfter(
		campaignId: string,
		afterSeq: number,
	): AsyncIterable<CampaignEventBatch | CampaignSnapshotRequiredFrame> {
		const queue: Array<CampaignEventBatch | CampaignSnapshotRequiredFrame> = [];
		let notify: (() => void) | undefined;
		let closed = false;

		const wake = (): void => {
			if (notify) {
				const fn = notify;
				notify = undefined;
				fn();
			}
		};

		const handle = this.subscribeCampaign(campaignId, afterSeq, {
			isClosed: () => closed,
			onBatch: (batch) => {
				queue.push(batch);
				wake();
			},
			onSnapshotRequired: (frame) => {
				queue.push(frame);
				closed = true;
				wake();
			},
		});

		return {
			[Symbol.asyncIterator](): AsyncIterator<CampaignEventBatch | CampaignSnapshotRequiredFrame> {
				return {
					async next(): Promise<IteratorResult<CampaignEventBatch | CampaignSnapshotRequiredFrame>> {
						while (queue.length === 0 && !closed) {
							await new Promise<void>((resolveWait) => {
								notify = resolveWait;
							});
						}
						if (queue.length > 0) {
							const value = queue.shift()!;
							return { value, done: false };
						}
						return { value: undefined as unknown as CampaignEventBatch, done: true };
					},
					async return(): Promise<IteratorResult<CampaignEventBatch | CampaignSnapshotRequiredFrame>> {
						closed = true;
						handle.unsubscribe();
						wake();
						return { value: undefined as unknown as CampaignEventBatch, done: true };
					},
				};
			},
		};
	}

	private buildSnapshotRequired(
		campaignId: string,
		reason: CampaignSnapshotRequiredReason,
		requestedAfterSeq: number,
		cursor: { latestSeq: number; minRetainedSeq: number },
	): CampaignSnapshotRequiredFrame {
		return {
			v: 1,
			kind: "campaign.snapshot.required",
			campaignId,
			reason,
			requestedAfterSeq,
			minAvailableSeq: cursor.minRetainedSeq,
			latestSeq: cursor.latestSeq,
			at: new Date().toISOString(),
		};
	}

	private detachSubscription(sub: ActiveCampaignSubscription): void {
		if (!sub.active) return;
		sub.active = false;
		sub.liveBuffer.length = 0;
		const set = this.campaignSubscribers.get(sub.campaignId);
		set?.delete(sub);
		if (set && set.size === 0) {
			this.campaignSubscribers.delete(sub.campaignId);
		}
	}

	private dispatchCommittedEvent(env: BattlefieldEventEnvelope): void {
		for (const listener of [...this.liveListeners]) {
			try {
				listener(env);
			} catch (err) {
				this.onListenerError?.(err);
			}
		}

		const subs = this.campaignSubscribers.get(env.campaignId);
		if (subs && subs.size > 0) {
			for (const sub of [...subs]) {
				if (!sub.active) continue;
				if (sub.sink.isClosed?.()) {
					this.detachSubscription(sub);
					continue;
				}
				if (sub.state === "replaying") {
					if (env.seq <= sub.highWaterSeq) {
						continue;
					}
					if (sub.liveBuffer.length >= this.maxSubscriberBuffer) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getCampaignEventCursor(sub.campaignId);
						this.detachSubscription(sub);
						try {
							sub.sink.onSnapshotRequired(
								this.buildSnapshotRequired(sub.campaignId, "buffer_overflow", requested, cur),
							);
						} catch (err) {
							this.onListenerError?.(err);
						}
						continue;
					}
					sub.liveBuffer.push(env);
					continue;
				}

				if (env.seq <= sub.lastDeliveredSeq) {
					continue;
				}
				if (sub.sink.isBackpressured?.()) {
					const requested = sub.lastDeliveredSeq;
					const cur = this.store.getCampaignEventCursor(sub.campaignId);
					this.detachSubscription(sub);
					try {
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(sub.campaignId, "buffer_overflow", requested, cur),
						);
					} catch (err) {
						this.onListenerError?.(err);
					}
					continue;
				}
				if (env.seq !== sub.lastDeliveredSeq + 1) {
					const requested = sub.lastDeliveredSeq;
					const cur = this.store.getCampaignEventCursor(sub.campaignId);
					this.detachSubscription(sub);
					try {
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(sub.campaignId, "sequence_gap", requested, cur),
						);
					} catch (err) {
						this.onListenerError?.(err);
					}
					continue;
				}
				sub.lastDeliveredSeq = env.seq;
				try {
					sub.sink.onBatch({
						v: 1,
						kind: "campaign.event.batch",
						campaignId: env.campaignId,
						events: [env],
						replay: false,
						highWaterSeq: env.seq,
						throughSeq: env.seq,
					});
				} catch (err) {
					this.onListenerError?.(err);
					this.detachSubscription(sub);
				}
			}
		}

		if (this.conversationEventLog) {
			const convEnv = this.store.getConversationEventByOrigin(env.campaignId, "campaign", env.campaignId, env.seq);
			if (convEnv) {
				this.conversationEventLog.notifyCommitted(convEnv);
			}
		}
	}
}

function defaultModuleTelemetry(
	campaignId: string,
	moduleId: string,
	status: ModuleTelemetry["status"] = "pending",
): ModuleTelemetry {
	return {
		campaignId,
		moduleId,
		status,
		elapsedMs: 0,
		inputTokens: null,
		outputTokens: null,
		cachedInputTokens: null,
		cacheEligibleInputTokens: null,
		cacheHitPct: null,
		costUsd: null,
		bugsFound: 0,
		bugsRepaired: 0,
		changedFiles: [],
	};
}

function upsertModuleTelemetry(
	modules: readonly ModuleTelemetry[],
	campaignId: string,
	moduleId: string,
	updater: (current: ModuleTelemetry) => ModuleTelemetry,
): ModuleTelemetry[] {
	const idx = modules.findIndex((m) => m.moduleId === moduleId);
	if (idx >= 0) {
		const next = [...modules];
		next[idx] = updater(modules[idx]!);
		return next;
	}
	return [...modules, updater(defaultModuleTelemetry(campaignId, moduleId))];
}

function computeDefectCountsForSector(
	findings: readonly VerificationFinding[],
	sectorId: string,
): { bugsFound: number; bugsRepaired: number } {
	const states = new Map<string, { hasOpen: boolean; hasRepaired: boolean }>();
	for (const f of findings) {
		if (f.sectorId !== sectorId) continue;
		const key = f.fingerprint || f.findingId;
		const st = states.get(key) ?? { hasOpen: false, hasRepaired: false };
		if (f.status === "open") st.hasOpen = true;
		else if (f.status === "repaired") st.hasRepaired = true;
		states.set(key, st);
	}
	let bugsRepaired = 0;
	for (const st of states.values()) {
		if (st.hasRepaired && !st.hasOpen) {
			bugsRepaired += 1;
		}
	}
	return { bugsFound: states.size, bugsRepaired };
}

function syncFallbackTurn(
	turns: CampaignTurnRecord[] | undefined,
	campaign: CampaignRecord,
): CampaignTurnRecord[] | undefined {
	if (!turns || turns.length !== 1) return turns;
	const first = turns[0]!;
	if (first.turnId !== `trn_${campaign.id}_1`) return turns;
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
	const { resultRevision: _oldRev, ...rest } = first;
	return [
		{
			...rest,
			status: statusMap[campaign.status],
			...(campaign.revision > 0 || campaign.status === "completed" ? { resultRevision: campaign.revision } : {}),
		},
	];
}

export function applyCampaignEventToSnapshot(
	snapshot: CampaignSnapshot,
	event: BattlefieldEventEnvelope,
): CampaignSnapshot {
	if (event.campaignId !== snapshot.campaign.id && event.campaignId !== snapshot.campaignId) {
		return snapshot;
	}
	if (event.seq <= snapshot.lastSeq) {
		return snapshot;
	}

	const base: CampaignSnapshot = {
		...snapshot,
		campaignId: snapshot.campaignId || snapshot.campaign.id,
		seq: event.seq,
		lastSeq: event.seq,
	};
	const payload = (event.data ?? {}) as Record<string, unknown>;

	switch (event.kind) {
		case "campaign.state": {
			const updated = payload.campaign as CampaignRecord | undefined;
			if (!updated) return base;
			const turns = syncFallbackTurn(snapshot.turns, updated);
			return { ...base, campaign: updated, ...(turns ? { turns } : {}) };
		}
		case "sector.state": {
			const sector = payload.sector as SectorBlueprint | undefined;
			if (!sector) return base;
			const nextSectors = snapshot.sectors.some((s) => s.sectorId === sector.sectorId)
				? snapshot.sectors.map((s) => (s.sectorId === sector.sectorId ? sector : s))
				: [...snapshot.sectors, sector];
			const visibility: Record<string, SectorVisibility> = {
				...(snapshot.visibility ?? {}),
				[sector.sectorId]:
					sector.status === "pending" ? "shrouded" : sector.status === "ready" ? "scouted" : "visible",
			};
			const modules = upsertModuleTelemetry(snapshot.modules ?? [], base.campaignId, sector.sectorId, (cur) => ({
				...cur,
				status: sector.status,
			}));
			return { ...base, sectors: nextSectors, visibility, modules };
		}
		case "module.telemetry": {
			const mod = (payload.module as ModuleTelemetry | undefined) ?? (payload as unknown as ModuleTelemetry);
			if (!mod?.moduleId) return base;
			const modules = upsertModuleTelemetry(snapshot.modules ?? [], base.campaignId, mod.moduleId, () => mod);
			return { ...base, modules };
		}
		case "fog.measured": {
			const totals = payload.totals as FogTotals | undefined;
			return totals ? { ...base, fog: totals } : base;
		}
		case "budget.changed": {
			return { ...base, budget: payload as unknown as BudgetState };
		}
		case "lease.changed": {
			const lease = payload.lease as MineLease | undefined;
			const action = String(payload.action ?? "");
			if (!lease) return base;
			const remove = action === "revoked" || action === "expired" || lease.revoked;
			const filtered = snapshot.leases.filter((l) => l.leaseId !== lease.leaseId);
			return { ...base, leases: remove ? filtered : [...filtered, lease] };
		}
		case "finding.changed": {
			const finding = payload.finding as VerificationFinding | undefined;
			if (!finding) return base;
			const findings = snapshot.findings.some((f) => f.findingId === finding.findingId)
				? snapshot.findings.map((f) => (f.findingId === finding.findingId ? finding : f))
				: [...snapshot.findings, finding];
			const counts = computeDefectCountsForSector(findings, finding.sectorId);
			const modules = upsertModuleTelemetry(snapshot.modules ?? [], base.campaignId, finding.sectorId, (cur) => ({
				...cur,
				bugsFound: counts.bugsFound,
				bugsRepaired: counts.bugsRepaired,
			}));
			return { ...base, findings, modules };
		}
		case "decision.changed": {
			const decision = payload.decision as DecisionCard | undefined;
			if (!decision) return base;
			const decisions = snapshot.decisions.some((d) => d.decisionId === decision.decisionId)
				? snapshot.decisions.map((d) => (d.decisionId === decision.decisionId ? decision : d))
				: [...snapshot.decisions, decision];
			return { ...base, decisions };
		}
		case "revision.published": {
			const rev = typeof payload.revision === "number" ? payload.revision : base.campaign.revision;
			const sectorId = typeof payload.sectorId === "string" ? payload.sectorId : undefined;
			const publishedFiles = Array.isArray(payload.changedFiles)
				? payload.changedFiles.map((p) => String(p).replace(/\\/g, "/").replace(/^\.\//, "").trim()).filter(Boolean)
				: [];
			const modules = sectorId
				? upsertModuleTelemetry(snapshot.modules ?? [], base.campaignId, sectorId, (cur) => ({
						...cur,
						changedFiles: [...new Set([...cur.changedFiles, ...publishedFiles])].sort(),
					}))
				: (snapshot.modules ?? []);
			const nextCampaign = { ...base.campaign, revision: rev };
			const turns = syncFallbackTurn(snapshot.turns, nextCampaign);
			return { ...base, campaign: nextCampaign, modules, ...(turns ? { turns } : {}) };
		}
		case "campaign.applied": {
			const rev = typeof payload.revision === "number" ? payload.revision : base.campaign.revision;
			const nextCampaign = { ...base.campaign, revision: rev };
			const turns = syncFallbackTurn(snapshot.turns, nextCampaign);
			return { ...base, campaign: nextCampaign, ...(turns ? { turns } : {}) };
		}
		case "usage.changed": {
			const usage = payload.usage as CampaignUsageSummary | undefined;
			const sectorUsage = payload.sectorUsage as Record<string, CampaignUsageSummary> | undefined;
			const phaseUsage = payload.phaseUsage as Partial<Record<CampaignPhaseName, CampaignUsageSummary>> | undefined;
			const turnUsage = payload.turnUsage as Record<string, CampaignUsageSummary> | undefined;
			return {
				...base,
				...(usage ? { usage } : {}),
				...(sectorUsage ? { sectorUsage } : {}),
				...(phaseUsage ? { phaseUsage } : {}),
				...(turnUsage ? { turnUsage } : {}),
			};
		}
		case "unit.state": {
			const unit = payload.unit as BattlefieldUnitState | undefined;
			if (!unit) return base;
			const prev = snapshot.units ?? [];
			const units = prev.some((u) => u.unitId === unit.unitId)
				? prev.map((u) => (u.unitId === unit.unitId ? unit : u))
				: [...prev, unit];
			return { ...base, units };
		}
		case "turn.changed": {
			const turn = payload.turn as CampaignTurnRecord | undefined;
			if (!turn) return base;
			const prev = (snapshot.turns ?? []).filter((t) => t.turnId !== "__initial__" && t.turnId !== turn.turnId);
			const turns = [...prev, turn].sort((a, b) => a.turnIndex - b.turnIndex);
			return { ...base, turns };
		}
		case "preview.changed": {
			const preview = payload.preview as PreviewState | undefined;
			return preview ? { ...base, preview } : base;
		}
		case "terminal.available": {
			const streamId = typeof payload.streamId === "string" ? payload.streamId : undefined;
			if (!streamId) return base;
			const prev = snapshot.streamIds ?? [];
			return prev.includes(streamId) ? base : { ...base, streamIds: [...prev, streamId] };
		}
		default:
			return base;
	}
}

export function applyCampaignEventsToSnapshot(
	snapshot: CampaignSnapshot,
	events: readonly BattlefieldEventEnvelope[],
): CampaignSnapshot {
	let current = snapshot;
	for (const evt of events) {
		current = applyCampaignEventToSnapshot(current, evt);
	}
	return current;
}
