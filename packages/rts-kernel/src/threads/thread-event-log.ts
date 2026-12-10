import type {
	ThreadEventBatch,
	ThreadEventEnvelope,
	ThreadEventKind,
	ThreadSnapshotRequiredFrame,
	ThreadSnapshotRequiredReason,
} from "../contracts/types.ts";
import type { ConversationEventLog } from "../conversation-event-log.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";

export type ThreadLiveEventListener = (event: ThreadEventEnvelope) => void;

export interface ThreadSubscriptionSink {
	onBatch: (batch: ThreadEventBatch) => void;
	onSnapshotRequired: (frame: ThreadSnapshotRequiredFrame) => void;
	isClosed?: () => boolean;
	isBackpressured?: () => boolean;
}

export interface ThreadSubscriptionHandle {
	unsubscribe: () => void;
	replayDone: Promise<void>;
}

export interface ThreadEventLogTestHooks {
	onReplayPageYield?: (threadId: string, pageLastSeq: number) => Promise<void> | void;
}

export interface ThreadEventLogOptions {
	store: SqliteStore;
	conversationEventLog?: ConversationEventLog;
	retentionCap?: number;
	replayPageSize?: number;
	maxSubscriberBuffer?: number;
	onListenerError?: (error: unknown) => void;
	testHooks?: ThreadEventLogTestHooks;
}

interface ActiveThreadSubscription {
	threadId: string;
	state: "replaying" | "live";
	highWaterSeq: number;
	lastDeliveredSeq: number;
	liveBuffer: ThreadEventEnvelope[];
	active: boolean;
	sink: ThreadSubscriptionSink;
}

export class ThreadEventLog {
	private readonly store: SqliteStore;
	private readonly conversationEventLog?: ConversationEventLog;
	private readonly retentionCap: number;
	private readonly replayPageSize: number;
	private readonly maxSubscriberBuffer: number;
	private readonly onListenerError?: (error: unknown) => void;
	private readonly testHooks?: ThreadEventLogTestHooks;
	private readonly liveListeners = new Set<ThreadLiveEventListener>();
	private readonly threadSubscribers = new Map<string, Set<ActiveThreadSubscription>>();
	private commitDepth = 0;
	private stagedCommittedEvents: ThreadEventEnvelope[] = [];

	constructor(options: ThreadEventLogOptions) {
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

	subscribeLive(listener: ThreadLiveEventListener): () => void {
		this.liveListeners.add(listener);
		return () => {
			this.liveListeners.delete(listener);
		};
	}

	publish<T>(threadId: string, kind: ThreadEventKind, data: T): ThreadEventEnvelope<T> {
		// Sequence zero denotes live-only telemetry in process. It never advances a replay cursor.
		if (kind === "thread.redblue.delta") {
			const live: ThreadEventEnvelope<T> = { v: 1, threadId, at: new Date().toISOString(), kind, seq: 0, data };
			this.dispatchCommittedEvent(live);
			return live;
		}
		const env = this.store.appendThreadEvent(threadId, kind, data, this.retentionCap);
		if (this.commitDepth > 0) {
			this.stagedCommittedEvents.push(env as ThreadEventEnvelope);
			return env;
		}
		this.dispatchCommittedEvent(env as ThreadEventEnvelope);
		return env;
	}

	commitAndPublish<R>(
		fn: (append: <T>(threadId: string, kind: ThreadEventKind, data: T) => ThreadEventEnvelope<T>) => R,
	): R {
		const isOuter = this.commitDepth === 0;
		if (isOuter) {
			this.stagedCommittedEvents = [];
		}
		this.commitDepth += 1;
		let result: R;
		try {
			result = this.store.runInTransaction(() =>
				fn(<T>(threadId: string, kind: ThreadEventKind, data: T) => {
					const env = this.store.appendThreadEvent(threadId, kind, data, this.retentionCap);
					this.stagedCommittedEvents.push(env as ThreadEventEnvelope);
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
		threadId: string,
		retainLast: number,
	): { deleted: number; minRetainedSeq: number; latestSeq: number } {
		return this.store.pruneThreadEvents(threadId, retainLast);
	}

	getCursor(threadId: string): { latestSeq: number; minRetainedSeq: number } {
		return this.store.getThreadEventCursor(threadId);
	}

	subscribeThread(threadId: string, afterSeq: number, sink: ThreadSubscriptionSink): ThreadSubscriptionHandle {
		const cursor = this.store.getThreadEventCursor(threadId);
		if (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "invalid_cursor", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (afterSeq > cursor.latestSeq) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "future_cursor", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (cursor.latestSeq > 0 && afterSeq < cursor.minRetainedSeq - 1) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "retention_gap", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (sink.isClosed?.()) {
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}
		if (sink.isBackpressured?.()) {
			sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "buffer_overflow", afterSeq, cursor));
			return { unsubscribe: () => {}, replayDone: Promise.resolve() };
		}

		const highWaterSeq = cursor.latestSeq;
		const sub: ActiveThreadSubscription = {
			threadId,
			state: afterSeq < highWaterSeq ? "replaying" : "live",
			highWaterSeq,
			lastDeliveredSeq: afterSeq,
			liveBuffer: [],
			active: true,
			sink,
		};

		let set = this.threadSubscribers.get(threadId);
		if (!set) {
			set = new Set();
			this.threadSubscribers.set(threadId, set);
		}
		set.add(sub);

		const unsubscribe = (): void => {
			if (!sub.active) return;
			sub.active = false;
			sub.liveBuffer.length = 0;
			const curSet = this.threadSubscribers.get(threadId);
			curSet?.delete(sub);
			if (curSet && curSet.size === 0) {
				this.threadSubscribers.delete(threadId);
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
						const cur = this.store.getThreadEventCursor(threadId);
						unsubscribe();
						sub.sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "buffer_overflow", requested, cur));
						return;
					}

					const page = this.store.listThreadEventsRange(
						threadId,
						sub.lastDeliveredSeq,
						sub.highWaterSeq,
						this.replayPageSize,
					);
					if (page.length === 0 || page[0]!.seq !== sub.lastDeliveredSeq + 1) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getThreadEventCursor(threadId);
						unsubscribe();
						sub.sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "retention_gap", requested, cur));
						return;
					}

					try {
						sub.sink.onBatch({
							v: 1,
							kind: "thread.event.batch",
							threadId,
							events: page,
							replay: true,
							highWaterSeq: sub.highWaterSeq,
						});
					} catch (err) {
						this.onListenerError?.(err);
						unsubscribe();
						return;
					}

					sub.lastDeliveredSeq = page[page.length - 1]!.seq;
					if (!sub.active) return;
					if (sub.lastDeliveredSeq < sub.highWaterSeq) {
						if (this.testHooks?.onReplayPageYield) {
							await this.testHooks.onReplayPageYield(threadId, sub.lastDeliveredSeq);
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
						const cur = this.store.getThreadEventCursor(threadId);
						unsubscribe();
						sub.sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "buffer_overflow", requested, cur));
						return;
					}
					const drained: ThreadEventEnvelope[] = [];
					for (const env of sub.liveBuffer) {
						if (env.seq <= sub.lastDeliveredSeq) {
							continue;
						}
						const expected = drained.length > 0 ? drained[drained.length - 1]!.seq + 1 : sub.lastDeliveredSeq + 1;
						if (env.seq !== expected) {
							const requested = expected - 1;
							const cur = this.store.getThreadEventCursor(threadId);
							unsubscribe();
							sub.sink.onSnapshotRequired(this.buildSnapshotRequired(threadId, "sequence_gap", requested, cur));
							return;
						}
						drained.push(env);
					}
					sub.liveBuffer.length = 0;
					if (drained.length > 0) {
						try {
							sub.sink.onBatch({
								v: 1,
								kind: "thread.event.batch",
								threadId,
								events: drained,
								replay: false,
								highWaterSeq: drained[drained.length - 1]!.seq,
							});
						} catch (err) {
							this.onListenerError?.(err);
							unsubscribe();
							return;
						}
						sub.lastDeliveredSeq = drained[drained.length - 1]!.seq;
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

	private buildSnapshotRequired(
		threadId: string,
		reason: ThreadSnapshotRequiredReason,
		requestedAfterSeq: number,
		cursor: { latestSeq: number; minRetainedSeq: number },
	): ThreadSnapshotRequiredFrame {
		return {
			v: 1,
			kind: "thread.snapshot.required",
			threadId,
			reason,
			requestedAfterSeq,
			minAvailableSeq: cursor.minRetainedSeq,
			latestSeq: cursor.latestSeq,
			at: new Date().toISOString(),
		};
	}

	private detachSubscription(sub: ActiveThreadSubscription): void {
		if (!sub.active) return;
		sub.active = false;
		sub.liveBuffer.length = 0;
		const set = this.threadSubscribers.get(sub.threadId);
		set?.delete(sub);
		if (set && set.size === 0) {
			this.threadSubscribers.delete(sub.threadId);
		}
	}

	private dispatchCommittedEvent(env: ThreadEventEnvelope): void {
		for (const listener of [...this.liveListeners]) {
			try {
				listener(env);
			} catch (err) {
				this.onListenerError?.(err);
			}
		}

		const subs = this.threadSubscribers.get(env.threadId);
		if (subs && subs.size > 0) {
			for (const sub of [...subs]) {
				if (!sub.active) continue;
				if (sub.sink.isClosed?.()) {
					this.detachSubscription(sub);
					continue;
				}
				if (env.kind === "thread.redblue.delta") {
					if (sub.state === "live" && !sub.sink.isBackpressured?.()) {
						try {
							sub.sink.onBatch({
								v: 1,
								kind: "thread.event.batch",
								threadId: env.threadId,
								events: [env],
								replay: false,
								highWaterSeq: sub.lastDeliveredSeq,
							});
						} catch (err) {
							this.onListenerError?.(err);
							this.detachSubscription(sub);
						}
					}
					continue;
				}
				if (sub.state === "replaying") {
					if (env.seq <= sub.highWaterSeq) {
						continue;
					}
					if (sub.liveBuffer.length >= this.maxSubscriberBuffer) {
						const requested = sub.lastDeliveredSeq;
						const cur = this.store.getThreadEventCursor(sub.threadId);
						this.detachSubscription(sub);
						try {
							sub.sink.onSnapshotRequired(
								this.buildSnapshotRequired(sub.threadId, "buffer_overflow", requested, cur),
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
					const cur = this.store.getThreadEventCursor(sub.threadId);
					this.detachSubscription(sub);
					try {
						sub.sink.onSnapshotRequired(
							this.buildSnapshotRequired(sub.threadId, "buffer_overflow", requested, cur),
						);
					} catch (err) {
						this.onListenerError?.(err);
					}
					continue;
				}
				if (env.seq !== sub.lastDeliveredSeq + 1) {
					const requested = sub.lastDeliveredSeq;
					const cur = this.store.getThreadEventCursor(sub.threadId);
					this.detachSubscription(sub);
					try {
						sub.sink.onSnapshotRequired(this.buildSnapshotRequired(sub.threadId, "sequence_gap", requested, cur));
					} catch (err) {
						this.onListenerError?.(err);
					}
					continue;
				}
				sub.lastDeliveredSeq = env.seq;
				try {
					sub.sink.onBatch({
						v: 1,
						kind: "thread.event.batch",
						threadId: env.threadId,
						events: [env],
						replay: false,
						highWaterSeq: env.seq,
					});
				} catch (err) {
					this.onListenerError?.(err);
					this.detachSubscription(sub);
				}
			}
		}

		if (this.conversationEventLog && env.kind !== "thread.redblue.delta") {
			const convEnv = this.store.getConversationEventByOrigin(env.threadId, "thread", env.threadId, env.seq);
			if (convEnv) {
				this.conversationEventLog.notifyCommitted(convEnv);
			}
		}
	}
}
