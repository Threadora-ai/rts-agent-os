import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createRtsKernelRuntime,
	readHighestRtsGitRevisionTag,
	SqliteStore,
	type ThreadApprovalCard,
} from "../src/index.ts";

const tempDirs: string[] = [];
const spawnedChildren: Array<{ pid: number; kill: () => void }> = [];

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
			// Ignore already exited test child.
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

describe("T1-A-02: Boot-Time Crash Recovery & Reconciliation", () => {
	it("recovers orphaned active state, expires pending prompts, revokes leases, releases reserved-only ledger, syncs git tags, skips live PIDs, and stays idempotent", async () => {
		const root = makeTempDir("rts-rec-");
		const dbPath = join(root, "kernel.sqlite");
		const repoDir = join(root, "mounted-repo");
		const campDeadWs = join(root, "camp-dead-ws");
		const campLiveWs = join(root, "camp-live-ws");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(campDeadWs, { recursive: true });
		mkdirSync(campLiveWs, { recursive: true });

		execFileSync("git", ["init"], { cwd: campDeadWs, windowsHide: true });
		execFileSync("git", ["config", "user.name", "RTS Test"], { cwd: campDeadWs, windowsHide: true });
		execFileSync("git", ["config", "user.email", "rts@example.com"], { cwd: campDeadWs, windowsHide: true });
		writeFileSync(join(campDeadWs, "index.js"), "console.log(1);\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: campDeadWs, windowsHide: true });
		execFileSync("git", ["commit", "-m", "init"], { cwd: campDeadWs, windowsHide: true });
		execFileSync("git", ["tag", "-f", "rts-rev-3", "HEAD"], { cwd: campDeadWs, windowsHide: true });

		const liveProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
			stdio: "ignore",
			windowsHide: true,
		});
		const livePid = liveProc.pid!;
		spawnedChildren.push({ pid: livePid, kill: () => liveProc.kill("SIGKILL") });

		const seedStore = new SqliteStore(dbPath, { skipInitialReconcile: true });
		try {
			const now = new Date().toISOString();
			seedStore.upsertWorkspace({
				workspaceId: "ws_rec",
				name: "mounted-repo",
				rootPath: repoDir,
				kind: "folder",
				isDirty: false,
				createdAt: now,
				updatedAt: now,
			});

			const baseUsage = {
				turns: 1,
				userTurns: 1,
				assistantSteps: 1,
				inputTokens: 10,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				outputTokens: 5,
				totalTokens: 15,
				cacheHitPct: 0,
				cacheMissedTokens: 10,
				cacheMissedCostUsd: 0.001,
				totalCostUsd: 0.001,
			};

			seedStore.createThread({
				threadId: "thr_dead",
				workspaceId: "ws_rec",
				title: "Dead Thread",
				sessionType: "normal",
				strategy: "only",
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "deepseek",
				mainModelId: "deepseek-chat",
				subProviderId: "deepseek",
				subModelId: "deepseek-chat",
				workingDir: repoDir,
				sessionFile: join(root, "s-dead.jsonl"),
				status: "waiting_approval",
				version: 2,
				ownerId: "crashed-host",
				ownerPid: 999_999_991,
				runPhase: "waiting_approval",
				usage: baseUsage,
				createdAt: now,
				updatedAt: now,
			});

			seedStore.createThread({
				threadId: "thr_live",
				workspaceId: "ws_rec",
				title: "Live Thread",
				sessionType: "normal",
				strategy: "only",
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "deepseek",
				mainModelId: "deepseek-chat",
				subProviderId: "deepseek",
				subModelId: "deepseek-chat",
				workingDir: repoDir,
				sessionFile: join(root, "s-live.jsonl"),
				status: "running",
				version: 2,
				ownerId: "live-host",
				ownerPid: livePid,
				runPhase: "running",
				usage: baseUsage,
				createdAt: now,
				updatedAt: now,
			});

			const makeApproval = (decisionId: string, threadId: string): ThreadApprovalCard => ({
				decisionId,
				threadId,
				kind: "shell_command",
				title: "Approval",
				summary: "Run test",
				command: "npm test",
				options: [
					{ id: "allow_once", label: "Allow", effect: "once" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});
			seedStore.saveThreadApproval(makeApproval("apr_dead", "thr_dead"));
			seedStore.saveThreadApproval(makeApproval("apr_live", "thr_live"));

			seedStore.createCampaign(
				{
					v: 1,
					id: "cmp_dead",
					goal: "Build thing",
					presetId: "default",
					workspaceId: "ws_rec",
					maxTokens: 10000,
					maxCostUsd: 5,
					maxConcurrency: 2,
					defaultProviderId: "deepseek",
					defaultModelId: "deepseek-chat",
					createdAt: now,
				},
				campDeadWs,
			);
			seedStore.updateCampaignStatus("cmp_dead", "running");
			seedStore.updateCampaignRevision("cmp_dead", 1);
			seedStore.setCampaignRuntimeOwnership("cmp_dead", {
				ownerId: "crashed-host",
				ownerPid: 999_999_992,
				runPhase: "running",
			});
			seedStore.insertCampaignTurn({
				turnId: "trn_dead_1",
				campaignId: "cmp_dead",
				turnIndex: 1,
				intent: "initial",
				detectedIntent: "change",
				text: "Build thing",
				baseRevision: 1,
				status: "running",
				createdAt: now,
			});
			seedStore.insertLease({
				leaseId: "lease_dead",
				campaignId: "cmp_dead",
				runId: "run_1",
				sectorId: "sec_1",
				canonicalRoots: ["src"],
				fenceToken: seedStore.nextFenceToken(),
				issuedAtMs: Date.now(),
				expiresAtMs: Date.now() + 60_000,
				revoked: false,
			});
			seedStore.insertReservation({
				reservationId: "res_settled",
				campaignId: "cmp_dead",
				workerId: "w1",
				sectorId: "sec_1",
				estimatedTokens: 100,
				estimatedCostUsd: 0.05,
				actualTokens: 80,
				actualCostUsd: 0.04,
				status: "settled",
				createdAt: now,
				settledAt: now,
			});
			seedStore.insertReservation({
				reservationId: "res_dangling",
				campaignId: "cmp_dead",
				workerId: "w2",
				sectorId: "sec_2",
				estimatedTokens: 500,
				estimatedCostUsd: 0.25,
				actualTokens: null,
				actualCostUsd: null,
				status: "reserved",
				createdAt: now,
			});
			seedStore.insertDecision({
				decisionId: "dec_dead",
				campaignId: "cmp_dead",
				kind: "blueprint_approval",
				title: "Approve",
				summary: "Approve",
				expectedRevision: 1,
				actionDigest: "abc",
				options: [{ id: "approve_blueprint", label: "Approve", effect: "run" }],
				status: "pending",
				createdAt: now,
			});

			seedStore.createCampaign(
				{
					v: 1,
					id: "cmp_live",
					goal: "Live build",
					presetId: "default",
					workspaceId: "ws_rec",
					maxTokens: 10000,
					maxCostUsd: 5,
					maxConcurrency: 2,
					defaultProviderId: "deepseek",
					defaultModelId: "deepseek-chat",
					createdAt: now,
				},
				campLiveWs,
			);
			seedStore.updateCampaignStatus("cmp_live", "running");
			seedStore.setCampaignRuntimeOwnership("cmp_live", {
				ownerId: "live-host",
				ownerPid: livePid,
				runPhase: "running",
			});
			seedStore.insertLease({
				leaseId: "lease_live",
				campaignId: "cmp_live",
				runId: "run_live",
				sectorId: "sec_1",
				canonicalRoots: ["src"],
				fenceToken: seedStore.nextFenceToken(),
				issuedAtMs: Date.now(),
				expiresAtMs: Date.now() + 60_000,
				revoked: false,
			});
		} finally {
			seedStore.close();
		}

		// Boot kernel runtime (runs boot reconciliation with real git tag reader before serving).
		const runtime = createRtsKernelRuntime({ campaignsRoot: root, dbPath });
		try {
			const r1 = runtime.reconciliationReport;
			expect(r1.recoveredThreads).toEqual(["thr_dead"]);
			expect(r1.skippedLivePidThreads).toEqual(["thr_live"]);
			expect(r1.recoveredCampaigns).toEqual(["cmp_dead"]);
			expect(r1.skippedLivePidCampaigns).toEqual(["cmp_live"]);
			expect(r1.expiredThreadApprovals).toBe(1);
			expect(r1.expiredCampaignDecisions).toBe(1);
			expect(r1.revokedLeases).toBe(1);
			expect(r1.releasedBudgetReservations).toBe(1);
			expect(r1.syncedGitRevisionCampaigns).toEqual([
				{ campaignId: "cmp_dead", previousRevision: 1, syncedRevision: 3 },
			]);

			const thrDead = runtime.store.getThread("thr_dead")!;
			expect(thrDead.status).toBe("interrupted");
			expect(thrDead.runPhase).toBe("recovered");
			expect(thrDead.ownerPid).toBeUndefined();
			expect(thrDead.recoveryNote).toBeTruthy();

			const thrDeadApps = runtime.store.listThreadApprovals("thr_dead");
			expect(thrDeadApps[0].status).toBe("expired");
			const thrLiveApps = runtime.store.listThreadApprovals("thr_live");
			expect(thrLiveApps[0].status).toBe("pending");
			expect(runtime.store.getThread("thr_live")!.status).toBe("running");

			const cmpDead = runtime.store.getCampaign("cmp_dead")!;
			expect(cmpDead.status).toBe("interrupted");
			expect(cmpDead.runPhase).toBe("recovered");
			expect(cmpDead.ownerPid).toBeUndefined();
			expect(cmpDead.revision).toBe(3);

			const budgetTotals = runtime.store.getBudgetTotals("cmp_dead");
			expect(budgetTotals.committedTokens).toBe(80);
			expect(budgetTotals.committedCostUsd).toBe(0.04);
			expect(budgetTotals.reservedTokens).toBe(0);
			expect(runtime.store.listLeases("cmp_dead", true)).toHaveLength(0);
			expect(runtime.store.listDecisions("cmp_dead")[0].status).toBe("expired");
			expect(runtime.store.listCampaignTurns("cmp_dead")[0].status).toBe("failed");

			// Live campaign stays untouched
			expect(runtime.store.getCampaign("cmp_live")!.status).toBe("running");
			expect(runtime.store.listLeases("cmp_live", true)).toHaveLength(1);

			// Second reconciliation pass is strictly idempotent and tolerates throwing Git readers
			const r2 = runtime.store.reconcileOrphanedRuntimeState({
				workspaceGitTagReader: readHighestRtsGitRevisionTag,
			});
			expect(r2.recoveredThreads).toEqual([]);
			expect(r2.recoveredCampaigns).toEqual([]);
			expect(r2.expiredThreadApprovals).toBe(0);
			expect(r2.expiredCampaignDecisions).toBe(0);
			expect(r2.revokedLeases).toBe(0);
			expect(r2.releasedBudgetReservations).toBe(0);
			expect(r2.syncedGitRevisionCampaigns).toEqual([]);

			runtime.store.updateCampaignRevision("cmp_dead", 9);
			const diverged1 = runtime.store.reconcileOrphanedRuntimeState({
				workspaceGitTagReader: (dir) => {
					if (dir === campLiveWs) throw new Error("Simulated slow/broken git reader");
					return readHighestRtsGitRevisionTag(dir);
				},
			});
			expect(diverged1.syncedGitRevisionCampaigns).toEqual([]);
			const cmpAhead1 = runtime.store.getCampaign("cmp_dead")!;
			expect(cmpAhead1.recoveryNote).toContain("Git 标签版本落后");
			const updatedAt1 = cmpAhead1.updatedAt;
			await new Promise((r) => setTimeout(r, 20));
			runtime.store.reconcileOrphanedRuntimeState({
				workspaceGitTagReader: readHighestRtsGitRevisionTag,
			});
			expect(runtime.store.getCampaign("cmp_dead")!.updatedAt).toBe(updatedAt1);

			// Recovered campaign can accept follow-up turns cleanly
			const resumedTurn = await runtime.coordinator.continueCampaign({
				campaignId: "cmp_dead",
				text: "请继续完善页面布局",
			});
			expect(resumedTurn.turn.status).toBe("awaiting_confirmation");
		} finally {
			await runtime.close();
		}
	});
});
