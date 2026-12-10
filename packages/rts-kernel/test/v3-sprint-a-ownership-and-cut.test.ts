import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { buildStaticSectorSystemPrompt, buildStaticSystemPrompt, SqliteStore } from "../src/index.ts";
import { fixture } from "./helpers/thread-review-fixture.ts";

function git(dir: string, ...args: string[]) {
	return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", ...args], {
		cwd: dir,
		windowsHide: true,
	});
}
function sha(bytes: Buffer | string) {
	return createHash("sha256").update(bytes).digest("hex");
}

describe("Sprint A workspace ownership", () => {
	for (const kind of ["git", "folder", "unbound"] as const) {
		for (const sandboxMode of ["direct", "worktree", "auto"] as const) {
			it(kind + " / " + sandboxMode + " starts with zero ownership", async () => {
				const f = await fixture();
				if (kind === "git") {
					git(f.workspace, "init");
					git(f.workspace, "add", "app.js");
					git(f.workspace, "commit", "-qm", "fixture");
					writeFileSync(join(f.workspace, "app.js"), "staged");
					git(f.workspace, "add", "app.js");
					writeFileSync(join(f.workspace, "app.js"), "unstaged");
				}
				writeFileSync(join(f.workspace, "旧 页面.html"), "old");
				writeFileSync(join(f.workspace, "新建测试稿.md"), "old");
				const { threadId } = f.create({ workspaceId: kind === "unbound" ? undefined : f.workspaceId, sandboxMode });
				const scanner = vi.spyOn(f.rt.threadRuntime, "getThreadDiff");
				const snapshot = f.rt.threadRuntime.getThreadSnapshot(threadId)!;
				expect(scanner).toHaveBeenCalledTimes(1);
				expect(snapshot).toMatchObject({
					diff: [],
					observedDiff: [],
					sessionArtifacts: [],
					redBlue: { hasReviewableChanges: false },
				});
				expect(snapshot.baselineId).toBeTruthy();
				expect(JSON.parse(snapshot.thread.baselineManifestJson!)).toMatchObject({
					baselineId: snapshot.baselineId,
					threadId,
					completeness: "complete",
				});
				if (kind === "git" && sandboxMode !== "worktree") {
					writeFileSync(join(f.workspace, "新建测试稿.md"), "new");
					writeFileSync(join(f.workspace, "旧 页面.html"), "new");
					const observed = f.rt.threadRuntime.getThreadSnapshot(threadId)!;
					expect(observed.diff.map((file) => file.path).sort()).toEqual(["新建测试稿.md", "旧 页面.html"]);
					expect(
						observed.diff.every((file) => file.beforeHash === sha("old") && file.afterHash === sha("new")),
					).toBe(true);
					expect(observed.sessionArtifacts).toEqual([]);
					expect(observed.redBlue?.hasReviewableChanges).toBe(false);
				}
			});
		}
	}

	it("marks bounded inventories and avoids false deletes at a scan boundary", async () => {
		const f = await fixture();
		for (let i = 0; i < 2001; i++) writeFileSync(join(f.workspace, "f" + String(i).padStart(4, "0")), "x");
		const thread = f.create();
		expect(JSON.parse(thread.baselineManifestJson!).completeness).toBe("truncated");
		writeFileSync(join(f.workspace, "000-new"), "new");
		expect(f.rt.threadRuntime.getThreadDiff(thread.threadId).some((file) => file.status === "deleted")).toBe(false);
		const inventory = await f.request("/v1/threads/" + thread.threadId + "/files");
		expect(inventory.truncated).toBe(true);
		expect(inventory.files).toHaveLength(500);
	}, 20000);

	it("tracks both spellings of a staged case-only Git rename", async () => {
		const f = await fixture();
		git(f.workspace, "init");
		git(f.workspace, "add", "app.js");
		git(f.workspace, "commit", "-qm", "fixture");
		const thread = f.create();
		git(f.workspace, "mv", "app.js", "temp.js");
		git(f.workspace, "mv", "temp.js", "APP.js");
		expect(f.rt.threadRuntime.getThreadDiff(thread.threadId).map((file) => [file.path, file.status])).toEqual([
			["APP.js", "added"],
			["app.js", "deleted"],
		]);
	});

	it("restores the original dirty and renamed Git bytes when discarding an isolated edit", async () => {
		const f = await fixture();
		git(f.workspace, "init");
		git(f.workspace, "add", "app.js");
		git(f.workspace, "commit", "-qm", "fixture");
		git(f.workspace, "mv", "app.js", "temp.js");
		git(f.workspace, "mv", "temp.js", "APP.js");
		writeFileSync(join(f.workspace, "APP.js"), "dirty at creation");
		writeFileSync(join(f.workspace, "已有 页面.html"), "untracked at creation");
		const thread = f.create({ sandboxMode: "worktree" });
		expect(f.rt.threadRuntime.getThreadDiff(thread.threadId)).toEqual([]);
		writeFileSync(join(thread.workingDir, "APP.js"), "edited in isolation");
		writeFileSync(join(thread.workingDir, "已有 页面.html"), "edited in isolation");
		expect(f.rt.threadRuntime.discardThreadDiff(thread.threadId).diff).toEqual([]);
		expect(readFileSync(join(thread.workingDir, "APP.js"), "utf8")).toBe("dirty at creation");
		expect(readFileSync(join(thread.workingDir, "已有 页面.html"), "utf8")).toBe("untracked at creation");
	});

	it("recovers a prepared writeback and preserves unrelated destination bytes on conflict", async () => {
		const f = await fixture();
		const thread = f.create({ sandboxMode: "worktree" });
		const path = join(f.workspace, "app.js");
		const before = readFileSync(path);
		const files = [
			{ path: "app.js", before: before.toString("base64"), beforeHash: sha(before), afterHash: sha("pending") },
		];
		f.rt.store.saveThreadApplyJournal(thread, "crash", f.workspace, files);
		writeFileSync(path, "external");
		expect(() => f.rt.threadRuntime.applyThreadDiff(thread.threadId, [])).toThrow(/conflict/);
		expect(readFileSync(path, "utf8")).toBe("external");
		writeFileSync(path, "pending");
		f.rt.threadRuntime.applyThreadDiff(thread.threadId, []);
		expect(readFileSync(path)).toEqual(before);
		expect(f.rt.store.listThreadApplyJournals()).toHaveLength(0);
	});

	it.each(["folder", "unborn"])("hashes same-length large replacements in %s", async (kind) => {
		const f = await fixture();
		if (kind === "unborn") git(f.workspace, "init");
		const bytes = Buffer.alloc(2 * 1024 * 1024 + 1);
		const beforeHash = sha(bytes);
		const path = join(f.workspace, "large.bin");
		writeFileSync(path, bytes);
		const { threadId } = f.create();
		bytes[bytes.length - 1] = 1;
		writeFileSync(path, bytes);
		expect(f.rt.threadRuntime.getThreadDiff(threadId)).toMatchObject([
			{ path: "large.bin", beforeHash, afterHash: sha(bytes) },
		]);
	});

	it("retains controlled write/edit/patch receipts, ignores observations and revokes only rewound ownership", async () => {
		let tool = { name: "write", args: {} as Record<string, unknown> };
		const f = await fixture((req) => (req.messages.at(-1)?.role === "tool" ? "完成" : tool));
		const thread = f.create({ permissionLevel: "full-access" });
		const { threadId } = thread;
		const turn = async (name: string, args: Record<string, unknown>) => {
			tool = { name, args };
			await f.rt.threadRuntime.sendTurn(threadId, { text: name });
			await f.wait(threadId);
			return f.rt.store.listThreadMessages(threadId).at(-1)!.delivery!;
		};
		const url = "/v1/threads/" + threadId + "/artifacts";
		const db = new DatabaseSync(join(f.root, "data", "rts-kernel.sqlite"), { readOnly: true });
		try {
			const first = await turn("write", { path: "made.txt", content: "one" });
			const created = [{ path: "made.txt", action: "added", location: "workspace" }];
			expect(first.changedFiles).toEqual(created);
			expect(first.turnArtifacts).toEqual(created);
			expect(await f.request(url + "?scope=turn&turnId=" + first.turnId)).toMatchObject({
				artifacts: created,
				baselineId: thread.baselineId,
			});
			const register = vi.spyOn(f.rt.store, "registerProjectBuilding");
			const scan = vi.spyOn(f.rt.threadRuntime, "getThreadDiff");
			writeFileSync(join(f.workspace, "external.md"), "another session");
			expect((await turn("write", { path: "made.txt", content: "one" })).turnArtifacts).toEqual([]);
			const read = await turn(process.platform === "win32" ? "powershell" : "bash", { command: "echo test" });
			expect(read.turnArtifacts).toEqual([]);
			expect(read.checks).toEqual([]);
			expect(register).not.toHaveBeenCalled();
			expect(scan).not.toHaveBeenCalled();
			expect(
				(await turn("edit", { path: "made.txt", edits: [{ oldText: "one", newText: "two" }] })).turnArtifacts?.[0]
					.action,
			).toBe("modified");
			const patch = await turn("patch_files", {
				operations: [{ kind: "create", path: "second.txt", newText: "three" }],
			});
			expect(patch.turnArtifacts?.map((file) => file.path)).toEqual(["second.txt"]);
			const rows = () =>
				db
					.prepare("SELECT origin,state FROM thread_mutation_receipts WHERE thread_id=? ORDER BY seq")
					.all(threadId);
			expect(rows().map((row) => row.origin)).toEqual(["write", "edit", "patch_files"]);
			await f.rt.threadRuntime.rewindThreadToTurn(threadId, patch.turnId);
			expect(rows().at(-1)?.state).toBe("rewound");
			expect((await f.request(url + "?scope=session")).artifacts).toEqual(created);
			expect(f.rt.threadRuntime.getThreadSnapshot(threadId)?.sessionArtifacts).toEqual(created);
			expect((await f.request(url + "?scope=turn&turnId=" + patch.turnId)).artifacts).toEqual([]);
		} finally {
			db.close();
		}
	});
});

describe("Sprint A cost and review boundaries", () => {
	it("has a compact Claude block and stable main and sector prefixes", () => {
		const base = { strategy: "auto", permissionLevel: "read-write", interactionStyle: "claude" } as const;
		const main = buildStaticSystemPrompt(base);
		const block = main.slice(main.indexOf("## Interaction"), main.indexOf("## Execution"));
		// DeepSeek-V3 measured 145 tokens for the 563-character shipped block. Guard the same byte budget in offline CI.
		expect(Buffer.byteLength(block) / 4).toBeLessThanOrEqual(180);
		const sector = { role: "tester", readOnly: false, roleInstruction: "Inspect the scope." };
		const a = { mcpServersSummary: ["B", "D:/cache/2026-12-10/foo", "A", "A"] };
		const b = { mcpServersSummary: ["A", "E:/elsewhere", "B"] };
		expect(buildStaticSystemPrompt({ ...base, ...a })).toBe(buildStaticSystemPrompt({ ...base, ...b }));
		const first = buildStaticSectorSystemPrompt({ ...sector, ...a });
		expect(first.split("\n\nYou are")[0]).toBe(buildStaticSystemPrompt({ ...base, ...a }).split("\n\nYou are")[0]);
		expect(first).toBe(buildStaticSectorSystemPrompt({ ...sector, ...b }));
		expect(first).not.toMatch(/[DE]:\/|2026-12-10/);
	});

	it("reuses deterministic receipts, invalidates a same-revision edit and keeps optional rules out of blocking review", async () => {
		const f = await fixture();
		const { threadId } = f.create();
		writeFileSync(join(f.workspace, "notes.md"), "TODO eval(x) Red Alert 3");
		writeFileSync(join(f.workspace, "icon.svg"), '<svg viewBox="0 0 20 20"><circle cx="9" cy="9" r="5"/></svg>');
		writeFileSync(join(f.workspace, "app.js"), "/* TODO\n eval(thing) */\nexport const x = 1; // eval(x)");
		const opts = {
			changedPaths: ["notes.md", "icon.svg", "app.js"],
			goal: "draw a simple SVG icon",
			enableLlmRedCritic: false,
		};
		const check = () => f.rt.threadRuntime.recheckThreadRedBlue(threadId, opts);
		const first = await check();
		expect(first.findings).toEqual([]);
		const again = await check();
		expect(again.checkRuns.some((run) => run.summary.startsWith("复用同内容检查收据"))).toBe(true);
		expect(
			again.checkRuns.filter((run) => run.checkKey === "wave1:unit-tests").every((run) => run.status !== "passed"),
		).toBe(true);
		writeFileSync(join(f.workspace, "app.js"), "export const x = eval('1');");
		expect((await check()).findings.some((finding) => finding.ruleId === "wave2-dynamic-eval")).toBe(true);
	});

	it("charges only accepted auto repairs, including after reconnect and client retries", async () => {
		const f = await fixture(() => "已核对");
		const { threadId } = f.create();
		writeFileSync(join(f.workspace, "app.js"), "export const x = eval('1');");
		await f.request("/v1/runtime/settings", { redBlueAutoConverge: true });
		const state = await f.rt.threadRuntime.startThreadRedBlueReview(threadId, {
			changedPaths: ["app.js"],
			enableLlmRedCritic: false,
		});
		const input = {
			text: "修复",
			autoConverge: true,
			replyToFindingId: state.findings[0].findingId,
			reviewChainId: state.autoConvergeBudget?.reviewChainId,
		};
		for (const id of ["repair-1", "repair-1", "repair-2"]) {
			await f.rt.threadRuntime.sendTurn(threadId, { ...input, clientTurnId: id });
			await f.wait(threadId);
		}
		const count = f.requests.length;
		await expect(f.rt.threadRuntime.sendTurn(threadId, { ...input, clientTurnId: "repair-3" })).rejects.toThrow(
			/上限/,
		);
		expect(f.requests).toHaveLength(count);
		expect(f.rt.threadRuntime.getThreadRedBlueState(threadId)?.autoConvergeRound).toBe(2);
	});
	it("persists the two-round cap and cancellation across connections", async () => {
		const f = await fixture();
		const thread = f.create();
		expect(f.rt.store.spendReviewRound(thread)).toBe(true);
		const reopened = new SqliteStore(join(f.root, "data", "rts-kernel.sqlite"), { skipInitialReconcile: true });
		try {
			expect(reopened.spendReviewRound(thread)).toBe(true);
			expect(f.rt.store.spendReviewRound(thread)).toBe(false);
			await f.rt.threadRuntime.cancelThreadRedBlueReview(thread.threadId);
			expect(reopened.getReviewBudget(thread, true)).toMatchObject({
				roundsSpent: 2,
				maxRounds: 2,
				cancelled: true,
			});
			expect(
				(
					await f.rt.threadRuntime.startThreadRedBlueReview(thread.threadId, {
						trigger: "auto",
						changedPaths: ["app.js"],
						enableLlmRedCritic: true,
					})
				).status,
			).toBe("cancelled");
		} finally {
			reopened.close();
		}
	});
});
