import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createRtsKernelRuntime,
	probeOwnerLockForTakeover,
	RuntimeOwnerLock,
	SqliteStore,
	StaleOwnerError,
	ThreadBusyError,
} from "../src/index.ts";

const tempDirs: string[] = [];
const spawnedChildren: Array<{ kill: () => void }> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (spawnedChildren.length > 0) {
		const child = spawnedChildren.pop();
		try {
			child?.kill();
		} catch {
			// Ignore exited child process.
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

describe("T1-B-01: SQLite Runtime Owner Lease & Generation Fencing", () => {
	it("protects live owners across two runtimes in the same process and two child processes", async () => {
		const root = makeTempDir("rts-owner-samepid-");
		const dbPath = join(root, "kernel.sqlite");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });

		const rt1 = createRtsKernelRuntime({ campaignsRoot: root, dbPath });
		const rt2 = createRtsKernelRuntime({ campaignsRoot: root, dbPath });
		try {
			expect(rt1.ownerId).not.toBe(rt2.ownerId);
			const now = new Date().toISOString();
			rt1.store.upsertWorkspace({
				workspaceId: "ws_samepid",
				name: "repo",
				rootPath: repoDir,
				kind: "folder",
				isDirty: false,
				createdAt: now,
				updatedAt: now,
			});

			const thr = rt1.threadRuntime.createThread({ workspaceId: "ws_samepid", sandboxMode: "direct" });
			const claim1 = rt1.store.claimThreadOwnership(thr.threadId, {
				ownerId: rt1.ownerId,
				ownerPid: process.pid,
				status: "running",
				runPhase: "running",
			});
			expect(claim1.ownerGeneration).toBe(1);

			const cmp = rt2.coordinator.createCampaign({ goal: "Test same PID dual runtime", workspaceId: "ws_samepid" });
			const claim2 = rt2.store.claimCampaignOwnership(cmp.id, {
				ownerId: rt2.ownerId,
				ownerPid: process.pid,
				status: "running",
				runPhase: "running",
			});
			expect(claim2.ownerGeneration).toBe(1);

			// Boot a 3rd runtime sharing the same dataRoot and DB in the SAME process: both live rows must stay untouched.
			const rt3 = createRtsKernelRuntime({ campaignsRoot: root, dbPath });
			try {
				expect(rt3.reconciliationReport.recoveredThreads).toEqual([]);
				expect(rt3.reconciliationReport.recoveredCampaigns).toEqual([]);
				expect(rt3.reconciliationReport.skippedLivePidThreads).toContain(thr.threadId);
				expect(rt3.reconciliationReport.skippedLivePidCampaigns).toContain(cmp.id);
				expect(rt3.store.getThread(thr.threadId)?.status).toBe("running");
				expect(rt3.store.getThread(thr.threadId)?.ownerGeneration).toBe(1);
				expect(rt3.store.getCampaign(cmp.id)?.status).toBe("running");
				expect(rt3.store.getCampaign(cmp.id)?.ownerGeneration).toBe(1);
			} finally {
				await rt3.close();
			}
		} finally {
			await rt2.close();
			await rt1.close();
		}
	});

	it("recovers once across racing reconcilers after child crash and blocks stale owner mutations via owner_generation", async () => {
		const root = makeTempDir("rts-owner-crash-");
		const dbPath = join(root, "kernel.sqlite");
		const locksDir = join(root, "locks");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });

		const ownerLockModuleUrl = new URL("../src/state/owner-lock.ts", import.meta.url).href;
		const storeModuleUrl = new URL("../src/state/sqlite-store.ts", import.meta.url).href;

		const childCode = `
			import { RuntimeOwnerLock } from ${JSON.stringify(ownerLockModuleUrl)};
			import { SqliteStore } from ${JSON.stringify(storeModuleUrl)};
			const lock = RuntimeOwnerLock.acquire(${JSON.stringify(locksDir)});
			const store = new SqliteStore(${JSON.stringify(dbPath)}, { skipInitialReconcile: true });
			const now = new Date().toISOString();
			store.upsertWorkspace({
				workspaceId: "ws_child",
				name: "repo",
				rootPath: ${JSON.stringify(repoDir)},
				kind: "folder",
				isDirty: false,
				createdAt: now,
				updatedAt: now,
			});
			store.createThread({
				threadId: "thr_child",
				workspaceId: "ws_child",
				title: "Child Thread",
				sessionType: "normal",
				strategy: "auto",
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "deepseek",
				mainModelId: "deepseek-chat",
				subProviderId: "deepseek",
				subModelId: "deepseek-chat",
				workingDir: ${JSON.stringify(repoDir)},
				sessionFile: ${JSON.stringify(join(root, "child-session.jsonl"))},
				status: "idle",
				version: 1,
				usage: {
					turns: 0, userTurns: 0, assistantSteps: 0,
					inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
					totalTokens: 0, cacheHitPct: 0, cacheMissedTokens: 0, cacheMissedCostUsd: 0, totalCostUsd: 0,
				},
				createdAt: now,
				updatedAt: now,
			});
			const claimed = store.claimThreadOwnership("thr_child", {
				ownerId: lock.ownerId,
				ownerPid: process.pid,
				status: "running",
				runPhase: "running",
			});
			const cmp = store.createCampaign({
				v: 1,
				id: "cmp_child",
				goal: "Child campaign",
				presetId: "default",
				workspaceId: "ws_child",
				maxTokens: 1000,
				maxCostUsd: 1,
				maxConcurrency: 1,
				defaultProviderId: "deepseek",
				defaultModelId: "deepseek-chat",
				createdAt: now,
			}, ${JSON.stringify(repoDir)});
			store.claimCampaignOwnership("cmp_child", {
				ownerId: lock.ownerId,
				ownerPid: process.pid,
				status: "running",
				runPhase: "running",
			});
			store.close();
			process.stdout.write(JSON.stringify({ ownerId: lock.ownerId, gen: claimed.ownerGeneration }) + "\\n");
			setInterval(() => {}, 1000);
		`;

		const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		spawnedChildren.push({ kill: () => child.kill("SIGKILL") });

		const readyLine = await new Promise<{ ownerId: string; gen: number }>((resolveReady, rejectReady) => {
			let out = "";
			let err = "";
			child.stdout?.on("data", (d: Buffer) => {
				out += d.toString("utf8");
				const line = out.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
				if (line) resolveReady(JSON.parse(line));
			});
			child.stderr?.on("data", (d: Buffer) => {
				err += d.toString("utf8");
			});
			child.once("exit", (code) => {
				rejectReady(new Error(`Child exited early (${code}): ${err}`));
			});
		});
		expect(readyLine.gen).toBe(1);

		// While child is alive, a reconciler MUST see busy lock DB and skip recovery.
		const probeWhileAlive = probeOwnerLockForTakeover(locksDir, readyLine.ownerId);
		expect(probeWhileAlive.status).toBe("busy");

		const liveRt = createRtsKernelRuntime({ campaignsRoot: root, dbPath });
		try {
			expect(liveRt.reconciliationReport.recoveredThreads).toEqual([]);
			expect(liveRt.reconciliationReport.skippedLivePidThreads).toEqual(["thr_child"]);
			expect(liveRt.reconciliationReport.skippedLivePidCampaigns).toEqual(["cmp_child"]);
		} finally {
			await liveRt.close();
		}

		// Kill the child process and race two independent reconcilers in parallel.
		const exited = new Promise<void>((r) => child.once("exit", () => r()));
		child.kill("SIGKILL");
		await exited;

		const racerStore1 = new SqliteStore(dbPath, { skipInitialReconcile: true });
		const racerStore2 = new SqliteStore(dbPath, { skipInitialReconcile: true });
		try {
			const [res1, res2] = await Promise.all([
				Promise.resolve().then(() => racerStore1.reconcileOrphanedRuntimeState({ locksDir })),
				Promise.resolve().then(() => racerStore2.reconcileOrphanedRuntimeState({ locksDir })),
			]);

			const totalThreadRecoveries = res1.recoveredThreads.length + res2.recoveredThreads.length;
			const totalCampaignRecoveries = res1.recoveredCampaigns.length + res2.recoveredCampaigns.length;
			expect(totalThreadRecoveries).toBe(1);
			expect(totalCampaignRecoveries).toBe(1);

			const thrAfter = racerStore1.getThread("thr_child")!;
			const cmpAfter = racerStore1.getCampaign("cmp_child")!;
			expect(thrAfter.status).toBe("interrupted");
			expect(thrAfter.ownerId).toBeUndefined();
			expect(thrAfter.ownerGeneration).toBe(2);
			expect(cmpAfter.status).toBe("interrupted");
			expect(cmpAfter.ownerId).toBeUndefined();
			expect(cmpAfter.ownerGeneration).toBe(2);

			// Stale owner at generation 1 CANNOT mutate or release recovered rows!
			expect(
				racerStore1.updateOwnedThread("thr_child", readyLine.ownerId, 1, {
					status: "idle",
					runPhase: "idle",
				}),
			).toBe(false);
			expect(
				racerStore1.releaseOwnedThread("thr_child", readyLine.ownerId, 1, {
					status: "idle",
					runPhase: "idle",
				}),
			).toBe(false);
			expect(
				racerStore1.updateOwnedCampaign("cmp_child", readyLine.ownerId, 1, {
					status: "completed",
					runPhase: "completed",
				}),
			).toBe(false);
			expect(racerStore1.getThread("thr_child")!.status).toBe("interrupted");
			expect(racerStore1.getCampaign("cmp_child")!.status).toBe("interrupted");
		} finally {
			racerStore2.close();
			racerStore1.close();
		}
	});

	it("treats missing or corrupt lock databases on lock-backed rows as indeterminate and leaves them untouched", () => {
		const root = makeTempDir("rts-owner-indet-");
		const dbPath = join(root, "kernel.sqlite");
		const locksDir = join(root, "locks");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(locksDir, { recursive: true });

		// Valid lock DB for cleanup verification vs missing + corrupt ones
		const validTmp = RuntimeOwnerLock.acquire(locksDir, "valid-owner");
		validTmp.release();

		writeFileSync(join(locksDir, "corrupt-owner.sqlite"), "NOT A SQLITE FILE \x00\xff\x01", "utf8");

		const store = new SqliteStore(dbPath, { skipInitialReconcile: true });
		try {
			const now = new Date().toISOString();
			store.upsertWorkspace({
				workspaceId: "ws_indet",
				name: "repo",
				rootPath: repoDir,
				kind: "folder",
				isDirty: false,
				createdAt: now,
				updatedAt: now,
			});

			for (const [id, ownerId] of [
				["thr_missing_lock", "missing-lock-owner"],
				["thr_corrupt_lock", "corrupt-owner"],
				["thr_valid_lock", "valid-owner"],
			] as const) {
				store.createThread({
					threadId: id,
					workspaceId: "ws_indet",
					title: id,
					sessionType: "normal",
					strategy: "auto",
					permissionLevel: "read-write",
					sandboxMode: "direct",
					mainProviderId: "deepseek",
					mainModelId: "deepseek-chat",
					subProviderId: "deepseek",
					subModelId: "deepseek-chat",
					workingDir: repoDir,
					sessionFile: join(root, `${id}.jsonl`),
					status: "running",
					version: 1,
					ownerId,
					ownerPid: 999_999_998,
					ownerGeneration: 1,
					runPhase: "running",
					usage: {
						turns: 0,
						userTurns: 0,
						assistantSteps: 0,
						inputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						outputTokens: 0,
						totalTokens: 0,
						cacheHitPct: 0,
						cacheMissedTokens: 0,
						cacheMissedCostUsd: 0,
						totalCostUsd: 0,
					},
					createdAt: now,
					updatedAt: now,
				});
			}

			const report = store.reconcileOrphanedRuntimeState({ locksDir });
			expect(report.recoveredThreads).toEqual(["thr_valid_lock"]);
			expect(report.skippedIndeterminateThreads?.sort()).toEqual(["thr_corrupt_lock", "thr_missing_lock"]);
			expect(store.getThread("thr_missing_lock")?.status).toBe("running");
			expect(store.getThread("thr_missing_lock")?.ownerGeneration).toBe(1);
			expect(store.getThread("thr_corrupt_lock")?.status).toBe("running");
			expect(store.getThread("thr_corrupt_lock")?.ownerGeneration).toBe(1);
			expect(store.getThread("thr_valid_lock")?.status).toBe("interrupted");
			expect(store.getThread("thr_valid_lock")?.ownerGeneration).toBe(2);
		} finally {
			store.close();
		}
	});

	it("writes campaign completedAt atomically only when conditional ownership release or unowned transition succeeds", async () => {
		const root = makeTempDir("rts-cmp-atomic-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		try {
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const cmp = runtime.coordinator.createCampaign({
				goal: "Atomic metadata test",
				workspaceId: ws.workspaceId,
			});

			// Owner A claims gen 1, releases cleanly, then Owner B claims gen 2.
			const claimA = runtime.store.claimCampaignOwnership(cmp.id, {
				ownerId: "owner_A",
				ownerPid: process.pid,
				status: "running",
				runPhase: "running",
			});
			expect(
				runtime.store.releaseOwnedCampaign(cmp.id, "owner_A", claimA.ownerGeneration, {
					status: "interrupted",
					runPhase: "interrupted",
				}),
			).toBe(true);
			const claimB = runtime.store.claimCampaignOwnership(cmp.id, {
				ownerId: "owner_B",
				ownerPid: process.pid,
				status: "running",
				runPhase: "running",
			});
			expect(claimB.ownerGeneration).toBe(2);

			// Stale Owner A release at gen 1 must fail and MUST NOT write completedAt.
			expect(
				runtime.store.releaseOwnedCampaign(cmp.id, "owner_A", claimA.ownerGeneration, {
					status: "completed",
					runPhase: "completed",
					completedAt: "2026-12-08T00:00:00.000Z",
				}),
			).toBe(false);
			expect(runtime.store.getCampaignM2Meta(cmp.id)?.completedAt).toBeUndefined();

			// Coordinator setCampaignStatus rejected due to external owner must also leave completedAt untouched.
			const coordPriv = runtime.coordinator as unknown as {
				setCampaignStatus: (campaignId: string, status: string, errMsg?: string) => unknown;
			};
			expect(() => coordPriv.setCampaignStatus(cmp.id, "failed", "stale")).toThrow(/owned by owner_B/);
			expect(runtime.store.getCampaignM2Meta(cmp.id)?.completedAt).toBeUndefined();

			// Unowned transition with wrong expected generation must fail and write nothing; right generation writes completedAt atomically.
			expect(
				runtime.store.releaseOwnedCampaign(cmp.id, "owner_B", claimB.ownerGeneration, {
					status: "interrupted",
					runPhase: "interrupted",
				}),
			).toBe(true);
			expect(
				runtime.store.transitionUnownedCampaignStatus(
					cmp.id,
					1,
					"completed",
					undefined,
					"2026-12-08T01:00:00.000Z",
				),
			).toBeUndefined();
			expect(runtime.store.getCampaignM2Meta(cmp.id)?.completedAt).toBeUndefined();

			const done = runtime.store.transitionUnownedCampaignStatus(
				cmp.id,
				2,
				"completed",
				undefined,
				"2026-12-08T02:00:00.000Z",
			);
			expect(done?.status).toBe("completed");
			expect(runtime.store.getCampaignM2Meta(cmp.id)?.completedAt).toBe("2026-12-08T02:00:00.000Z");
		} finally {
			await runtime.close();
		}
	});

	it("prevents saveThread/updateThreadConfig clobber, enforces foreign deleteThread lock, and tracks unsettled non-owned closeAll campaigns", async () => {
		const root = makeTempDir("rts-cross-race-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "seed.txt"), "seed\n", "utf8");
		const dataDir = join(root, "data");
		const dbPath = join(dataDir, "rts-kernel.sqlite");
		const locksDir = join(dataDir, "locks");

		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath });
		const store2 = new SqliteStore(dbPath, { skipInitialReconcile: true });
		try {
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				title: "Initial Title",
				permissionLevel: "read-only",
				sandboxMode: "direct",
			});

			// createThread rejects duplicate ID rather than overwriting existing row.
			expect(() => runtime.store.createThread(thr)).toThrow();

			// Simulate stale read -> external store2 claims -> stale updateUnownedThreadConfig loses without clobbering claim.
			const staleRead = runtime.store.getThread(thr.threadId)!;
			const claim2 = store2.claimThreadOwnership(thr.threadId, {
				ownerId: "external_owner_B",
				ownerPid: process.pid,
				status: "running",
				runPhase: "running",
			});
			expect(
				runtime.store.updateUnownedThreadConfig(
					thr.threadId,
					{ version: staleRead.version, ownerGeneration: staleRead.ownerGeneration ?? 0 },
					{
						title: "Stale Clobber",
						strategy: staleRead.strategy,
						permissionLevel: "full-access",
						mainProviderId: staleRead.mainProviderId,
						mainModelId: staleRead.mainModelId,
						subProviderId: staleRead.subProviderId,
						subModelId: staleRead.subModelId,
						thinkingLevel: staleRead.thinkingLevel ?? "medium",
						subThinkingLevel: staleRead.subThinkingLevel ?? "off",
						updatedAt: new Date().toISOString(),
					},
				),
			).toBeUndefined();
			const afterRace = store2.getThread(thr.threadId)!;
			expect(afterRace.ownerId).toBe("external_owner_B");
			expect(afterRace.ownerGeneration).toBe(claim2.ownerGeneration);
			expect(afterRace.title).toBe("Initial Title");

			// updateThreadConfig, public saveThread, and deleteThread all reject while foreign runtime holds ownership.
			expect(() => runtime.threadRuntime.updateThreadConfig(thr.threadId, { title: "Blocked" })).toThrow(
				ThreadBusyError,
			);
			expect(() => runtime.store.saveThread({ ...staleRead, title: "SaveThread Clobber" })).toThrow();
			await expect(runtime.threadRuntime.deleteThread(thr.threadId)).rejects.toThrow(ThreadBusyError);
			const afterSaveClobberAttempt = store2.getThread(thr.threadId)!;
			expect(afterSaveClobberAttempt.ownerId).toBe("external_owner_B");
			expect(afterSaveClobberAttempt.status).toBe("running");
			expect(afterSaveClobberAttempt.title).toBe("Initial Title");

			// Release foreign ownership -> deleteThread acquires deletion claim and deletes cleanly.
			expect(
				store2.releaseOwnedThread(thr.threadId, "external_owner_B", claim2.ownerGeneration, {
					status: "idle",
					runPhase: "idle",
				}),
			).toBe(true);
			const staleBeforeDelete = runtime.store.getThread(thr.threadId)!;
			expect(await runtime.threadRuntime.deleteThread(thr.threadId)).toBe(true);
			expect(runtime.store.getThread(thr.threadId)).toBeUndefined();
			expect(() => runtime.store.saveThread({ ...staleBeforeDelete, title: "Resurrected" })).toThrow(
				StaleOwnerError,
			);
			expect(runtime.store.getThread(thr.threadId)).toBeUndefined();
			expect(await runtime.threadRuntime.deleteThread(thr.threadId)).toBe(false);

			// CampaignCoordinator.closeAll() tracks unsettled runningCampaigns even if ownedCampaignGenerations has no entry!
			const cmp = runtime.coordinator.createCampaign({ goal: "Unowned running drain", workspaceId: ws.workspaceId });
			let releaseRun!: () => void;
			const runGate = new Promise<void>((r) => {
				releaseRun = r;
			});
			const coordPriv = runtime.coordinator as unknown as {
				runningCampaigns: Map<string, { controller: AbortController; promise: Promise<void> }>;
			};
			coordPriv.runningCampaigns.set(cmp.id, { controller: new AbortController(), promise: runGate });

			store2.close();
			await expect(runtime.close()).rejects.toThrow(/Incomplete kernel shutdown/);
			expect(probeOwnerLockForTakeover(locksDir, runtime.ownerId).status).toBe("busy");

			releaseRun();
			const waitDeadline = Date.now() + 3_000;
			let lockStatus = "";
			while (Date.now() < waitDeadline) {
				const probe = probeOwnerLockForTakeover(locksDir, runtime.ownerId);
				if (probe.status === "acquired") probe.release();
				if (probe.status === "missing" || probe.status === "acquired") {
					lockStatus = probe.status;
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(["missing", "acquired"]).toContain(lockStatus);
		} finally {
			try {
				store2.close();
			} catch {
				// Already closed above.
			}
		}
	});

	it("releases SQLite store and owner lease cleanly when createRtsKernelRuntime fails during late subsystem construction", () => {
		const root = makeTempDir("rts-startup-rollback-");
		const dataDir = join(root, "data");
		const locksDir = join(dataDir, "locks");
		const dbPath = join(dataDir, "rts-kernel.sqlite");
		mkdirSync(dataDir, { recursive: true });
		// Force ThreadRuntime constructor failure (threads path occupied by regular file) AFTER SqliteStore + reconcile succeed!
		writeFileSync(join(dataDir, "threads"), "NOT_A_DIR", "utf8");

		expect(() => createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath })).toThrow();

		// Lock directory must NOT retain a leaked open RuntimeOwnerLock or SQLite handle!
		const freshLock = RuntimeOwnerLock.acquire(locksDir);
		const freshStore = new SqliteStore(dbPath, { skipInitialReconcile: true, ownerLease: freshLock, locksDir });
		freshStore.close();
		freshLock.release();
	});
});
