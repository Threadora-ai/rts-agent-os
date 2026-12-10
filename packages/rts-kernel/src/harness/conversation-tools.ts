import { basename, isAbsolute, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { ThreadRuntime } from "./thread-runtime.ts";

export interface Decision {
	decisionId: string | null;
	chosenOptionId: string | null;
	confirmedByUser: boolean;
	executed: boolean;
	cancelledBy: "user" | "policy" | null;
}
export interface DeleteMeta {
	reason?: string;
	decisionId?: string | null;
	chosenOptionId?: string | null;
	recoverableUntil: string;
	batch?: boolean;
}
export function createConversationTools(
	rt: ThreadRuntime,
	store: SqliteStore,
	currentId: string,
	confirm: (paths: string[], summary: string, id: string, target?: string) => Promise<boolean>,
	decision: (id: string, executed: boolean) => Decision,
	defer: (meta: DeleteMeta) => void,
): ToolDefinition[] {
	const result = (details: unknown, isError = false) => ({
		isError,
		content: [{ type: "text" as const, text: JSON.stringify(details) }],
		details,
	});
	const missing = (threadId: string) =>
		result({ errorCode: "thread_not_found", threadId, suggestion: "调用 list_threads 确认现有会话 ID" }, true);
	const filter = Type.Object({
		workspaceId: Type.Optional(Type.String()),
		limit: Type.Optional(Type.Integer({ minimum: 1 })),
		includeArchived: Type.Optional(Type.Boolean()),
	});
	const one = Type.Object({
		threadId: Type.Optional(Type.String()),
		reason: Type.Optional(Type.String({ maxLength: 400 })),
	});
	const rename = Type.Object({ ...one.properties, title: Type.String({ minLength: 1, maxLength: 200 }) });
	const batch = Type.Object({
		threadIds: Type.Array(Type.String(), { minItems: 1, maxItems: 100 }),
		dryRun: Type.Optional(Type.Boolean()),
		reason: Type.Optional(Type.String()),
	});
	const clean = Type.Object({
		paths: Type.Optional(Type.Array(Type.String())),
		dryRun: Type.Optional(Type.Boolean()),
	});
	const ws = () => store.getThread(currentId)!.workspaceId;
	async function remove(id: string, ids: string[], reason: string | undefined, dryRun: boolean, bulk: boolean) {
		for (const target of ids) if (!store.getThread(target)) return missing(target);
		const threads = rt.previewDeletion(ids);
		if (dryRun) return result({ dryRun, threads });
		const ok = await confirm(
			[],
			"删除" +
				threads.map((t) => "《" + t.title + "》 (" + t.threadId + ")").join("、") +
				"？点「先留着」可以保留。" +
				(reason ?? ""),
			id,
			threads.map((t) => t.threadId).join(","),
		);
		const approval = decision(id, ok);
		const recoverableUntil = new Date(Date.now() + 14 * 86400000).toISOString();
		const target = threads[0];
		const base = {
			...approval,
			titleSnapshot: target.title,
			reason: reason ?? null,
			...(!bulk ? { threadId: target.threadId } : { threads }),
		};
		if (!ok)
			return result({
				...base,
				recoverableUntil: null,
				cancelled: true,
				guidance: "用户选择保留会话；可温和询问是否只是当前草稿不合心意，需要帮忙重做或新建干净对话。",
			});
		const meta = { ...approval, reason, recoverableUntil, batch: bulk };
		const deletedThreadIds: string[] = [];
		for (const t of threads)
			if (t.threadId !== currentId && (await rt.deleteThread(t.threadId, currentId, meta)))
				deletedThreadIds.push(t.threadId);
		const deferred = threads.some((t) => t.threadId === currentId);
		if (deferred) defer(meta);
		return result({
			...base,
			recoverableUntil,
			deferred,
			executed: deletedThreadIds.length > 0,
			...(bulk ? { deletedThreadIds } : { deleted: deletedThreadIds.length > 0 }),
		});
	}
	const manage: ToolDefinition[] = ["archive_thread", "unarchive_thread", "restore_thread"].map((name) => ({
		name,
		label: name,
		description: "Archive, unarchive or restore a conversation by ID.",
		parameters: one,
		executionMode: "sequential",
		execute: async (_id, p: Static<typeof one>) => {
			const id = p.threadId ?? currentId;
			const t =
				name === "restore_thread"
					? rt.restoreConversation(id, p.reason)
					: rt.archiveConversation(id, name === "archive_thread", p.reason);
			return t
				? result({
						threadId: id,
						title: t.title,
						archivedAt: t.archivedAt ?? null,
						restored: name === "restore_thread",
					})
				: missing(id);
		},
	}));
	return [
		...manage,
		{
			name: "list_threads",
			label: "List conversations",
			description: "List up to 30 conversations by workspace ID, unique name or absolute path.",
			parameters: filter,
			execute: async (_id, p: Static<typeof filter>) => {
				const requested = p.workspaceId ?? ws(),
					all = store.listWorkspaces(),
					exact = store.getWorkspace(requested);
				const matches = exact
					? [exact]
					: all.filter(
							(w) =>
								w.name.toLowerCase() === requested.toLowerCase() ||
								basename(w.rootPath).toLowerCase() === requested.toLowerCase() ||
								(isAbsolute(requested) &&
									resolve(w.rootPath).toLowerCase() === resolve(requested).toLowerCase()),
						);
				if (matches.length !== 1)
					return result(
						{
							errorCode: matches.length ? "workspace_ambiguous" : "workspace_not_found",
							requestedWorkspaceId: requested,
							availableWorkspaces: all.map((w) => ({ workspaceId: w.workspaceId, name: w.name })),
						},
						true,
					);
				const workspaceId = matches[0].workspaceId;
				const threads = store
					.listThreads(workspaceId, Math.min(30, p.limit ?? 30), { includeArchived: p.includeArchived })
					.map(({ threadId, title, status, updatedAt, archivedAt }) => ({
						threadId,
						title,
						workspaceId,
						status,
						updatedAt,
						isCurrent: threadId === currentId,
						...(archivedAt ? { archivedAt } : {}),
					}));
				return result(exact || !threads.length ? threads : { resolvedFrom: requested, workspaceId, threads });
			},
		},
		{
			name: "rename_thread",
			label: "Rename conversation",
			description: "Rename a conversation.",
			parameters: rename,
			executionMode: "sequential",
			execute: async (_id, p: Static<typeof rename>) => {
				const id = p.threadId ?? currentId;
				const t = rt.renameConversation(currentId, id, p.title, p.reason);
				return t ? result({ threadId: id, title: t.title, updatedAt: t.updatedAt }) : missing(id);
			},
		},
		{
			name: "delete_thread",
			label: "Delete conversation",
			description: "Confirm before moving a conversation to the recycle bin.",
			parameters: one,
			executionMode: "sequential",
			execute: async (id, p: Static<typeof one>) => remove(id, [p.threadId ?? currentId], p.reason, false, false),
		},
		{
			name: "delete_threads",
			label: "Delete conversations",
			description: "Preview by default. Set dryRun=false to request one confirmation for the entire batch.",
			parameters: batch,
			executionMode: "sequential",
			execute: async (id, p: Static<typeof batch>) => remove(id, p.threadIds, p.reason, p.dryRun !== false, true),
		},
		{
			name: "list_deleted_threads",
			label: "Recycle bin",
			description: "List recoverable conversations.",
			parameters: filter,
			execute: async (_id, p: Static<typeof filter>) => result(store.listTrash(p.workspaceId ?? ws())),
		},
		{
			name: "list_thread_audit",
			label: "Conversation audit",
			description: "List conversation decisions.",
			parameters: filter,
			execute: async (_id, p: Static<typeof filter>) =>
				result(store.listThreadAudit(p.workspaceId ?? ws(), p.limit)),
		},
		{
			name: "list_temp_artifacts",
			label: "Preview temporary artifacts",
			description: "List recognized temporary files in the mounted workspace.",
			parameters: Type.Object({}),
			execute: async () => result(rt.workspaceTemps(ws())),
		},
		{
			name: "clean_temp_artifacts",
			label: "Clean temporary artifacts",
			description: "Preview by default. Move selected temporary files into recovery storage.",
			parameters: clean,
			executionMode: "sequential",
			execute: async (id, p: Static<typeof clean>, signal) => {
				const t = store.getThread(currentId)!;
				const preview = await rt.cleanWorkspaceTemps(t.workspaceId, p.paths, true, signal);
				if (p.dryRun !== false || !preview.artifacts.length) return result(preview);
				const paths = preview.artifacts.map((a) => a.path);
				if (t.permissionLevel !== "full-access" && !(await confirm(paths, "清理临时产物：" + paths.join(", "), id)))
					return result({ cancelled: true, ...decision(id, false) });
				return result(await rt.cleanWorkspaceTemps(t.workspaceId, paths, false, signal));
			},
		},
	];
}
