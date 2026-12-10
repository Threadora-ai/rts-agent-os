import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BarracksRegistry,
	CampaignCoordinator,
	CommanderDecisionGate,
	EconomyPowerGovernor,
	MineLeaseStore,
	RedBlueArena,
	RuntimeKeyStore,
	SqliteStore,
	verifyHtmlSvgContent,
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

describe("RedBlueArena 3-Wave Hybrid Verification & Blue Repair Loop", () => {
	it("validates Wave 1 HTML/SVG structural and inline script syntax rules", () => {
		const missingSvg = verifyHtmlSvgContent(
			"index.html",
			"<h1>No graphic</h1>",
			"Draw a pelican riding a bicycle in SVG",
		);
		expect(missingSvg.some((i) => i.severity === "P0" && i.ruleId === "wave1-missing-svg")).toBe(true);

		const brokenSvg = verifyHtmlSvgContent(
			"index.html",
			`<html><body><svg viewBox="0 0 800 500"><circle cx="NaN" cy="100" r="20" /></body></html>`,
			"Draw SVG",
		);
		expect(brokenSvg.some((i) => i.ruleId === "wave1-unclosed-svg")).toBe(true);
		expect(brokenSvg.some((i) => i.ruleId === "wave1-svg-invalid-coords")).toBe(true);

		const badScript = verifyHtmlSvgContent(
			"index.html",
			`<html><body><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/><rect x="1" y="1" width="5" height="5"/><path d="M0 0 L10 10"/><line x1="0" y1="0" x2="10" y2="10"/></svg><script>const x = ;</script></body></html>`,
			"SVG HTML page",
		);
		expect(badScript.some((i) => i.ruleId === "wave1-html-inline-script-syntax" && i.severity === "P0")).toBe(true);
	});

	it("runs Wave 1, Wave 2A, Wave 2B LLM Critic (discarding hallucinated paths), and Wave 3 compliance rules", async () => {
		const root = makeTempDir("rts-rb-waves-");
		const campaignsRoot = join(root, "campaigns");
		const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry();
		const leaseStore = new MineLeaseStore(store);
		const publisher = new WorkspacePublisher(store, leaseStore);
		const governor = new EconomyPowerGovernor(store);

		const criticWorker: WorkerRunner = {
			async run() {
				return {
					status: "completed",
					assistantText: JSON.stringify({
						findings: [
							{
								severity: "P1",
								filePath: "src/app.mjs",
								lineStart: 2,
								summary: "Unchecked division by zero",
								evidence: "return a / b;",
							},
							{
								severity: "P0",
								filePath: "src/does-not-exist.mjs",
								lineStart: 1,
								summary: "Hallucinated file should be dropped",
								evidence: "fake",
							},
						],
					}),
					totalTokens: 150,
					totalCostUsd: 0.002,
				};
			},
		};

		const arena = new RedBlueArena({
			store,
			publisher,
			barracks,
			governor,
			keyStore,
			createWorker: () => criticWorker,
		});

		try {
			const ws = join(root, "ws");
			publisher.initWorkspace(ws, { campaignId: "cmp_waves", goal: "Node module + SVG" });
			const campaign = store.createCampaign(
				{
					v: 1,
					id: "cmp_waves",
					goal: "Node module",
					presetId: "p",
					maxTokens: 100_000,
					maxCostUsd: 1,
					maxConcurrency: 2,
					defaultProviderId: "deepseek",
					defaultModelId: "deepseek-chat",
					createdAt: new Date().toISOString(),
				},
				ws,
				"verifying",
			);

			mkdirSync(join(ws, "src"), { recursive: true });
			mkdirSync(join(ws, "test"), { recursive: true });
			writeFileSync(
				join(ws, "src/app.mjs"),
				[
					"export function calc(a, b) {",
					"  return a / b;",
					"}",
					"export const leaked = 'sk-testsecretkey1234567890abcdef';",
					"export const brokenEval = (s) => eval(s);",
					'const placeholder = "TODO"; // remove Red Alert 3 easter egg before launch',
				].join("\n"),
				"utf8",
			);
			writeFileSync(
				join(ws, "test/app.test.mjs"),
				`import test from 'node:test'; import assert from 'node:assert/strict'; test('fails', () => { assert.equal(1, 2); });\n`,
				"utf8",
			);
			writeFileSync(join(ws, "README.md"), "# My Demo\nPlain documentation without disclosure.\n", "utf8");

			const sectors = [
				{
					sectorId: "sec-src",
					name: "Core",
					role: "builder",
					objective: "Build app",
					dependsOn: [],
					readRoots: ["src", "test"],
					writeRoots: ["src", "test"],
					contracts: [],
					acceptanceChecks: [],
					status: "completed" as const,
					hp: 100,
					maxHp: 100,
					updatedAt: new Date().toISOString(),
				},
			];

			const verify = (round: number) =>
				arena.verifyRevision({
					enableForbiddenIp: true,
					includeOptimizations: true,
					campaign,
					sectors,
					verifyRoot: join(root, "verify"),
					sessionsRoot: join(root, "sessions"),
					agentDir: join(root, "agent"),
					round,
					enableLlmRedCritic: true,
					signal: new AbortController().signal,
				});
			{
				const res = await verify(1);

				expect(res.llmCriticUsed).toBe(false);
				expect(
					res.findings.some((f) => f.wave === 1 && f.severity === "P0" && f.filePath === "test/app.test.mjs"),
				).toBe(true);
				expect(
					res.findings.some((f) => f.wave === 2 && f.severity === "P0" && f.summary.includes("Hardcoded secret")),
				).toBe(true);
				expect(res.findings.some((f) => f.wave === 2 && f.summary.includes("eval"))).toBe(true);
				expect(res.findings.some((f) => f.wave === 3 && f.summary.includes("placeholder"))).toBe(true);
				expect(
					res.findings.some((f) => f.wave === 3 && f.severity === "P0" && f.summary.includes("trademark")),
				).toBe(true);
				expect(res.findings.some((f) => f.wave === 3 && f.severity === "P2")).toBe(true);
			}
			writeFileSync(join(ws, "test/app.test.mjs"), "import test from 'node:test'; test('smoke', () => {});");
			writeFileSync(join(ws, "src/app.mjs"), "export function calc(a, b) {\n  return a / b;\n}");
			const res = await verify(2);
			expect(res.llmCriticUsed).toBe(true);
			expect(res.findings.some((f) => f.wave === 2 && f.summary.includes("Unchecked division by zero"))).toBe(true);
			expect(res.findings.some((f) => f.filePath === "src/does-not-exist.mjs")).toBe(false);
		} finally {
			store.close();
		}
	});

	it("runs full Red-damage -> Blue-repair -> re-verify heal loop and handles breach escalations", async () => {
		const root = makeTempDir("rts-rb-loop-");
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

		let mode: "heal" | "persistent_bug" = "heal";
		const worker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "sec-math",
									name: "Math Sector",
									role: "builder",
									objective: "Build math",
									dependsOn: [],
									readRoots: ["src", "test"],
									writeRoots: ["src", "test"],
									contracts: [],
									acceptanceChecks: [],
								},
							],
						}),
						totalTokens: 50,
						totalCostUsd: 0.001,
					};
				}

				if (assignment.phase === "build") {
					mkdirSync(join(assignment.stagingDir, "src"), { recursive: true });
					mkdirSync(join(assignment.stagingDir, "test"), { recursive: true });
					writeFileSync(
						join(assignment.stagingDir, "src/math.mjs"),
						"export const add = (a, b) => a - b;\n",
						"utf8",
					);
					writeFileSync(
						join(assignment.stagingDir, "test/math.test.mjs"),
						"import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../src/math.mjs'; test('add', () => { assert.equal(add(2, 3), 5); });\n",
						"utf8",
					);
					return {
						status: "completed",
						assistantText: "built buggy version",
						totalTokens: 80,
						totalCostUsd: 0.001,
					};
				}

				if (assignment.phase === "repair") {
					if (mode === "heal") {
						writeFileSync(
							join(assignment.stagingDir, "src/math.mjs"),
							"export const add = (a, b) => a + b;\n",
							"utf8",
						);
					} else {
						writeFileSync(
							join(assignment.stagingDir, "src/math.mjs"),
							"export const add = (a, b) => a - b; // still broken\n",
							"utf8",
						);
					}
					return { status: "completed", assistantText: "repaired", totalTokens: 70, totalCostUsd: 0.001 };
				}

				return { status: "completed", assistantText: '{"findings":[]}', totalTokens: 10, totalCostUsd: 0 };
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
			// Scenario 1: Red catches failing test -> Blue repairs -> Wave 1 passes & sector HP heals to 100
			mode = "heal";
			const cmpHeal = coordinator.createCampaign({
				goal: "Self-healing math campaign",
				maxRepairRounds: 2,
				enableLlmRedCritic: false,
			});
			const healDone = await coordinator.startCampaign(cmpHeal.id);
			expect(healDone.status).toBe("completed");
			expect(healDone.revision).toBe(2);

			const healSnap = coordinator.getSnapshot(cmpHeal.id)!;
			expect(healSnap.sectors[0].hp).toBe(100);
			expect(healSnap.sectors[0].status).toBe("completed");
			expect(healSnap.findings.some((f) => f.status === "repaired" && f.wave === 1)).toBe(true);
			expect(readFileSync(join(cmpHeal.workspaceDir, "src/math.mjs"), "utf8")).toContain("a + b");

			// Scenario 2: Persistent bug hits maxRepairRounds=1 -> breach_escalation Decision Card (accept vs abort)
			mode = "persistent_bug";
			const cmpAccept = coordinator.createCampaign({
				goal: "Breach accept test",
				maxRepairRounds: 1,
				enableLlmRedCritic: false,
			});
			const acceptPromise = coordinator.startCampaign(cmpAccept.id);

			let escDecisionId = "";
			let escRev = 0;
			for (let i = 0; i < 60; i += 1) {
				const pending = store
					.listDecisions(cmpAccept.id)
					.find((d) => d.kind === "breach_escalation" && d.status === "pending");
				if (pending) {
					escDecisionId = pending.decisionId;
					escRev = pending.expectedRevision;
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(escDecisionId).toMatch(/^dec_/);
			decisionGate.submitDecision({
				campaignId: cmpAccept.id,
				decisionId: escDecisionId,
				expectedRevision: escRev,
				chosenOptionId: "accept_with_warnings",
			});
			const acceptDone = await acceptPromise;
			expect(acceptDone.status).toBe("completed");
			expect(store.listFindings(cmpAccept.id).some((f) => f.status === "escalated")).toBe(true);

			// Scenario 3: Breach escalation -> abort_campaign
			const cmpAbort = coordinator.createCampaign({
				goal: "Breach abort test",
				maxRepairRounds: 0,
				enableLlmRedCritic: false,
			});
			const abortPromise = coordinator.startCampaign(cmpAbort.id);

			let abortDecId = "";
			let abortRev = 0;
			for (let i = 0; i < 60; i += 1) {
				const pending = store
					.listDecisions(cmpAbort.id)
					.find((d) => d.kind === "breach_escalation" && d.status === "pending");
				if (pending) {
					abortDecId = pending.decisionId;
					abortRev = pending.expectedRevision;
					break;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
			decisionGate.submitDecision({
				campaignId: cmpAbort.id,
				decisionId: abortDecId,
				expectedRevision: abortRev,
				chosenOptionId: "abort_campaign",
			});
			const abortDone = await abortPromise;
			expect(abortDone.status).toBe("failed");
		} finally {
			store.close();
		}
	});
});
