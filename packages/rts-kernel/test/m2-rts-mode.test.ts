import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	applyCampaignChangesToMount,
	BarracksRegistry,
	BlueprintValidationError,
	buildReconPrompt,
	CampaignApplyConflictError,
	CampaignBusyError,
	CampaignCoordinator,
	CommanderDecisionGate,
	computeCacheHitPct,
	computeCampaignStructuredDiff,
	computeTokensPerSec,
	createDefaultSquadPreset,
	createFogExtensionFactory,
	createRtsKernelRuntime,
	EconomyPowerGovernor,
	extractBlueprintJson,
	MineLeaseStore,
	RedBlueArena,
	RuntimeKeyStore,
	SqliteStore,
	startControlPlaneServer,
	type WorkerAssignment,
	type WorkerRunner,
	WorkspacePublisher,
} from "@rts/kernel";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { startDesktopReviewProbe } from "./helpers/desktop-review-probe.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function initGitRepo(dir: string): void {
	execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir, windowsHide: true });
	writeFileSync(join(dir, "README.md"), "# Demo Repo\r\ninitial line\r\n", "utf8");
	execFileSync("git", ["add", "-A"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// Best-effort Windows temp cleanup
		}
	}
});

describe("Milestone 2: RTS Mode Mount Seeding, Apply Conflicts, Barracks Persistence & Usage Comparison", () => {
	it("migrates pre-M2 SQLite DB cleanly and persists Barracks mutations across restarts", async () => {
		const root = makeTempDir("rts-m2-mig-");
		const dbPath = join(root, "legacy.sqlite");

		// Simulate a minimal pre-M2 database without M2 tables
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
			INSERT INTO campaigns VALUES ('cmp_legacy', 'legacy goal', 'rts-opc-standard-v1', 10000, 1.0, 2, 'deepseek', 'deepseek-chat', 0, 'completed', 1, '${join(root, "w").replace(/\\/g, "\\\\")}', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z');
		`);
		legacyDb.close();

		const rt1 = createRtsKernelRuntime({ campaignsRoot: root, dbPath });
		const legacyCmp = rt1.store.getCampaign("cmp_legacy");
		expect(legacyCmp?.goal).toBe("legacy goal");
		expect(rt1.barracks.listMembers()).toHaveLength(4);
		expect(rt1.barracks.listMembers().every((m) => m.inheritDefaultModel === true)).toBe(true);

		// Start HTTP server to test registry CRUD + secret rejection + reset
		const srv1 = await startControlPlaneServer(
			{
				store: rt1.store,
				publisher: rt1.publisher,
				barracks: rt1.barracks,
				keyStore: rt1.keyStore,
				coordinator: rt1.coordinator,
				threadRuntime: rt1.threadRuntime,
				decisionGate: rt1.decisionGate,
				previewManager: rt1.previewManager,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok-mig" },
		);

		try {
			// Delete one default member
			const delRes = await fetch(`${srv1.baseUrl}/v1/registry/members/red-tester`, {
				method: "DELETE",
				headers: { Authorization: "Bearer tok-mig" },
			});
			expect(delRes.status).toBe(200);

			// Secret rejection
			const badSecretRes = await fetch(`${srv1.baseUrl}/v1/registry/members`, {
				method: "POST",
				headers: { Authorization: "Bearer tok-mig", "Content-Type": "application/json" },
				body: JSON.stringify({
					id: "custom-leak",
					name: "Leak",
					adapterType: "pi-model",
					faction: "blue",
					role: "custom",
					providerId: "deepseek",
					modelId: "deepseek-chat",
					apiKey: "sk-1234567890abcdef",
					systemPrompt: "hi",
					allowedTools: ["read"],
					budgetSharePct: 10,
				}),
			});
			expect(badSecretRes.status).toBe(400);
		} finally {
			await srv1.close();
			await rt1.close();
		}

		// Reopen DB: deleted default member must stay deleted!
		const rt2 = createRtsKernelRuntime({ campaignsRoot: root, dbPath });
		expect(rt2.barracks.listMembers().map((m) => m.id)).not.toContain("red-tester");
		expect(rt2.barracks.listMembers()).toHaveLength(3);
		expect(rt2.store.getCampaign("cmp_legacy")?.goal).toBe("legacy goal");

		const resetMembers = rt2.barracks.resetDefaults("openai", "gpt-5.2");
		expect(resetMembers).toHaveLength(4);
		expect(resetMembers[0].providerId).toBe("openai");
		await rt2.close();
	});

	it("seeds dirty Git mount cleanly (skipping node_modules/dist/junction/large-binary), computes zero rev-0 diff, enforces safe apply & deletion", async () => {
		const baseRoot = makeTempDir("rts-m2-mount-");
		const repoDir = join(baseRoot, "user-repo");
		const extDir = join(baseRoot, "external-target");
		const campaignsRoot = join(baseRoot, "campaigns-data");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(extDir, { recursive: true });
		writeFileSync(join(extDir, "secret.txt"), "external-secret", "utf8");

		initGitRepo(repoDir);
		// Make repo dirty + untracked + excluded dirs + oversized binary + junction
		writeFileSync(join(repoDir, "README.md"), "# Demo Repo\r\ndirty local edit\r\n", "utf8");
		writeFileSync(join(repoDir, "notes.txt"), "untracked-note", "utf8");
		mkdirSync(join(repoDir, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(repoDir, "node_modules", "pkg", "index.js"), "module.exports = 1;", "utf8");
		mkdirSync(join(repoDir, "dist"), { recursive: true });
		writeFileSync(join(repoDir, "dist", "bundle.js"), "console.log('old dist');", "utf8");
		const largeBinary = Buffer.alloc(2 * 1024 * 1024 + 512, 0);
		writeFileSync(join(repoDir, "assets-huge.bin"), largeBinary);
		let junctionCreated = false;
		try {
			symlinkSync(extDir, join(repoDir, "linked-dir"), "junction");
			junctionCreated = true;
		} catch {
			junctionCreated = false;
		}

		const store = new SqliteStore(join(campaignsRoot, "rts.sqlite"));
		const leaseStore = new MineLeaseStore(store);
		const publisher = new WorkspacePublisher(store, leaseStore);
		const governor = new EconomyPowerGovernor(store);
		const barracks = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"), store);
		const keyStore = new RuntimeKeyStore();
		const decisionGate = new CommanderDecisionGate(store);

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
			workerFactory: () => ({
				async run(assignment) {
					if (assignment.phase === "recon") {
						return {
							status: "completed",
							assistantText: JSON.stringify({
								sectors: [
									{
										sectorId: "core-sec",
										name: "Core Builder",
										role: "builder",
										objective: "Create src/app.js and collide dist/bundle.js",
										dependsOn: [],
										readRoots: ["README.md"],
										writeRoots: ["src", "dist"],
										contracts: ["src/app.js exports greet"],
										acceptanceChecks: ["node --check src/app.js"],
									},
								],
							}),
							totalTokens: 120,
							totalCostUsd: 0.0002,
						};
					}
					mkdirSync(join(assignment.stagingDir, "src"), { recursive: true });
					writeFileSync(
						join(assignment.stagingDir, "src", "app.js"),
						"export const greet = () => 'RTS M2 OK';\n",
						"utf8",
					);
					mkdirSync(join(assignment.stagingDir, "dist"), { recursive: true });
					writeFileSync(join(assignment.stagingDir, "dist", "bundle.js"), "console.log('new dist');", "utf8");
					store.recordCampaignUsageSample({
						campaignId: assignment.campaignId,
						sectorId: assignment.sector.sectorId,
						attemptId: assignment.attemptId,
						phase: assignment.phase,
						memberId: assignment.member.id,
						providerId: "deepseek",
						modelId: "deepseek-chat",
						inputTokens: 100,
						cacheReadTokens: 800,
						cacheWriteTokens: 100,
						outputTokens: 200,
						totalTokens: 1200,
						costUsd: 0.001,
						durationMs: 1200,
						generationMs: 1000,
						timedOutputTokens: 200,
					});
					return {
						status: "completed",
						assistantText: "Built src/app.js",
						totalTokens: 1200,
						totalCostUsd: 0.001,
					};
				},
			}),
		});

		const server = await startControlPlaneServer(
			{
				store,
				publisher,
				barracks,
				keyStore,
				coordinator,
				decisionGate,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok-m2" },
		);

		const headers = { Authorization: "Bearer tok-m2", "Content-Type": "application/json" };
		try {
			// Register workspace manually in store (matching mount flow without ThreadRuntime)
			const ws = store.upsertWorkspace({
				workspaceId: "ws_repo",
				name: "user-repo",
				rootPath: repoDir,
				kind: "git",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			});

			// Create sandbox campaign + confirm apply rejects cleanly
			const sbxRes = await fetch(`${server.baseUrl}/v1/campaigns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ goal: "Sandbox run" }),
			});
			expect(sbxRes.status).toBe(201);
			const sbxData = (await sbxRes.json()) as { campaign: { id: string; source: { kind: string } } };
			expect(sbxData.campaign.source.kind).toBe("sandbox");
			const sbxApply = await fetch(`${server.baseUrl}/v1/campaigns/${sbxData.campaign.id}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({}),
			});
			expect(sbxApply.status).toBe(400);

			// Delete sandbox campaign cleans disk
			const sbxDel = await fetch(`${server.baseUrl}/v1/campaigns/${sbxData.campaign.id}`, {
				method: "DELETE",
				headers: { Authorization: "Bearer tok-m2" },
			});
			expect(sbxDel.status).toBe(200);
			expect(existsSync(join(campaignsRoot, sbxData.campaign.id))).toBe(false);

			// Create mount-bound campaign
			const cmpRes = await fetch(`${server.baseUrl}/v1/campaigns`, {
				method: "POST",
				headers,
				body: JSON.stringify({ goal: "Build src/app.js", workspaceId: ws.workspaceId }),
			});
			expect(cmpRes.status).toBe(201);
			const cmpData = (await cmpRes.json()) as {
				campaign: {
					id: string;
					workspaceDir: string;
					source: { kind: string; workspaceId: string; baselineId: string };
				};
			};
			expect(cmpData.campaign.source.kind).toBe("mount");
			expect(cmpData.campaign.source.workspaceId).toBe("ws_repo");
			expect(cmpData.campaign.source.baselineId.length).toBeGreaterThan(8);

			// Excluded entries were NOT copied into campaign workspace
			expect(existsSync(join(cmpData.campaign.workspaceDir, "node_modules"))).toBe(false);
			expect(existsSync(join(cmpData.campaign.workspaceDir, "dist"))).toBe(false);
			expect(existsSync(join(cmpData.campaign.workspaceDir, "assets-huge.bin"))).toBe(false);
			if (junctionCreated) {
				expect(existsSync(join(cmpData.campaign.workspaceDir, "linked-dir"))).toBe(false);
			}
			// Dirty & untracked files WERE preserved cleanly
			expect(readFileSync(join(cmpData.campaign.workspaceDir, "README.md"), "utf8")).toContain("dirty local edit");
			expect(readFileSync(join(cmpData.campaign.workspaceDir, "notes.txt"), "utf8")).toBe("untracked-note");

			// Rev-0 structured diff must be EMPTY!
			const rev0Diff = (await (
				await fetch(`${server.baseUrl}/v1/campaigns/${cmpData.campaign.id}/diff?view=structured`, { headers })
			).json()) as { diff: unknown[] };
			expect(rev0Diff.diff).toEqual([]);

			// Execute campaign
			const completed = await coordinator.startCampaign(cmpData.campaign.id);
			expect(completed.status).toBe("completed");
			// Original repo remained isolated mid-campaign
			expect(existsSync(join(repoDir, "src", "app.js"))).toBe(false);

			// Structured diff shows src/app.js and dist/bundle.js
			const postDiff = (await (
				await fetch(`${server.baseUrl}/v1/campaigns/${cmpData.campaign.id}/diff?view=structured`, { headers })
			).json()) as { diff: Array<{ path: string; status: string }> };
			expect(postDiff.diff.map((d) => d.path).sort()).toEqual(["dist/bundle.js", "src/app.js"]);

			// Applying dist/bundle.js collides with skipped source path even with force=true -> non-forceable 409
			const skippedApplyRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmpData.campaign.id}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({ selectedPaths: ["dist/bundle.js"], force: true }),
			});
			expect(skippedApplyRes.status).toBe(409);
			const skippedBody = (await skippedApplyRes.json()) as {
				conflicts: Array<{ path: string; reason: string; forceable: boolean }>;
			};
			expect(skippedBody.conflicts[0]).toMatchObject({
				path: "dist/bundle.js",
				reason: "skipped_source_path",
				forceable: false,
			});

			// Create external conflict on src/app.js in mount root
			mkdirSync(join(repoDir, "src"), { recursive: true });
			writeFileSync(join(repoDir, "src", "app.js"), "// user wrote externally\n", "utf8");
			const extConflictRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmpData.campaign.id}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({ selectedPaths: ["src/app.js"], force: false }),
			});
			expect(extConflictRes.status).toBe(409);
			const extConflictBody = (await extConflictRes.json()) as {
				conflicts: Array<{ path: string; reason: string; forceable: boolean }>;
			};
			expect(extConflictBody.conflicts[0]).toMatchObject({
				path: "src/app.js",
				reason: "created_externally",
				forceable: true,
			});

			// Force-apply selective path succeeds cleanly and preserves unrelated dirty files
			const forceApplyRes = await fetch(`${server.baseUrl}/v1/campaigns/${cmpData.campaign.id}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({ selectedPaths: ["src/app.js"], force: true }),
			});
			expect(forceApplyRes.status).toBe(200);
			expect(readFileSync(join(repoDir, "src", "app.js"), "utf8")).toContain("RTS M2 OK");
			expect(readFileSync(join(repoDir, "README.md"), "utf8")).toContain("dirty local edit");
			expect(readFileSync(join(repoDir, "dist", "bundle.js"), "utf8")).toBe("console.log('old dist');");

			// Snapshot includes M2 usage telemetry (with cacheWriteTokens in denominator)
			const snap = (await (
				await fetch(`${server.baseUrl}/v1/campaigns/${cmpData.campaign.id}`, { headers })
			).json()) as {
				usage: { cacheHitPct: number; avgTokensPerSec: number; timedOutputTokens: number };
				sectorUsage: Record<string, { totalTokens: number }>;
			};
			expect(snap.usage.cacheHitPct).toBe(computeCacheHitPct(100, 800, 100));
			expect(snap.usage.avgTokensPerSec).toBe(computeTokensPerSec(200, 1000));
			expect(snap.sectorUsage["core-sec"]?.totalTokens).toBe(1200);

			// Busy guard for deleteCampaign while status is running
			store.updateCampaignStatus(cmpData.campaign.id, "running");
			await expect(coordinator.deleteCampaign(cmpData.campaign.id)).rejects.toThrow(CampaignBusyError);
			store.updateCampaignStatus(cmpData.campaign.id, "completed");

			const finalDel = await fetch(`${server.baseUrl}/v1/campaigns/${cmpData.campaign.id}`, {
				method: "DELETE",
				headers: { Authorization: "Bearer tok-m2" },
			});
			expect(finalDel.status).toBe(200);
			expect(existsSync(join(campaignsRoot, cmpData.campaign.id))).toBe(false);
		} finally {
			await server.close();
			store.close();
		}
	});

	it("bounds oversized tool results in fog extension and compares RTS vs Normal thread metrics accurately", async () => {
		const root = makeTempDir("rts-m2-cmp-");
		const folderDir = join(root, "proj");
		mkdirSync(folderDir, { recursive: true });
		writeFileSync(join(folderDir, "hello.txt"), "hi", "utf8");

		const rt = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		const server = await startControlPlaneServer(
			{
				store: rt.store,
				publisher: rt.publisher,
				barracks: rt.barracks,
				keyStore: rt.keyStore,
				coordinator: rt.coordinator,
				threadRuntime: rt.threadRuntime,
				decisionGate: rt.decisionGate,
				previewManager: rt.previewManager,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok-cmp" },
		);

		try {
			const ws = rt.threadRuntime.mountWorkspace(folderDir);
			const thr = rt.threadRuntime.createThread({ workspaceId: ws.workspaceId, title: "Normal thread" });
			rt.store.saveThread({
				...thr,
				usage: {
					turns: 4,
					userTurns: 1,
					assistantSteps: 4,
					inputTokens: 400,
					cacheReadTokens: 1600,
					cacheWriteTokens: 0,
					outputTokens: 300,
					totalTokens: 2300,
					cacheHitPct: 80,
					cacheMissedTokens: 0,
					cacheMissedCostUsd: 0,
					totalCostUsd: 0.004,
					totalDurationMs: 2500,
					totalGenerationMs: 1500,
					timedOutputTokens: 300,
					avgTokensPerSec: 200,
				},
			});

			const cmp = rt.coordinator.createCampaign({ goal: "Compare test", workspaceId: ws.workspaceId });
			rt.store.recordCampaignUsageSample({
				campaignId: cmp.id,
				sectorId: "sec-1",
				attemptId: "att-1",
				phase: "build",
				memberId: "blue-builder-core",
				providerId: "deepseek",
				modelId: "deepseek-chat",
				inputTokens: 100,
				cacheReadTokens: 900,
				cacheWriteTokens: 0,
				outputTokens: 200,
				totalTokens: 1200,
				costUsd: 0.002,
				durationMs: 1000,
				generationMs: 800,
				timedOutputTokens: 200,
			});

			const res = await fetch(
				`${server.baseUrl}/v1/campaigns/${cmp.id}/comparison?threadId=${encodeURIComponent(thr.threadId)}`,
				{ headers: { Authorization: "Bearer tok-cmp" } },
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				sameWorkspace: boolean;
				workspaceId: string;
				normal: { threadId: string };
				rts: { campaignId: string; usage: { avgTokensPerSec: number; cacheHitPct: number } };
				deltas: { costDeltaUsd: number; tokenDelta: number };
			};
			expect(body.sameWorkspace).toBe(true);
			expect(body.workspaceId).toBe(ws.workspaceId);
			expect(body.rts.usage.cacheHitPct).toBe(90);
			expect(body.rts.usage.avgTokensPerSec).toBe(250);
			expect(body.deltas.tokenDelta).toBe(-1100);
			expect(body.deltas.costDeltaUsd).toBe(-0.002);

			// Verify fog extension tool_result truncation
			const extFactory = createFogExtensionFactory({
				store: rt.store,
				campaignId: cmp.id,
				sectorId: "sec-1",
				attemptId: "att-1",
				stagingDir: cmp.workspaceDir,
				workspaceDir: cmp.workspaceDir,
				readRoots: ["."],
				writeRoots: ["."],
				systemPrompt: "sys",
				modelContextWindow: 128000,
			});
			let toolResultHandler:
				| ((event: { content: Array<{ type: string; text?: string }> }) => Promise<unknown>)
				| undefined;
			const registerExt = typeof extFactory === "function" ? extFactory : extFactory.factory;
			(registerExt as (pi: { on: (eventName: string, handler: (...args: unknown[]) => unknown) => void }) => void)({
				on(eventName, handler) {
					if (eventName === "tool_result") {
						toolResultHandler = handler as typeof toolResultHandler;
					}
				},
			});
			expect(toolResultHandler).toBeDefined();
			const huge = "x".repeat(40_000);
			const clipped = (await toolResultHandler!({ content: [{ type: "text", text: huge }] })) as {
				content: Array<{ text: string }>;
			};
			expect(clipped.content[0].text.length).toBeLessThan(huge.length);

			// Verify missing workspace throws explicitly instead of reporting fake deletions
			expect(() =>
				computeCampaignStructuredDiff(join(root, "does-not-exist"), { "a.txt": { hash: "abc", size: 2 } }),
			).toThrow(/missing/i);

			// Verify campaign-side junction replacing a seeded directory blocks deletion and apply
			const symlinkTestDir = join(root, "cmp-symlink-ws");
			const extSymTarget = join(root, "ext-sym-target");
			mkdirSync(join(symlinkTestDir, "sub"), { recursive: true });
			mkdirSync(extSymTarget, { recursive: true });
			writeFileSync(join(extSymTarget, "keep.txt"), "keep", "utf8");
			let symReady = false;
			try {
				rmSync(join(symlinkTestDir, "sub"), { recursive: true, force: true });
				symlinkSync(extSymTarget, join(symlinkTestDir, "sub"), "junction");
				symReady = true;
			} catch {
				symReady = false;
			}
			if (symReady) {
				const manifest = { "sub/keep.txt": { hash: "111", size: 4 } };
				const sDiff = computeCampaignStructuredDiff(symlinkTestDir, manifest);
				expect(sDiff[0]?.patch).toContain("Blocked symlink");
				expect(() =>
					applyCampaignChangesToMount({
						campaignWorkspaceDir: symlinkTestDir,
						mountRoot: folderDir,
						baselineManifest: manifest,
						force: true,
					}),
				).toThrow(CampaignApplyConflictError);
			}
		} finally {
			await server.close();
			await rt.close();
		}
	});

	it("normalizes mounted blueprint scopes/aliases, preserves schema on retry, clears completedAt/stale sectors, and scopes Red-Team checks", async () => {
		const root = makeTempDir("rts-m2-reg-");
		const mountDir = join(root, "mount-proj");
		mkdirSync(mountDir, { recursive: true });
		// Pre-existing defective legacy HTML that the campaign did NOT touch.
		writeFileSync(
			join(mountDir, "legacy-broken.html"),
			'<!doctype html><html><body><svg><rect width="NaN"/></svg></body></html>',
			"utf8",
		);

		// 1. Blueprint normalization & fail-closed boundaries
		const mountStylePath = `${mountDir}\\pony-lake-ride.html`;
		const mountForwardSlash = `${mountDir.replace(/\\/g, "/")}/sub/extra.html`;
		const normalized = extractBlueprintJson(
			JSON.stringify({
				sectors: [
					{
						id: "pony-sec",
						name: "Pony SVG",
						scope: "Build lake pony riding bike SVG",
						readRoots: [mountForwardSlash],
						writeRoots: [mountStylePath],
						deliverables: ["Valid standalone HTML"],
						acceptance: ["No external URLs"],
					},
				],
			}),
			{ mountRootPath: mountDir },
		);
		expect(normalized).toHaveLength(1);
		expect(normalized[0].sectorId).toBe("pony-sec");
		expect(normalized[0].objective).toBe("Build lake pony riding bike SVG");
		expect(normalized[0].readRoots).toEqual(["sub/extra.html"]);
		expect(normalized[0].writeRoots).toEqual(["pony-lake-ride.html"]);
		expect(normalized[0].contracts).toEqual(["Valid standalone HTML"]);
		expect(normalized[0].acceptanceChecks).toEqual(["No external URLs"]);

		expect(() =>
			extractBlueprintJson(
				JSON.stringify({
					sectors: [
						{
							sectorId: "bad-ext",
							name: "Escape",
							objective: "Bad writeRoot",
							writeRoots: ["C:\\Windows\\System32\\cmd.exe"],
						},
					],
				}),
				{ mountRootPath: mountDir },
			),
		).toThrow();

		expect(() =>
			extractBlueprintJson(
				JSON.stringify({
					sectors: [
						{
							sectorId: "bad-trav",
							name: "Traversal",
							objective: "Parent traversal",
							writeRoots: [`${mountDir}\\..\\escape.html`],
						},
					],
				}),
				{ mountRootPath: mountDir },
			),
		).toThrow();

		expect(() =>
			extractBlueprintJson(
				JSON.stringify({
					sectors: [
						{
							sectorId: "bad-dep",
							name: "Bad Dep",
							objective: "Malformed dependency field",
							dependsOn: "sec-1",
							writeRoots: ["a.html"],
						},
					],
				}),
			),
		).toThrow(BlueprintValidationError);

		expect(() =>
			extractBlueprintJson(
				JSON.stringify({
					sectors: [
						{
							sectorId: "bad-roots",
							name: "Bad Roots",
							objective: "Non-string root element",
							writeRoots: [123],
						},
					],
				}),
			),
		).toThrow(BlueprintValidationError);

		// 2. Recon prompt preserves schema + mount relative-path rules even with previousError
		const retryPrompt = buildReconPrompt({
			goal: "Draw pony riding bicycle on lake",
			files: [{ path: "legacy-broken.html", bytes: 72 }],
			mountRootPath: mountDir,
			previousError: "Every sector requires non-empty sectorId, name, and objective",
		});
		expect(retryPrompt).toContain("PREVIOUS BLUEPRINT REJECTED:");
		expect(retryPrompt).toContain("EXACT schema keys");
		expect(retryPrompt).toContain(`sandbox mirror of "${mountDir}"`);
		expect(retryPrompt).toContain('"sectorId"');
		expect(retryPrompt).toContain('"writeRoots"');

		// 3. Campaign retry resets stale sectors, clears completedAt, and runs mounted verification cleanly
		const dataDir = join(root, "data");
		const campaignsRoot = join(dataDir, "campaigns");
		const store = new SqliteStore(join(dataDir, "kernel.sqlite"));
		const keyStore = new RuntimeKeyStore();
		const barracks = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"), store);
		let coordRef: CampaignCoordinator | undefined;
		const emit = (env: any) => coordRef?.emit(env);
		const leaseStore = new MineLeaseStore(store, emit);
		const publisher = new WorkspacePublisher(store, leaseStore, emit);
		const governor = new EconomyPowerGovernor(store, emit);
		const decisionGate = new CommanderDecisionGate(store, emit);

		let reconCall = 0;
		let observedCompletedAtDuringRetry: string | undefined = "sentinel";
		const observedReconAttemptIds: string[] = [];
		const observedReconErrors: Array<string | undefined> = [];
		let observedCriticReadRoots: string[] | undefined;

		const mockWorker: WorkerRunner = {
			async run(assignment: WorkerAssignment) {
				if (assignment.phase === "recon") {
					reconCall += 1;
					observedReconAttemptIds.push(assignment.attemptId);
					observedReconErrors.push(assignment.reconPreviousError);
					if (reconCall === 1) {
						// Simulate legacy failed first attempt
						return {
							status: "completed",
							assistantText: JSON.stringify({ sectors: [{ bad: true }] }),
							totalTokens: 10,
							totalCostUsd: 0.0001,
						};
					}
					if (reconCall === 2) {
						// Fail attempt 2 so first campaign run enters failed state (while stale sector exists)
						return {
							status: "failed",
							assistantText: "",
							totalTokens: 10,
							totalCostUsd: 0.0001,
							errorMessage: "Simulated first-run failure",
						};
					}
					// Third recon call (after clicking retry): completedAt must already be cleared!
					observedCompletedAtDuringRetry = store.getCampaign(assignment.campaignId)?.completedAt;
					await new Promise((r) => setTimeout(r, 25));
					return {
						status: "completed",
						assistantText: JSON.stringify({
							sectors: [
								{
									sectorId: "pony-lake-sec",
									name: "Pony Lake Ride",
									role: "builder",
									objective: "Create pony-lake-ride.html",
									dependsOn: [],
									readRoots: ["pony-lake-ride.html"],
									writeRoots: ["pony-lake-ride.html"],
								},
							],
						}),
						totalTokens: 20,
						totalCostUsd: 0.0002,
					};
				}

				if (assignment.phase === "build") {
					writeFileSync(
						join(assignment.stagingDir, "pony-lake-ride.html"),
						[
							"<!doctype html><html><body>",
							'<svg viewBox="0 0 800 500">',
							'<rect x="0" y="0" width="800" height="300" fill="#bae6fd"/>',
							'<rect x="0" y="300" width="800" height="200" fill="#0284c7"/>',
							'<circle cx="280" cy="290" r="45" fill="none" stroke="#1e293b"/>',
							'<circle cx="480" cy="290" r="45" fill="none" stroke="#1e293b"/>',
							'<path d="M280 290 L380 230 L480 290 Z" fill="none" stroke="#ef4444"/>',
							'<circle cx="380" cy="180" r="24" fill="#d97706"/>',
							"</svg><footer>Generated by RTS-Agent</footer></body></html>",
						].join("\n"),
						"utf8",
					);
					return {
						status: "completed",
						assistantText: "Built clean pony SVG",
						totalTokens: 30,
						totalCostUsd: 0.0003,
					};
				}

				if (assignment.phase === "red_review") {
					observedCriticReadRoots = [...assignment.sector.readRoots];
					// Critic tries to cite untouched legacy-broken.html; Arena must discard ungrounded path!
					return {
						status: "completed",
						assistantText: JSON.stringify({
							findings: [
								{
									severity: "P0",
									filePath: "legacy-broken.html",
									lineStart: 1,
									summary: "Old file bug",
									evidence: "NaN",
								},
							],
						}),
						totalTokens: 15,
						totalCostUsd: 0.0001,
					};
				}

				return { status: "completed", assistantText: "ok", totalTokens: 5, totalCostUsd: 0 };
			},
		};

		try {
			const ws = store.upsertWorkspace({
				workspaceId: "ws_mount_reg",
				name: "mount-proj",
				rootPath: mountDir,
				kind: "folder",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			});
			const browser = await startDesktopReviewProbe();
			onTestFinished(browser.close);
			coordRef = new CampaignCoordinator({
				runtimeBrowserProbe: browser.probe,
				campaignsRoot,
				store,
				leaseStore,
				publisher,
				governor,
				barracks,
				keyStore,
				decisionGate,
				enableLlmRedCritic: true,
				workerFactory: () => mockWorker,
			});

			const cmp = coordRef.createCampaign({
				goal: "Draw pony riding bicycle on lake SVG HTML",
				workspaceId: ws.workspaceId,
				enableLlmRedCritic: true,
			});
			// Seed a stale sector to verify retry cleans it out
			store.upsertSector(cmp.id, {
				sectorId: "stale-sector",
				name: "Stale",
				role: "builder",
				objective: "Should be cleared",
				dependsOn: [],
				readRoots: [],
				writeRoots: ["stale.txt"],
				contracts: [],
				acceptanceChecks: [],
				status: "failed",
				hp: 0,
				maxHp: 100,
				lastError: "Old error",
				updatedAt: new Date().toISOString(),
			});

			const firstRun = await coordRef.startCampaign(cmp.id);
			expect(firstRun.status).toBe("failed");
			expect(firstRun.completedAt).toBeDefined();
			expect(observedReconErrors[0]).toBeUndefined();
			expect(observedReconErrors[1]).toContain("non-empty sectorId");
			// Failed retry recon must preserve existing sectors until replacement recon succeeds
			expect(store.listSectors(cmp.id).map((s) => s.sectorId)).toEqual(["stale-sector"]);

			const retryRun = await coordRef.startCampaign(cmp.id);
			expect(retryRun.status).toBe("completed");
			expect(observedCompletedAtDuringRetry).toBeUndefined();
			expect(retryRun.errorMessage).toBeUndefined();
			expect(new Set(observedReconAttemptIds).size).toBe(observedReconAttemptIds.length);
			const finalSnap = coordRef.getSnapshot(cmp.id)!;
			expect(finalSnap.sectors.map((s) => s.sectorId)).toEqual(["pony-lake-sec"]);
			expect(finalSnap.findings.filter((f) => f.status === "open" && f.severity !== "P2")).toEqual([]);
			expect(finalSnap.usage?.wallDurationMs).toBeGreaterThan(0);
			expect(observedCriticReadRoots).toEqual(["pony-lake-ride.html"]);

			// 4. Fog-of-War tool boundary remains fail-closed on host mount paths while offering relative hint
			const fogExt = createFogExtensionFactory({
				store,
				campaignId: cmp.id,
				sectorId: "pony-lake-sec",
				attemptId: "att-fog",
				stagingDir: cmp.workspaceDir,
				workspaceDir: cmp.workspaceDir,
				mountRootPath: mountDir,
				readRoots: ["pony-lake-ride.html"],
				writeRoots: ["pony-lake-ride.html"],
				systemPrompt: "sys",
				modelContextWindow: 128_000,
			});
			let toolCallHandler:
				| ((event: { toolName: string; input: Record<string, unknown> }) => Promise<unknown>)
				| undefined;
			const registerFog = typeof fogExt === "function" ? fogExt : fogExt.factory;
			(registerFog as (pi: { on: (eventName: string, handler: (...args: unknown[]) => unknown) => void }) => void)({
				on(eventName, handler) {
					if (eventName === "tool_call") {
						toolCallHandler = handler as typeof toolCallHandler;
					}
				},
			});
			expect(toolCallHandler).toBeDefined();
			const blockedMountRead = (await toolCallHandler!({
				toolName: "read",
				input: { path: join(mountDir, "pony-lake-ride.html") },
			})) as { block: boolean; reason: string };
			expect(blockedMountRead.block).toBe(true);
			expect(blockedMountRead.reason).toContain("host mounted directory");
			expect(blockedMountRead.reason).toContain("pony-lake-ride.html");

			const blockedExternalWrite = (await toolCallHandler!({
				toolName: "write",
				input: { path: "C:\\Windows\\System32\\bad.txt" },
			})) as { block: boolean; reason: string };
			expect(blockedExternalWrite.block).toBe(true);
			expect(blockedExternalWrite.reason).toContain("outside workspace boundary");

			// 5. Direct RedBlueArena check on mounted workspace with directory writeRoot ("src") ignores untouched src/legacy-broken.html
			const dirMountRoot = join(root, "mount-dir-scoped");
			mkdirSync(join(dirMountRoot, "src"), { recursive: true });
			writeFileSync(
				join(dirMountRoot, "src", "legacy-broken.html"),
				'<!doctype html><html><body><svg><rect width="NaN"/></svg></body></html>',
				"utf8",
			);
			const wsDirScoped = store.upsertWorkspace({
				workspaceId: "ws_dir_scoped",
				name: "mount-dir-scoped",
				rootPath: dirMountRoot,
				kind: "folder",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			});
			const cmpDirScoped = coordRef.createCampaign({
				goal: "Draw pony SVG in src",
				workspaceId: wsDirScoped.workspaceId,
				enableLlmRedCritic: true,
			});
			writeFileSync(
				join(cmpDirScoped.workspaceDir, "src", "pony.html"),
				[
					"<!doctype html><html><body>",
					'<svg viewBox="0 0 800 500">',
					'<rect x="0" y="0" width="800" height="300" fill="#bae6fd"/>',
					'<rect x="0" y="300" width="800" height="200" fill="#0284c7"/>',
					'<circle cx="280" cy="290" r="45" fill="none" stroke="#1e293b"/>',
					'<circle cx="480" cy="290" r="45" fill="none" stroke="#1e293b"/>',
					"</svg><footer>Generated by RTS-Agent</footer></body></html>",
				].join("\n"),
				"utf8",
			);
			observedCriticReadRoots = undefined;
			const arena = new RedBlueArena({
				runtimeBrowserProbe: browser.probe,
				store,
				publisher,
				barracks,
				governor,
				keyStore,
				createWorker: () => mockWorker,
			});
			const verifyRes = await arena.verifyRevision({
				campaign: cmpDirScoped,
				sectors: [
					{
						sectorId: "sec-src-dir",
						name: "Src Folder Sector",
						role: "builder",
						objective: "Create src/pony.html",
						dependsOn: [],
						readRoots: ["src"],
						writeRoots: ["src"],
						contracts: [],
						acceptanceChecks: [],
						status: "completed",
						hp: 100,
						maxHp: 100,
						updatedAt: new Date().toISOString(),
					},
				],
				verifyRoot: join(root, "verify-direct"),
				sessionsRoot: join(root, "sessions-direct"),
				agentDir: join(root, "agent-direct"),
				round: 1,
				enableLlmRedCritic: true,
				signal: new AbortController().signal,
			});
			expect(verifyRes.blockingFindings).toEqual([]);
			expect(verifyRes.findings.some((f) => f.filePath.includes("legacy-broken.html"))).toBe(false);
			expect(observedCriticReadRoots).toEqual(["src/pony.html"]);
		} finally {
			store.close();
		}
	});
});
