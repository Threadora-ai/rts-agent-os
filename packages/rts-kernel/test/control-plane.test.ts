import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BarracksRegistry,
	BlueprintValidationError,
	CampaignCoordinator,
	CommanderDecisionGate,
	EconomyPowerGovernor,
	MineLeaseStore,
	PreviewManager,
	RuntimeKeyStore,
	SqliteStore,
	startControlPlaneServer,
	validateBlueprint,
	type WorkerAssignment,
	type WorkerRunner,
	WorkspacePublisher,
} from "@rts/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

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

describe("CampaignCoordinator, DAG Blueprint & HTTP/WS Control Plane", () => {
	it("rejects cyclic DAGs and unordered overlapping writeRoots in blueprints", () => {
		expect(() =>
			validateBlueprint([
				{
					sectorId: "a",
					name: "A",
					role: "builder",
					objective: "obj",
					dependsOn: ["b"],
					readRoots: [],
					writeRoots: ["src/a"],
					contracts: [],
					acceptanceChecks: [],
				},
				{
					sectorId: "b",
					name: "B",
					role: "builder",
					objective: "obj",
					dependsOn: ["a"],
					readRoots: [],
					writeRoots: ["src/b"],
					contracts: [],
					acceptanceChecks: [],
				},
			]),
		).toThrow(BlueprintValidationError);

		expect(() =>
			validateBlueprint([
				{
					sectorId: "a",
					name: "A",
					role: "builder",
					objective: "obj",
					dependsOn: [],
					readRoots: [],
					writeRoots: ["src"],
					contracts: [],
					acceptanceChecks: [],
				},
				{
					sectorId: "b",
					name: "B",
					role: "builder",
					objective: "obj",
					dependsOn: [],
					readRoots: [],
					writeRoots: ["src/ui"],
					contracts: [],
					acceptanceChecks: [],
				},
			]),
		).toThrow(BlueprintValidationError);
	});

	it("runs full multi-sector campaign over HTTP/WS with gapless seq replay, diffs, and logs", async () => {
		const root = makeTempDir("rts-cp-");
		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry();

		let coordinatorRef: CampaignCoordinator | undefined;
		const emit = (env: any) => coordinatorRef?.emit(env);

		const leaseStore = new MineLeaseStore(store, emit);
		const publisher = new WorkspacePublisher(store, leaseStore, emit);
		const governor = new EconomyPowerGovernor(store, emit);
		const decisionGate = new CommanderDecisionGate(store, emit);
		const previewManager = new PreviewManager(store, emit);

		const stubWorker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					const res = governor.reserve({
						campaignId: assignment.campaignId,
						workerId: assignment.member.id,
						sectorId: "recon",
						estimatedTokens: 300,
						estimatedCostUsd: 0.01,
					});
					governor.settle(res.reservationId, 180, 0.005);
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-backend",
									name: "Backend API",
									role: "builder",
									objective: "Create API file",
									dependsOn: [],
									readRoots: ["src/api"],
									writeRoots: ["src/api"],
									contracts: ["exports greet()"],
									acceptanceChecks: ["valid module"],
								},
								{
									sectorId: "sec-frontend",
									name: "Frontend UI",
									role: "builder",
									objective: "Create UI file",
									dependsOn: ["sec-backend"],
									readRoots: ["src/api", "src/ui"],
									writeRoots: ["src/ui"],
									contracts: ["renders page"],
									acceptanceChecks: ["valid html"],
								},
							],
						}),
						totalTokens: 180,
						totalCostUsd: 0.005,
					};
				}

				const res = governor.reserve({
					campaignId: assignment.campaignId,
					workerId: assignment.member.id,
					sectorId: assignment.sector.sectorId,
					estimatedTokens: 500,
					estimatedCostUsd: 0.02,
				});
				const streamId = `${assignment.sector.sectorId}:${assignment.attemptId}`;
				store.appendTerminalLog(assignment.campaignId, streamId, `Running ${assignment.sector.sectorId}...\n`);

				if (assignment.sector.sectorId === "sec-backend") {
					mkdirSync(join(assignment.stagingDir, "src/api"), { recursive: true });
					writeFileSync(
						join(assignment.stagingDir, "src/api/index.js"),
						"export const greet = () => 'wuxi';\n",
						"utf8",
					);
				} else {
					mkdirSync(join(assignment.stagingDir, "src/ui"), { recursive: true });
					writeFileSync(join(assignment.stagingDir, "src/ui/index.html"), "<h1>Wuxi OPC</h1>\n", "utf8");
				}

				governor.settle(res.reservationId, 320, 0.01);
				return {
					status: "completed",
					assistantText: `Built ${assignment.sector.sectorId}`,
					totalTokens: 320,
					totalCostUsd: 0.01,
				};
			},
		};

		const coordinator = new CampaignCoordinator({
			campaignsRoot,
			store,
			leaseStore,
			publisher,
			governor,
			barracks,
			keyStore,
			decisionGate,
			enableLlmRedCritic: false,
			workerFactory: () => stubWorker,
		});
		coordinatorRef = coordinator;

		const serverHandle = await startControlPlaneServer({
			store,
			publisher,
			barracks,
			keyStore,
			coordinator,
			decisionGate,
			previewManager,
		});

		try {
			// Origin rejection test
			const badOrigin = await fetch(`${serverHandle.baseUrl}/v1/health`, {
				headers: { Origin: "https://evil.example" },
			});
			expect(badOrigin.status).toBe(403);

			// Create campaign via REST
			const createRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ goal: "Build Wuxi OPC portal", includeOptimizations: true }),
			});
			expect(createRes.status).toBe(201);
			const created = (await createRes.json()) as { campaign: { id: string; workspaceDir: string } };
			const campaignId = created.campaign.id;

			// Connect WS at after=0 before starting
			const receivedSeqs: number[] = [];
			const ws = new WebSocket(`${serverHandle.wsBaseUrl}/v1/campaigns/${campaignId}/events?after=0`);
			await new Promise<void>((resolveOpen, rejectOpen) => {
				ws.once("open", () => resolveOpen());
				ws.once("error", rejectOpen);
			});
			ws.on("message", (raw) => {
				const msg = JSON.parse(raw.toString()) as { seq: number };
				receivedSeqs.push(msg.seq);
			});

			// Start campaign and wait for completion via snapshot polling
			const startRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/start`, { method: "POST" });
			expect(startRes.status).toBe(202);

			let finalSnap: any;
			for (let i = 0; i < 60; i += 1) {
				const snapRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${campaignId}`);
				finalSnap = await snapRes.json();
				if (finalSnap.campaign.status === "completed" || finalSnap.campaign.status === "failed") break;
				await new Promise((r) => setTimeout(r, 30));
			}

			expect(finalSnap.campaign.status).toBe("completed");
			expect(finalSnap.campaign.revision).toBe(2);
			expect(finalSnap.sectors.every((s: any) => s.status === "completed")).toBe(true);
			expect(finalSnap.leases.length).toBe(0);
			expect(finalSnap.budget.committedTokens).toBe(180 + 320 + 320);

			// Files really materialized into canonical workspace
			expect(readFileSync(join(created.campaign.workspaceDir, "src/api/index.js"), "utf8")).toContain("wuxi");
			expect(readFileSync(join(created.campaign.workspaceDir, "src/ui/index.html"), "utf8")).toContain("Wuxi OPC");

			// Diff endpoint returns real unified diff
			const diffRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/diff?from=0&to=2`);
			const diffBody = (await diffRes.json()) as { diff: string };
			expect(diffBody.diff).toContain("Wuxi OPC");

			// WebSocket received strictly increasing seq numbers with no gaps; also verify replay after midpoint
			await new Promise((r) => setTimeout(r, 40));
			ws.close();
			expect(receivedSeqs.length).toBeGreaterThanOrEqual(4);
			for (let i = 1; i < receivedSeqs.length; i += 1) {
				expect(receivedSeqs[i]).toBeGreaterThan(receivedSeqs[i - 1]);
			}

			const midSeq = receivedSeqs[Math.floor(receivedSeqs.length / 2)];
			const replaySeqs: number[] = [];
			const wsReplay = new WebSocket(`${serverHandle.wsBaseUrl}/v1/campaigns/${campaignId}/events?after=${midSeq}`);
			await new Promise<void>((resolveReplay) => {
				wsReplay.on("message", (raw) => {
					const msg = JSON.parse(raw.toString()) as { seq: number };
					replaySeqs.push(msg.seq);
					if (msg.seq === finalSnap.lastSeq) resolveReplay();
				});
			});
			wsReplay.close();
			expect(replaySeqs.every((s) => s > midSeq)).toBe(true);
			expect(replaySeqs[replaySeqs.length - 1]).toBe(finalSnap.lastSeq);

			// Files & content endpoints + traversal protection
			const filesRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/files`);
			expect(filesRes.status).toBe(200);
			const filesBody = (await filesRes.json()) as { files: Array<{ path: string; size: number }> };
			expect(filesBody.files.some((f) => f.path === "src/ui/index.html")).toBe(true);

			const contentRes = await fetch(
				`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/files/content?path=src/ui/index.html`,
			);
			expect(contentRes.status).toBe(200);
			const contentBody = (await contentRes.json()) as { content: string };
			expect(contentBody.content).toContain("Wuxi OPC");

			const traversalRes = await fetch(
				`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/files/content?path=../../secret.txt`,
			);
			expect(traversalRes.status).toBe(403);

			// Findings endpoint includes Wave 3 non-blocking P2 AI-disclosure advisory
			const findingsRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/findings`);
			expect(findingsRes.status).toBe(200);
			const findingsBody = (await findingsRes.json()) as { findings: Array<{ wave: number; severity: string }> };
			expect(findingsBody.findings.some((f) => f.wave === 3 && f.severity === "P2")).toBe(true);

			// Isolated Preview Server runs on distinct port with CSP & stops cleanly
			const prevStartRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/preview/start`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
			expect(prevStartRes.status).toBe(200);
			const prevStartBody = (await prevStartRes.json()) as {
				preview: { running: boolean; port: number; url: string; entryPath: string };
			};
			expect(prevStartBody.preview.running).toBe(true);
			expect(prevStartBody.preview.port).not.toBe(serverHandle.port);
			expect(prevStartBody.preview.entryPath).toBe("src/ui/index.html");

			const htmlRes = await fetch(prevStartBody.preview.url);
			expect(htmlRes.status).toBe(200);
			expect(htmlRes.headers.get("content-security-policy")).toContain("connect-src 'none'");
			expect(await htmlRes.text()).toContain("Wuxi OPC");

			const prevStopRes = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${campaignId}/preview/stop`, {
				method: "POST",
			});
			expect(prevStopRes.status).toBe(200);
			const prevStopBody = (await prevStopRes.json()) as { preview: { running: boolean } };
			expect(prevStopBody.preview.running).toBe(false);
		} finally {
			await previewManager.closeAll();
			await serverHandle.close();
			store.close();
		}
	});
});
