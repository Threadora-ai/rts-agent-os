import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BarracksRegistry,
	type BattlefieldEventEnvelope,
	buildScopedSectorPrompt,
	CampaignCoordinator,
	CommanderDecisionGate,
	collectCorpusStats,
	EconomyPowerGovernor,
	MineLeaseStore,
	type ProjectBuildingRecord,
	RedBlueArena,
	RuntimeKeyStore,
	type SectorBlueprint,
	SqliteStore,
	startControlPlaneServer,
	type WorkerAssignment,
	type WorkerRunner,
	WorkspacePublisher,
} from "@rts/kernel";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { computeIsometricLayout } from "../../../apps/rts-desktop/src/renderer/components/rts/isometric-layout.ts";
import { startDesktopReviewProbe } from "./helpers/desktop-review-probe.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeWorkspace(store: SqliteStore, workspaceId: string, rootPath: string, name: string) {
	const now = new Date().toISOString();
	return store.upsertWorkspace({
		workspaceId,
		name,
		rootPath,
		kind: "folder",
		isDirty: false,
		createdAt: now,
		updatedAt: now,
	});
}

function makeSector(
	overrides: Partial<SectorBlueprint> & Pick<SectorBlueprint, "sectorId" | "name" | "objective" | "writeRoots">,
): SectorBlueprint {
	return {
		role: "builder",
		dependsOn: [],
		readRoots: [],
		contracts: [],
		acceptanceChecks: [],
		status: "pending",
		hp: 100,
		maxHp: 100,
		updatedAt: new Date().toISOString(),
		...overrides,
	};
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

describe("M2.6 Project Isolation, Persistent Project Buildings, Budget Escalation & 2.5D Layout", () => {
	it("Gate 1: excludes unrelated sibling HTML drawings and enforces 4 KiB / 8 KiB Fog inline caps", () => {
		const workspaceDir = makeTempDir("rts-m26-fog-");

		const makeLargeHtml = (sentinel: string): string =>
			`<!doctype html><html><body><!-- ${sentinel} -->${"<p>payload-line-0123456789abcdef</p>".repeat(550)}</body></html>`;

		writeFileSync(join(workspaceDir, "boat-old.html"), makeLargeHtml("SIBLING_BOAT_DRAWING_BYTES"), "utf8");
		writeFileSync(join(workspaceDir, "park-old.html"), makeLargeHtml("SIBLING_PARK_DRAWING_BYTES"), "utf8");
		writeFileSync(join(workspaceDir, "duck-old.html"), makeLargeHtml("SIBLING_DUCK_DRAWING_BYTES"), "utf8");

		// Recon phase uses metadata-only corpus collection (includeContent: false).
		const reconStats = collectCorpusStats(workspaceDir, undefined, {
			includeContent: false,
			maxSnippetBytes: 4096,
		});
		expect(reconStats.files).toBe(3);
		expect(reconStats.snippets.length).toBe(0);

		// Even if a blueprint mistakenly includes unrelated sibling HTMLs in readRoots,
		// buildScopedSectorPrompt must not inline those unrelated HTML bodies into the builder prompt.
		const scopedWithHtmlSiblings = collectCorpusStats(
			workspaceDir,
			["boat-old.html", "park-old.html", "duck-old.html"],
			{ includeContent: true, maxSnippetBytes: 4096 },
		);
		const greenfieldSector = makeSector({
			sectorId: "sec-park",
			name: "Park Canvas",
			objective: "Create park-new.html",
			readRoots: ["boat-old.html", "park-old.html", "duck-old.html"],
			writeRoots: ["park-new.html"],
			contracts: ["Self-contained park HTML"],
			acceptanceChecks: ["Valid HTML"],
		});
		const greenfieldPrompt = buildScopedSectorPrompt({
			goal: "Draw a sunny park scene in park-new.html",
			sector: greenfieldSector,
			roleInstruction: "Builder",
			neighborContracts: [],
			scopedFiles: scopedWithHtmlSiblings.snippets,
			mountRootPath: workspaceDir,
		});
		expect(greenfieldPrompt).not.toContain("SIBLING_BOAT_DRAWING_BYTES");
		expect(greenfieldPrompt).not.toContain("SIBLING_PARK_DRAWING_BYTES");
		expect(greenfieldPrompt).not.toContain("SIBLING_DUCK_DRAWING_BYTES");

		// Verify 4 KiB per-file and 8 KiB total auto-inline hard caps on large source files.
		const codeDir = makeTempDir("rts-m26-cap-");
		writeFileSync(join(codeDir, "a.ts"), `// FILE_A_START\n${"const x = 1;\n".repeat(900)}// FILE_A_TAIL\n`, "utf8");
		writeFileSync(join(codeDir, "b.ts"), `// FILE_B_START\n${"const y = 2;\n".repeat(900)}// FILE_B_TAIL\n`, "utf8");
		writeFileSync(join(codeDir, "c.ts"), `// FILE_C_START\n${"const z = 3;\n".repeat(900)}// FILE_C_TAIL\n`, "utf8");
		const codeStats = collectCorpusStats(codeDir, ["a.ts", "b.ts", "c.ts"], {
			includeContent: true,
			maxSnippetBytes: 4096,
		});
		const codeSector = makeSector({
			sectorId: "sec-core",
			name: "Core Module",
			objective: "Update c.ts",
			readRoots: ["a.ts", "b.ts", "c.ts"],
			writeRoots: ["src/out.ts"],
		});
		const cappedPrompt = buildScopedSectorPrompt({
			goal: "Refactor src/out.ts",
			sector: codeSector,
			roleInstruction: "Builder",
			neighborContracts: [],
			scopedFiles: codeStats.snippets,
		});
		expect(cappedPrompt).not.toContain("FILE_A_TAIL");
		expect(cappedPrompt).not.toContain("FILE_B_TAIL");
		expect(cappedPrompt).not.toContain("FILE_C_TAIL");
		expect(Buffer.byteLength(cappedPrompt, "utf8")).toBeLessThan(12_000);
	});

	it("Gate 2A: uses dollar-first default maxTokens and preserves rev-1 on budget_exhausted accept_current_revision", async () => {
		const root = makeTempDir("rts-m26-budget-accept-");
		const mountDir = join(root, "project-mount");
		mkdirSync(mountDir, { recursive: true });
		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry();
		const ws = makeWorkspace(store, "ws_park_accept", mountDir, "Park Studio");

		let coordinatorRef: CampaignCoordinator | undefined;
		let decisionGateRef: CommanderDecisionGate | undefined;
		const decisionKindsSeen: string[] = [];
		const decisionOptionsSeen: string[] = [];

		const emit = (env: BattlefieldEventEnvelope) => {
			coordinatorRef?.emit(env);
			if (env.kind === "decision.changed") {
				const card = (
					env.data as {
						decision: {
							decisionId: string;
							kind: string;
							status: string;
							expectedRevision: number;
							options: Array<{ id: string }>;
						};
					}
				).decision;
				if (card.status === "pending") {
					decisionKindsSeen.push(card.kind);
					for (const o of card.options) decisionOptionsSeen.push(o.id);
					if (card.kind === "budget_exhausted") {
						setImmediate(() => {
							decisionGateRef?.submitDecision({
								campaignId: env.campaignId,
								decisionId: card.decisionId,
								expectedRevision: card.expectedRevision,
								chosenOptionId: "accept_current_revision",
							});
						});
					}
				}
			}
		};

		const leaseStore = new MineLeaseStore(store, emit);
		const publisher = new WorkspacePublisher(store, leaseStore, emit);
		const governor = new EconomyPowerGovernor(store, emit);
		const decisionGate = new CommanderDecisionGate(store, emit);
		decisionGateRef = decisionGate;

		const worker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-park",
									name: "Park Canvas",
									role: "builder",
									objective: "Write park.html and park.test.mjs",
									dependsOn: [],
									readRoots: [],
									writeRoots: ["park.html", "park.test.mjs"],
									contracts: ["valid html"],
									acceptanceChecks: ["valid test"],
								},
							],
						}),
						totalTokens: 120,
						totalCostUsd: 0.001,
					};
				}
				if (assignment.phase === "build") {
					writeFileSync(
						join(assignment.stagingDir, "park.html"),
						"<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Park V1</title></head><body><h1>Usable Rev 1 Park</h1></body></html>\n",
						"utf8",
					);
					writeFileSync(
						join(assignment.stagingDir, "park.test.mjs"),
						"import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('fails rev1', () => { assert.strictEqual(1, 2); });\n",
						"utf8",
					);
					return { status: "completed", assistantText: "Built rev-1 park", totalTokens: 300, totalCostUsd: 0.002 };
				}
				return {
					status: "failed",
					assistantText: "",
					errorMessage: "Token budget exceeded: used+reserved=2400, requested=400, max=2500",
					totalTokens: 0,
					totalCostUsd: 0,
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
			workerFactory: () => worker,
		});
		coordinatorRef = coordinator;

		try {
			const defaultScaled = coordinator.createCampaign({
				goal: "Default dollar-scaled budget check",
				workspaceId: ws.workspaceId,
				maxCostUsd: 1.0,
			});
			expect(defaultScaled.maxTokens).toBeGreaterThanOrEqual(5_000_000);

			const created = coordinator.createCampaign({
				goal: "Build park scene and preserve rev-1 if budget ends",
				workspaceId: ws.workspaceId,
				maxTokens: 2500,
				maxCostUsd: 1.0,
			});
			const finalRecord = await coordinator.startCampaign(created.id);
			const finalSnap = store.getSnapshot(created.id);

			expect(finalRecord.status).toBe("completed");
			expect(finalSnap?.campaign.status).toBe("completed");
			expect(decisionKindsSeen).toContain("budget_exhausted");
			expect(decisionOptionsSeen).toEqual(
				expect.arrayContaining(["extend_budget_50pct", "accept_current_revision", "abort_campaign"]),
			);
			expect(readFileSync(join(created.workspaceDir, "park.html"), "utf8")).toContain("Usable Rev 1 Park");
			await coordinator.applyCampaignToMount(created.id);
			expect(readFileSync(join(mountDir, "park.html"), "utf8")).toContain("Usable Rev 1 Park");
			const buildings = store.listProjectBuildings(ws.workspaceId);
			expect(buildings.some((b) => b.primaryPath === "park.html")).toBe(true);
		} finally {
			store.close();
		}
	});

	it("Gate 2B: extends budget by +50% on budget_exhausted extend_budget_50pct and completes repair", async () => {
		const root = makeTempDir("rts-m26-budget-extend-");
		const mountDir = join(root, "project-mount");
		mkdirSync(mountDir, { recursive: true });
		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry();
		const ws = makeWorkspace(store, "ws_park_extend", mountDir, "Extend Studio");

		let coordinatorRef: CampaignCoordinator | undefined;
		let decisionGateRef: CommanderDecisionGate | undefined;

		const emit = (env: BattlefieldEventEnvelope) => {
			coordinatorRef?.emit(env);
			if (env.kind === "decision.changed") {
				const card = (
					env.data as {
						decision: { decisionId: string; kind: string; status: string; expectedRevision: number };
					}
				).decision;
				if (card.status === "pending" && card.kind === "budget_exhausted") {
					setImmediate(() => {
						decisionGateRef?.submitDecision({
							campaignId: env.campaignId,
							decisionId: card.decisionId,
							expectedRevision: card.expectedRevision,
							chosenOptionId: "extend_budget_50pct",
						});
					});
				}
			}
		};

		const leaseStore = new MineLeaseStore(store, emit);
		const publisher = new WorkspacePublisher(store, leaseStore, emit);
		const governor = new EconomyPowerGovernor(store, emit);
		const decisionGate = new CommanderDecisionGate(store, emit);
		decisionGateRef = decisionGate;

		const phasesSeen: string[] = [];
		const worker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				phasesSeen.push(`${assignment.phase}:${assignment.sector?.sectorId ?? "recon"}`);
				if (assignment.phase === "recon") {
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-park",
									name: "Park Canvas",
									role: "builder",
									objective: "Build & fix park.html and park.test.mjs",
									dependsOn: [],
									readRoots: [],
									writeRoots: ["park.html", "park.test.mjs"],
									contracts: [],
									acceptanceChecks: [],
								},
							],
						}),
						totalTokens: 100,
						totalCostUsd: 0.001,
					};
				}
				if (assignment.phase === "build") {
					writeFileSync(
						join(assignment.stagingDir, "park.html"),
						"<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Park</title></head><body><h1>V1</h1></body></html>\n",
						"utf8",
					);
					writeFileSync(
						join(assignment.stagingDir, "park.test.mjs"),
						"import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('fails v1', () => { assert.strictEqual(1, 2); });\n",
						"utf8",
					);
					return { status: "completed", assistantText: "Built V1", totalTokens: 200, totalCostUsd: 0.001 };
				}
				const budget = store.getCampaign(assignment.campaignId)!;
				if (budget.maxTokens <= 2500) {
					return {
						status: "failed",
						assistantText: "",
						errorMessage: "Token budget exceeded: used+reserved=2400, requested=400, max=2500",
						totalTokens: 0,
						totalCostUsd: 0,
					};
				}
				writeFileSync(
					join(assignment.stagingDir, "park.html"),
					"<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Park</title></head><body><h1>Repaired V2</h1></body></html>\n",
					"utf8",
				);
				writeFileSync(
					join(assignment.stagingDir, "park.test.mjs"),
					"import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('passes v2', () => { assert.strictEqual(1, 1); });\n",
					"utf8",
				);
				return { status: "completed", assistantText: "Repaired test", totalTokens: 150, totalCostUsd: 0.001 };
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
			workerFactory: () => worker,
		});
		coordinatorRef = coordinator;

		try {
			const created = coordinator.createCampaign({
				goal: "Extend budget on pause and pass repair",
				workspaceId: ws.workspaceId,
				maxTokens: 2500,
				maxCostUsd: 1.0,
			});
			const finalRecord = await coordinator.startCampaign(created.id);
			const finalSnap = store.getSnapshot(created.id);

			expect(finalRecord.status).toBe("completed");
			expect(finalSnap?.campaign.status).toBe("completed");
			expect(finalSnap?.budget.maxTokens).toBeGreaterThanOrEqual(3750);
			expect(readFileSync(join(created.workspaceDir, "park.html"), "utf8")).toContain("Repaired V2");
			await coordinator.applyCampaignToMount(created.id);
			expect(readFileSync(join(mountDir, "park.html"), "utf8")).toContain("Repaired V2");
		} finally {
			store.close();
		}
	});

	it("Gate 2C: marks campaign failed on abort_campaign while preserving parallel sectors' published revisions on disk", async () => {
		const root = makeTempDir("rts-m26-budget-abort-");
		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry();

		let coordinatorRef: CampaignCoordinator | undefined;
		let decisionGateRef: CommanderDecisionGate | undefined;

		const emit = (env: BattlefieldEventEnvelope) => {
			coordinatorRef?.emit(env);
			if (env.kind === "decision.changed") {
				const card = (
					env.data as {
						decision: { decisionId: string; kind: string; status: string; expectedRevision: number };
					}
				).decision;
				if (card.status === "pending" && card.kind === "budget_exhausted") {
					setImmediate(() => {
						decisionGateRef?.submitDecision({
							campaignId: env.campaignId,
							decisionId: card.decisionId,
							expectedRevision: card.expectedRevision,
							chosenOptionId: "abort_campaign",
						});
					});
				}
			}
		};

		const leaseStore = new MineLeaseStore(store, emit);
		const publisher = new WorkspacePublisher(store, leaseStore, emit);
		const governor = new EconomyPowerGovernor(store, emit);
		const decisionGate = new CommanderDecisionGate(store, emit);
		decisionGateRef = decisionGate;

		const alphaHtml =
			"<!doctype html><html><head><meta charset='utf-8'><title>Alpha</title></head><body><h1>Alpha Rev</h1></body></html>\n";
		const betaHtml =
			"<!doctype html><html><head><meta charset='utf-8'><title>Beta</title></head><body><h1>Beta Rev</h1></body></html>\n";

		const worker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-alpha",
									name: "Alpha Sector",
									role: "builder",
									objective: "Build alpha.html",
									dependsOn: [],
									readRoots: [],
									writeRoots: ["alpha.html"],
									contracts: [],
									acceptanceChecks: [],
								},
								{
									sectorId: "sec-beta",
									name: "Beta Sector",
									role: "builder",
									objective: "Build beta.html and beta.test.mjs",
									dependsOn: [],
									readRoots: [],
									writeRoots: ["beta.html", "beta.test.mjs"],
									contracts: [],
									acceptanceChecks: [],
								},
							],
						}),
						totalTokens: 120,
						totalCostUsd: 0.001,
					};
				}
				if (assignment.phase === "build") {
					if (assignment.sector.sectorId === "sec-alpha") {
						writeFileSync(join(assignment.stagingDir, "alpha.html"), alphaHtml, "utf8");
					} else {
						writeFileSync(join(assignment.stagingDir, "beta.html"), betaHtml, "utf8");
						writeFileSync(
							join(assignment.stagingDir, "beta.test.mjs"),
							"import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('fails', () => { assert.strictEqual(1, 2); });\n",
							"utf8",
						);
					}
					return {
						status: "completed",
						assistantText: "Built parallel sector",
						totalTokens: 200,
						totalCostUsd: 0.001,
					};
				}
				return {
					status: "failed",
					assistantText: "",
					errorMessage: "Token budget exceeded: used+reserved=2400, requested=400, max=2500",
					totalTokens: 0,
					totalCostUsd: 0,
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
			workerFactory: () => worker,
		});
		coordinatorRef = coordinator;

		try {
			const created = coordinator.createCampaign({
				goal: "Parallel build abort preserves artifacts",
				maxTokens: 2500,
				maxCostUsd: 1.0,
			});
			const finalRecord = await coordinator.startCampaign(created.id);
			expect(finalRecord.status).toBe("failed");
			expect(readFileSync(join(created.workspaceDir, "alpha.html"), "utf8")).toBe(alphaHtml);
			expect(readFileSync(join(created.workspaceDir, "beta.html"), "utf8")).toBe(betaHtml);
		} finally {
			store.close();
		}
	});

	it("Gate 3: Red Critic prompt forbids P0/P1 false alarms for missing AI-generation footers", async () => {
		const root = makeTempDir("rts-m26-red-");
		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		keyStore.setApiKey("deepseek", "test-red-critic-token-000");
		const barracks = new BarracksRegistry();
		const leaseStore = new MineLeaseStore(store);
		const publisher = new WorkspacePublisher(store, leaseStore);
		const governor = new EconomyPowerGovernor(store);
		const coordinator = new CampaignCoordinator({
			campaignsRoot,
			store,
			leaseStore,
			publisher,
			governor,
			barracks,
			keyStore,
		});

		let capturedRedPrompt = "";
		const stubWorker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "red_review") {
					capturedRedPrompt = assignment.overridePrompt ?? "";
					return { status: "completed", assistantText: "[]", totalTokens: 80, totalCostUsd: 0.001 };
				}
				return { status: "completed", assistantText: "", totalTokens: 0, totalCostUsd: 0 };
			},
		};

		const browser = await startDesktopReviewProbe();
		onTestFinished(browser.close);
		const arena = new RedBlueArena({
			runtimeBrowserProbe: browser.probe,
			store,
			publisher,
			governor,
			barracks,
			keyStore,
			createWorker: () => stubWorker,
		});

		try {
			const campaign = coordinator.createCampaign({
				goal: "Draw a clean vector park pavilion illustration in index.html",
			});
			writeFileSync(
				join(campaign.workspaceDir, "index.html"),
				"<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Pavilion</title></head><body><svg viewBox='0 0 400 300' width='320' height='240'><rect width='400' height='300' fill='#84b8db'/></svg></body></html>\n",
				"utf8",
			);
			publisher.initWorkspace(campaign.workspaceDir);
			const sector = makeSector({
				sectorId: "sec-art",
				name: "Pavilion",
				objective: "Create index.html",
				writeRoots: ["index.html"],
			});
			store.upsertSector(campaign.id, sector);

			const result = await arena.verifyRevision({
				campaign,
				sectors: [sector],
				verifyRoot: join(root, "verify"),
				sessionsRoot: join(root, "sessions"),
				agentDir: join(root, "agent"),
				round: 1,
				enableLlmRedCritic: true,
				signal: new AbortController().signal,
			});

			expect(result.llmCriticUsed).toBe(true);
			expect(capturedRedPrompt).toContain("NEVER emit P0 or P1 for missing AI-generation/attribution footers");
			expect(capturedRedPrompt.toLowerCase()).not.toContain("visible footer noting ai");
			expect(result.blockingFindings.length).toBe(0);
		} finally {
			store.close();
		}
	});

	it("Gate 4: persists same-project buildings across sessions with stable grid coords and isolates Project A from Project B over SQLite + HTTP", async () => {
		const root = makeTempDir("rts-m26-iso-");
		const projADir = join(root, "proj-a");
		const projBDir = join(root, "proj-b");
		mkdirSync(projADir, { recursive: true });
		mkdirSync(projBDir, { recursive: true });

		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry();
		const leaseStore = new MineLeaseStore(store);
		const publisher = new WorkspacePublisher(store, leaseStore);
		const governor = new EconomyPowerGovernor(store);
		const coordinator = new CampaignCoordinator({
			campaignsRoot,
			store,
			leaseStore,
			publisher,
			governor,
			barracks,
			keyStore,
		});

		const wsA = makeWorkspace(store, "ws_proj_a", projADir, "Project A");
		const wsB = makeWorkspace(store, "ws_proj_b", projBDir, "Project B");

		const bA1 = store.registerProjectBuilding({
			projectId: wsA.workspaceId,
			primaryPath: "lake.html",
			label: "Lake Scene",
			sessionId: "thr_a1",
			sessionKind: "normal",
			revision: 1,
			summary: "Normal session drawing",
			status: "stable",
		});
		const bA2 = store.registerProjectBuilding({
			projectId: wsA.workspaceId,
			primaryPath: "server/api.ts",
			label: "API Core",
			sessionId: "cmp_a2",
			sessionKind: "rts",
			revision: 2,
			summary: "RTS service module",
			status: "active",
		});
		const bA1Updated = store.registerProjectBuilding({
			projectId: wsA.workspaceId,
			primaryPath: "lake.html",
			label: "Lake Scene v2",
			sessionId: "cmp_a3",
			sessionKind: "rts",
			revision: 3,
			summary: "Updated across RTS session",
			status: "stable",
		});
		const bB1 = store.registerProjectBuilding({
			projectId: wsB.workspaceId,
			primaryPath: "billing/invoice.ts",
			label: "Billing Engine",
			sessionId: "cmp_b1",
			sessionKind: "rts",
			revision: 1,
			summary: "Project B module",
			status: "active",
		});

		expect(bA1).toBeDefined();
		expect(bA2).toBeDefined();
		expect(bA1Updated).toBeDefined();
		expect(bB1).toBeDefined();
		expect(bA1Updated!.buildingId).toBe(bA1!.buildingId);
		expect(bA1Updated!.gridCol).toBe(bA1!.gridCol);
		expect(bA1Updated!.gridRow).toBe(bA1!.gridRow);
		expect(bA1Updated!.revisionHistory.length).toBe(2);

		const cmpA = coordinator.createCampaign({
			goal: "Attach to Project A",
			workspaceId: wsA.workspaceId,
		});
		const snapA = store.getSnapshot(cmpA.id);
		expect(snapA?.projectBuildings?.map((b) => b.buildingId)).toEqual(
			expect.arrayContaining([bA1!.buildingId, bA2!.buildingId]),
		);
		expect(snapA?.projectBuildings?.some((b) => b.buildingId === bB1!.buildingId)).toBe(false);

		const server = await startControlPlaneServer({
			store,
			publisher,
			barracks,
			keyStore,
			coordinator,
		});
		try {
			const resA = await fetch(`${server.baseUrl}/v1/workspaces/${wsA.workspaceId}/buildings`);
			expect(resA.status).toBe(200);
			const bodyA = (await resA.json()) as { workspaceId: string; buildings: ProjectBuildingRecord[] };
			expect(bodyA.workspaceId).toBe(wsA.workspaceId);
			expect(bodyA.buildings.length).toBe(2);
			expect(bodyA.buildings.some((b) => b.primaryPath === "billing/invoice.ts")).toBe(false);

			const resB = await fetch(`${server.baseUrl}/v1/workspaces/${wsB.workspaceId}/buildings`);
			expect(resB.status).toBe(200);
			const bodyB = (await resB.json()) as { workspaceId: string; buildings: ProjectBuildingRecord[] };
			expect(bodyB.buildings.length).toBe(1);
			expect(bodyB.buildings[0].primaryPath).toBe("billing/invoice.ts");
		} finally {
			await server.close();
			store.close();
		}
	});

	it("Gate 5: computeIsometricLayout produces zero overlapping visible screen-space labels at 4, 20, and 100 nodes", () => {
		const assertZeroOverlap = (count: number, zoom: number): { total: number; visible: number } => {
			const buildings: ProjectBuildingRecord[] = [];
			const sectors: SectorBlueprint[] = [];
			for (let i = 0; i < count; i++) {
				const col = i % 10;
				const row = Math.floor(i / 10);
				buildings.push({
					buildingId: `bld_${i}`,
					projectId: "ws_scale",
					primaryPath:
						i % 3 === 0 ? `ui/page_${i}.html` : i % 3 === 1 ? `api/svc_${i}.ts` : `test/spec_${i}.test.ts`,
					paths: [],
					label: `Module ${i} Building`,
					kind: i % 3 === 0 ? "page" : i % 3 === 1 ? "service" : "test",
					gridCol: col,
					gridRow: row,
					lastSessionId: "cmp_scale",
					lastSessionKind: "rts",
					lastRevision: 1,
					status: "stable",
					revisionHistory: [],
					updatedAt: "2026-12-08T00:00:00.000Z",
				});
			}
			sectors.push(
				makeSector({
					sectorId: "sec-selected",
					name: "Module 0 Building",
					objective: "Update ui/page_0.html",
					writeRoots: ["ui/page_0.html"],
					status: "active",
				}),
			);

			const layout = computeIsometricLayout({
				projectBuildings: buildings,
				sectors,
				selectedTileId: "sec-selected",
				zoom,
			});

			const visibleBoxes = layout.nodes
				.filter((n) => n.labelVisible)
				.map((n) => ({
					id: n.id,
					x: n.labelX * zoom - n.labelWidth / 2,
					y: n.labelY * zoom,
					w: n.labelWidth,
					h: n.labelHeight,
				}));

			for (let i = 0; i < visibleBoxes.length; i++) {
				for (let j = i + 1; j < visibleBoxes.length; j++) {
					const a = visibleBoxes[i];
					const b = visibleBoxes[j];
					const overlaps = !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
					expect(overlaps, `Zoom ${zoom} overlap between ${a.id} and ${b.id}`).toBe(false);
				}
			}
			expect(layout.nodes.find((n) => n.sector?.sectorId === "sec-selected")?.labelVisible).toBe(true);
			return { total: layout.nodes.length, visible: visibleBoxes.length };
		};

		const small = assertZeroOverlap(4, 1);
		expect(small.total).toBeGreaterThanOrEqual(4);

		const med = assertZeroOverlap(20, 0.75);
		expect(med.total).toBeGreaterThanOrEqual(20);
		expect(med.visible).toBeLessThanOrEqual(med.total);

		const dense = assertZeroOverlap(40, 0.35);
		expect(dense.total).toBeGreaterThanOrEqual(40);
		expect(dense.visible).toBeLessThan(dense.total);

		const large = assertZeroOverlap(100, 0.55);
		expect(large.total).toBeGreaterThanOrEqual(100);
		expect(large.visible).toBeLessThan(large.total);
	});
});
