import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
	applyCampaignEventsToSnapshot,
	type BattlefieldEventEnvelope,
	type CampaignEventBatch,
	type CampaignRollbackPreview,
	type CampaignRollbackReceipt,
	type CampaignSnapshot,
	type CampaignSnapshotRequiredFrame,
	createRtsKernelRuntime,
	type RtsKernelRuntime,
	type SectorBlueprint,
	startControlPlaneServer,
	type VerificationFinding,
} from "../src/index.ts";

const require = createRequire(import.meta.url);
const { KernelHost } = require("../../../apps/rts-desktop/electron/kernel-host.cjs") as {
	KernelHost: new (opts: {
		appRoot: string;
		dataDir: string;
		vaultFile: string;
		onCampaignEvent?: (
			evt:
				| BattlefieldEventEnvelope
				| CampaignSnapshotRequiredFrame
				| {
						v: 1;
						kind: "campaign.snapshot.replace";
						campaignId: string;
						reason: string;
						snapshot: CampaignSnapshot;
				  },
		) => void;
		onCampaignStreamStatus?: (status: {
			campaignId: string;
			status: "live" | "reconnecting" | "resyncing";
			attempt?: number;
			reason?: string;
		}) => void;
	}) => {
		port: number | null;
		authToken: string;
		channels: { campaign: { lastSeqById: Map<string, number> } };
		subscribeCampaign: (campaignId: string, afterSeq?: number) => void;
		unsubscribeCampaign: () => void;
		previewCampaignRollback: (
			campaignId: string,
			firstRevisionId: string | number,
		) => Promise<CampaignRollbackPreview>;
		rollbackCampaign: (
			campaignId: string,
			previewId: string,
			operationId?: string,
		) => Promise<CampaignRollbackReceipt>;
	};
};

const tempDirs: string[] = [];
const activeRuntimes: RtsKernelRuntime[] = [];
const activeClosers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeClosers.length > 0) {
		const closeFn = activeClosers.pop()!;
		await closeFn().catch(() => {});
	}
	while (activeRuntimes.length > 0) {
		const rt = activeRuntimes.pop()!;
		try {
			await rt.close();
		} catch {
			// Ignore already closed runtimes.
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

function makeSector(
	_campaignId: string,
	sectorId: string,
	writeRoot: string,
	status: SectorBlueprint["status"] = "pending",
): SectorBlueprint {
	return {
		sectorId,
		name: `Sector ${sectorId}`,
		role: "builder",
		objective: `Build ${writeRoot}`,
		dependsOn: [],
		readRoots: [writeRoot],
		writeRoots: [writeRoot],
		contracts: [],
		acceptanceChecks: [],
		status,
		hp: 100,
		maxHp: 100,
		updatedAt: new Date().toISOString(),
	};
}

function makeFinding(params: {
	campaignId: string;
	findingId: string;
	sectorId: string;
	fingerprint: string;
	revision: number;
	status?: VerificationFinding["status"];
}): VerificationFinding {
	return {
		findingId: params.findingId,
		campaignId: params.campaignId,
		wave: 1,
		severity: "P1",
		fingerprint: params.fingerprint,
		revision: params.revision,
		sectorId: params.sectorId,
		filePath: "src/app.ts",
		lineStart: 10,
		summary: `Issue ${params.fingerprint}`,
		evidence: "evidence",
		status: params.status ?? "open",
	};
}

async function openWs(url: string) {
	const ws = new WebSocket(url);
	const frames: Array<BattlefieldEventEnvelope | CampaignSnapshotRequiredFrame> = [];
	const closedPromise = new Promise<{ code: number; reason: string }>((resolveClose) => {
		ws.on("close", (code, reasonBuf) => {
			resolveClose({ code, reason: reasonBuf.toString("utf8") });
		});
	});
	ws.on("message", (buf) => {
		frames.push(JSON.parse(buf.toString("utf8")) as BattlefieldEventEnvelope | CampaignSnapshotRequiredFrame);
	});
	await new Promise<void>((resolveOpen, rejectOpen) => {
		ws.once("open", () => resolveOpen());
		ws.once("error", rejectOpen);
	});
	return { ws, frames, closedPromise };
}

describe("T2-C: CampaignEventLog Ordered Replay, Snapshot Resync, ModuleTelemetry & Host IPC", () => {
	it("1. Rolls back SQLite state and emits zero events when commitAndPublish throws", () => {
		const root = makeTempDir("rts-t2c-rollback-");
		const rt = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		activeRuntimes.push(rt);
		const camp = rt.coordinator.createCampaign({ goal: "Test atomic publish" });
		const seqBefore = rt.campaignEventLog.getCursor(camp.id).latestSeq;

		const liveSeen: BattlefieldEventEnvelope[] = [];
		const subSeen: BattlefieldEventEnvelope[] = [];
		const unsubLive = rt.campaignEventLog.subscribeLive((e) => liveSeen.push(e));
		const sub = rt.campaignEventLog.subscribeCampaign(camp.id, seqBefore, {
			onBatch: (b) => subSeen.push(...b.events),
			onSnapshotRequired: () => {
				throw new Error("Unexpected snapshot required");
			},
		});

		expect(() =>
			rt.campaignEventLog.commitAndPublish((append) => {
				const sec = makeSector(camp.id, "sec-fail", "src/fail", "active");
				rt.store.upsertSector(camp.id, sec);
				append(camp.id, "sector.state", { sector: sec });
				throw new Error("injected_commit_failure");
			}),
		).toThrow("injected_commit_failure");

		unsubLive();
		sub.unsubscribe();

		expect(rt.store.listSectors(camp.id)).toHaveLength(0);
		expect(rt.campaignEventLog.getCursor(camp.id).latestSeq).toBe(seqBefore);
		expect(liveSeen).toHaveLength(0);
		expect(subSeen).toHaveLength(0);
	});

	it("2. Allocates independent 1..N contiguous per-campaign sequences and isolates streams across two campaigns", async () => {
		const root = makeTempDir("rts-t2c-iso-");
		const rt = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		activeRuntimes.push(rt);

		const campA = rt.coordinator.createCampaign({ goal: "Campaign A" });
		const campB = rt.coordinator.createCampaign({ goal: "Campaign B" });

		// Initial campaign.state should start at seq 1 in each campaign independently.
		expect(rt.campaignEventLog.getCursor(campA.id).latestSeq).toBe(1);
		expect(rt.campaignEventLog.getCursor(campB.id).latestSeq).toBe(1);

		const deliveredA: BattlefieldEventEnvelope[] = [];
		const deliveredB: BattlefieldEventEnvelope[] = [];
		const handleA = rt.campaignEventLog.subscribeCampaign(campA.id, 0, {
			onBatch: (b) => deliveredA.push(...b.events),
			onSnapshotRequired: () => {},
		});
		const handleB = rt.campaignEventLog.subscribeCampaign(campB.id, 0, {
			onBatch: (b) => deliveredB.push(...b.events),
			onSnapshotRequired: () => {},
		});
		await Promise.all([handleA.replayDone, handleB.replayDone]);

		for (let i = 0; i < 4; i += 1) {
			rt.campaignEventLog.publish(campA.id, "terminal.available", { streamId: `a-${i}` });
			rt.campaignEventLog.publish(campB.id, "terminal.available", { streamId: `b-${i}` });
		}
		handleA.unsubscribe();
		handleB.unsubscribe();

		expect(deliveredA.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
		expect(deliveredA.every((e) => e.campaignId === campA.id)).toBe(true);
		expect(deliveredB.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
		expect(deliveredB.every((e) => e.campaignId === campB.id)).toBe(true);
	});

	it("3. Handles watermark H paged replay with live events on both sides of H and subscribeAfter AsyncIterable", async () => {
		const root = makeTempDir("rts-t2c-wm-");
		let injectOnYield: (() => void) | undefined;

		const rt = createRtsKernelRuntime({
			campaignsRoot: join(root, "data"),
			eventReplayPageSize: 4,
			campaignEventLogTestHooks: {
				onReplayPageYield: async () => {
					if (injectOnYield) {
						const fn = injectOnYield;
						injectOnYield = undefined;
						fn();
					}
				},
			},
		});
		activeRuntimes.push(rt);

		const camp = rt.coordinator.createCampaign({ goal: "Watermark campaign" });
		for (let i = 2; i <= 15; i += 1) {
			rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: `pre-${i}` });
		}
		expect(rt.campaignEventLog.getCursor(camp.id).latestSeq).toBe(15);

		// While page 1 (seqs 4..7) yields before page 2 (seqs 8..11), publish live events 16..18 above H=15!
		injectOnYield = () => {
			rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "live-16" });
			rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "live-17" });
			rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "live-18" });
		};

		const batches: CampaignEventBatch[] = [];
		const resyncs: CampaignSnapshotRequiredFrame[] = [];
		const handle = rt.campaignEventLog.subscribeCampaign(camp.id, 3, {
			onBatch: (batch) => batches.push(batch),
			onSnapshotRequired: (frame) => resyncs.push(frame),
		});
		await handle.replayDone;

		// Publish 1 more after switching to live.
		rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "live-19" });
		handle.unsubscribe();

		expect(resyncs).toHaveLength(0);
		const allSeqs = batches.flatMap((b) => b.events.map((e) => e.seq));
		expect(allSeqs).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
		expect(batches.filter((b) => b.replay).flatMap((b) => b.events.map((e) => e.seq))).toEqual([
			4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
		]);
		expect(batches.filter((b) => !b.replay).flatMap((b) => b.events.map((e) => e.seq))).toEqual([16, 17, 18, 19]);

		// Exercise subscribeAfter AsyncIterable across backlog + live + clean break.
		const asyncSeqs: number[] = [];
		const iterPromise = (async () => {
			for await (const frame of rt.campaignEventLog.subscribeAfter(camp.id, 15)) {
				if (frame.kind === "campaign.snapshot.required") break;
				for (const ev of frame.events) {
					asyncSeqs.push(ev.seq);
				}
				if (asyncSeqs.includes(20)) break;
			}
		})();
		await new Promise((r) => setTimeout(r, 30));
		rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "live-20" });
		await iterPromise;
		expect(asyncSeqs).toEqual([16, 17, 18, 19, 20]);
	});

	it("4. Emits all 5 SnapshotRequired reasons: invalid_cursor, future_cursor, retention_gap, buffer_overflow, and internal sequence_gap", async () => {
		const root = makeTempDir("rts-t2c-reasons-");
		let pauseAfterPage = false;
		let resumePage: (() => void) | undefined;

		const rt = createRtsKernelRuntime({
			campaignsRoot: join(root, "data"),
			eventReplayPageSize: 3,
			maxEventSubscriberBuffer: 2,
			campaignEventLogTestHooks: {
				onReplayPageYield: async () => {
					if (pauseAfterPage) {
						await new Promise<void>((resolvePause) => {
							resumePage = resolvePause;
						});
					}
				},
			},
		});
		activeRuntimes.push(rt);
		const camp = rt.coordinator.createCampaign({ goal: "Gap detection campaign" });
		for (let i = 2; i <= 10; i += 1) {
			rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: `s-${i}` });
		}

		// 4A. invalid_cursor
		const invalidFrames: CampaignSnapshotRequiredFrame[] = [];
		rt.campaignEventLog.subscribeCampaign(camp.id, -1, {
			onBatch: () => {},
			onSnapshotRequired: (f) => invalidFrames.push(f),
		});
		expect(invalidFrames).toHaveLength(1);
		expect(invalidFrames[0]!.reason).toBe("invalid_cursor");

		// 4B. future_cursor
		const futureFrames: CampaignSnapshotRequiredFrame[] = [];
		rt.campaignEventLog.subscribeCampaign(camp.id, 999, {
			onBatch: () => {},
			onSnapshotRequired: (f) => futureFrames.push(f),
		});
		expect(futureFrames).toHaveLength(1);
		expect(futureFrames[0]!.reason).toBe("future_cursor");

		// 4C. buffer_overflow (liveBuffer > maxSubscriberBuffer=2 while replay paused after page 1)
		pauseAfterPage = true;
		const overflowFrames: CampaignSnapshotRequiredFrame[] = [];
		const overflowHandle = rt.campaignEventLog.subscribeCampaign(camp.id, 0, {
			onBatch: () => {},
			onSnapshotRequired: (f) => overflowFrames.push(f),
		});
		await new Promise((r) => setTimeout(r, 30));
		rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "flood-1" });
		rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "flood-2" });
		rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "flood-3" });
		pauseAfterPage = false;
		resumePage?.();
		await overflowHandle.replayDone;
		expect(overflowFrames).toHaveLength(1);
		expect(overflowFrames[0]!.reason).toBe("buffer_overflow");

		// 4D. retention_gap after pruning
		rt.campaignEventLog.pruneRetention(camp.id, 4);
		const retentionFrames: CampaignSnapshotRequiredFrame[] = [];
		rt.campaignEventLog.subscribeCampaign(camp.id, 2, {
			onBatch: () => {},
			onSnapshotRequired: (f) => retentionFrames.push(f),
		});
		expect(retentionFrames).toHaveLength(1);
		expect(retentionFrames[0]!.reason).toBe("retention_gap");

		// 4E. internal sequence_gap (missing row inside retained sequence window)
		const dbFile = join(root, "data", "rts-kernel.sqlite");
		const directDb = new DatabaseSync(dbFile);
		const latest = rt.campaignEventLog.getCursor(camp.id).latestSeq;
		// Delete an internal event seq in the middle of retained events [latest - 2].
		directDb.prepare("DELETE FROM events WHERE campaign_id = ? AND campaign_seq = ?").run(camp.id, latest - 1);
		directDb.close();

		const seqGapFrames: CampaignSnapshotRequiredFrame[] = [];
		const deliveredBeforeGap: number[] = [];
		const gapHandle = rt.campaignEventLog.subscribeCampaign(camp.id, latest - 3, {
			onBatch: (b) => deliveredBeforeGap.push(...b.events.map((e) => e.seq)),
			onSnapshotRequired: (f) => seqGapFrames.push(f),
		});
		await gapHandle.replayDone;
		expect(seqGapFrames).toHaveLength(1);
		expect(seqGapFrames[0]!.reason).toBe("sequence_gap");
		expect(deliveredBeforeGap).toEqual([latest - 2]);
	});

	it("5. Computes exact-once ModuleTelemetry, null unavailable usage, verified-only repairs, and deep snapshot replay parity", () => {
		const root = makeTempDir("rts-t2c-telemetry-");
		const rt = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		activeRuntimes.push(rt);

		const camp = rt.coordinator.createCampaign({ goal: "Telemetry & replay parity" });
		const baseline = rt.coordinator.getSnapshot(camp.id)!;
		const baseSeq = baseline.seq;
		expect(baseline.campaignId).toBe(camp.id);
		expect(baseline.seq).toBe(baseline.lastSeq);
		expect(baseline.modules).toEqual([]);

		// Emit sequence of real mutations + atomic events inside commitAndPublish
		rt.campaignEventLog.commitAndPublish((append) => {
			const secA = makeSector(camp.id, "sec-ui", "src/ui", "active");
			const secB = makeSector(camp.id, "sec-cli", "src/cli", "active");
			rt.store.upsertSector(camp.id, secA);
			append(camp.id, "sector.state", { sector: secA });
			const modA = rt.store.getModuleTelemetry(camp.id, "sec-ui");
			if (modA) append(camp.id, "module.telemetry", { module: modA });

			rt.store.upsertSector(camp.id, secB);
			append(camp.id, "sector.state", { sector: secB });
			const modB = rt.store.getModuleTelemetry(camp.id, "sec-cli");
			if (modB) append(camp.id, "module.telemetry", { module: modB });
		});

		// Record usage sample on sec-ui, plus duplicate providerCallId (must deduplicate!).
		const firstInserted = rt.store.recordCampaignUsageSample({
			campaignId: camp.id,
			sectorId: "sec-ui",
			attemptId: "att-ui-1",
			phase: "build",
			memberId: "blue-ui",
			providerId: "openai",
			modelId: "gpt-5",
			inputTokens: 1000,
			cacheReadTokens: 3000,
			cacheWriteTokens: 0,
			outputTokens: 250,
			totalTokens: 4250,
			costUsd: 0.015,
			durationMs: 850,
			providerCallId: "att-ui-1:call-1",
			usageAvailable: true,
		});
		const dupInserted = rt.store.recordCampaignUsageSample({
			campaignId: camp.id,
			sectorId: "sec-ui",
			attemptId: "att-ui-1",
			phase: "build",
			memberId: "blue-ui",
			providerId: "openai",
			modelId: "gpt-5",
			inputTokens: 9999,
			cacheReadTokens: 9999,
			cacheWriteTokens: 0,
			outputTokens: 9999,
			totalTokens: 29997,
			costUsd: 9.99,
			durationMs: 5000,
			providerCallId: "att-ui-1:call-1",
			usageAvailable: true,
		});
		expect(firstInserted).toBe(true);
		expect(dupInserted).toBe(false);

		// Record unavailable usage sample on sec-cli (elapsedMs tracked, token/cost/cache remain null).
		rt.store.recordCampaignUsageSample({
			campaignId: camp.id,
			sectorId: "sec-cli",
			attemptId: "att-cli-1",
			phase: "build",
			memberId: "external-cli",
			providerId: "cli",
			modelId: "codex-cli",
			inputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
			costUsd: 0,
			durationMs: 420,
			providerCallId: "att-cli-1:call-1",
			usageAvailable: false,
		});

		rt.campaignEventLog.commitAndPublish((append) => {
			append(camp.id, "usage.changed", {
				usage: rt.store.getCampaignUsageSummary(camp.id),
				sectorUsage: rt.store.getSectorUsageMap(camp.id),
				phaseUsage: rt.store.getPhaseUsageMap(camp.id),
				turnUsage: rt.store.getTurnUsageMap(camp.id),
			});
			append(camp.id, "module.telemetry", { module: rt.store.getModuleTelemetry(camp.id, "sec-ui")! });
			append(camp.id, "module.telemetry", { module: rt.store.getModuleTelemetry(camp.id, "sec-cli")! });
		});

		// Findings across two waves with duplicate fingerprint fp-1 (counted once) and unique fp-2.
		rt.campaignEventLog.commitAndPublish((append) => {
			const f1 = rt.store.upsertFinding(
				makeFinding({
					campaignId: camp.id,
					findingId: "fnd-1",
					sectorId: "sec-ui",
					fingerprint: "fp-1",
					revision: 1,
				}),
			);
			const f1r2 = rt.store.upsertFinding(
				makeFinding({
					campaignId: camp.id,
					findingId: "fnd-2",
					sectorId: "sec-ui",
					fingerprint: "fp-1",
					revision: 2,
				}),
			);
			const f2 = rt.store.upsertFinding(
				makeFinding({
					campaignId: camp.id,
					findingId: "fnd-3",
					sectorId: "sec-ui",
					fingerprint: "fp-2",
					revision: 2,
				}),
			);
			append(camp.id, "finding.changed", { finding: f1 });
			append(camp.id, "finding.changed", { finding: f1r2 });
			append(camp.id, "finding.changed", { finding: f2 });
			append(camp.id, "module.telemetry", { module: rt.store.getModuleTelemetry(camp.id, "sec-ui")! });
		});

		let modUi = rt.store.getModuleTelemetry(camp.id, "sec-ui")!;
		expect(modUi.bugsFound).toBe(2);
		expect(modUi.bugsRepaired).toBe(0);

		// Verify fp-1 repaired only after both fp-1 rows transition to repaired.
		rt.campaignEventLog.commitAndPublish((append) => {
			rt.store.markFindingsStatus(camp.id, ["fnd-1", "fnd-2"], "repaired");
			const updated = rt.store
				.listFindings(camp.id)
				.filter((f) => f.findingId === "fnd-1" || f.findingId === "fnd-2");
			for (const f of updated) append(camp.id, "finding.changed", { finding: f });
			rt.store.recordSectorChangedFiles(camp.id, "sec-ui", ["src/ui/Card.tsx", "src/ui/index.ts"]);
			const revCampaign = rt.store.updateCampaignRevision(camp.id, 2);
			append(camp.id, "revision.published", {
				revision: 2,
				sectorId: "sec-ui",
				changedFiles: ["src/ui/Card.tsx", "src/ui/index.ts"],
			});
			append(camp.id, "campaign.state", { status: revCampaign.status, campaign: revCampaign });
			const nextSecA = makeSector(camp.id, "sec-ui", "src/ui", "completed");
			rt.store.upsertSector(camp.id, nextSecA);
			append(camp.id, "sector.state", { sector: nextSecA });
			append(camp.id, "module.telemetry", { module: rt.store.getModuleTelemetry(camp.id, "sec-ui")! });
		});

		modUi = rt.store.getModuleTelemetry(camp.id, "sec-ui")!;
		expect(modUi).toEqual({
			campaignId: camp.id,
			moduleId: "sec-ui",
			status: "completed",
			elapsedMs: 850,
			inputTokens: 1000,
			outputTokens: 250,
			cachedInputTokens: 3000,
			cacheEligibleInputTokens: 4000,
			cacheHitPct: 75,
			costUsd: 0.015,
			bugsFound: 2,
			bugsRepaired: 1,
			changedFiles: ["src/ui/Card.tsx", "src/ui/index.ts"],
		});

		const modCli = rt.store.getModuleTelemetry(camp.id, "sec-cli")!;
		expect(modCli).toEqual({
			campaignId: camp.id,
			moduleId: "sec-cli",
			status: "active",
			elapsedMs: 420,
			inputTokens: null,
			outputTokens: null,
			cachedInputTokens: null,
			cacheEligibleInputTokens: null,
			cacheHitPct: null,
			costUsd: null,
			bugsFound: 0,
			bugsRepaired: 0,
			changedFiles: [],
		});

		// Verify replay parity against authoritative getSnapshot(camp.id) at the exact same seq!
		const deltaEvents = rt.store.listEventsAfter(camp.id, baseSeq);
		const replayed = applyCampaignEventsToSnapshot(baseline, deltaEvents);
		const authoritative = rt.coordinator.getSnapshot(camp.id)!;
		expect(replayed).toEqual(authoritative);
	});

	it("6. Integrates HTTP WS resync, KernelHost duplicate drop, sequence_gap & retention_gap recovery, and rollback IPC flow", async () => {
		const root = makeTempDir("rts-t2c-host-");
		const mountDir = join(root, "mount");
		const dataDir = join(root, "data");
		mkdirSync(mountDir, { recursive: true });
		writeFileSync(join(mountDir, "app.txt"), "base-v0\n", "utf8");

		const rt = createRtsKernelRuntime({
			campaignsRoot: dataDir,
			eventRetentionCap: 20,
			eventReplayPageSize: 5,
		});
		activeRuntimes.push(rt);

		const wsMount = rt.threadRuntime.mountWorkspace(mountDir);
		const camp = rt.coordinator.createCampaign({
			goal: "Mounted host resync test",
			workspaceId: wsMount.workspaceId,
		});

		// Stage rev 1 and apply to mount so rollback IPC works cleanly.
		writeFileSync(join(camp.workspaceDir, "app.txt"), "rev-1\n", "utf8");
		rt.store.updateCampaignRevision(camp.id, 1);
		rt.store.updateCampaignStatus(camp.id, "completed");
		await rt.coordinator.applyCampaignToMount(camp.id, { operationId: "op-apply-1" });
		expect(readFileSync(join(mountDir, "app.txt"), "utf8")).toBe("rev-1\n");

		const controlServer = await startControlPlaneServer(
			{
				store: rt.store,
				publisher: rt.publisher,
				barracks: rt.barracks,
				keyStore: rt.keyStore,
				coordinator: rt.coordinator,
				threadRuntime: rt.threadRuntime,
				decisionGate: rt.decisionGate,
				previewManager: rt.previewManager,
				ecosystemRegistry: rt.ecosystemRegistry,
				ecosystemStore: rt.ecosystemStore,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok" },
		);
		activeClosers.push(() => controlServer.close());

		// Also verify invalid_cursor directly via WS query string.
		const badWs = await openWs(
			`ws://127.0.0.1:${controlServer.port}/v1/campaigns/${encodeURIComponent(camp.id)}/events?token=tok&after=bogus`,
		);
		await badWs.closedPromise;
		expect(badWs.frames).toHaveLength(1);
		expect((badWs.frames[0] as CampaignSnapshotRequiredFrame).reason).toBe("invalid_cursor");

		// Fault-injecting HTTP+WS proxy server to exercise duplicate drop, sequence_gap, retention_gap & snapshot resync!
		let duplicateNextEvent = false;
		let injectSeqGapNext = false;
		let forwardToRetentionGap = false;
		const proxyHttp = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const bodyBuf = Buffer.concat(chunks);
			const fwdHeaders = { ...req.headers };
			delete fwdHeaders.host;
			const upstreamRes = await fetch(`http://127.0.0.1:${controlServer.port}${req.url ?? "/"}`, {
				method: req.method,
				headers: fwdHeaders as Record<string, string>,
				...(req.method !== "GET" && req.method !== "HEAD" && bodyBuf.length > 0 ? { body: bodyBuf } : {}),
			});
			const respText = await upstreamRes.text();
			res.writeHead(upstreamRes.status, {
				"content-type": upstreamRes.headers.get("content-type") ?? "application/json",
			});
			res.end(respText);
		});
		const proxyWss = new WebSocketServer({ noServer: true });
		proxyHttp.on("upgrade", (req, socket, head) => {
			proxyWss.handleUpgrade(req, socket, head, (clientWs) => {
				if (forwardToRetentionGap) {
					forwardToRetentionGap = false;
					clientWs.send(
						JSON.stringify({
							v: 1,
							kind: "campaign.snapshot.required",
							campaignId: camp.id,
							reason: "retention_gap",
							requestedAfterSeq: 0,
							minAvailableSeq: rt.campaignEventLog.getCursor(camp.id).latestSeq,
							latestSeq: rt.campaignEventLog.getCursor(camp.id).latestSeq,
							at: new Date().toISOString(),
						}),
					);
					clientWs.close(1000, "retention_gap");
					return;
				}
				const upstream = new WebSocket(`ws://127.0.0.1:${controlServer.port}${req.url ?? "/"}`);
				upstream.on("message", (buf) => {
					const txt = buf.toString("utf8");
					const parsed = JSON.parse(txt) as { kind?: string; seq?: number };
					if (injectSeqGapNext && typeof parsed.seq === "number") {
						injectSeqGapNext = false;
						clientWs.send(JSON.stringify({ ...parsed, seq: parsed.seq + 5 }));
						return;
					}
					clientWs.send(txt);
					if (duplicateNextEvent && parsed.kind === "terminal.available") {
						duplicateNextEvent = false;
						clientWs.send(txt);
					}
				});
				clientWs.on("close", () => {
					if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
						upstream.close();
					}
				});
				upstream.on("close", (code, reason) => {
					if (clientWs.readyState === WebSocket.OPEN) {
						clientWs.close(code === 1005 ? 1000 : code, reason);
					}
				});
			});
		});

		await new Promise<void>((r) => proxyHttp.listen(0, "127.0.0.1", () => r()));
		activeClosers.push(async () => {
			await new Promise<void>((r) => proxyWss.close(() => r()));
			await new Promise<void>((r) => proxyHttp.close(() => r()));
		});
		const proxyPort = (proxyHttp.address() as { port: number }).port;

		const receivedEvents: BattlefieldEventEnvelope[] = [];
		const snapshotReplacements: Array<{ reason: string; seq: number }> = [];
		const statuses: Array<{ status: string; reason?: string }> = [];

		const host = new KernelHost({
			appRoot: resolve("apps/rts-desktop"),
			dataDir,
			vaultFile: join(root, "vault.json"),
			onCampaignEvent: (frame) => {
				if (frame.kind === "campaign.snapshot.replace") {
					snapshotReplacements.push({ reason: frame.reason, seq: frame.snapshot.seq });
					return;
				}
				if (frame.kind === "campaign.snapshot.required") return;
				receivedEvents.push(frame);
			},
			onCampaignStreamStatus: (st) => {
				statuses.push({ status: st.status, ...(st.reason ? { reason: st.reason } : {}) });
			},
		});
		host.port = proxyPort;
		host.authToken = "tok";
		activeClosers.push(async () => {
			host.unsubscribeCampaign();
		});

		// Subscribe starting at latestSeq so only newly injected events stream across proxy.
		const startSeq = rt.campaignEventLog.getCursor(camp.id).latestSeq;
		host.subscribeCampaign(camp.id, startSeq);
		await new Promise((r) => setTimeout(r, 80));

		// 6A: Duplicate event must be deduplicated cleanly by KernelHost.
		duplicateNextEvent = true;
		const dupSeqEvent = rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "dup-check" });
		const dupDeadline = Date.now() + 4_000;
		while (Date.now() < dupDeadline && !receivedEvents.some((e) => e.seq === dupSeqEvent.seq)) {
			await new Promise((r) => setTimeout(r, 20));
		}
		await new Promise((r) => setTimeout(r, 40));
		expect(receivedEvents.filter((e) => e.seq === dupSeqEvent.seq)).toHaveLength(1);

		// 6B: Sequence gap triggers KernelHost auto-resync via /v1/campaigns/:id/snapshot!
		injectSeqGapNext = true;
		rt.campaignEventLog.publish(camp.id, "terminal.available", { streamId: "missed-before-gap" });
		const gapDeadline = Date.now() + 6_000;
		while (Date.now() < gapDeadline && !snapshotReplacements.some((s) => s.reason === "sequence_gap")) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(snapshotReplacements.some((s) => s.reason === "sequence_gap")).toBe(true);
		expect(statuses.some((s) => s.status === "resyncing" && s.reason === "sequence_gap")).toBe(true);

		// Wait for host resubscription after sequence_gap snapshot replace.
		await new Promise((r) => setTimeout(r, 100));

		// 6C: Retention gap triggers KernelHost snapshot replacement & resubscribe from snapshot.seq.
		forwardToRetentionGap = true;
		host.subscribeCampaign(camp.id, 0);
		const retDeadline = Date.now() + 6_000;
		while (Date.now() < retDeadline && !snapshotReplacements.some((s) => s.reason === "retention_gap")) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(snapshotReplacements.some((s) => s.reason === "retention_gap")).toBe(true);

		// 6D: Verify rollback preview & confirm IPC path via KernelHost and live campaign.rolled_back delivery!
		await new Promise((r) => setTimeout(r, 100));
		const revs = rt.coordinator.listCampaignMountRevisions(camp.id, { activeOnly: true });
		expect(revs).toHaveLength(1);
		const preview = await host.previewCampaignRollback(camp.id, revs[0]!.applyId);
		expect(preview.kind).toBe("ready");
		if (preview.kind !== "ready") throw new Error("Expected ready rollback preview");
		const receipt = await host.rollbackCampaign(camp.id, preview.previewId, "op-rb-host-1");
		expect(receipt.rolledBackApplyIds).toEqual([revs[0]!.applyId]);
		expect(readFileSync(join(mountDir, "app.txt"), "utf8")).toBe("base-v0\n");

		const rbDeadline = Date.now() + 4_000;
		while (Date.now() < rbDeadline && !receivedEvents.some((e) => e.kind === "campaign.rolled_back")) {
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(receivedEvents.some((e) => e.kind === "campaign.rolled_back")).toBe(true);
	});
});
