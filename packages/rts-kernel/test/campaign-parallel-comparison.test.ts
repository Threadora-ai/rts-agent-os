import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
	BarracksRegistry,
	type BattlefieldEventEnvelope,
	CampaignCoordinator,
	CampaignEventLog,
	CommanderDecisionGate,
	createDefaultSquadPreset,
	createRtsKernelRuntime,
	EconomyPowerGovernor,
	MineLeaseStore,
	type NormalVsRtsComparison,
	type RtsKernelRuntime,
	RuntimeKeyStore,
	type SectorBlueprintInput,
	SqliteStore,
	sectorsHaveOverlappingWriteRoots,
	type WorkerAssignment,
	type WorkerRunner,
	WorkspacePublisher,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeClosers.length > 0) {
		const closer = activeClosers.pop()!;
		await closer().catch(() => {});
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

function createBarrier(parties: number, timeoutMs = 6_000) {
	let arrived = 0;
	let releaseAll!: () => void;
	let rejectAll!: (err: Error) => void;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const gate = new Promise<void>((resolve, reject) => {
		releaseAll = resolve;
		rejectAll = reject;
	});

	return async (): Promise<void> => {
		arrived += 1;
		if (arrived === 1 && arrived < parties) {
			timer = setTimeout(() => {
				rejectAll(new Error(`Barrier timed out waiting for ${parties} parties (arrived=${arrived})`));
			}, timeoutMs);
			timer.unref?.();
		}
		if (arrived >= parties) {
			if (timer) clearTimeout(timer);
			releaseAll();
		}
		await gate;
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : "",
			)
			.join("\n");
	}
	return "";
}

function createIsolatedCoordinatorHarness(options: {
	workerFactory: (
		member: Parameters<NonNullable<ConstructorParameters<typeof CampaignCoordinator>[0]["workerFactory"]>>[0],
		deps: {
			store: SqliteStore;
			governor: EconomyPowerGovernor;
			emit: (env: BattlefieldEventEnvelope) => void;
		},
	) => WorkerRunner;
}) {
	const root = makeTempDir("rts-par-");
	const campaignsRoot = join(root, "campaigns");
	const store = new SqliteStore(join(campaignsRoot, "kernel.sqlite"));
	const keyStore = new RuntimeKeyStore();
	const barracks = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"), store);
	const eventLog = new CampaignEventLog({ store });
	let coordinator!: CampaignCoordinator;
	const emit = (env: BattlefieldEventEnvelope) => coordinator.emit(env);
	const leaseStore = new MineLeaseStore(store, emit);
	const publisher = new WorkspacePublisher(store, leaseStore, emit);
	const governor = new EconomyPowerGovernor(store, emit);
	const decisionGate = new CommanderDecisionGate(store, emit);

	coordinator = new CampaignCoordinator({
		campaignsRoot,
		store,
		leaseStore,
		publisher,
		governor,
		barracks,
		keyStore,
		decisionGate,
		campaignEventLog: eventLog,
		enableLlmRedCritic: false,
		autoResolveEscalations: true,
		workerFactory: (member) => options.workerFactory(member, { store, governor, emit }),
	});

	activeClosers.push(async () => {
		try {
			await coordinator.closeAll();
		} finally {
			store.close();
		}
	});

	return { root, store, leaseStore, publisher, governor, coordinator };
}

function makeSectorJson(
	sectors: Array<Partial<SectorBlueprintInput> & { sectorId: string; writeRoots: string[] }>,
): string {
	return JSON.stringify({
		sectors: sectors.map((s) => ({
			sectorId: s.sectorId,
			name: s.name ?? s.sectorId,
			role: s.role ?? "builder",
			objective: s.objective ?? `Implement ${s.sectorId}`,
			dependsOn: s.dependsOn ?? [],
			readRoots: s.readRoots ?? s.writeRoots,
			writeRoots: s.writeRoots,
			contracts: s.contracts ?? [`Contract for ${s.sectorId}`],
			acceptanceChecks: s.acceptanceChecks ?? [`Check for ${s.sectorId}`],
		})),
	});
}

function seedMultiModuleFixture(dir: string): void {
	mkdirSync(join(dir, "src", "auth"), { recursive: true });
	mkdirSync(join(dir, "src", "billing"), { recursive: true });
	mkdirSync(join(dir, "src", "report"), { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify({ name: "paired-fixture", type: "module" }, null, 2)}\n`,
		"utf8",
	);

	writeFileSync(join(dir, "src", "auth", "auth.mjs"), "export function verifyToken() { return false; }\n", "utf8");
	writeFileSync(
		join(dir, "src", "auth", "auth.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { verifyToken } from "./auth.mjs";',
			"",
			'test("verifyToken validates rts_valid_ tokens and rejects others", () => {',
			'  assert.equal(verifyToken("rts_valid_123"), true);',
			'  assert.equal(verifyToken("invalid_token"), false);',
			"});",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(join(dir, "src", "billing", "billing.mjs"), "export function computeTotal() { return 0; }\n", "utf8");
	writeFileSync(
		join(dir, "src", "billing", "billing.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { computeTotal } from "./billing.mjs";',
			"",
			'test("computeTotal multiplies price and qty with cent rounding", () => {',
			"  assert.equal(computeTotal(19.99, 2), 39.98);",
			"  assert.equal(computeTotal(5, 0), 0);",
			"});",
			"",
		].join("\n"),
		"utf8",
	);

	writeFileSync(join(dir, "src", "report", "report.mjs"), 'export function formatSummary() { return ""; }\n', "utf8");
	writeFileSync(
		join(dir, "src", "report", "report.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { formatSummary } from "./report.mjs";',
			"",
			'test("formatSummary formats user total", () => {',
			'  assert.equal(formatSummary("Ada", 39.98), "Ada: $39.98");',
			"});",
			"",
		].join("\n"),
		"utf8",
	);
}

const DEFECTIVE_AUTH_JS = [
	"// Seeded initial defect: broken token prefix AND unsafe eval call",
	"export function verifyToken(token) {",
	'  return Boolean(eval("1") && typeof token === "string" && token.startsWith("bad_"));',
	"}",
	"",
].join("\n");

const CLEAN_AUTH_JS = [
	"export function verifyToken(token) {",
	'  return typeof token === "string" && token.startsWith("rts_valid_");',
	"}",
	"",
].join("\n");

const CLEAN_BILLING_JS = [
	"export function computeTotal(price, qty) {",
	"  return Number((price * qty).toFixed(2));",
	"}",
	"",
].join("\n");

const CLEAN_REPORT_JS = [
	"export function formatSummary(name, total) {",
	'  return String(name) + ": $" + Number(total).toFixed(2);',
	"}",
	"",
].join("\n");

interface PairedMockCall {
	userText: string;
	toolResultCount: number;
}

function startPairedBenchmarkMockServer(moduleBuildDelayMs: number) {
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			model?: string;
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		const messages = body.messages ?? [];
		const userTexts = messages.filter((m) => m.role === "user").map((m) => messageText(m.content));
		const userText = userTexts.join("\n");
		const toolResultCount = messages.filter((m) => m.role === "tool").length;
		const model = body.model ?? "paired-mock-v1";

		const call: PairedMockCall = { userText, toolResultCount };

		let delayMs = 8;
		let assistantText: string | undefined;
		let toolCall: { id: string; name: string; args: Record<string, unknown> } | undefined;

		if (call.userText.includes("Inspect workspace metadata carefully, then respond strictly with JSON")) {
			assistantText = makeSectorJson([
				{
					sectorId: "sec-auth",
					name: "Auth Module",
					writeRoots: ["src/auth"],
					readRoots: ["src/auth"],
					contracts: ["exports verifyToken(token)"],
					acceptanceChecks: ["node --test src/auth/auth.test.mjs"],
				},
				{
					sectorId: "sec-billing",
					name: "Billing Module",
					writeRoots: ["src/billing"],
					readRoots: ["src/billing"],
					contracts: ["exports computeTotal(price, qty)"],
					acceptanceChecks: ["node --test src/billing/billing.test.mjs"],
				},
				{
					sectorId: "sec-report",
					name: "Report Module",
					writeRoots: ["src/report"],
					readRoots: ["src/report"],
					contracts: ["exports formatSummary(name, total)"],
					acceptanceChecks: ["node --test src/report/report.test.mjs"],
				},
			]);
		} else if (call.userText.includes("Blue-Team Field Repair Mission")) {
			delayMs = 12;
			if (call.toolResultCount === 0) {
				if (call.userText.includes('sector "Auth Module"') || call.userText.includes("(sec-auth)")) {
					toolCall = {
						id: "tc-repair-auth",
						name: "write",
						args: { path: "src/auth/auth.mjs", content: CLEAN_AUTH_JS },
					};
				} else if (call.userText.includes("(sec-billing)")) {
					toolCall = {
						id: "tc-repair-billing",
						name: "write",
						args: { path: "src/billing/billing.mjs", content: CLEAN_BILLING_JS },
					};
				} else {
					toolCall = {
						id: "tc-repair-report",
						name: "write",
						args: { path: "src/report/report.mjs", content: CLEAN_REPORT_JS },
					};
				}
			} else {
				assistantText = "Applied clean Red-Team repair and verified module compliance.";
			}
		} else if (call.userText.includes("<sector_assignment>")) {
			// RTS parallel build sector call
			if (call.toolResultCount === 0) {
				delayMs = moduleBuildDelayMs;
				if (call.userText.includes("sector_id: sec-auth")) {
					toolCall = {
						id: "tc-rts-auth",
						name: "write",
						args: { path: "src/auth/auth.mjs", content: DEFECTIVE_AUTH_JS },
					};
				} else if (call.userText.includes("sector_id: sec-billing")) {
					toolCall = {
						id: "tc-rts-billing",
						name: "write",
						args: { path: "src/billing/billing.mjs", content: CLEAN_BILLING_JS },
					};
				} else {
					toolCall = {
						id: "tc-rts-report",
						name: "write",
						args: { path: "src/report/report.mjs", content: CLEAN_REPORT_JS },
					};
				}
			} else {
				assistantText = "Completed initial module build.";
			}
		} else {
			// Normal single-thread sequential execution over the same 3 modules (with same initial auth defect)
			if (call.toolResultCount === 0) {
				delayMs = moduleBuildDelayMs;
				toolCall = {
					id: "tc-norm-auth",
					name: "write",
					args: { path: "src/auth/auth.mjs", content: DEFECTIVE_AUTH_JS },
				};
			} else if (call.toolResultCount === 1) {
				delayMs = moduleBuildDelayMs;
				toolCall = {
					id: "tc-norm-billing",
					name: "write",
					args: { path: "src/billing/billing.mjs", content: CLEAN_BILLING_JS },
				};
			} else if (call.toolResultCount === 2) {
				delayMs = moduleBuildDelayMs;
				toolCall = {
					id: "tc-norm-report",
					name: "write",
					args: { path: "src/report/report.mjs", content: CLEAN_REPORT_JS },
				};
			} else {
				assistantText = "Implemented src/auth/auth.mjs, src/billing/billing.mjs, and src/report/report.mjs.";
			}
		}

		await sleep(delayMs);
		if (res.writableEnded || res.destroyed) return;

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const send = (obj: unknown) => {
			if (!res.writableEnded && !res.destroyed) {
				res.write(`data: ${JSON.stringify(obj)}\n\n`);
			}
		};

		const usage = {
			prompt_tokens: 1800,
			completion_tokens: 120,
			total_tokens: 1920,
			prompt_tokens_details: { cached_tokens: 1200 },
		};

		if (toolCall) {
			send({
				id: `cmpl-${toolCall.id}`,
				object: "chat.completion.chunk",
				created: 1700000200,
				model,
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: toolCall.id,
									type: "function",
									function: {
										name: toolCall.name,
										arguments: JSON.stringify(toolCall.args),
									},
								},
							],
						},
						finish_reason: null,
					},
				],
			});
			send({
				id: `cmpl-${toolCall.id}`,
				object: "chat.completion.chunk",
				created: 1700000200,
				model,
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage,
			});
		} else {
			send({
				id: "cmpl-final",
				object: "chat.completion.chunk",
				created: 1700000200,
				model,
				choices: [
					{ index: 0, delta: { role: "assistant", content: assistantText ?? "DONE" }, finish_reason: null },
				],
			});
			send({
				id: "cmpl-final",
				object: "chat.completion.chunk",
				created: 1700000200,
				model,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage,
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});

	return {
		async listen(): Promise<string> {
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
			const addr = server.address() as { port: number };
			activeClosers.push(
				async () =>
					await new Promise<void>((r) => {
						server.close(() => r());
					}),
			);
			return `http://127.0.0.1:${addr.port}/v1`;
		},
	};
}

async function waitForThreadIdle(runtime: RtsKernelRuntime, threadId: string, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const thread = runtime.store.getThread(threadId);
		if (thread && (thread.status === "idle" || thread.status === "error" || thread.status === "interrupted")) {
			return thread;
		}
		await sleep(20);
	}
	throw new Error(`Timed out waiting for thread ${threadId} completion`);
}

describe("T2-D: Disjoint Parallel Sector Scheduling, Overlapping-Root Serialization, and Paired RTS Comparison", () => {
	it("executes disjoint sectors concurrently (2-party async barrier), respects dependencies, and enforces cross-root publish guards", async () => {
		const disjointBarrier = createBarrier(2, 4_000);
		let activeBuilders = 0;
		let maxConcurrentBuilders = 0;
		const timeline: string[] = [];

		const { governor, publisher, leaseStore, coordinator } = createIsolatedCoordinatorHarness({
			workerFactory: () => ({
				async run(assignment: WorkerAssignment) {
					if (assignment.phase === "recon") {
						return {
							status: "completed",
							assistantText: makeSectorJson([
								{ sectorId: "sec-a", writeRoots: ["src/mod-a"] },
								{ sectorId: "sec-b", writeRoots: ["src/mod-b"] },
								{ sectorId: "sec-c", dependsOn: ["sec-a", "sec-b"], writeRoots: ["src/mod-c"] },
							]),
							totalTokens: 120,
							totalCostUsd: 0.002,
						};
					}

					const res = governor.reserve({
						campaignId: assignment.campaignId,
						workerId: assignment.member.id,
						sectorId: assignment.sector.sectorId,
						estimatedTokens: 200,
						estimatedCostUsd: 0.005,
					});
					activeBuilders += 1;
					maxConcurrentBuilders = Math.max(maxConcurrentBuilders, activeBuilders);
					timeline.push(`start:${assignment.sector.sectorId}`);
					try {
						if (assignment.sector.sectorId === "sec-a" || assignment.sector.sectorId === "sec-b") {
							await disjointBarrier();
						} else if (assignment.sector.sectorId === "sec-c") {
							// Dependent sector MUST see both upstream published files already copied into its staging view.
							expect(readFileSync(join(assignment.stagingDir, "src/mod-a/index.mjs"), "utf8")).toContain(
								"SEC_A_OK",
							);
							expect(readFileSync(join(assignment.stagingDir, "src/mod-b/index.mjs"), "utf8")).toContain(
								"SEC_B_OK",
							);
						}

						const relDir = assignment.sector.writeRoots[0];
						mkdirSync(join(assignment.stagingDir, relDir), { recursive: true });
						const marker = assignment.sector.sectorId.toUpperCase().replace("-", "_");
						writeFileSync(
							join(assignment.stagingDir, relDir, "index.mjs"),
							`export const tag = "${marker}_OK";\n`,
							"utf8",
						);
						governor.settle(res.reservationId, 160, 0.004);
						timeline.push(`done:${assignment.sector.sectorId}`);
						return {
							status: "completed",
							assistantText: `Built ${assignment.sector.sectorId}`,
							totalTokens: 160,
							totalCostUsd: 0.004,
						};
					} finally {
						activeBuilders -= 1;
					}
				},
			}),
		});

		const camp = coordinator.createCampaign({
			goal: "Parallel disjoint modules with dependent aggregator",
			maxConcurrency: 3,
			maxRepairRounds: 1,
		});
		const finalCamp = await coordinator.startCampaign(camp.id);

		expect(finalCamp.status).toBe("completed");
		expect(maxConcurrentBuilders).toBe(2);
		expect(timeline.indexOf("start:sec-c")).toBeGreaterThan(timeline.indexOf("done:sec-a"));
		expect(timeline.indexOf("start:sec-c")).toBeGreaterThan(timeline.indexOf("done:sec-b"));
		expect(readFileSync(join(finalCamp.workspaceDir, "src/mod-a/index.mjs"), "utf8")).toContain("SEC_A_OK");
		expect(readFileSync(join(finalCamp.workspaceDir, "src/mod-b/index.mjs"), "utf8")).toContain("SEC_B_OK");
		expect(readFileSync(join(finalCamp.workspaceDir, "src/mod-c/index.mjs"), "utf8")).toContain("SEC_C_OK");

		// Prove cross-root write rejection in publisher for a sector exceeding its leased writeRoots.
		const escapeLease = leaseStore.claim(finalCamp.id, "cross-root-probe", "sec-a", ["src/mod-a"], 60_000);
		const view = await publisher.prepareStagingView(
			finalCamp.id,
			finalCamp.workspaceDir,
			join(finalCamp.workspaceDir, "..", "cross-staging"),
			finalCamp.revision,
		);
		writeFileSync(join(view.stagingDir, "src/mod-b/hijack.mjs"), "export const bad = true;\n", "utf8");
		await expect(
			publisher.publish({
				campaignId: finalCamp.id,
				workspaceDir: finalCamp.workspaceDir,
				stagingDir: view.stagingDir,
				baseRevision: view.baseRevision,
				baseManifest: view.baseManifest,
				leaseId: escapeLease.leaseId,
				fenceToken: escapeLease.fenceToken,
			}),
		).rejects.toThrow(/outside leased writeRoots/i);
		leaseStore.revoke(escapeLease.leaseId);
		expect(existsSync(join(finalCamp.workspaceDir, "src/mod-b/hijack.mjs"))).toBe(false);
	});

	it("serializes overlapping/nested writeRoots while allowing disjoint sectors to run concurrently", async () => {
		expect(sectorsHaveOverlappingWriteRoots({ writeRoots: ["src/mod-a"] }, { writeRoots: ["src/mod-b"] })).toBe(
			false,
		);
		expect(sectorsHaveOverlappingWriteRoots({ writeRoots: ["src/auth"] }, { writeRoots: ["src/author"] })).toBe(
			false,
		);
		expect(
			sectorsHaveOverlappingWriteRoots({ writeRoots: ["src/shared.mjs"] }, { writeRoots: ["src/shared.mjs"] }),
		).toBe(true);
		expect(sectorsHaveOverlappingWriteRoots({ writeRoots: ["src"] }, { writeRoots: ["src/ui"] })).toBe(true);
		expect(sectorsHaveOverlappingWriteRoots({ writeRoots: ["src/ui"] }, { writeRoots: ["src"] })).toBe(true);
		expect(sectorsHaveOverlappingWriteRoots({ writeRoots: ["."] }, { writeRoots: ["src/a"] })).toBe(true);
		expect(sectorsHaveOverlappingWriteRoots({ writeRoots: ["SRC/UI"] }, { writeRoots: ["src/ui/button.ts"] })).toBe(
			true,
		);

		const disjointWithOverlapBarrier = createBarrier(2, 4_000);
		let activeOverlapBuilders = 0;
		let maxActiveOverlapBuilders = 0;
		let activeAllBuilders = 0;
		let maxActiveAllBuilders = 0;

		const { governor, coordinator } = createIsolatedCoordinatorHarness({
			workerFactory: () => ({
				async run(assignment: WorkerAssignment) {
					if (assignment.phase === "recon") {
						return {
							status: "completed",
							assistantText: makeSectorJson([
								{ sectorId: "sec-parent", writeRoots: ["src"] },
								{ sectorId: "sec-child", writeRoots: ["src/ui"] },
								{ sectorId: "sec-child-dup", writeRoots: ["src/ui"] },
								{ sectorId: "sec-disjoint", writeRoots: ["docs"] },
							]),
							totalTokens: 100,
							totalCostUsd: 0.001,
						};
					}

					const id = assignment.sector.sectorId;
					const isOverlapGroup = id === "sec-parent" || id === "sec-child" || id === "sec-child-dup";
					const res = governor.reserve({
						campaignId: assignment.campaignId,
						workerId: assignment.member.id,
						sectorId: id,
						estimatedTokens: 200,
						estimatedCostUsd: 0.004,
					});

					activeAllBuilders += 1;
					maxActiveAllBuilders = Math.max(maxActiveAllBuilders, activeAllBuilders);
					if (isOverlapGroup) {
						activeOverlapBuilders += 1;
						maxActiveOverlapBuilders = Math.max(maxActiveOverlapBuilders, activeOverlapBuilders);
					}

					try {
						if (id === "sec-parent" || id === "sec-disjoint") {
							await disjointWithOverlapBarrier();
						}
						if (isOverlapGroup) {
							await sleep(45);
						}

						if (id === "sec-parent") {
							mkdirSync(join(assignment.stagingDir, "src", "ui"), { recursive: true });
							writeFileSync(join(assignment.stagingDir, "src/core.mjs"), "export const core = 1;\n", "utf8");
							writeFileSync(join(assignment.stagingDir, "src/ui/base.mjs"), "// parent\n", "utf8");
						} else if (id === "sec-child") {
							const prev = readFileSync(join(assignment.stagingDir, "src/ui/base.mjs"), "utf8");
							writeFileSync(join(assignment.stagingDir, "src/ui/base.mjs"), `${prev}// child\n`, "utf8");
							writeFileSync(
								join(assignment.stagingDir, "src/ui/widget.mjs"),
								"export const widget = 1;\n",
								"utf8",
							);
						} else if (id === "sec-child-dup") {
							const prev = readFileSync(join(assignment.stagingDir, "src/ui/base.mjs"), "utf8");
							writeFileSync(join(assignment.stagingDir, "src/ui/base.mjs"), `${prev}// child-dup\n`, "utf8");
						} else if (id === "sec-disjoint") {
							mkdirSync(join(assignment.stagingDir, "docs"), { recursive: true });
							writeFileSync(
								join(assignment.stagingDir, "docs/readme.md"),
								"# Docs\n\nGenerated by RTS.\n",
								"utf8",
							);
						}

						governor.settle(res.reservationId, 140, 0.003);
						return {
							status: "completed",
							assistantText: `Done ${id}`,
							totalTokens: 140,
							totalCostUsd: 0.003,
						};
					} finally {
						if (isOverlapGroup) {
							activeOverlapBuilders -= 1;
						}
						activeAllBuilders -= 1;
					}
				},
			}),
		});

		const camp = coordinator.createCampaign({
			goal: "Verify overlapping writeRoots serialization",
			maxConcurrency: 4,
			maxRepairRounds: 1,
		});
		const finalCamp = await coordinator.startCampaign(camp.id);

		expect(finalCamp.status).toBe("completed");
		expect(finalCamp.errorMessage).toBeUndefined();
		expect(maxActiveOverlapBuilders).toBe(1);
		expect(maxActiveAllBuilders).toBeGreaterThanOrEqual(2);
		expect(readFileSync(join(finalCamp.workspaceDir, "src/ui/base.mjs"), "utf8")).toBe(
			"// parent\n// child\n// child-dup\n",
		);
		expect(readFileSync(join(finalCamp.workspaceDir, "src/ui/widget.mjs"), "utf8")).toContain("widget = 1");
		expect(readFileSync(join(finalCamp.workspaceDir, "src/core.mjs"), "utf8")).toContain("core = 1");
		expect(readFileSync(join(finalCamp.workspaceDir, "docs/readme.md"), "utf8")).toContain("# Docs");
	});

	it("parallelizes disjoint Red-Team repairs concurrently while serializing overlapping nested repairs", async () => {
		const parallelRepairBarrier = createBarrier(2, 4_000);
		let activeRepairCount = 0;
		let maxConcurrentRepairs = 0;
		let activeBillingOverlapRepairs = 0;
		let maxBillingOverlapRepairs = 0;

		const { governor, coordinator, store } = createIsolatedCoordinatorHarness({
			workerFactory: () => ({
				async run(assignment: WorkerAssignment) {
					if (assignment.phase === "recon") {
						return {
							status: "completed",
							assistantText: makeSectorJson([
								{ sectorId: "sec-auth", writeRoots: ["src/auth"] },
								{ sectorId: "sec-billing", writeRoots: ["src/billing"] },
								{ sectorId: "sec-billing-tax", writeRoots: ["src/billing/tax"] },
							]),
							totalTokens: 100,
							totalCostUsd: 0.001,
						};
					}

					const id = assignment.sector.sectorId;
					const targetPath =
						id === "sec-auth"
							? "src/auth/auth.mjs"
							: id === "sec-billing"
								? "src/billing/invoice.mjs"
								: "src/billing/tax/vat.mjs";

					const res = governor.reserve({
						campaignId: assignment.campaignId,
						workerId: assignment.member.id,
						sectorId: id,
						estimatedTokens: 200,
						estimatedCostUsd: 0.005,
					});

					if (assignment.phase === "repair") {
						const isBillingOverlap = id === "sec-billing" || id === "sec-billing-tax";
						activeRepairCount += 1;
						maxConcurrentRepairs = Math.max(maxConcurrentRepairs, activeRepairCount);
						if (isBillingOverlap) {
							activeBillingOverlapRepairs += 1;
							maxBillingOverlapRepairs = Math.max(maxBillingOverlapRepairs, activeBillingOverlapRepairs);
						}
						try {
							if (id === "sec-auth" || id === "sec-billing") {
								await parallelRepairBarrier();
							}
							if (isBillingOverlap) {
								await sleep(40);
							}
							writeFileSync(
								join(assignment.stagingDir, targetPath),
								`export const clean_${id.replace(/[^a-z0-9]/gi, "_")} = () => true;\n`,
								"utf8",
							);
							governor.settle(res.reservationId, 150, 0.003);
							return {
								status: "completed",
								assistantText: `Repaired ${id}`,
								totalTokens: 150,
								totalCostUsd: 0.003,
							};
						} finally {
							if (isBillingOverlap) {
								activeBillingOverlapRepairs -= 1;
							}
							activeRepairCount -= 1;
						}
					}

					// Initial build seeds deterministic eval() defect in all 3 sectors.
					mkdirSync(join(assignment.stagingDir, assignment.sector.writeRoots[0]), { recursive: true });
					writeFileSync(
						join(assignment.stagingDir, targetPath),
						`export const dirty = () => eval("1 + 1");\n`,
						"utf8",
					);
					governor.settle(res.reservationId, 120, 0.002);
					return {
						status: "completed",
						assistantText: `Seeded defect in ${id}`,
						totalTokens: 120,
						totalCostUsd: 0.002,
					};
				},
			}),
		});

		const camp = coordinator.createCampaign({
			goal: "Repair multi-module defects safely in parallel",
			maxConcurrency: 3,
			maxRepairRounds: 2,
		});
		const finalCamp = await coordinator.startCampaign(camp.id);

		expect(finalCamp.status).toBe("completed");
		expect(maxConcurrentRepairs).toBeGreaterThanOrEqual(2);
		expect(maxBillingOverlapRepairs).toBe(1);
		const findings = store.listFindings(finalCamp.id);
		expect(findings.length).toBe(3);
		expect(findings.every((f) => f.status === "repaired")).toBe(true);
		expect(readFileSync(join(finalCamp.workspaceDir, "src/auth/auth.mjs"), "utf8")).not.toContain("eval");
		expect(readFileSync(join(finalCamp.workspaceDir, "src/billing/invoice.mjs"), "utf8")).not.toContain("eval");
		expect(readFileSync(join(finalCamp.workspaceDir, "src/billing/tax/vat.mjs"), "utf8")).not.toContain("eval");
	});

	it("5-run paired ThreadRuntime vs RTS CampaignCoordinator comparison demonstrates parallel speedup and seeded defect detection/repair (deterministic mock provider mechanics)", async () => {
		// Note: Uses a deterministic offline mock OpenAI HTTP server to verify RTS parallel mechanics,
		// Red-Team seeded defect detection/repair, and paired telemetry accounting — not a live LLM benchmark.
		const MODULE_BUILD_DELAY_MS = 2400;
		const server = startPairedBenchmarkMockServer(MODULE_BUILD_DELAY_MS);
		const baseUrl = await server.listen();

		interface PairedRunMetrics {
			run: number;
			normalCompleted: boolean;
			rtsCompleted: boolean;
			normalWallMs: number;
			rtsWallMs: number;
			rtsVerifiedDefects: number;
			rtsRepairedDefects: number;
			rtsFalsePositives: number;
			normalFailedTests: number;
			rtsFailedTests: number;
			normalCostUsd: number;
			rtsCostUsd: number;
			normalTokens: number;
			rtsTokens: number;
			normalCacheHitPct: number;
			rtsCacheHitPct: number;
			rtsCacheEligibleTokens: number;
			comparison: NormalVsRtsComparison;
		}

		const root = makeTempDir("rts-paired-5x-");
		const runtime = createRtsKernelRuntime({
			campaignsRoot: join(root, "kernel-data"),
			ecosystemUserHomeDir: join(root, "empty-home"),
			autoResolveEscalations: true,
			enableLlmRedCritic: false,
		});
		activeClosers.push(async () => {
			await runtime.close();
		});

		runtime.keyStore.registerCustomProvider({
			providerId: "paired-mock",
			name: "Paired Benchmark Mock",
			baseUrl,
			modelId: "paired-mock-v1",
			contextWindow: 128_000,
			maxTokens: 16_384,
			cost: { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.5 },
		});
		runtime.keyStore.setApiKey("paired-mock", "sk-paired-mock-key");

		const runTestSuiteCountFailed = (dir: string): number => {
			let failed = 0;
			for (const rel of ["src/auth/auth.test.mjs", "src/billing/billing.test.mjs", "src/report/report.test.mjs"]) {
				const res = spawnSync(process.execPath, ["--test", rel], {
					cwd: dir,
					windowsHide: true,
					encoding: "utf8",
				});
				if (res.status !== 0) failed += 1;
			}
			return failed;
		};

		const pairedRuns: PairedRunMetrics[] = [];
		const sharedPrompt =
			"Implement src/auth/auth.mjs, src/billing/billing.mjs, and src/report/report.mjs so all existing module node:test checks pass.";

		for (let run = 1; run <= 5; run += 1) {
			const normalRepo = join(root, `run-${run}-normal`);
			const rtsRepo = join(root, `run-${run}-rts`);
			seedMultiModuleFixture(normalRepo);
			seedMultiModuleFixture(rtsRepo);

			// Arm 1: Normal ThreadRuntime (identical provider, model, full-access tool policy)
			const wsNormal = runtime.threadRuntime.mountWorkspace(normalRepo);
			const thread = runtime.threadRuntime.createThread({
				workspaceId: wsNormal.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				strategy: "only",
				mainProviderId: "paired-mock",
				mainModelId: "paired-mock-v1",
			});

			const t0Normal = performance.now();
			await runtime.threadRuntime.sendTurn(thread.threadId, { text: sharedPrompt });
			const finalThread = await waitForThreadIdle(runtime, thread.threadId);
			const normalWallMs = Math.round(performance.now() - t0Normal);

			// Arm 2: RTS CampaignCoordinator (identical provider, model, budget, auto-parallel sectors + Red/Blue arena)
			const wsRts = runtime.threadRuntime.mountWorkspace(rtsRepo);
			const campaign = runtime.coordinator.createCampaign({
				goal: sharedPrompt,
				workspaceId: wsRts.workspaceId,
				defaultProviderId: "paired-mock",
				defaultModelId: "paired-mock-v1",
				maxConcurrency: 3,
				maxRepairRounds: 2,
				maxTokens: 200_000,
				maxCostUsd: 5.0,
				enableLlmRedCritic: false,
			});

			const t0Rts = performance.now();
			const finalCampaign = await runtime.coordinator.startCampaign(campaign.id);
			const rtsWallMs = Math.round(performance.now() - t0Rts);
			await runtime.coordinator.applyCampaignToMount(finalCampaign.id);

			const comparison = runtime.coordinator.compareWithThread(finalCampaign.id, finalThread.threadId);
			const snap = runtime.coordinator.getSnapshot(finalCampaign.id)!;
			const findings = snap.findings;
			const falsePositives = findings.filter((f) => f.sectorId !== "sec-auth").length;

			// Verify zero cross-root changes per sector using ModuleTelemetry projection.
			for (const mod of snap.modules) {
				const sector = snap.sectors.find((s) => s.sectorId === mod.moduleId);
				expect(sector).toBeDefined();
				for (const changedPath of mod.changedFiles) {
					expect(
						sector!.writeRoots.some(
							(rootPrefix) => changedPath === rootPrefix || changedPath.startsWith(`${rootPrefix}/`),
						),
					).toBe(true);
				}
			}

			const normalFailedTests = runTestSuiteCountFailed(normalRepo);
			const rtsFailedTests = runTestSuiteCountFailed(rtsRepo);

			pairedRuns.push({
				run,
				normalCompleted: finalThread.status === "idle",
				rtsCompleted: finalCampaign.status === "completed",
				normalWallMs,
				rtsWallMs,
				rtsVerifiedDefects: comparison.rts.verifiedDefectsCount ?? 0,
				rtsRepairedDefects: comparison.rts.repairedDefectsCount ?? 0,
				rtsFalsePositives: falsePositives,
				normalFailedTests,
				rtsFailedTests,
				normalCostUsd: comparison.normal.usage.totalCostUsd,
				rtsCostUsd: comparison.rts.usage.totalCostUsd,
				normalTokens: comparison.normal.usage.totalTokens,
				rtsTokens: comparison.rts.usage.totalTokens,
				normalCacheHitPct: comparison.normal.usage.cacheHitPct,
				rtsCacheHitPct: comparison.rts.usage.cacheHitPct,
				rtsCacheEligibleTokens: comparison.rts.cacheEligibleInputTokens ?? 0,
				comparison,
			});
		}

		const medianNormalMs = median(pairedRuns.map((r) => r.normalWallMs));
		const medianRtsMs = median(pairedRuns.map((r) => r.rtsWallMs));
		console.info(
			"[T2-D Paired Benchmark Summary — Deterministic Mock Provider]",
			JSON.stringify({
				runs: pairedRuns.length,
				medianNormalMs,
				medianRtsMs,
				runsData: pairedRuns.map(({ comparison: _cmp, ...summary }) => summary),
			}),
		);

		expect(medianRtsMs).toBeLessThan(medianNormalMs);
		for (const item of pairedRuns) {
			expect(item.normalCompleted).toBe(true);
			expect(item.rtsCompleted).toBe(true);
			expect(item.rtsFailedTests).toBe(0);
			expect(item.normalFailedTests).toBeGreaterThanOrEqual(1);
			expect(item.rtsVerifiedDefects).toBeGreaterThanOrEqual(2);
			expect(item.rtsRepairedDefects).toBe(item.rtsVerifiedDefects);
			expect(item.rtsFalsePositives).toBe(0);
			expect(item.comparison.rts.completedSectorCount).toBe(3);
			expect(item.comparison.rts.openBlockingDefectsCount).toBe(0);
			expect(item.comparison.rts.cacheEligibleInputTokens).toBeGreaterThan(0);
			expect(item.comparison.rts.wallDurationMs).toBeGreaterThan(0);
			expect(item.comparison.deltas.speedupRatio).not.toBeNull();
		}
	}, 120_000);
});
