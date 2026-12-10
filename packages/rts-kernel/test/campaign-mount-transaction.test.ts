import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CampaignApplyConflictError,
	type CampaignMountRecoveryReport,
	CampaignMountTransactionError,
	createRtsKernelRuntime,
	type RtsKernelRuntime,
	SimulatedMountTxCrashError,
	startControlPlaneServer,
	withWorkspaceWriterLock,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeRuntimes: RtsKernelRuntime[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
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

function stageCampaignRevision(
	rt: RtsKernelRuntime,
	campaignId: string,
	mutate: (workspaceDir: string) => void,
	nextRevision: number,
): void {
	const campaign = rt.store.getCampaign(campaignId)!;
	mutate(campaign.workspaceDir);
	rt.store.updateCampaignRevision(campaignId, nextRevision);
	rt.store.updateCampaignStatus(campaignId, "completed");
}

function createScriptedOpenAiMockServer(
	handler: (info: { hasToolResult: boolean; userPromptTexts: string[] }) => {
		toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
		text?: string;
	},
) {
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		const lastMsg = body.messages?.[body.messages.length - 1];
		const hasToolResult = lastMsg?.role === "tool";
		const userPromptTexts = (body.messages ?? [])
			.filter((m) => m.role === "user")
			.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
		const step = handler({ hasToolResult, userPromptTexts });
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
		if (step.toolCalls && step.toolCalls.length > 0) {
			send({
				id: "cm-mock-1",
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							tool_calls: step.toolCalls.map((tc, index) => ({
								index,
								id: tc.id,
								type: "function",
								function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
							})),
						},
						finish_reason: null,
					},
				],
			});
			send({
				id: "cm-mock-1",
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
			});
		} else {
			send({
				id: "cm-mock-2",
				object: "chat.completion.chunk",
				created: 1700000002,
				model: "mock-model",
				choices: [{ index: 0, delta: { role: "assistant", content: step.text ?? "OK" }, finish_reason: null }],
			});
			send({
				id: "cm-mock-2",
				object: "chat.completion.chunk",
				created: 1700000002,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 130, completion_tokens: 8, total_tokens: 138 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
	return server;
}

async function listenHttpServer(server: http.Server): Promise<string> {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const addr = server.address() as { port: number };
	return `http://127.0.0.1:${addr.port}/v1`;
}

async function waitForThreadIdle(rt: RtsKernelRuntime, threadId: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const t = rt.store.getThread(threadId);
		if (t && t.status !== "running" && t.status !== "waiting_approval" && !t.ownerId) {
			return;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for thread ${threadId} idle`);
}

describe("T2-A: Shared mount writer lock, transactional campaign apply, rollback & crash recovery", () => {
	it("serializes Normal-thread writer and RTS apply on one mount via shared locksDir and rejects stale apply", async () => {
		const root = makeTempDir("rts-t2a-interleave-");
		const mountDir = join(root, "mount");
		const dataDir = join(root, "data");
		mkdirSync(mountDir, { recursive: true });
		writeFileSync(join(mountDir, "shared.txt"), "base-v0\n", "utf8");

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		const ws = rt.threadRuntime.mountWorkspace(mountDir);
		const camp = rt.coordinator.createCampaign({ goal: "Edit shared file", workspaceId: ws.workspaceId });
		stageCampaignRevision(rt, camp.id, (dir) => writeFileSync(join(dir, "shared.txt"), "rts-edit\n", "utf8"), 1);

		const locksDir = join(dataDir, "locks");
		const order: string[] = [];
		let lockAcquiredResolve!: () => void;
		const lockAcquired = new Promise<void>((r) => {
			lockAcquiredResolve = r;
		});
		let releaseBarrier!: () => void;
		const barrier = new Promise<void>((r) => {
			releaseBarrier = r;
		});

		const normalWriterPromise = withWorkspaceWriterLock(locksDir, async () => {
			order.push("normal-lock-enter");
			lockAcquiredResolve();
			await barrier;
			writeFileSync(join(mountDir, "shared.txt"), "normal-thread-edit\n", "utf8");
			order.push("normal-lock-exit");
		});

		await lockAcquired;
		const applyPromise = rt.coordinator.applyCampaignToMount(camp.id, { operationId: "apply-race-1" }).then(
			() => {
				order.push("rts-apply-ok");
				return { ok: true as const };
			},
			(err: unknown) => {
				order.push("rts-apply-conflict");
				return { ok: false as const, err };
			},
		);

		await new Promise((r) => setTimeout(r, 40));
		expect(order).toEqual(["normal-lock-enter"]);
		releaseBarrier();

		await normalWriterPromise;
		const applyOutcome = await applyPromise;
		expect(order).toEqual(["normal-lock-enter", "normal-lock-exit", "rts-apply-conflict"]);
		expect(applyOutcome.ok).toBe(false);
		if (!applyOutcome.ok) {
			expect(applyOutcome.err).toBeInstanceOf(CampaignApplyConflictError);
		}
		expect(readFileSync(join(mountDir, "shared.txt"), "utf8")).toBe("normal-thread-edit\n");

		// Explicit expectedMountBase mismatch triggers 409 stale_base without mutating disk.
		await expect(
			rt.coordinator.applyCampaignToMount(camp.id, { expectedMountBase: "apply_nonexistent" }),
		).rejects.toMatchObject({ code: "stale_base", statusCode: 409 });
	});

	it("supports multi-revision apply (create/modify/delete), suffix rollback, idempotency, and stale/external conflict rejection", async () => {
		const root = makeTempDir("rts-t2a-rollback-");
		const mountDir = join(root, "mount");
		const dataDir = join(root, "data");
		mkdirSync(mountDir, { recursive: true });
		writeFileSync(join(mountDir, "mod.txt"), "mod-v0\n", "utf8");
		writeFileSync(join(mountDir, "del.txt"), "del-v0\n", "utf8");

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		const ws = rt.threadRuntime.mountWorkspace(mountDir);
		const camp = rt.coordinator.createCampaign({ goal: "Multi rev test", workspaceId: ws.workspaceId });

		// Revision 1: modify mod.txt, delete del.txt, create nested/new1.txt
		stageCampaignRevision(
			rt,
			camp.id,
			(dir) => {
				writeFileSync(join(dir, "mod.txt"), "mod-v1\n", "utf8");
				rmSync(join(dir, "del.txt"));
				mkdirSync(join(dir, "nested"), { recursive: true });
				writeFileSync(join(dir, "nested", "new1.txt"), "new1-v1\n", "utf8");
			},
			1,
		);
		const apply1 = await rt.coordinator.applyCampaignToMount(camp.id, {
			expectedMountBase: "initial",
			operationId: "op-apply-r1",
		});
		expect(apply1.applyId).toBeTruthy();
		expect(readFileSync(join(mountDir, "mod.txt"), "utf8")).toBe("mod-v1\n");
		expect(existsSync(join(mountDir, "del.txt"))).toBe(false);
		expect(readFileSync(join(mountDir, "nested", "new1.txt"), "utf8")).toBe("new1-v1\n");

		// Idempotent replay returns exact receipt without duplicating revisions; mismatched params -> 409 operation_id_conflict.
		const replay1 = await rt.coordinator.applyCampaignToMount(camp.id, {
			expectedMountBase: "initial",
			operationId: "op-apply-r1",
		});
		expect(replay1.applyId).toBe(apply1.applyId);
		expect(rt.coordinator.listCampaignMountRevisions(camp.id)).toHaveLength(1);
		await expect(
			rt.coordinator.applyCampaignToMount(camp.id, {
				expectedMountBase: "initial",
				force: true,
				operationId: "op-apply-r1",
			}),
		).rejects.toMatchObject({ code: "operation_id_conflict", statusCode: 409 });

		// Preview rev 1 BEFORE rev 2, then apply rev 2 -> prior preview MUST fail with 409 stale_head!
		const stalePreview = rt.coordinator.previewCampaignRollback(camp.id, 1);
		expect(stalePreview.kind).toBe("ready");

		// Revision 2 (follow-up evolution): update mod.txt again and create new2.txt
		stageCampaignRevision(
			rt,
			camp.id,
			(dir) => {
				writeFileSync(join(dir, "mod.txt"), "mod-v2\n", "utf8");
				writeFileSync(join(dir, "new2.txt"), "new2-v2\n", "utf8");
			},
			2,
		);
		const apply2 = await rt.coordinator.applyCampaignToMount(camp.id, {
			expectedMountBase: apply1.applyId,
			operationId: "op-apply-r2",
		});
		expect(apply2.parentApplyId).toBe(apply1.applyId);
		expect(readFileSync(join(mountDir, "mod.txt"), "utf8")).toBe("mod-v2\n");
		expect(readFileSync(join(mountDir, "new2.txt"), "utf8")).toBe("new2-v2\n");

		if (stalePreview.kind !== "ready") throw new Error("unreachable");
		await expect(rt.coordinator.rollbackCampaignApply(camp.id, stalePreview.previewId)).rejects.toMatchObject({
			code: "stale_head",
			statusCode: 409,
		});

		// External edit on mount blocks rollback cleanly without modifying disk.
		writeFileSync(join(mountDir, "mod.txt"), "tampered\n", "utf8");
		const blockedPreview = rt.coordinator.previewCampaignRollback(camp.id, 1);
		expect(blockedPreview).toMatchObject({
			kind: "blocked",
			reason: "external_edit",
			paths: ["mod.txt"],
		});

		// Restore rev2 bytes, preview full suffix [1, 2], then mutate disk before confirm -> 409 external_edit!
		writeFileSync(join(mountDir, "mod.txt"), "mod-v2\n", "utf8");
		const validPreview = rt.coordinator.previewCampaignRollback(camp.id, 1);
		expect(validPreview.kind).toBe("ready");
		if (validPreview.kind !== "ready") throw new Error("unreachable");
		expect(validPreview.revisionIds).toEqual([1, 2]);
		expect(validPreview.paths).toEqual(
			expect.arrayContaining([
				{ relPath: "mod.txt", action: "restore" },
				{ relPath: "del.txt", action: "recreate" },
				{ relPath: "nested/new1.txt", action: "delete" },
				{ relPath: "new2.txt", action: "delete" },
			]),
		);

		writeFileSync(join(mountDir, "new2.txt"), "race-tamper\n", "utf8");
		await expect(rt.coordinator.rollbackCampaignApply(camp.id, validPreview.previewId)).rejects.toMatchObject({
			code: "external_edit",
			statusCode: 409,
		});

		// Re-preview clean and execute idempotent suffix rollback.
		writeFileSync(join(mountDir, "new2.txt"), "new2-v2\n", "utf8");
		const finalPreview = rt.coordinator.previewCampaignRollback(camp.id, 1);
		expect(finalPreview.kind).toBe("ready");
		if (finalPreview.kind !== "ready") throw new Error("unreachable");

		const rbReceipt = await rt.coordinator.rollbackCampaignApply(camp.id, finalPreview.previewId, "op-rb-1");
		expect(rbReceipt.rolledBackRevisionIds).toEqual([1, 2]);
		expect(rbReceipt.head).toBeNull();
		expect(readFileSync(join(mountDir, "mod.txt"), "utf8")).toBe("mod-v0\n");
		expect(readFileSync(join(mountDir, "del.txt"), "utf8")).toBe("del-v0\n");
		expect(existsSync(join(mountDir, "nested", "new1.txt"))).toBe(false);
		expect(existsSync(join(mountDir, "nested"))).toBe(false);
		expect(existsSync(join(mountDir, "new2.txt"))).toBe(false);
		const sourceAfterRb = rt.store.getCampaignM2Meta(camp.id)?.source;
		expect(sourceAfterRb?.kind).toBe("mount");
		if (sourceAfterRb?.kind === "mount") {
			expect(sourceAfterRb.appliedRevision).toBeUndefined();
		}
		// Rolled-back revision records remain preserved cleanly in SQLite history.
		const historyRevs = rt.coordinator.listCampaignMountRevisions(camp.id);
		expect(historyRevs).toHaveLength(2);
		expect(historyRevs.every((r) => r.state === "rolled_back")).toBe(true);

		// Idempotent rollback replay & conflict check.
		const rbReplay = await rt.coordinator.rollbackCampaignApply(camp.id, finalPreview.previewId, "op-rb-1");
		expect(rbReplay.operationId).toBe("op-rb-1");
		await expect(rt.coordinator.rollbackCampaignApply(camp.id, "other-preview", "op-rb-1")).rejects.toMatchObject({
			code: "operation_id_conflict",
			statusCode: 409,
		});

		// Legacy revision without durable preimage history returns blocked / missing_coverage.
		const campLegacy = rt.coordinator.createCampaign({ goal: "Legacy applied camp", workspaceId: ws.workspaceId });
		const legacyMeta = rt.store.getCampaignM2Meta(campLegacy.id)!;
		if (legacyMeta.source?.kind === "mount") {
			rt.store.setCampaignM2Meta(campLegacy.id, {
				source: { ...legacyMeta.source, appliedRevision: 4 },
			});
		}
		expect(rt.coordinator.previewCampaignRollback(campLegacy.id, 4)).toMatchObject({
			kind: "blocked",
			reason: "missing_coverage",
		});
	});

	it("recovers crash-interrupted applies across after_prepared, after_first_file, after_files_applied, and blocks both RTS and Normal writers on pending_conflict", async () => {
		const crashStages = ["after_prepared", "after_first_file", "after_files_applied"] as const;
		for (const stage of crashStages) {
			const root = makeTempDir(`rts-t2a-crash-${stage}-`);
			const mountDir = join(root, "mount");
			const dataDir = join(root, "data");
			mkdirSync(mountDir, { recursive: true });
			writeFileSync(join(mountDir, "a.txt"), "orig-a\n", "utf8");
			writeFileSync(join(mountDir, "b.txt"), "orig-b\n", "utf8");

			const rtCrash = createRtsKernelRuntime({
				campaignsRoot: dataDir,
				campaignMountTxTestHooks: {
					onMountOpStage: (hookStage) => {
						if (hookStage === stage) {
							throw new SimulatedMountTxCrashError(`Simulated crash at ${stage}`);
						}
					},
				},
			});
			activeRuntimes.push(rtCrash);
			const ws = rtCrash.threadRuntime.mountWorkspace(mountDir);
			const camp = rtCrash.coordinator.createCampaign({ goal: `Crash ${stage}`, workspaceId: ws.workspaceId });
			stageCampaignRevision(
				rtCrash,
				camp.id,
				(dir) => {
					writeFileSync(join(dir, "a.txt"), "next-a\n", "utf8");
					writeFileSync(join(dir, "b.txt"), "next-b\n", "utf8");
				},
				1,
			);

			await expect(
				rtCrash.coordinator.applyCampaignToMount(camp.id, { operationId: `op-crash-${stage}` }),
			).rejects.toThrow(SimulatedMountTxCrashError);

			if (stage === "after_first_file") {
				expect(readFileSync(join(mountDir, "a.txt"), "utf8")).toBe("next-a\n");
				expect(readFileSync(join(mountDir, "b.txt"), "utf8")).toBe("orig-b\n");
			}

			await rtCrash.close();
			activeRuntimes.pop();

			const rtRecovered = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rtRecovered);
			const report: CampaignMountRecoveryReport = rtRecovered.campaignMountRecoveryReport;
			expect(report.conflicts).toEqual([]);
			if (stage === "after_files_applied") {
				expect(report.recoveredOps).toContain(`op-crash-${stage}`);
				expect(readFileSync(join(mountDir, "a.txt"), "utf8")).toBe("next-a\n");
				expect(readFileSync(join(mountDir, "b.txt"), "utf8")).toBe("next-b\n");
				expect(rtRecovered.coordinator.listCampaignMountRevisions(camp.id, { activeOnly: true })).toHaveLength(1);
			} else {
				expect(report.rolledBackOps).toContain(`op-crash-${stage}`);
				expect(readFileSync(join(mountDir, "a.txt"), "utf8")).toBe("orig-a\n");
				expect(readFileSync(join(mountDir, "b.txt"), "utf8")).toBe("orig-b\n");
				expect(rtRecovered.coordinator.listCampaignMountRevisions(camp.id, { activeOnly: true })).toHaveLength(0);
			}
			await rtRecovered.close();
			activeRuntimes.pop();
		}

		// Now test post-crash external tamper -> pending_conflict quarantine + mutual cross-channel blocking until resolved!
		const root = makeTempDir("rts-t2a-quarantine-");
		const mountDir = join(root, "mount");
		const dataDir = join(root, "data");
		mkdirSync(mountDir, { recursive: true });
		writeFileSync(join(mountDir, "a.txt"), "orig-a\n", "utf8");
		writeFileSync(join(mountDir, "b.txt"), "orig-b\n", "utf8");

		const rt1 = createRtsKernelRuntime({
			campaignsRoot: dataDir,
			campaignMountTxTestHooks: {
				onMountOpStage: (hookStage) => {
					if (hookStage === "after_first_file") {
						throw new SimulatedMountTxCrashError("Crash mid-apply before tamper");
					}
				},
			},
		});
		activeRuntimes.push(rt1);
		const ws = rt1.threadRuntime.mountWorkspace(mountDir);
		const camp = rt1.coordinator.createCampaign({ goal: "Quarantine op", workspaceId: ws.workspaceId });
		stageCampaignRevision(
			rt1,
			camp.id,
			(dir) => {
				writeFileSync(join(dir, "a.txt"), "next-a\n", "utf8");
				writeFileSync(join(dir, "b.txt"), "next-b\n", "utf8");
			},
			1,
		);
		await expect(rt1.coordinator.applyCampaignToMount(camp.id, { operationId: "op-tamper" })).rejects.toThrow(
			SimulatedMountTxCrashError,
		);
		await rt1.close();
		activeRuntimes.pop();

		// External process modifies a.txt away from BOTH orig-a and next-a before kernel reboots.
		writeFileSync(join(mountDir, "a.txt"), "external-unexpected-bytes\n", "utf8");

		const mockServer = createScriptedOpenAiMockServer(({ hasToolResult }) => {
			if (hasToolResult) return { text: "TOOL_DONE" };
			return {
				toolCalls: [{ id: "tc_w", name: "write", arguments: { path: "normal.txt", content: "blocked?\n" } }],
			};
		});
		const baseUrl = await listenHttpServer(mockServer);
		try {
			const rt2 = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt2);
			rt2.keyStore.registerCustomProvider({
				providerId: "mock-q",
				name: "Mock Q",
				baseUrl,
				modelId: "mock-model",
				modelName: "Mock Model",
				reasoning: false,
				supportsImages: false,
			});
			rt2.keyStore.setApiKey("mock-q", "sk-mock");

			expect(rt2.campaignMountRecoveryReport.conflicts).toHaveLength(1);
			expect(rt2.campaignMountRecoveryReport.conflicts[0]!.opId).toBe("op-tamper");
			expect(readFileSync(join(mountDir, "a.txt"), "utf8")).toBe("external-unexpected-bytes\n");

			// Subsequent RTS apply on same mount must fail with 409 pending_conflict.
			await expect(
				rt2.coordinator.applyCampaignToMount(camp.id, { operationId: "op-blocked-apply" }),
			).rejects.toMatchObject({ code: "pending_conflict", statusCode: 409 });

			// Concurrent Normal-thread mediated write in direct mode on same mount must ALSO be blocked!
			const thr = rt2.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-q",
				mainModelId: "mock-model",
				subProviderId: "mock-q",
				subModelId: "mock-model",
			});
			await rt2.threadRuntime.sendTurn(thr.threadId, { text: "Try write while mount conflicted" });
			await waitForThreadIdle(rt2, thr.threadId);
			expect(existsSync(join(mountDir, "normal.txt"))).toBe(false);

			// Concurrent worktree applyThreadDiff must ALSO be blocked while pending mount conflict is unresolved!
			const wtThr = rt2.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "worktree",
				mainProviderId: "mock-q",
				mainModelId: "mock-model",
				subProviderId: "mock-q",
				subModelId: "mock-model",
			});
			expect(() => rt2.threadRuntime.applyThreadDiff(wtThr.threadId)).toThrow(/pending campaign mount conflict/i);

			// Resolve conflict -> Normal-thread writes & subsequent RTS apply resume working cleanly.
			expect(rt2.coordinator.resolveCampaignMountConflict(camp.id, "op-tamper")).toBe(true);
			await rt2.threadRuntime.sendTurn(thr.threadId, { text: "Try write after resolved" });
			await waitForThreadIdle(rt2, thr.threadId);
			expect(readFileSync(join(mountDir, "normal.txt"), "utf8")).toBe("blocked?\n");
		} finally {
			mockServer.close();
		}
	}, 20_000);

	it("exposes apply, mount-revisions, rollback preview/execute, and conflict resolve via HTTP routes", async () => {
		const root = makeTempDir("rts-t2a-http-");
		const mountDir = join(root, "mount");
		const dataDir = join(root, "data");
		mkdirSync(mountDir, { recursive: true });
		writeFileSync(join(mountDir, "app.txt"), "v0\n", "utf8");

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		const srv = await startControlPlaneServer(
			{
				store: rt.store,
				publisher: rt.publisher,
				barracks: rt.barracks,
				keyStore: rt.keyStore,
				coordinator: rt.coordinator,
				threadRuntime: rt.threadRuntime,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok" },
		);

		try {
			const ws = rt.threadRuntime.mountWorkspace(mountDir);
			const camp = rt.coordinator.createCampaign({ goal: "HTTP mount tx", workspaceId: ws.workspaceId });
			stageCampaignRevision(rt, camp.id, (dir) => writeFileSync(join(dir, "app.txt"), "v1\n", "utf8"), 1);

			const headers = { "content-type": "application/json", authorization: "Bearer tok" };
			const badBase = await fetch(`http://127.0.0.1:${srv.port}/v1/campaigns/${camp.id}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({ expectedMountBase: "wrong-head" }),
			});
			expect(badBase.status).toBe(409);
			const badBaseJson = (await badBase.json()) as { code?: string };
			expect(badBaseJson.code).toBe("stale_base");

			const applyRes = await fetch(`http://127.0.0.1:${srv.port}/v1/campaigns/${camp.id}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({ expectedMountBase: "initial", operationId: "http-op-1" }),
			});
			expect(applyRes.status).toBe(200);
			const applyJson = (await applyRes.json()) as { applyId: string; operationId: string };
			expect(applyJson.operationId).toBe("http-op-1");

			const revsRes = await fetch(`http://127.0.0.1:${srv.port}/v1/campaigns/${camp.id}/mount-revisions`, {
				headers: { authorization: "Bearer tok" },
			});
			expect(revsRes.status).toBe(200);
			const revsJson = (await revsRes.json()) as { revisions: Array<{ applyId: string }> };
			expect(revsJson.revisions).toHaveLength(1);

			const prevRes = await fetch(`http://127.0.0.1:${srv.port}/v1/campaigns/${camp.id}/rollback/preview`, {
				method: "POST",
				headers,
				body: JSON.stringify({ firstRevisionId: applyJson.applyId }),
			});
			expect(prevRes.status).toBe(200);
			const prevJson = (await prevRes.json()) as { kind: string; previewId: string };
			expect(prevJson.kind).toBe("ready");

			const rbRes = await fetch(`http://127.0.0.1:${srv.port}/v1/campaigns/${camp.id}/rollback`, {
				method: "POST",
				headers,
				body: JSON.stringify({ previewId: prevJson.previewId, operationId: "http-rb-1" }),
			});
			expect(rbRes.status).toBe(200);
			expect(readFileSync(join(mountDir, "app.txt"), "utf8")).toBe("v0\n");

			// Missing conflict resolve returns 404.
			const missingConflict = await fetch(
				`http://127.0.0.1:${srv.port}/v1/campaigns/${camp.id}/mount-conflicts/no-such-op/resolve`,
				{ method: "POST", headers },
			);
			expect(missingConflict.status).toBe(404);
			expect(CampaignMountTransactionError).toBeDefined();
		} finally {
			await srv.close();
		}
	});
});
