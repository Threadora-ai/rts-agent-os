import type {
	ConversationEventBatch,
	ConversationEventEnvelope,
	ConversationSnapshotRequiredFrame,
	ThreadSnapshotRequiredReason,
} from "./contracts/types.ts";
import type { SqliteStore } from "./state/sqlite-store.ts";

export type ConversationLiveEventListener = (event: ConversationEventEnvelope) => void;

export interface ConversationSubscriptionSink {
	onBatch: (batch: ConversationEventBatch) => void;
	onSnapshotRequired: (frame: ConversationSnapshotRequiredFrame) => void;
	isClosed?: () => boolean;
	isBackpressured?: () => boolean;
}

export interface ConversationSubscriptionHandle {
	unsubscribe: () => void;
	replayDone: Promise<void>;
}

export interface ConversationEventLogOptions {
	store: SqliteStore;
	replayPageSize?: number;
	maxSubscriberBuffer?: number;
	onListenerError?: (error: unknown) => void;
}

interface ActiveConversationSubscription {
	conversationId: string;
	state: "replaying" | "live";
	highWaterSeq: number;
	lastDeliveredSeq: number;
	liveBuffer: ConversationEventEnvelope[];
	active: boolean;
	sink: ConversationSubscriptionSink;
}

export class ConversationEventLog {
	private readonly store: SqliteStore;
	private readonly replayPageSize: number;
	private readonly maxSubscriberBuffer: number;
	private readonly onListenerError?: (error: unknown) => void;
	private readonly liveListeners = new Set<ConversationLiveEventListener>();
	private readonly subscribers = new Map<string, Set<ActiveConversationSubscription>>();

	constructor(options: ConversationEventLogOptions) {
		this.store = options.store;
		this.replayPageSize =
			options.replayPageSize !== undefined && options.replayPageSize > 0 ? Math.floor(options.replayPageSize) : 100;
		this.maxSubscriberBuffer =
			options.maxSubscriberBuffer !== undefined && options.maxSubscriberBuffer > 0
				? Math.floor(options.maxSubscriberBuffer)
				: 512;
		this.onListenerError = options.onListenerError;
	}

	subscribeLive(listener: ConversationLiveEventListener): () => void {
		this.liveListeners.add(listener);
		return () => {
			this.liveListeners.delete(listener);
		};
	}

	getCursor(conversationId: string): { latestSeq: number; minRetainedSeq: number } {
		return this.store.getConversationEventCursor(conversationId);
	}

	subscribeConversation(
		conversationId: string,
		afterSeq: number,
		sink: ConversationSubscriptionSink,
	): ConversationSubscriptionHandle {
		const cursor = this.store.getConversationEventCursor(conversationId);
		if (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(conversationId, "invalid_cursor", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (afterSeq > cursor.latestSeq) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(conversationId, "future_cursor", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (cursor.latestSeq > 0 && afterSeq < cursor.minRetainedSeq - 1) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(conversationId, "retention_gap", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (sink.isClosed?.()) {
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (sink.isBackpressured?.()) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(conversationId, "buffer_overflow", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}

		const highWaterSeq = cursor.latestSeq;
		const sub: ActiveConversationSubscription = {
			conversationId,
			state: afterSeq < highWaterSeq ? "replaying" : "live",
			highWaterSeq,
			lastDeliveredSeq: afterSeq,
			liveBuffer: [],
			active: true,
			sink,
		};

		let set = this.subscribers.get(conversationId);
		if (!set) {
			set = new Set();
			this.subscribers.set(conversationId, set);
		}
		set.add(sub);

		const unsubscribe = (): void => {
			if (!sub.active) return;
			sub.active = false;
			sub.liveBuffer.length = 0;
			const curSet = this.subscribers.get(conversationId);
			curSet?.delete(sub);
			if (curSet && curSet.size === 0) {
				this.subscribers.delete(conversationId);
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
						const cur = this.store.getConversationEventCursor(conversationId);
						unsubscribe();
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(conversationId, "buffer_overflow", requested, cur),
						);
						return;
					}

					const page = this.store.listConversationEventsInRange(
						conversationId,
						sub.lastDeliveredSeq,
						sub.highWaterSeq,
						this.replayPageSize,
					);
					if (page.length === 0 || page[0]!.seq !== sub.lastDeliveredSeq + 1) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getConversationEventCursor(conversationId);
						unsubscribe();
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(conversationId, "retention_gap", requested, cur),
						);
						return;
					}

					const pageLastSeq = page[page.length - 1]!.seq;
					try {
						sub.sink.onBatch({
							v: 1,
							kind: "conversation.events.batch",
							conversationId,
							events: page,
							lastSeq: pageLastSeq,
							replay: true,
							highWaterSeq: sub.highWaterSeq,
						});
					} catch (err) {
						this.onListenerError?.(err);
						unsubscribe();
						return;
					}

					sub.lastDeliveredSeq = pageLastSeq;
					if (!sub.active) return;
					if (sub.lastDeliveredSeq < sub.highWaterSeq) {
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
						const cur = this.store.getConversationEventCursor(conversationId);
						unsubscribe();
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(conversationId, "buffer_overflow", requested, cur),
						);
						return;
					}
					const drained: ConversationEventEnvelope[] = [];
					for (const env of sub.liveBuffer) {
						if (env.seq <= sub.lastDeliveredSeq) {
							continue;
						}
						const expected = drained.length > 0 ? drained[drained.length - 1]!.seq + 1 : sub.lastDeliveredSeq + 1;
						if (env.seq !== expected) {
							const requested = expected - 1;
							const cur = this.store.getConversationEventCursor(conversationId);
							unsubscribe();
							sub.sink.onSnapshotRequired(
								this.buildSnapshotRequired(conversationId, "sequence_gap", requested, cur),
							);
							return;
						}
						drained.push(env);
					}
					sub.liveBuffer.length = 0;
					if (drained.length > 0) {
						const drainedLast = drained[drained.length - 1]!.seq;
						try {
							sub.sink.onBatch({
								v: 1,
								kind: "conversation.events.batch",
								conversationId,
								events: drained,
								lastSeq: drainedLast,
								replay: false,
								highWaterSeq: drainedLast,
							});
						} catch (err) {
							this.onListenerError?.(err);
							unsubscribe();
							return;
						}
						sub.lastDeliveredSeq = drainedLast;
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

	notifyCommitted(env: ConversationEventEnvelope): void {
		for (const listener of [...this.liveListeners]) {
			try {
				listener(env);
			} catch (err) {
				this.onListenerError?.(err);
			}
		}

		const subs = this.subscribers.get(env.conversationId);
		if (!subs || subs.size === 0) return;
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
					const cur = this.store.getConversationEventCursor(sub.conversationId);
					this.detachSubscription(sub);
					try {
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(sub.conversationId, "buffer_overflow", requested, cur),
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
				const cur = this.store.getConversationEventCursor(sub.conversationId);
				this.detachSubscription(sub);
				try {
					sub.sink.onSnapshotRequired(
						this.buildSnapshotRequired(sub.conversationId, "buffer_overflow", requested, cur),
					);
				} catch (err) {
					this.onListenerError?.(err);
				}
				continue;
			}
			if (env.seq !== sub.lastDeliveredSeq + 1) {
				const requested = sub.lastDeliveredSeq;
				const cur = this.store.getConversationEventCursor(sub.conversationId);
				this.detachSubscription(sub);
				try {
					sub.sink.onSnapshotRequired(
						this.buildSnapshotRequired(sub.conversationId, "sequence_gap", requested, cur),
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
					kind: "conversation.events.batch",
					conversationId: env.conversationId,
					events: [env],
					lastSeq: env.seq,
					replay: false,
					highWaterSeq: env.seq,
				});
			} catch (err) {
				this.onListenerError?.(err);
				this.detachSubscription(sub);
			}
		}
	}

	private buildSnapshotRequired(
		conversationId: string,
		reason: ThreadSnapshotRequiredReason,
		requestedAfterSeq: number,
		cursor: { latestSeq: number; minRetainedSeq: number },
	): ConversationSnapshotRequiredFrame {
		return {
			v: 1,
			kind: "conversation.snapshot.required",
			conversationId,
			reason,
			requestedAfterSeq,
			minAvailableSeq: cursor.minRetainedSeq,
			latestSeq: cursor.latestSeq,
			at: new Date().toISOString(),
		};
	}

	private detachSubscription(sub: ActiveConversationSubscription): void {
		if (!sub.active) return;
		sub.active = false;
		sub.liveBuffer.length = 0;
		const set = this.subscribers.get(sub.conversationId);
		set?.delete(sub);
		if (set && set.size === 0) {
			this.subscribers.delete(sub.conversationId);
		}
	}
}
