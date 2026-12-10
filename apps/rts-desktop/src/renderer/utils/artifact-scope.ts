import type {
	ThreadArtifactScope,
	ThreadMessageRecord,
	ThreadToolCallRecord,
	TurnDeliveryFileRecord,
	WorkspaceSandboxMode,
} from "../types.ts";

export interface PreviewCandidateGroups {
	turnPaths: string[];
	sessionPaths: string[];
	projectPaths: string[];
	allPaths: string[];
	recommendedAutoEntry: string;
}

export interface WorkbenchScopedFileItem {
	path: string;
	size?: number;
	action?: TurnDeliveryFileRecord["action"];
	scope: ThreadArtifactScope;
}

export interface PartitionedWorkbenchFiles {
	items: WorkbenchScopedFileItem[];
	counts: {
		turn: number;
		session: number;
		project: number;
	};
}

export function normalizeRelArtifactPath(rawPath: string, workingDir?: string): string {
	let normalized = rawPath.trim().replace(/\\/g, "/");
	if (!normalized) return "";
	if (workingDir && workingDir.trim()) {
		const normRoot = workingDir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
		if (normRoot && normalized.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
			normalized = normalized.slice(normRoot.length + 1);
		}
	}
	normalized = normalized.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
	return normalized;
}

export function isWebPreviewablePath(path: string): boolean {
	return /\.(html?|svg)$/i.test(path.trim());
}

function normalizeArtifactRecords(
	records: readonly TurnDeliveryFileRecord[],
	workingDir?: string,
): TurnDeliveryFileRecord[] {
	const byKey = new Map<string, TurnDeliveryFileRecord>();
	for (const rec of records) {
		const normPath = normalizeRelArtifactPath(rec.path, workingDir);
		if (!normPath || normPath === ".") continue;
		byKey.set(normPath.toLowerCase(), {
			...rec,
			path: normPath,
		});
	}
	return [...byKey.values()];
}

export function extractTurnToolFallbackFiles(
	toolCalls: readonly ThreadToolCallRecord[],
	workingDir?: string,
	sandboxMode: WorkspaceSandboxMode = "direct",
): TurnDeliveryFileRecord[] {
	const location: TurnDeliveryFileRecord["location"] = sandboxMode === "worktree" ? "isolated" : "workspace";
	const byKey = new Map<string, TurnDeliveryFileRecord>();
	const upsert = (rawPath: unknown, action: TurnDeliveryFileRecord["action"]) => {
		if (typeof rawPath !== "string") return;
		const normPath = normalizeRelArtifactPath(rawPath, workingDir);
		if (!normPath || normPath === ".") return;
		byKey.set(normPath.toLowerCase(), {
			path: normPath,
			action,
			location,
		});
	};

	for (const tc of toolCalls) {
		if (tc.status !== "completed" || tc.isError) continue;
		if (tc.toolName === "write" || tc.toolName === "edit") {
			upsert(tc.args?.path, "modified");
		} else if (tc.toolName === "delete_file") {
			upsert(tc.args?.path, "deleted");
		} else if (tc.toolName === "move_file") {
			upsert(tc.args?.fromPath, "deleted");
			upsert(tc.args?.toPath, "modified");
		} else if (tc.toolName === "patch_files" && Array.isArray(tc.args?.operations)) {
			for (const op of tc.args.operations) {
				if (!op || typeof op !== "object") continue;
				const recOp = op as { kind?: unknown; path?: unknown };
				const action: TurnDeliveryFileRecord["action"] =
					recOp.kind === "create" ? "added" : recOp.kind === "delete" ? "deleted" : "modified";
				upsert(recOp.path, action);
			}
		}
	}

	return [...byKey.values()];
}

export function extractLatestTurnArtifacts(
	messages: readonly ThreadMessageRecord[],
	workingDir?: string,
): TurnDeliveryFileRecord[] {
	let lastUserIdx = -1;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i].role === "user") {
			lastUserIdx = i;
			break;
		}
	}

	const trailingAssistantSteps: ThreadMessageRecord[] = [];
	for (let i = lastUserIdx + 1; i < messages.length; i += 1) {
		if (messages[i].role === "assistant") {
			trailingAssistantSteps.push(messages[i]);
		}
	}

	if (trailingAssistantSteps.length === 0) {
		return [];
	}

	for (let i = trailingAssistantSteps.length - 1; i >= 0; i -= 1) {
		const delivery = trailingAssistantSteps[i].delivery;
		if (delivery) {
			const authoritative = delivery.turnArtifacts ?? delivery.changedFiles;
			return normalizeArtifactRecords(authoritative, workingDir);
		}
	}

	const fallbackToolCalls: ThreadToolCallRecord[] = [];
	for (const step of trailingAssistantSteps) {
		if (step.toolCalls) {
			for (const tc of step.toolCalls) {
				fallbackToolCalls.push(tc);
			}
		}
	}
	return extractTurnToolFallbackFiles(fallbackToolCalls, workingDir);
}

export function extractSessionArtifacts(params: {
	snapshotSessionArtifacts?: readonly TurnDeliveryFileRecord[];
	messages: readonly ThreadMessageRecord[];
	workingDir?: string;
}): TurnDeliveryFileRecord[] {
	if (params.snapshotSessionArtifacts !== undefined) {
		return normalizeArtifactRecords(params.snapshotSessionArtifacts, params.workingDir);
	}

	const byKey = new Map<string, TurnDeliveryFileRecord>();
	for (const msg of params.messages) {
		if (msg.role !== "assistant" || !msg.delivery) continue;
		const records = msg.delivery.turnArtifacts ?? msg.delivery.changedFiles;
		for (const rec of records) {
			const normPath = normalizeRelArtifactPath(rec.path, params.workingDir);
			if (!normPath || normPath === ".") continue;
			byKey.set(normPath.toLowerCase(), {
				...rec,
				path: normPath,
			});
		}
	}
	return [...byKey.values()];
}

function pickPreferredIndexHtml(paths: readonly string[]): string | undefined {
	return (
		paths.find((p) => {
			const lower = p.toLowerCase();
			return lower === "index.html" || lower.endsWith("/index.html");
		}) ?? paths[0]
	);
}

export function buildPreviewCandidateGroups(params: {
	turnArtifacts: readonly TurnDeliveryFileRecord[];
	sessionArtifacts: readonly TurnDeliveryFileRecord[];
	projectFiles: readonly { path: string; size: number }[];
}): PreviewCandidateGroups {
	const seen = new Set<string>();
	const turnPaths: string[] = [];
	const sessionPaths: string[] = [];
	const projectPaths: string[] = [];

	for (const rec of params.turnArtifacts) {
		if (rec.action === "deleted") continue;
		const norm = normalizeRelArtifactPath(rec.path);
		if (!norm || !isWebPreviewablePath(norm)) continue;
		const key = norm.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		turnPaths.push(norm);
	}

	for (const rec of params.sessionArtifacts) {
		if (rec.action === "deleted") continue;
		const norm = normalizeRelArtifactPath(rec.path);
		if (!norm || !isWebPreviewablePath(norm)) continue;
		const key = norm.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		sessionPaths.push(norm);
	}

	for (const pf of params.projectFiles) {
		const norm = normalizeRelArtifactPath(pf.path);
		if (!norm || !isWebPreviewablePath(norm)) continue;
		const key = norm.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		projectPaths.push(norm);
	}

	const allPaths = [...turnPaths, ...sessionPaths, ...projectPaths];
	const recommendedAutoEntry =
		pickPreferredIndexHtml(turnPaths) ?? pickPreferredIndexHtml(sessionPaths) ?? "";

	return {
		turnPaths,
		sessionPaths,
		projectPaths,
		allPaths,
		recommendedAutoEntry,
	};
}

export function partitionWorkbenchFiles(params: {
	turnArtifacts: readonly TurnDeliveryFileRecord[];
	sessionArtifacts: readonly TurnDeliveryFileRecord[];
	projectFiles: readonly { path: string; size: number }[];
	scope: ThreadArtifactScope;
	filter: string;
}): PartitionedWorkbenchFiles {
	const sizeByLower = new Map<string, number>();
	const projectItems: WorkbenchScopedFileItem[] = [];
	const seenProject = new Set<string>();
	for (const pf of params.projectFiles) {
		const norm = normalizeRelArtifactPath(pf.path);
		if (!norm) continue;
		const key = norm.toLowerCase();
		sizeByLower.set(key, pf.size);
		if (seenProject.has(key)) continue;
		seenProject.add(key);
		projectItems.push({
			path: norm,
			size: pf.size,
			scope: "project",
		});
	}

	const toArtifactItems = (
		records: readonly TurnDeliveryFileRecord[],
		scope: "turn" | "session",
	): WorkbenchScopedFileItem[] => {
		const byKey = new Map<string, WorkbenchScopedFileItem>();
		for (const rec of records) {
			const norm = normalizeRelArtifactPath(rec.path);
			if (!norm) continue;
			const key = norm.toLowerCase();
			byKey.set(key, {
				path: norm,
				action: rec.action,
				size: sizeByLower.get(key),
				scope,
			});
		}
		return [...byKey.values()];
	};

	const turnItems = toArtifactItems(params.turnArtifacts, "turn");
	const sessionItems = toArtifactItems(params.sessionArtifacts, "session");

	const selected =
		params.scope === "turn" ? turnItems : params.scope === "session" ? sessionItems : projectItems;
	const q = params.filter.trim().toLowerCase();
	const items = q ? selected.filter((item) => item.path.toLowerCase().includes(q)) : selected;

	return {
		items,
		counts: {
			turn: turnItems.length,
			session: sessionItems.length,
			project: projectItems.length,
		},
	};
}
