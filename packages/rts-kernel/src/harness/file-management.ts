import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { canonicalComparePath } from "../workspace/path-guard.ts";
import { acquireWorkspaceWriterLockAsync } from "./patch-transaction.ts";
import { inspectionPath } from "./workspace-inspection.ts";

interface Options {
	decision: (id: string, executed: boolean) => object;
	root: string;
	locksDir: string;
	protectedKeys: readonly string[];
	permission: () => "full-access" | "read-write";
	confirm: (paths: string[], summary: string, id: string) => Promise<boolean>;
	before: (path: string) => void;
	after: (path: string, origin: "delete_file" | "move_file") => void;
}
const deletion = Type.Object({ path: Type.String(), expectedHash: Type.Optional(Type.String()) });
const move = Type.Object({ fromPath: Type.String(), toPath: Type.String(), overwrite: Type.Optional(Type.Boolean()) });
export function createFileManagementTools(opts: Options): ToolDefinition[] {
	const target = (raw: string) => {
		const p = inspectionPath(opts.root, raw, opts.protectedKeys);
		if (p.relative.split("/").some((part) => /[. ]$/.test(part) || /^\.env(?:\.|$)/i.test(part)))
			throw new Error("Protected or ambiguous file path");
		if (existsSync(p.full) && !statSync(p.full).isFile()) throw new Error("Expected a regular file");
		return p;
	};
	const result = (details: Record<string, unknown>) => ({
		content: [{ type: "text" as const, text: JSON.stringify(details) }],
		details,
	});
	const remove: ToolDefinition<typeof deletion> = {
		name: "delete_file",
		label: "Delete file",
		description: "Delete one workspace file with a rewind checkpoint.",
		parameters: deletion,
		executionMode: "sequential",
		async execute(id, input, signal) {
			const path = target(input.path).relative;
			let approved = false;
			if (opts.permission() === "read-write") {
				approved = await opts.confirm([path], "删除工作区文件 " + path, id);
				if (!approved) return result({ cancelled: true, path, ...opts.decision(id, false) });
			}
			const unlock = await acquireWorkspaceWriterLockAsync(opts.locksDir, signal);
			try {
				signal?.throwIfAborted();
				if (opts.permission() === "read-write" && !approved) throw new Error("Deletion approval required");
				const { full } = target(path);
				if (!existsSync(full)) throw new Error("File does not exist: " + path);
				if (input.expectedHash !== undefined) {
					const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
					if (hash !== input.expectedHash) throw new Error("STALE_EDIT contentHash=" + hash);
				}
				opts.before(path);
				unlinkSync(full);
				opts.after(path, "delete_file");
				return result({ deleted: true, path, ...opts.decision(id, true) });
			} finally {
				unlock();
			}
		},
	};
	const relocate: ToolDefinition<typeof move> = {
		name: "move_file",
		label: "Move file",
		description: "Rename or move a workspace file; checkpoint both paths.",
		parameters: move,
		executionMode: "sequential",
		async execute(id, input: Static<typeof move>, signal) {
			const src = target(input.fromPath),
				dst = target(input.toPath);
			if (canonicalComparePath(src.full) === canonicalComparePath(dst.full))
				throw new Error("Source and destination are the same file");
			let approved = false;
			if (input.overwrite && existsSync(dst.full) && opts.permission() === "read-write") {
				approved = await opts.confirm([dst.relative], "移动 " + src.relative + " 并覆盖 " + dst.relative, id);
				if (!approved) return result({ cancelled: true, path: dst.relative, ...opts.decision(id, false) });
			}
			const unlock = await acquireWorkspaceWriterLockAsync(opts.locksDir, signal);
			try {
				signal?.throwIfAborted();
				const permission = opts.permission();
				target(src.relative);
				target(dst.relative);
				if (!existsSync(src.full)) throw new Error("Source file does not exist");
				if (existsSync(dst.full) && (!input.overwrite || (permission === "read-write" && !approved)))
					throw new Error("Destination exists; overwrite approval required");
				opts.before(src.relative);
				opts.before(dst.relative);
				mkdirSync(dirname(dst.full), { recursive: true });
				renameSync(src.full, dst.full);
				opts.after(src.relative, "move_file");
				opts.after(dst.relative, "move_file");
				return result({ ...opts.decision(id, true), moved: true, fromPath: src.relative, toPath: dst.relative });
			} finally {
				unlock();
			}
		},
	};
	return [remove as ToolDefinition, relocate as ToolDefinition].map((tool) => ({
		...tool,
		async execute(...args: Parameters<typeof tool.execute>) {
			try {
				return await tool.execute(...args);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const policy = /protect|permission|scope|approved|approval|boundary|traversal|escape/i.test(message);
				return {
					...result({
						...opts.decision(args[0], false),
						cancelledBy: policy ? "policy" : null,
						errorCode: policy ? "policy_blocked" : "execution_error",
						message,
					}),
					isError: true,
				};
			}
		},
	}));
}
