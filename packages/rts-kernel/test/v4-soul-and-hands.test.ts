import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ThreadEventEnvelope } from "../src/contracts/types.ts";
import { buildStaticSystemPrompt } from "../src/harness/cache-prompt-builder.ts";
import { getPermissionTools } from "../src/harness/permission-policy.ts";
import { fixture } from "./helpers/thread-review-fixture.ts";

const safe = [
	"archive_thread",
	"ask_user",
	"delete_thread",
	"delete_threads",
	"list_deleted_threads",
	"list_thread_audit",
	"list_threads",
	"rename_thread",
	"restore_thread",
	"unarchive_thread",
	"update_plan",
	"web_fetch",
	"web_search",
];
function script(...calls: { name: string; args: Record<string, unknown> }[]) {
	let step = 0;
	return () => calls[step++] ?? "这轮处理好了。";
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function events(f: Fixture) {
	const log: ThreadEventEnvelope[] = [];
	onTestFinished(f.rt.threadRuntime.subscribeEvents((e) => log.push(e)));
	return log;
}
async function decision(
	f: Fixture,
	id: string,
	choice: "allow_once" | "deny",
	kind: "patch_delete" | "session_delete",
) {
	const card = await vi.waitFor(() => {
		const found = f.rt.store.listThreadApprovals(id).find((c) => c.status === "pending");
		expect(found).toBeDefined();
		return found!;
	});
	expect(card.kind).toBe(kind);
	expect(card.options.map((o) => o.id)).toEqual(["allow_once", "deny"]);
	f.rt.threadRuntime.resolveApproval(id, card.decisionId, choice);
	return card;
}
describe("conversation style and capabilities", () => {
	it("keeps gentle guidance deterministic in bound and free conversation", async () => {
		for (const unbound of [true, false]) {
			const options = { unbound, interactionStyle: "claude", strategy: "auto", permissionLevel: "none" } as const;
			const prompt = buildStaticSystemPrompt(options);
			expect(prompt).toBe(buildStaticSystemPrompt(options));
			expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}|[a-z]:[\\/]/i);
			for (const marker of ["温柔接住三步法", "我不会", "没资格", "不想", "你自己去点"])
				expect(prompt).toContain(marker);
		}
		const f = await fixture();
		expect(
			f.rt.ecosystemRegistry
				.resolve({ workspaceId: f.workspaceId, workspaceRoot: f.workspace })
				.skills.some((s) => s.qualifiedName === "builtin:claude-gentle-companion" && s.enabled),
		).toBe(true);
		expect(getPermissionTools("read-only", false)).toEqual(["find", "grep", "ls", "read"]);
	});
	it("exposes exactly seven free-chat tools and no host paths in session listings", async () => {
		const f = await fixture(
			script(
				{ name: "list_threads", args: { limit: 100 } },
				{ name: "rename_thread", args: { title: "  新草图  " } },
			),
		);
		const log = events(f);
		const t = f.create({ workspaceId: undefined });
		const bound = f.create({ permissionLevel: "none" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "整理这段对话" });
		await f.wait(t.threadId);
		expect(f.requests[0].tools?.map((v) => v.function.name).sort()).toEqual(safe);
		const list = JSON.parse(String(f.requests[1].messages.find((m) => m.role === "tool")!.content));
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ threadId: t.threadId, workspaceId: t.workspaceId, isCurrent: true });
		expect(Object.keys(list[0]).sort()).toEqual([
			"isCurrent",
			"status",
			"threadId",
			"title",
			"updatedAt",
			"workspaceId",
		]);
		expect(f.rt.store.getThread(t.threadId)?.title).toBe("新草图");
		expect(log.find((e) => e.kind === "thread.meta.updated")?.data).toMatchObject({
			threadId: t.threadId,
			title: "新草图",
		});
		await f.rt.threadRuntime.sendTurn(bound.threadId, { text: "hello" });
		await f.wait(bound.threadId);
		expect(f.requests.at(-1)?.tools ?? []).toEqual([]);
	});
	it.each(["deny", "allow_once"] as const)(
		"requires %s on the exact target and informs both streams",
		async (choice) => {
			let target = "";
			let step = 0;
			const f = await fixture(() =>
				step++ === 0 ? { name: "delete_thread", args: { threadId: target } } : "收到了",
			);
			const log = events(f);
			const current = f.create({ workspaceId: undefined });
			target = f.create({ workspaceId: undefined }).threadId;
			await f.rt.threadRuntime.sendTurn(current.threadId, { text: "清理另一个会话" });
			const card = await decision(f, current.threadId, choice, "session_delete");
			expect(card.summary).toContain(target);
			await f.wait(current.threadId);
			const res = JSON.parse(String(f.requests.at(-1)!.messages.find((m) => m.role === "tool")!.content));
			if (choice === "deny") {
				expect(res).toMatchObject({ cancelled: true, threadId: target });
				expect(f.rt.store.getThread(target)).toBeDefined();
				expect(log.filter((e) => e.kind === "thread.deleted")).toHaveLength(0);
			} else {
				const trash = f.rt.store.listTrash().find((t) => t.threadId === target)!;
				expect(res).toEqual({
					deleted: true,
					threadId: target,
					deferred: false,
					titleSnapshot: trash.title,
					reason: null,
					recoverableUntil: trash.recoverableUntil,
					executed: true,
					confirmedByUser: true,
					cancelledBy: null,
					chosenOptionId: "allow_once",
					decisionId: card.decisionId,
				});
				expect(f.rt.store.getThread(target)).toBeUndefined();
				expect(
					log
						.filter((e) => e.kind === "thread.deleted")
						.map((e) => e.threadId)
						.sort(),
				).toEqual([current.threadId, target].sort());
			}
		},
	);
	it("finishes the last reply before deleting the current conversation", async () => {
		const f = await fixture(script({ name: "delete_thread", args: {} }));
		const log = events(f);
		const t = f.create({ workspaceId: undefined });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "删除这段会话" });
		await decision(f, t.threadId, "allow_once", "session_delete");
		await vi.waitFor(() => expect(f.rt.store.getThread(t.threadId)).toBeUndefined());
		const lastReply = log.findLastIndex(
			(e) => e.kind === "thread.message.end" && JSON.stringify(e.data).includes("这轮处理好了"),
		);
		const removed = log.findIndex((e) => e.kind === "thread.deleted");
		expect(lastReply).toBeGreaterThan(-1);
		expect(removed).toBeGreaterThan(lastReply);
	});
});
describe("checkpointed file management", () => {
	it("protects kernel journal files even when their parent directory is mounted", async () => {
		const path = "data/patch-journals/receipt.txt";
		const f = await fixture(
			script(
				{ name: "delete_file", args: { path } },
				{ name: "move_file", args: { fromPath: "project/app.js", toPath: path, overwrite: true } },
			),
		);
		writeFileSync(join(f.root, path), "journal");
		const { workspaceId } = f.rt.threadRuntime.mountWorkspace(f.root);
		const t = f.create({ workspaceId, permissionLevel: "full-access", sandboxMode: "direct" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "检查工作区内核目录保护" });
		await f.wait(t.threadId);
		const calls = f.rt.threadRuntime.getThreadSnapshot(t.threadId)!.messages.flatMap((m) => m.toolCalls ?? []);
		expect(calls.map((c) => c.isError)).toEqual([true, true]);
		expect(readFileSync(join(f.root, path), "utf8")).toBe("journal");
		expect(readFileSync(join(f.workspace, "app.js"), "utf8")).toContain("value = 1");
	});
	it("moves, overwrites and deletes without approval in full access and rewinds every byte", async () => {
		const src = Buffer.from([0, 255, 12]),
			old = Buffer.from([128, 1]);
		const f = await fixture(
			script(
				{ name: "move_file", args: { fromPath: "source.bin", toPath: "lib/target.bin", overwrite: true } },
				{
					name: "delete_file",
					args: { path: "prune.bin", expectedHash: createHash("sha256").update(src).digest("hex") },
				},
				{ name: "patch_files", args: { operations: [{ kind: "delete", path: "note.txt", oldText: "abc" }] } },
			),
		);
		mkdirSync(join(f.workspace, "lib"));
		for (const [p, b] of [
			["source.bin", src],
			["lib/target.bin", old],
			["prune.bin", src],
			["note.txt", "abc"],
		] as const)
			writeFileSync(join(f.workspace, p), b);
		const t = f.create({ permissionLevel: "full-access", sandboxMode: "direct" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "整理文件" });
		await f.wait(t.threadId);
		expect(f.rt.store.listThreadApprovals(t.threadId)).toHaveLength(0);
		for (const p of ["source.bin", "prune.bin", "note.txt"]) expect(existsSync(join(f.workspace, p)), p).toBe(false);
		expect(readFileSync(join(f.workspace, "lib/target.bin"))).toEqual(src);
		const cp = f.rt.threadRuntime.listTurnCheckpoints(t.threadId).checkpoints[0];
		expect(cp.changedPaths.sort()).toEqual(["lib/target.bin", "note.txt", "prune.bin", "source.bin"]);
		await f.rt.threadRuntime.rewindThreadToTurn(t.threadId, cp.turnId);
		expect(readFileSync(join(f.workspace, "source.bin"))).toEqual(src);
		expect(readFileSync(join(f.workspace, "lib/target.bin"))).toEqual(old);
		expect(readFileSync(join(f.workspace, "prune.bin"))).toEqual(src);
		expect(readFileSync(join(f.workspace, "note.txt"), "utf8")).toBe("abc");
	});
	it("asks before destructive read-write operations and honours a denied overwrite", async () => {
		const f = await fixture(
			script(
				{ name: "move_file", args: { fromPath: "app.js", toPath: "copy.txt", overwrite: true } },
				{ name: "delete_file", args: { path: "copy.txt" } },
				{ name: "patch_files", args: { operations: [{ kind: "delete", path: "old.txt", oldText: "note" }] } },
			),
		);
		for (const p of ["copy.txt", "old.txt"]) writeFileSync(join(f.workspace, p), "note");
		const t = f.create({ permissionLevel: "read-write", sandboxMode: "direct" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "整理项目" });
		await decision(f, t.threadId, "deny", "patch_delete");
		await decision(f, t.threadId, "allow_once", "patch_delete");
		await decision(f, t.threadId, "allow_once", "patch_delete");
		await f.wait(t.threadId);
		expect(existsSync(join(f.workspace, "app.js"))).toBe(true);
		for (const p of ["old.txt", "copy.txt"]) expect(existsSync(join(f.workspace, p))).toBe(false);
	});
	it("rejects traversal, protected targets, existing destinations and stale hashes", async () => {
		const f = await fixture(
			script(
				...["../x", ".git/config", "escape/key"].map((path) => ({ name: "delete_file", args: { path } })),
				{ name: "delete_file", args: { path: "app.js", expectedHash: "stale" } },
				{ name: "move_file", args: { fromPath: "app.js", toPath: "existing" } },
			),
		);
		mkdirSync(join(f.workspace, ".git"), { recursive: true });
		writeFileSync(join(f.workspace, ".git/config"), "keep");
		writeFileSync(join(f.home, "key"), "keep");
		symlinkSync(f.home, join(f.workspace, "escape"), "junction");
		writeFileSync(join(f.workspace, "existing"), "keep");
		const t = f.create({ permissionLevel: "full-access", sandboxMode: "direct" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "检查边界" });
		await f.wait(t.threadId);
		const calls = f.rt.threadRuntime.getThreadSnapshot(t.threadId)!.messages.flatMap((m) => m.toolCalls ?? []);
		expect(calls).toHaveLength(5);
		expect(calls.every((c) => c.isError)).toBe(true);
		expect(calls[3].outputText).toContain("STALE_EDIT");
		expect(readFileSync(join(f.home, "key"), "utf8")).toBe("keep");
		expect(readFileSync(join(f.workspace, "existing"), "utf8")).toBe("keep");
	});
});
