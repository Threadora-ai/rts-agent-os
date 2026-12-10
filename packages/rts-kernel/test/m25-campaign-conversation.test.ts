import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	BarracksRegistry,
	CampaignCoordinator,
	CommanderDecisionGate,
	classifyFollowUpIntent,
	createDefaultSquadPreset,
	EconomyPowerGovernor,
	MineLeaseStore,
	RuntimeKeyStore,
	SqliteStore,
	startControlPlaneServer,
	type WorkerAssignment,
	type WorkerRunner,
	WorkspacePublisher,
} from "@rts/kernel";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		try {
			rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// Best-effort Windows temp cleanup
		}
	}
});

describe("Milestone 2.5: Conversation-First Telemetry, Migration & Smart Multi-Turn Follow-Up", () => {
	it("classifies CN/EN questions, write requests, and ambiguous prompts fail-closed", () => {
		expect(classifyFollowUpIntent("为什么蹄子悬空？")).toBe("question");
		expect(classifyFollowUpIntent("这轮一共花了多少 token，红军发现了什么 bug")).toBe("question");
		expect(classifyFollowUpIntent("Explain why the crank rotated off-center?")).toBe("question");

		expect(classifyFollowUpIntent("只修踏板位置，不要动背景")).toBe("change");
		expect(classifyFollowUpIntent("把湖面水波纹改柔和一些")).toBe("change");
		expect(classifyFollowUpIntent("Fix the pedal alignment")).toBe("change");
		expect(classifyFollowUpIntent("看看还能不能再优化一下细节")).toBe("change");
		expect(classifyFollowUpIntent("踏板位置")).toBe("change");
	});

	it("migrates legacy usage table without turn_id, synthesizes initial turn, computes phaseUsage without double counting, and keeps negative Fog signed", () => {
		const root = makeTempDir("rts-m25-mig-");
		const dbPath = join(root, "legacy-m2.sqlite");

		const legacyDb = new DatabaseSync(dbPath);
		legacyDb.exec(`
			CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE campaigns (
				id TEXT PRIMARY KEY, goal TEXT NOT NULL, preset_id TEXT NOT NULL,
				max_tokens INTEGER NOT NULL, max_cost_usd REAL NOT NULL, max_concurrency INTEGER NOT NULL,
				default_provider_id TEXT NOT NULL, default_model_id TEXT NOT NULL,
				require_blueprint_approval INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 0, workspace_dir TEXT NOT NULL,
				error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			);
			CREATE TABLE campaign_usage_samples (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				campaign_id TEXT NOT NULL,
				sector_id TEXT,
				attempt_id TEXT NOT NULL,
				phase TEXT NOT NULL,
				member_id TEXT NOT NULL,
				provider_id TEXT NOT NULL,
				model_id TEXT NOT NULL,
				input_tokens INTEGER NOT NULL,
				cache_read_tokens INTEGER NOT NULL,
				cache_write_tokens INTEGER NOT NULL,
				output_tokens INTEGER NOT NULL,
				total_tokens INTEGER NOT NULL,
				cost_usd REAL NOT NULL,
				duration_ms INTEGER,
				generation_ms INTEGER,
				timed_output_tokens INTEGER,
				created_at TEXT NOT NULL
			);
			INSERT INTO campaigns VALUES ('cmp_m2_old', 'Old pony SVG goal', 'rts-opc-standard-v1', 200000, 1.0, 3, 'deepseek', 'deepseek-chat', 0, 'completed', 2, '${join(root, "ws").replace(/\\/g, "\\\\")}', NULL, '2026-12-08T10:00:00.000Z', '2026-12-08T10:01:30.000Z');
			INSERT INTO campaign_usage_samples (campaign_id, sector_id, attempt_id, phase, member_id, provider_id, model_id, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens, cost_usd, duration_ms, generation_ms, timed_output_tokens, created_at)
			VALUES
				('cmp_m2_old', NULL, 'recon-1', 'recon', 'blue-scout', 'deepseek', 'deepseek-chat', 400, 1000, 0, 300, 1700, 0.0005, 1500, 1000, 300, '2026-12-08T10:00:05.000Z'),
				('cmp_m2_old', 'sec-pony', 'sec-pony-1', 'build', 'blue-builder-core', 'deepseek', 'deepseek-chat', 1000, 9000, 0, 2000, 12000, 0.0030, 5000, 4000, 2000, '2026-12-08T10:00:25.000Z'),
				('cmp_m2_old', NULL, 'red-1', 'red_review', 'red-tester', 'deepseek', 'deepseek-chat', 800, 3000, 0, 400, 4200, 0.0012, 2000, 900, 400, '2026-12-08T10:00:40.000Z');
		`);
		legacyDb.close();

		const store = new SqliteStore(dbPath);
		try {
			const governor = new EconomyPowerGovernor(store);
			const reconRes = governor.reserve({
				campaignId: "cmp_m2_old",
				workerId: "blue-scout",
				sectorId: "recon",
				estimatedTokens: 2000,
				estimatedCostUsd: 0.001,
				workerSharePct: 25,
			});
			governor.settle(reconRes.reservationId, 1700, 0.0005);
			store.recordFogMetric({
				campaignId: "cmp_m2_old",
				sectorId: "sec-pony",
				attemptId: "sec-pony-1",
				turnIndex: 1,
				scopedBytes: 4000,
				scopedFiles: 1,
				scopedEstimatedTokens: 1000,
				baselineBytes: 4800,
				baselineFiles: 2,
				baselineEstimatedTokens: 1200,
				baselineExceedsWindow: false,
				modelContextWindow: 128000,
				savedBytes: 800,
				savedEstimatedTokens: 200,
				savingsPct: 16.67,
				tokenizerProvenance: "char_bytes_heuristic_v1",
				payloadDigest: "abc",
				createdAt: "2026-12-08T10:00:20.000Z",
			});

			const snap = store.getSnapshot("cmp_m2_old");
			expect(snap).toBeDefined();
			expect(snap!.usage?.totalTokens).toBe(17900);
			expect(snap!.usage?.totalCostUsd).toBe(0.0047);
			expect(snap!.phaseUsage?.recon?.totalTokens).toBe(1700);
			expect(snap!.phaseUsage?.build?.totalTokens).toBe(12000);
			expect(snap!.phaseUsage?.red_review?.totalTokens).toBe(4200);
			expect(snap!.sectorUsage?.["sec-pony"]?.totalTokens).toBe(12000);
			// Negative fog when recon (1700) exceeds gross saved (200)
			expect(snap!.fog.netSavedEstimatedTokens).toBe(-1500);
			expect(snap!.fog.netSavingsPct).toBeLessThan(0);
			// Initial turn synthesized read-only without persisting extra rows
			expect(snap!.turns).toHaveLength(1);
			expect(snap!.turns![0].intent).toBe("initial");
			expect(snap!.turns![0].text).toBe("Old pony SVG goal");
			expect(store.listCampaignTurns("cmp_m2_old")).toHaveLength(0);
		} finally {
			store.close();
		}
	});

	it("supports multi-turn read-only Q&A, pre-write confirmation gate, switch-to-question, idempotency, and incremental change turns over HTTP", async () => {
		const root = makeTempDir("rts-m25-turns-");
		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(root, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"), store);
		let coordRef: CampaignCoordinator | undefined;
		const emit = (env: any) => coordRef?.emit(env);
		const leaseStore = new MineLeaseStore(store, emit);
		const publisher = new WorkspacePublisher(store, leaseStore, emit);
		const governor = new EconomyPowerGovernor(store, emit);
		const decisionGate = new CommanderDecisionGate(store, emit);

		let buildVersion = 0;
		const mockWorker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					store.recordCampaignUsageSample({
						campaignId: assignment.campaignId,
						turnId: assignment.turnId,
						attemptId: assignment.attemptId,
						phase: "recon",
						memberId: assignment.member.id,
						providerId: "deepseek",
						modelId: "deepseek-chat",
						inputTokens: 100,
						cacheReadTokens: 200,
						cacheWriteTokens: 0,
						outputTokens: 50,
						totalTokens: 350,
						costUsd: 0.0001,
						durationMs: 120,
						generationMs: 90,
						timedOutputTokens: 50,
					});
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-pony",
									name: "Pony Canvas",
									role: "builder",
									objective: "Build or update pony.html",
									dependsOn: [],
									readRoots: ["pony.html"],
									writeRoots: ["pony.html"],
								},
							],
						}),
						totalTokens: 350,
						totalCostUsd: 0.0001,
					};
				}

				if (assignment.phase === "build") {
					buildVersion += 1;
					const wheelRadius = buildVersion === 1 ? 40 : 54;
					mkdirSync(assignment.stagingDir, { recursive: true });
					writeFileSync(
						join(assignment.stagingDir, "pony.html"),
						[
							"<!doctype html><html><body>",
							`<svg viewBox="0 0 800 500">`,
							'<rect x="0" y="0" width="800" height="300" fill="#bae6fd"/>',
							'<rect x="0" y="300" width="800" height="200" fill="#0284c7"/>',
							`<circle cx="280" cy="290" r="${wheelRadius}" stroke="#111" fill="none"/>`,
							`<circle cx="480" cy="290" r="${wheelRadius}" stroke="#111" fill="none"/>`,
							"</svg><footer>Generated by RTS-Agent</footer></body></html>",
						].join("\n"),
						"utf8",
					);
					store.recordCampaignUsageSample({
						campaignId: assignment.campaignId,
						sectorId: assignment.sector.sectorId,
						turnId: assignment.turnId,
						attemptId: assignment.attemptId,
						phase: "build",
						memberId: assignment.member.id,
						providerId: "deepseek",
						modelId: "deepseek-chat",
						inputTokens: 200,
						cacheReadTokens: 800,
						cacheWriteTokens: 0,
						outputTokens: 180,
						totalTokens: 1180,
						costUsd: 0.0004,
						durationMs: 300,
						generationMs: 240,
						timedOutputTokens: 180,
					});
					return {
						status: "completed",
						assistantText: `Built v${buildVersion}`,
						totalTokens: 1180,
						totalCostUsd: 0.0004,
					};
				}

				if (assignment.phase === "qa") {
					store.recordCampaignUsageSample({
						campaignId: assignment.campaignId,
						turnId: assignment.turnId,
						attemptId: assignment.attemptId,
						phase: "qa",
						memberId: assignment.member.id,
						providerId: "deepseek",
						modelId: "deepseek-chat",
						inputTokens: 150,
						cacheReadTokens: 600,
						cacheWriteTokens: 0,
						outputTokens: 90,
						totalTokens: 840,
						costUsd: 0.0002,
						durationMs: 180,
						generationMs: 140,
						timedOutputTokens: 90,
					});
					return {
						status: "completed",
						assistantText: `只读分析完成：当前版本为 v${buildVersion}，车轮半径 r=40。`,
						totalTokens: 840,
						totalCostUsd: 0.0002,
					};
				}

				return {
					status: "completed",
					assistantText: JSON.stringify({ findings: [] }),
					totalTokens: 50,
					totalCostUsd: 0,
				};
			},
		};

		coordRef = new CampaignCoordinator({
			campaignsRoot,
			store,
			leaseStore,
			publisher,
			governor,
			barracks,
			keyStore,
			decisionGate,
			enableLlmRedCritic: false,
			workerFactory: () => mockWorker,
		});

		const server = await startControlPlaneServer(
			{ store, publisher, barracks, keyStore, coordinator: coordRef, decisionGate },
			{ host: "127.0.0.1", port: 0, authToken: "tok-m25" },
		);
		const headers = { Authorization: "Bearer tok-m25", "Content-Type": "application/json" };

		const waitForCondition = async (fn: () => boolean, timeoutMs = 4000): Promise<void> => {
			const start = Date.now();
			while (Date.now() - start < timeoutMs) {
				if (fn()) return;
				await new Promise((r) => setTimeout(r, 25));
			}
			throw new Error("Timed out waiting for async campaign turn completion");
		};

		try {
			const draftCmp = coordRef.createCampaign({
				goal: "Unstarted draft campaign",
				enableLlmRedCritic: false,
			});
			const draftFollowUpRes = await fetch(`${server.baseUrl}/v1/campaigns/${draftCmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "为什么还没开始？" }),
			});
			expect(draftFollowUpRes.status).toBe(409);
			expect(store.listCampaignTurns(draftCmp.id)).toHaveLength(0);

			const cmp = coordRef.createCampaign({
				goal: "Draw pony riding bicycle on lake SVG",
				enableLlmRedCritic: false,
			});
			const first = await coordRef.startCampaign(cmp.id);
			expect(first.status).toBe("completed");
			expect(first.revision).toBe(1);

			// 1. Read-only Q&A turn runs immediately without altering files or revision
			const qaRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "为什么车轮半径设成 40？", clientTurnId: "ct-qa-1", expectedBaseRevision: 1 }),
			});
			expect(qaRes.status).toBe(202);
			const qaBody = (await qaRes.json()) as { turn: { turnId: string; intent: string }; idempotentReplay: boolean };
			expect(qaBody.turn.intent).toBe("question");
			expect(qaBody.idempotentReplay).toBe(false);

			// Duplicate clientTurnId replays idempotently
			const replayRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "为什么车轮半径设成 40？", clientTurnId: "ct-qa-1", expectedBaseRevision: 1 }),
			});
			expect(replayRes.status).toBe(200);
			const replayBody = (await replayRes.json()) as { turn: { turnId: string }; idempotentReplay: boolean };
			expect(replayBody.turn.turnId).toBe(qaBody.turn.turnId);
			expect(replayBody.idempotentReplay).toBe(true);

			await waitForCondition(() => store.getCampaignTurn(qaBody.turn.turnId)?.status === "completed");
			const doneQa = store.getCampaignTurn(qaBody.turn.turnId)!;
			expect(doneQa.assistantResponse).toContain("只读分析完成");
			expect(store.getCampaign(cmp.id)?.revision).toBe(1);

			// 2. Ambiguous / write request enters awaiting_confirmation and blocks concurrent turn with 409
			const ambigRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "看看还能不能再优化", clientTurnId: "ct-ambig" }),
			});
			expect(ambigRes.status).toBe(202);
			const ambigBody = (await ambigRes.json()) as { turn: { turnId: string; status: string } };
			expect(ambigBody.turn.status).toBe("awaiting_confirmation");

			const conflictWhilePending = await fetch(`${server.baseUrl}/v1/campaigns/${cmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "另一句话" }),
			});
			expect(conflictWhilePending.status).toBe(409);

			// Switch ambiguous turn to read-only analysis
			const switchRes = await fetch(
				`${server.baseUrl}/v1/campaigns/${cmp.id}/turns/${ambigBody.turn.turnId}/confirm`,
				{ method: "POST", headers, body: JSON.stringify({ action: "switch_to_question" }) },
			);
			expect(switchRes.status).toBe(200);
			await waitForCondition(() => store.getCampaignTurn(ambigBody.turn.turnId)?.status === "completed");
			expect(store.getCampaign(cmp.id)?.revision).toBe(1);

			// 3. Stale expectedBaseRevision rejected with 409
			const staleRevRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "为什么？", expectedBaseRevision: 0 }),
			});
			expect(staleRevRes.status).toBe(409);

			// 4. Write turn confirmed -> increments revision to rev-2 and updates deliverable
			const editRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "把车轮半径改大到 54", clientTurnId: "ct-edit-1", expectedBaseRevision: 1 }),
			});
			expect(editRes.status).toBe(202);
			const editBody = (await editRes.json()) as { turn: { turnId: string; status: string } };
			expect(editBody.turn.status).toBe("awaiting_confirmation");

			const confirmRes = await fetch(
				`${server.baseUrl}/v1/campaigns/${cmp.id}/turns/${editBody.turn.turnId}/confirm`,
				{ method: "POST", headers, body: JSON.stringify({ action: "confirm_write" }) },
			);
			expect(confirmRes.status).toBe(200);

			await waitForCondition(() => store.getCampaignTurn(editBody.turn.turnId)?.status === "completed");
			const updatedCampaign = store.getCampaign(cmp.id)!;
			expect(updatedCampaign.revision).toBe(2);
			expect(readFileSync(join(updatedCampaign.workspaceDir, "pony.html"), "utf8")).toContain('r="54"');
			const snapAfter = coordRef.getSnapshot(cmp.id)!;
			expect(snapAfter.turns).toHaveLength(4);
			expect(snapAfter.phaseUsage?.qa?.steps).toBe(2);
			expect(snapAfter.phaseUsage?.recon?.steps).toBe(2);
			expect(snapAfter.phaseUsage?.build?.steps).toBe(2);
			expect(snapAfter.turnUsage?.[qaBody.turn.turnId]?.totalTokens).toBe(840);
			expect(snapAfter.turnUsage?.[ambigBody.turn.turnId]?.totalTokens).toBe(840);

			// 5. Pending write confirmation turns 409 if revision drifted after confirmation was requested, while cancel stays allowed
			const pendingDriftedRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmp.id}/turns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text: "把湖水颜色调深一点" }),
			});
			expect(pendingDriftedRes.status).toBe(202);
			const pendingDrifted = (await pendingDriftedRes.json()) as { turn: { turnId: string } };
			store.updateCampaignRevision(cmp.id, 3);
			const staleConfirmRes = await fetch(
				`${server.baseUrl}/v1/campaigns/${cmp.id}/turns/${pendingDrifted.turn.turnId}/confirm`,
				{ method: "POST", headers, body: JSON.stringify({ action: "confirm_write" }) },
			);
			expect(staleConfirmRes.status).toBe(409);
			const cancelDriftedRes = await fetch(
				`${server.baseUrl}/v1/campaigns/${cmp.id}/turns/${pendingDrifted.turn.turnId}/confirm`,
				{ method: "POST", headers, body: JSON.stringify({ action: "cancel" }) },
			);
			expect(cancelDriftedRes.status).toBe(200);
		} finally {
			await server.close();
			store.close();
		}
	});

	it("enforces QA budget exhaustion, recovers interrupted turns on restart, and retries failed incremental turns", async () => {
		const root = makeTempDir("rts-m25-edge-");
		const campaignsRoot = join(root, "campaigns");
		const dbPath = join(root, "kernel.sqlite");

		// Part A: Budget exhaustion blocks QA dispatch and marks turn failed cleanly
		{
			const store = new SqliteStore(dbPath);
			const keyStore = new RuntimeKeyStore();
			const barracks = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"), store);
			const leaseStore = new MineLeaseStore(store);
			const publisher = new WorkspacePublisher(store, leaseStore);
			const governor = new EconomyPowerGovernor(store);
			let qaWorkerCalled = 0;

			const coord = new CampaignCoordinator({
				campaignsRoot,
				store,
				leaseStore,
				publisher,
				governor,
				barracks,
				keyStore,
				enableLlmRedCritic: false,
				workerFactory: () => ({
					async run(assignment) {
						if (assignment.phase === "recon") {
							return {
								status: "completed",
								assistantText: JSON.stringify({
									sectors: [
										{
											sectorId: "sec-main",
											name: "Main",
											role: "builder",
											objective: "Write index.html",
											dependsOn: [],
											readRoots: ["index.html"],
											writeRoots: ["index.html"],
										},
									],
								}),
								totalTokens: 100,
								totalCostUsd: 0.001,
							};
						}
						if (assignment.phase === "build") {
							mkdirSync(assignment.stagingDir, { recursive: true });
							writeFileSync(join(assignment.stagingDir, "index.html"), "<h1>ok</h1>", "utf8");
							return { status: "completed", assistantText: "ok", totalTokens: 100, totalCostUsd: 0.001 };
						}
						if (assignment.phase === "qa") {
							qaWorkerCalled += 1;
							return { status: "completed", assistantText: "qa", totalTokens: 50, totalCostUsd: 0.001 };
						}
						return {
							status: "completed",
							assistantText: JSON.stringify({ findings: [] }),
							totalTokens: 0,
							totalCostUsd: 0,
						};
					},
				}),
			});

			try {
				const cmp = coord.createCampaign({
					goal: "Build page",
					maxTokens: 1000,
					maxCostUsd: 0.01,
					enableLlmRedCritic: false,
				});
				await coord.startCampaign(cmp.id);

				// Exhaust remaining token budget via a settled reservation
				const exhaustRes = governor.reserve({
					campaignId: cmp.id,
					workerId: "exhaust-test",
					sectorId: "sec-main",
					estimatedTokens: 1000,
					estimatedCostUsd: 0.005,
				});
				governor.settle(exhaustRes.reservationId, 1000, 0.005);

				const qaStarted = await coord.continueCampaign({ campaignId: cmp.id, text: "为什么花了这么多 token？" });
				const deadline = Date.now() + 3000;
				while (Date.now() < deadline) {
					const cur = store.getCampaignTurn(qaStarted.turn.turnId);
					if (cur && cur.status !== "running") break;
					await new Promise((r) => setTimeout(r, 20));
				}
				const failedQa = store.getCampaignTurn(qaStarted.turn.turnId)!;
				expect(failedQa.status).toBe("failed");
				expect(qaWorkerCalled).toBe(0);

				// Simulate an interrupted running QA turn + pending confirmation + reserved budget across restart
				store.insertCampaignTurn({
					turnId: "trn_interrupted_qa",
					campaignId: cmp.id,
					turnIndex: 9,
					intent: "question",
					detectedIntent: "question",
					text: "进程重启前未完的提问",
					baseRevision: 1,
					status: "running",
					createdAt: new Date().toISOString(),
				});
				store.insertCampaignTurn({
					turnId: "trn_pending_confirm",
					campaignId: cmp.id,
					turnIndex: 10,
					intent: "change",
					detectedIntent: "change",
					text: "把标题改成红色",
					baseRevision: 1,
					status: "awaiting_confirmation",
					createdAt: new Date().toISOString(),
				});
				store.insertReservation({
					reservationId: "res_orphan_qa",
					campaignId: cmp.id,
					workerId: "blue-scout",
					sectorId: "trn_interrupted_qa",
					estimatedTokens: 200,
					estimatedCostUsd: 0.001,
					actualTokens: null,
					actualCostUsd: null,
					status: "reserved",
					createdAt: new Date().toISOString(),
				});
			} finally {
				store.close();
			}
		}

		// Part B: Reopen DB and verify recovery + retrying failed incremental turn preserves turn-1
		{
			const store = new SqliteStore(dbPath);
			const keyStore = new RuntimeKeyStore();
			const barracks = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"), store);
			const leaseStore = new MineLeaseStore(store);
			const publisher = new WorkspacePublisher(store, leaseStore);
			const governor = new EconomyPowerGovernor(store);
			try {
				const recoveredQa = store.getCampaignTurn("trn_interrupted_qa")!;
				expect(recoveredQa.status).toBe("failed");
				expect(recoveredQa.completedAt).toBeTruthy();

				const preservedPending = store.getCampaignTurn("trn_pending_confirm")!;
				expect(preservedPending.status).toBe("awaiting_confirmation");
				expect(store.getReservation("res_orphan_qa")?.status).toBe("released");

				// Inject a new campaign whose incremental change turn fails once then succeeds on retry via startCampaign
				let failSecondBuildOnce = true;
				const seenGoals: string[] = [];
				const coord2 = new CampaignCoordinator({
					campaignsRoot,
					store,
					leaseStore,
					publisher,
					governor,
					barracks,
					keyStore,
					enableLlmRedCritic: false,
					workerFactory: () => ({
						async run(assignment) {
							if (assignment.phase === "recon") {
								seenGoals.push(assignment.goal);
								return {
									status: "completed",
									assistantText: JSON.stringify({
										sectors: [
											{
												sectorId: "sec-box",
												name: "Box",
												role: "builder",
												objective: "Write box.html",
												dependsOn: [],
												readRoots: ["box.html"],
												writeRoots: ["box.html"],
											},
										],
									}),
									totalTokens: 50,
									totalCostUsd: 0.0001,
								};
							}
							if (assignment.phase === "build") {
								if (seenGoals.length >= 2 && failSecondBuildOnce) {
									failSecondBuildOnce = false;
									return {
										status: "failed",
										assistantText: "",
										totalTokens: 10,
										totalCostUsd: 0,
										errorMessage: "Simulated build error",
									};
								}
								mkdirSync(assignment.stagingDir, { recursive: true });
								writeFileSync(
									join(assignment.stagingDir, "box.html"),
									seenGoals.length >= 2 ? "<div>v2</div>" : "<div>v1</div>",
									"utf8",
								);
								return { status: "completed", assistantText: "ok", totalTokens: 80, totalCostUsd: 0.0002 };
							}
							return {
								status: "completed",
								assistantText: JSON.stringify({ findings: [] }),
								totalTokens: 0,
								totalCostUsd: 0,
							};
						},
					}),
				});

				const c2 = coord2.createCampaign({ goal: "Initial v1 box", enableLlmRedCritic: false });
				await coord2.startCampaign(c2.id);
				const turn2 = await coord2.continueCampaign({ campaignId: c2.id, text: "把 box 改成 v2 版本" });
				await coord2.resolveFollowUpTurn(c2.id, turn2.turn.turnId, "confirm_write");
				const deadline = Date.now() + 4000;
				while (Date.now() < deadline) {
					const t = store.getCampaignTurn(turn2.turn.turnId);
					if (t && t.status !== "running") break;
					await new Promise((r) => setTimeout(r, 20));
				}
				expect(store.getCampaignTurn(turn2.turn.turnId)?.status).toBe("failed");

				const retried = await coord2.startCampaign(c2.id);
				expect(retried.status).toBe("completed");
				expect(store.getCampaignTurn(turn2.turn.turnId)?.status).toBe("completed");
				const turnsAfter = store.listCampaignTurns(c2.id);
				expect(turnsAfter[0]?.intent).toBe("initial");
				expect(turnsAfter[0]?.text).toBe("Initial v1 box");
				expect(turnsAfter[0]?.status).toBe("completed");
				expect(seenGoals[seenGoals.length - 1]).toContain("把 box 改成 v2 版本");
			} finally {
				store.close();
			}
		}
	});
});
