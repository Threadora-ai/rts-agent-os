import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { verifyBrowser } from "../src/harness/browser-verify.ts";
import { buildStaticSystemPrompt } from "../src/harness/cache-prompt-builder.ts";
import { modelOutputWindow, prepareThreadSummary } from "../src/harness/permission-policy.ts";
import { ProbeEvidence } from "../src/harness/probe-evidence.ts";
import { SqliteStore } from "../src/state/sqlite-store.ts";
import { type RuntimeBrowserProbe, runtimeIssues } from "../src/verification/runtime-browser-probe.ts";
import { fixture } from "./helpers/thread-review-fixture.ts";

describe("Track 1 production contracts", () => {
	it("retains samples after the interaction deadline and reuses the actual run identity", async () => {
		const coverage = {
			candidateCount: 2,
			clickedCount: 1,
			skipped: [{ selector: "#reset", label: "重置", reason: "destructive" }],
		};
		const f = await fixture();
		const t = f.create({ sandboxMode: "direct" });
		writeFileSync(join(f.workspace, "index.html"), "<button>ok</button>");
		const shot = join(f.root, "desktop.png");
		writeFileSync(shot, "fixture pixels");
		let calls = 0;
		const probe: RuntimeBrowserProbe = {
			probeVersion: "test",
			async probe(req) {
				calls++;
				return {
					ok: false,
					url: req.url,
					probeVersion: "test",
					loadStatus: "timed_out",
					timeoutPhase: "interactions",
					stages: {
						navigate: { status: "ok", durationMs: 8 },
						interactions: { status: "timed_out", durationMs: 77 },
					},
					viewports: (req.viewports ?? []).map((v) => ({
						...v,
						screenshotPath: shot,
						blankFrame: false,
						visibleElementCount: 1,
						rootHidden: false,
						monochromeRatio: 0,
						horizontalOverflowPx: 0,
						clippedInteractiveCount: 0,
						occludedInteractiveCount: 0,
					})),
					durationMs: 85,
					blockedExternalRequests: [],
					consoleErrors: [],
					pageErrors: [],
					failedLocalRequests: [],
					interactions: [],
					interactionCoverage: coverage,
					motion: {
						checked: true,
						animatedElementCount: 0,
						delayMs: 1,
						framePixelDiffRatio: 0,
						maxTranslationPx: 0,
						maxRotationDeg: 0,
						primaryTargetDisplaced: false,
						stationarySpinDetected: false,
						frame0Path: shot,
					},
				};
			},
		};
		const evidence = new ProbeEvidence(),
			ctx = {
				root: f.workspace,
				threadId: t.threadId,
				store: f.rt.store,
				probe,
				evidence,
				keys: [],
				changed: ["index.html"],
			};
		const signal = new AbortController().signal;
		const invalid = { target: "other.html", goal: "test" };
		expect(await verifyBrowser(ctx, invalid, signal)).toMatchObject({
			isError: true,
			errorCode: "invalid_arguments",
			unknownKeys: ["target"],
			requestedEntry: null,
			issues: [],
		});
		expect(await verifyBrowser(ctx, { entryPath: "missing.html" }, signal)).toMatchObject({
			errorCode: "entry_not_found",
			resolvedEntry: null,
			selectionReason: "explicit",
		});
		expect(calls).toBe(0);
		const first = await verifyBrowser(ctx, { entryPath: "index.html" }, signal);
		expect(first).toMatchObject({
			loadStatus: "loaded",
			verificationStatus: "partial",
			trigger: "tool",
			issues: [{ ruleId: "runtime-interactions-incomplete", severity: "P1" }],
			interactionCoverage: coverage,
		});
		if (first.unavailable) throw new Error(first.errorCode);
		const again = await verifyBrowser({ ...ctx, trigger: "auto_preflight" }, {}, signal);
		expect(again).toMatchObject({
			probeRunId: first.probeRunId,
			selectionReason: "changed_file",
			requestedEntry: null,
			reused: true,
			contentHash: first.contentHash,
		});
		expect(calls).toBe(1);
		expect(evidence.read(t.threadId, first.viewports![0].evidenceId!).toString()).toBe("fixture pixels");
		expect(() => evidence.read("other", first.motion!.frame0EvidenceId!)).toThrow("evidence_not_available");
		const expired = evidence.register("t", "p", "desktop", shot, 100)!;
		expect(() => evidence.read("t", expired, 1800100)).toThrow("evidence_not_available");
		writeFileSync(shot, "changed");
		expect(() => evidence.read(t.threadId, first.viewports![0].evidenceId!)).toThrow("evidence_changed");
		const raw = await probe.probe({ url: "http://localhost" }, signal);
		expect(
			runtimeIssues({ ...raw, timeoutPhase: "navigate", pageErrors: ["real error"] }, "").map((i) => i.ruleId),
		).toEqual(expect.arrayContaining(["runtime-load-failed", "runtime-page-error"]));
	});
	it.each(["partial", "failed"] as const)(
		"delivers completed execution with %s verification and links the blocking run",
		async (status) => {
			let step = 0;
			const probe: RuntimeBrowserProbe = {
				probeVersion: "phases",
				async probe(req) {
					return {
						url: req.url,
						probeVersion: "phases",
						ok: false,
						loadStatus: "timed_out",
						timeoutPhase: status === "failed" ? "navigate" : "interactions",
						stages: { navigate: { status: status === "failed" ? "timed_out" : "ok", durationMs: 10 } },
						durationMs: 10,
						viewports:
							status === "failed"
								? []
								: (req.viewports ?? []).map((v) => ({
										...v,
										blankFrame: false,
										rootHidden: false,
										monochromeRatio: 0,
										visibleElementCount: 1,
										horizontalOverflowPx: 0,
										clippedInteractiveCount: 0,
										occludedInteractiveCount: 0,
									})),
						motion: {
							checked: false,
							animatedElementCount: 0,
							delayMs: 0,
							framePixelDiffRatio: 0,
							maxTranslationPx: 0,
							maxRotationDeg: 0,
							primaryTargetDisplaced: false,
							stationarySpinDetected: false,
						},
						pageErrors: [],
						consoleErrors: [],
						interactions: [],
						failedLocalRequests: [],
						blockedExternalRequests: [],
					};
				},
			};
			const f = await fixture(
				() =>
					step++ === 0 ? { name: "write", args: { path: "index.html", content: "<main>页面</main>" } } : "写好了",
				probe,
			);
			const t = f.create({ sandboxMode: "direct", strategy: "only" });
			await f.rt.threadRuntime.sendTurn(t.threadId, { text: "请创建页面" });
			await f.wait(t.threadId);
			const delivery = f.rt.store.listThreadMessages(t.threadId).at(-1)?.delivery;
			expect(delivery).toMatchObject({
				outcome: status === "failed" ? "failed" : "completed",
				executionStatus: "completed",
				verificationStatus: status,
				browserVerify: { trigger: "auto_preflight", selectionReason: "changed_file" },
				blockingIssues: [
					{ severity: status === "failed" ? "P0" : "P1", probeRunId: delivery?.browserVerify?.probeRunId },
				],
			});
		},
	);
	it("rejects an unknown browser argument on the model wire without launching a probe", async () => {
		let step = 0;
		const f = await fixture(() =>
			step++ === 0 ? { name: "browser_verify", args: { target: "other.html" } } : "收到",
		);
		const t = f.create({ sandboxMode: "direct", permissionLevel: "read-write" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "检查页面" });
		await f.wait(t.threadId);
		const msg = f.requests.at(-1)?.messages.find((m) => m.role === "tool");
		expect(JSON.parse(String(msg?.content))).toMatchObject({
			errorCode: "invalid_arguments",
			unknownKeys: ["target"],
			isError: true,
		});
	});
	it("archives, previews and restores the transcript through the desktop API", async () => {
		const f = await fixture();
		const t = f.create();
		const id = t.threadId,
			base = "/v1/threads";
		await f.rt.threadRuntime.sendTurn(id, { text: "保留第一轮约束 BLUE-7" });
		await f.wait(id);
		const before = f.rt.store.listThreadMessages(id);
		expect((await f.request(base + "/" + id + "/archive", {})).thread.archivedAt).toBeTruthy();
		expect((await f.request(base)).threads).toEqual([]);
		expect((await f.request(base + "?includeArchived=1")).threads[0].threadId).toBe(id);
		await f.request(base + "/" + id + "/unarchive", {});
		const preview = await f.request(base + "/batch-delete", { threadIds: [id] });
		expect(preview.threads[0]).toMatchObject({
			threadId: id,
			title: "保留第一轮约束 BLUE-7",
			messageCount: before.length,
		});
		await f.request(base + "/batch-delete", { threadIds: [id], dryRun: false, reason: "清理测试" });
		expect((await f.request(base + "/trash")).threads[0].threadId).toBe(id);
		const restored = await fetch(f.http.baseUrl + base + "/trash/" + id + "/restore", {
			method: "POST",
			headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
			body: "{}",
		});
		const body = await restored.json();
		expect(restored.status, JSON.stringify(body)).toBe(200);
		expect(body).toMatchObject({ restored: true, thread: { threadId: id, status: "idle" } });
		expect(f.rt.store.listThreadMessages(id)).toEqual(before);
		const replay = f.rt.store.listThreadEventsAfter(id, 0);
		expect(replay.slice(-2).map((e) => e.kind)).toEqual(["thread.deleted", "thread.meta.updated"]);
		expect(replay.every((e, i) => i === 0 || e.seq === replay[i - 1].seq + 1)).toBe(true);
		expect((await f.request(base + "/audit")).entries.map((e: { action: string }) => e.action)).toEqual([
			"restore",
			"batch_delete",
			"delete",
			"unarchive",
			"archive",
		]);
		expect((await f.request(base + "/trash")).threads).toEqual([]);
	});
	it("upgrades a pre-archive database twice without losing legacy conversations", async () => {
		const f = await fixture();
		const dbFile = join(f.root, "legacy.sqlite");
		const seed = new SqliteStore(dbFile);
		const t = f.create();
		seed.upsertWorkspace(f.rt.store.getWorkspace(f.workspaceId)!);
		seed.createThread(t);
		seed.close();
		const db = new DatabaseSync(dbFile);
		db.exec("ALTER TABLE threads DROP COLUMN archived_at; DROP TABLE thread_trash; DROP TABLE thread_audit_log");
		db.close();
		for (let i = 0; i < 2; i++) {
			const migrated = new SqliteStore(dbFile);
			try {
				expect(migrated.listThreads()[0].threadId).toBe(t.threadId);
				expect(migrated.listTrash()).toEqual([]);
			} finally {
				migrated.close();
			}
		}
	});
	it("lists noisy profiles separately from user documents and cleans only previewed artifacts", async () => {
		const f = await fixture();
		const r = f.workspace;
		mkdirSync(join(r, ".ud_noise"));
		writeFileSync(join(r, ".ud_noise", "cache.bin"), "abc");
		mkdirSync(join(r, ".ud_source"));
		writeFileSync(join(r, ".ud_source", "styles.css"), "body {}");
		mkdirSync(join(r, ".ud_art"));
		writeFileSync(join(r, ".ud_art", "work.svg"), "<svg/>");
		writeFileSync(join(r, "_preview1.png"), "12345");
		const url = "/v1/workspaces/" + f.workspaceId + "/temp-artifacts";
		expect((await f.request(url)).totalBytes).toBe(8);
		expect(await f.request(url + "/clean", {})).toMatchObject({ dryRun: true, executed: false, totalBytes: 8 });
		const res = await f.request(url + "/clean", { dryRun: false, paths: ["_preview1.png"] });
		expect(res).toMatchObject({ executed: true, totalBytes: 5, receiptId: expect.any(String) });
		expect(existsSync(join(r, "_preview1.png"))).toBe(false);
		expect(existsSync(join(r, ".ud_art", "work.svg"))).toBe(true);
		expect(existsSync(join(r, ".ud_source", "styles.css"))).toBe(true);
		expect(existsSync(join(r, ".ud_noise", "cache.bin"))).toBe(true);
	});
	it("resolves directory aliases and records one decision for a batch", async () => {
		let step = 0,
			ids: string[] = [];
		const f = await fixture(() => {
			const tools = [
				{ name: "list_threads", args: { workspaceId: "project" } },
				{ name: "list_threads", args: { workspaceId: "missing" } },
				{ name: "archive_thread", args: { threadId: "missing" } },
				{ name: "delete_threads", args: { threadIds: ids } },
				{ name: "delete_threads", args: { threadIds: ids, dryRun: false, reason: "batch decision" } },
			];
			return tools[step++] ?? "结束";
		});
		const current = f.create(),
			first = f.create(),
			second = f.create();
		ids = [first.threadId, second.threadId];
		await f.rt.threadRuntime.sendTurn(current.threadId, { text: "整理会话" });
		const card = await vi.waitFor(
			() => {
				const pending = f.rt.store.listThreadApprovals(current.threadId).filter((row) => row.status === "pending");
				expect(pending).toHaveLength(1);
				return pending[0];
			},
			{ timeout: 12000 },
		);
		f.rt.threadRuntime.resolveApproval(current.threadId, card.decisionId, "allow_once");
		await f.wait(current.threadId);
		const content = f.requests
			.at(-1)!
			.messages.filter((m) => m.role === "tool")
			.map((m) => JSON.parse(String(m.content)));
		expect(content[0]).toMatchObject({ workspaceId: f.workspaceId, resolvedFrom: "project" });
		expect(content[1]).toMatchObject({ errorCode: "workspace_not_found", requestedWorkspaceId: "missing" });
		expect(content[2]).toEqual({
			errorCode: "thread_not_found",
			threadId: "missing",
			suggestion: "调用 list_threads 确认现有会话 ID",
		});
		expect(content[3]).toMatchObject({
			dryRun: true,
			threads: [
				{ threadId: ids[0], messageCount: 0 },
				{ threadId: ids[1], messageCount: 0 },
			],
		});
		expect(content[4]).toMatchObject({
			executed: true,
			confirmedByUser: true,
			chosenOptionId: "allow_once",
			decisionId: card.decisionId,
			deletedThreadIds: ids,
		});
		const audit = f.rt.store.listThreadAudit().filter((a) => a.action === "batch_delete");
		expect(audit).toHaveLength(2);
		expect(audit.every((a) => a.decisionId === card.decisionId && a.reason === "batch decision")).toBe(true);
	});
	it("filters noisy profile paths before the find result limit and reports true tool lengths", async () => {
		let step = 0;
		const f = await fixture(
			() =>
				[
					{ name: "find", args: { pattern: "*.txt", limit: 1 } },
					{ name: "find", args: { pattern: "*.txt", path: ".ud_noise" } },
					{ name: "read", args: { path: "real.txt" } },
					{ name: "read", args: { path: "real.txt" } },
				][step++] ?? "好了",
		);
		const t = f.create({ sandboxMode: "direct" });
		mkdirSync(join(f.workspace, ".ud_noise"));
		writeFileSync(join(f.workspace, ".ud_noise", "noise.txt"), "noise");
		writeFileSync(join(f.workspace, "real.txt"), Array.from({ length: 700 }, (_, i) => "第" + i + "行").join("\n"));
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "检查文件" });
		await f.wait(t.threadId);
		const answers = f.requests.at(-1)!.messages.filter((m) => m.role === "tool");
		expect(answers[0].content).toContain("real.txt");
		expect(answers[0].content).toContain("ignoredDirs");
		expect(answers[0].content).not.toContain("noise.txt");
		expect(answers[1].content).toContain("noise.txt");
		expect(answers[2].content).toContain("nextOffset");
		const events = f.rt.store.listThreadEventsAfter(t.threadId, 0).filter((e) => e.kind === "thread.tool.end");
		expect(events.at(-1)?.data).toMatchObject({
			originalLines: 700,
			modelTruncated: true,
			modelChars: expect.any(Number),
		});
		const reads = events
			.filter((e) => (e.data as { toolName: string }).toolName === "read")
			.map(
				(e) =>
					e.data as { toolCallId: string; canonicalArgsHash: string; repeatedCallOf?: string; retryOf?: string },
			);
		expect(reads).toHaveLength(2);
		expect(reads[1].canonicalArgsHash).toBe(reads[0].canonicalArgsHash);
		expect(reads[1].repeatedCallOf).toBe(reads[0].toolCallId);
		expect(reads[1].retryOf).toBeUndefined();
		const msg = f.rt.store.listThreadMessages(t.threadId).find((m) => m.usage);
		expect(msg?.usage).toMatchObject({
			systemHash: expect.stringMatching(/^[a-f0-9]{64}$/),
			toolsSchemaHash: expect.any(String),
			skillCatalogHash: expect.any(String),
		});
	});
	it("keeps first-turn labels in compaction input and removes vanished reads from both lists", async () => {
		const f = await fixture();
		const prep = {
			previousSummary: "Prior\n<read-files>\napp.js\nmoved.js\n</read-files>",
			fileOps: { read: new Set(["app.js", "moved.js"]) },
		};
		const instruction = prepareThreadSummary(prep, f.workspace, "保留中文与 TRACK_PURPLE 标签");
		expect([...prep.fileOps.read]).toEqual(["app.js"]);
		expect(instruction).toContain("保留中文与 TRACK_PURPLE 标签");
		expect(prep.previousSummary).toContain("<read-files>\napp.js\n</read-files>");
		expect(prep.previousSummary).not.toContain("moved.js");
	});
	it("rejects an ambiguous workspace name and resolves a qualified path", async () => {
		let step = 0,
			root = "";
		const f = await fixture(
			() =>
				[
					{ name: "list_threads", args: { workspaceId: "project" } },
					{ name: "list_threads", args: { workspaceId: root } },
				][step++] ?? "完成",
		);
		root = f.workspace;
		const other = join(f.root, "second", "project");
		mkdirSync(other, { recursive: true });
		f.rt.threadRuntime.mountWorkspace(other);
		const t = f.create();
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "查项目里的会话" });
		await f.wait(t.threadId);
		const data = f.requests
			.at(-1)!
			.messages.filter((m) => m.role === "tool")
			.map((m) => JSON.parse(String(m.content)));
		expect(data[0]).toMatchObject({ errorCode: "workspace_ambiguous", requestedWorkspaceId: "project" });
		expect(data[1]).toMatchObject({ workspaceId: f.workspaceId, resolvedFrom: f.workspace });
	});
	it("reports provider-side byte and line limits when both output layers truncate", () => {
		const tail = Array.from({ length: 600 }, (_, i) => String(i + 601)).join("\n");
		const cut = modelOutputWindow(
			tail,
			1,
			{ truncated: true, content: tail, outputLines: 600, totalBytes: 123456, totalLines: 1200 },
			true,
		);
		expect(cut.truncation).toMatchObject({
			sdkTruncated: true,
			nextOffset: 1,
			originalBytes: 123456,
			originalLines: 1200,
			originalChars: null,
		});
		expect(cut.truncation?.keptRanges[0][0]).toBe(601);
	});
	it("reports exact omitted lines and blocks a too-small compaction with numeric eligibility", async () => {
		const lines = Array.from({ length: 901 }, (_, i) => "第" + i + "行");
		const text = lines.join("\n");
		const cut = modelOutputWindow(text, 10);
		expect(cut.truncation).toMatchObject({ originalBytes: Buffer.byteLength(text), originalLines: 901 });
		expect(cut.truncation!.nextOffset).toBe(cut.truncation!.omittedRanges[0][0]);
		expect(cut.text.length).toBeLessThanOrEqual(24000);
		expect(cut.text.split("\n").length).toBeLessThanOrEqual(400);
		const f = await fixture();
		const t = f.create();
		await expect(f.rt.threadRuntime.compactThread(t.threadId)).rejects.toMatchObject({
			diagnostic: {
				skipReason: "session_too_small",
				eligibleHistoryTokens: 0,
				keepRecentTokens: expect.any(Number),
			},
		});
		expect(
			f.rt.store.listThreadEventsAfter(t.threadId, 0).find((e) => e.kind === "thread.context.changed")?.data,
		).toMatchObject({ skipReason: "session_too_small" });
	});
	it("exposes only free-chat skills and teaches the current review protocol", () => {
		const dir = join(import.meta.dirname, "../builtin-ecosystem/skills");
		const skills = readdirSync(dir).map((name) => ({ name, disableModelInvocation: false }));
		const options = {
			strategy: "auto" as const,
			permissionLevel: "read-write" as const,
			interactionStyle: "claude" as const,
			unbound: true,
			skills,
		};
		const prompt = buildStaticSystemPrompt(options);
		expect(prompt).toBe(buildStaticSystemPrompt(options));
		expect(prompt).not.toMatch(
			/Workspace & Coding Discipline|Execution Mode|read_batch|run_diagnostics|run_parallel_sectors|delegate_subagent/,
		);
		for (const mark of ["claude-gentle-companion", "大白话", "1–2 轮", "ask_user", "归档", "回收站"])
			expect(prompt).toContain(mark);
		for (const { name } of skills) {
			const body = readFileSync(join(dir, name, "SKILL.md"), "utf8");
			expect(body).not.toMatch(/wave1:runtime-browser|国产模型高发反模式清单/);
			expect(body).toContain("file_link_base");
		}
	});
});
