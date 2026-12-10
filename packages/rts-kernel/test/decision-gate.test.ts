import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BarracksRegistry,
	CampaignCoordinator,
	CommanderDecisionGate,
	classifyShellCommand,
	createFogExtensionFactory,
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

describe("CommanderDecisionGate & interactive escalations", () => {
	it("enforces blueprint approval pause, idempotent replay, single-use 409, and stale expectedRevision", async () => {
		const root = makeTempDir("rts-gate-");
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

		const worker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-app",
									name: "App Sector",
									role: "builder",
									objective: "Write index",
									dependsOn: [],
									readRoots: ["src"],
									writeRoots: ["src"],
									contracts: ["ok"],
									acceptanceChecks: ["valid"],
								},
							],
						}),
						totalTokens: 50,
						totalCostUsd: 0.001,
					};
				}
				mkdirSync(join(assignment.stagingDir, "src"), { recursive: true });
				writeFileSync(join(assignment.stagingDir, "src/app.mjs"), "export const ready = true;\n", "utf8");
				return { status: "completed", assistantText: "done", totalTokens: 100, totalCostUsd: 0.002 };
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

		const serverHandle = await startControlPlaneServer({
			store,
			publisher,
			barracks,
			keyStore,
			coordinator,
			decisionGate,
		});

		try {
			const c1 = coordinator.createCampaign({
				goal: "Build module with AI attribution",
				requireBlueprintApproval: true,
				enableLlmRedCritic: false,
			});
			const runPromise = coordinator.startCampaign(c1.id);

			let decisionId = "";
			for (let i = 0; i < 60; i += 1) {
				const snap = coordinator.getSnapshot(c1.id);
				const pending = snap?.decisions.find((d) => d.kind === "blueprint_approval" && d.status === "pending");
				if (snap?.campaign.status === "awaiting_blueprint" && pending) {
					decisionId = pending.decisionId;
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(decisionId).toMatch(/^dec_/);

			// Approve with idempotency key
			const firstSubmit = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${c1.id}/decisions/${decisionId}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					expectedRevision: 0,
					chosenOptionId: "approve_blueprint",
					idempotencyKey: "idem-1",
				}),
			});
			expect(firstSubmit.status).toBe(200);
			const firstBody = (await firstSubmit.json()) as { status: string };
			expect(firstBody.status).toBe("resolved");

			// Idempotent replay succeeds with same key & option
			const replaySubmit = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${c1.id}/decisions/${decisionId}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					expectedRevision: 0,
					chosenOptionId: "approve_blueprint",
					idempotencyKey: "idem-1",
				}),
			});
			expect(replaySubmit.status).toBe(200);
			const replayBody = (await replaySubmit.json()) as { status: string };
			expect(replayBody.status).toBe("idempotent_replay");

			// Same idempotency key with different option -> 409 conflict
			const diffOptSubmit = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${c1.id}/decisions/${decisionId}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					expectedRevision: 0,
					chosenOptionId: "reject_blueprint",
					idempotencyKey: "idem-1",
				}),
			});
			expect(diffOptSubmit.status).toBe(409);

			// Submitting again without idempotency key -> 409 single-use conflict
			const reuseSubmit = await fetch(`${serverHandle.baseUrl}/v1/campaigns/${c1.id}/decisions/${decisionId}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					expectedRevision: 0,
					chosenOptionId: "approve_blueprint",
				}),
			});
			expect(reuseSubmit.status).toBe(409);

			const finished = await runPromise;
			expect(finished.status).toBe("completed");
			expect(finished.revision).toBe(1);

			// Stale expectedRevision test -> marks decision expired & returns 409
			const c2 = coordinator.createCampaign({ goal: "Stale revision check" });
			const pendingPromise = decisionGate.requestDecision({
				campaignId: c2.id,
				kind: "dangerous_shell",
				title: "Run curl?",
				summary: "Requires approval",
				expectedRevision: 0,
				actionPayload: { cmd: "npm install x" },
				options: [
					{ id: "allow_once", label: "Allow", effect: "allow" },
					{ id: "deny_command", label: "Deny", effect: "deny" },
				],
			});
			const c2Decision = store.listDecisions(c2.id)[0];
			store.updateCampaignRevision(c2.id, 3);

			const rejectionCheck = expect(pendingPromise).rejects.toThrow(/Stale revision/i);
			const staleRes = await fetch(
				`${serverHandle.baseUrl}/v1/campaigns/${c2.id}/decisions/${c2Decision.decisionId}`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						expectedRevision: 0,
						chosenOptionId: "allow_once",
					}),
				},
			);
			expect(staleRes.status).toBe(409);
			expect(store.getDecision(c2Decision.decisionId)?.status).toBe("expired");
			await rejectionCheck;
		} finally {
			await serverHandle.close();
			store.close();
		}
	});

	it("gates privileged shell commands via Fog-of-War callback while hard-blocking escapes", async () => {
		const root = makeTempDir("rts-shell-gate-");
		const workspaceDir = join(root, "ws");
		const stagingDir = join(root, "stage");
		mkdirSync(workspaceDir, { recursive: true });
		mkdirSync(stagingDir, { recursive: true });

		expect(classifyShellCommand("curl https://example.com", stagingDir).decision).toBe("require_approval");
		expect(classifyShellCommand("npm install chalk", stagingDir).decision).toBe("require_approval");
		expect(classifyShellCommand("cat ../secret.txt", stagingDir).decision).toBe("hard_block");
		expect(classifyShellCommand("node --test", stagingDir).decision).toBe("allow");

		const store = new SqliteStore(":memory:");
		store.createCampaign(
			{
				v: 1,
				id: "cmp_shell",
				goal: "shell gate",
				presetId: "p",
				maxTokens: 50_000,
				maxCostUsd: 1,
				maxConcurrency: 1,
				defaultProviderId: "deepseek",
				defaultModelId: "deepseek-chat",
				createdAt: new Date().toISOString(),
			},
			workspaceDir,
		);

		try {
			const prompts: string[] = [];
			let approveNext = true;
			const handlers = new Map<string, (ev: any) => Promise<any>>();
			const ext = createFogExtensionFactory({
				store,
				campaignId: "cmp_shell",
				sectorId: "sec-1",
				attemptId: "att-1",
				stagingDir,
				workspaceDir,
				readRoots: ["."],
				writeRoots: ["."],
				systemPrompt: "sys",
				modelContextWindow: 128_000,
				allowShellCommands: true,
				onShellApprovalRequired: async (command) => {
					prompts.push(command);
					return approveNext;
				},
			});
			await (ext as (pi: any) => void)({
				on(name: string, fn: (ev: any) => Promise<any>) {
					handlers.set(name, fn);
				},
			});

			const allowed = await handlers.get("tool_call")!({
				type: "tool_call",
				toolName: "bash",
				input: { command: "npm install foo" },
			});
			expect(allowed).toBeUndefined();
			expect(prompts).toEqual(["npm install foo"]);

			approveNext = false;
			const denied = await handlers.get("tool_call")!({
				type: "tool_call",
				toolName: "bash",
				input: { command: "curl https://example.com/a.json" },
			});
			expect(denied?.block).toBe(true);
			expect(denied?.reason).toContain("Commander denied");

			// Hard block never even prompts Commander
			const beforeCount = prompts.length;
			const hardBlocked = await handlers.get("tool_call")!({
				type: "tool_call",
				toolName: "bash",
				input: { command: "rm -rf /" },
			});
			expect(hardBlocked?.block).toBe(true);
			expect(prompts.length).toBe(beforeCount);
		} finally {
			store.close();
		}
	});

	it("recovers from budget_exhausted Decision Card by extending Ore limits and retrying sector", async () => {
		const root = makeTempDir("rts-budget-gate-");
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

		let buildCalls = 0;
		const worker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-1",
									name: "Core",
									role: "builder",
									objective: "Build",
									dependsOn: [],
									readRoots: ["src"],
									writeRoots: ["src"],
									contracts: [],
									acceptanceChecks: [],
								},
							],
						}),
						totalTokens: 100,
						totalCostUsd: 0.001,
					};
				}
				buildCalls += 1;
				if (buildCalls === 1) {
					return {
						status: "failed",
						assistantText: "",
						totalTokens: 0,
						totalCostUsd: 0,
						budgetExhausted: true,
						errorMessage: "Token budget exceeded: used=20000, max=20000",
					};
				}
				mkdirSync(join(assignment.stagingDir, "src"), { recursive: true });
				writeFileSync(join(assignment.stagingDir, "src/index.mjs"), "export const ok = 42;\n", "utf8");
				return { status: "completed", assistantText: "rebuilt", totalTokens: 200, totalCostUsd: 0.002 };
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
			const cmp = coordinator.createCampaign({
				goal: "Budget recovery test",
				maxTokens: 20_000,
				maxCostUsd: 0.2,
				enableLlmRedCritic: false,
			});
			const runPromise = coordinator.startCampaign(cmp.id);

			let budgetDecisionId = "";
			for (let i = 0; i < 60; i += 1) {
				const pending = store
					.listDecisions(cmp.id)
					.find((d) => d.kind === "budget_exhausted" && d.status === "pending");
				if (pending) {
					budgetDecisionId = pending.decisionId;
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(budgetDecisionId).toMatch(/^dec_/);

			decisionGate.submitDecision({
				campaignId: cmp.id,
				decisionId: budgetDecisionId,
				expectedRevision: 0,
				chosenOptionId: "extend_budget_50pct",
			});

			const finished = await runPromise;
			expect(finished.status).toBe("completed");
			expect(buildCalls).toBe(2);
			expect(store.getCampaign(cmp.id)?.maxTokens).toBeGreaterThan(20_000);
		} finally {
			store.close();
		}
	});
});
