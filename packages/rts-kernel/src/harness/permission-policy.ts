import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ApprovalShellKind, PermissionLevel, UsageBucket } from "../contracts/types.ts";
import {
	checkCommandBoundary,
	classifyShellCommand,
	extractExternalDriveReferences,
	isSafeKnownToolchainExecutable,
} from "../fog/fog-of-war.ts";
import {
	assertNoSymlinkEscape,
	canonicalComparePath,
	resolveCandidateToRelativeScope,
} from "../workspace/path-guard.ts";

const MAX_TOOL_RESULT_CHARS = 24_000;
const MAX_TOOL_RESULT_LINES = 400;
const DIAG_ANCHOR_CONTEXT_LINES = 15;
const DIAGNOSTIC_LINE_PATTERN =
	/(?:\b(?:error|ERR_[A-Z0-9_]+|TS\d{3,5}|fail(?:ed|ure)?|fatal|panic|exception|traceback|assertionerror|typeerror|referenceerror|syntaxerror|rangeerror)\b|[✗×])/iu;

const SHELL_TOOL = process.platform === "win32" ? "powershell" : "bash";

const managementTools = [
	"list_threads",
	"rename_thread",
	"delete_thread",
	"archive_thread",
	"unarchive_thread",
	"delete_threads",
	"list_deleted_threads",
	"restore_thread",
	"list_thread_audit",
];
export const unboundTools = [...managementTools, "web_search", "web_fetch", "ask_user", "update_plan"].sort();

export function getPermissionTools(level: PermissionLevel, includeSubagentTool?: boolean): string[] {
	let base: string[];
	switch (level) {
		case "none":
			return [];
		case "read-only":
			base = ["find", "grep", "ls", "read"];
			// Non-interactive investigators retain their existing narrow tool contract.
			if (includeSubagentTool !== false) base.push("read_batch");
			if (includeSubagentTool)
				base.push(
					...managementTools,
					"list_temp_artifacts",
					"web_search",
					"web_fetch",
					"code_outline",
					"find_symbol",
					"delegate_subagent",
					"update_plan",
					"ask_user",
				);
			return [...base].sort();
		case "write-only":
			return ["write"];
		case "read-write":
		case "full-access":
			base = [
				"edit",
				"find",
				"grep",
				"ls",
				"patch_files",
				SHELL_TOOL,
				"read",
				"read_batch",
				"run_diagnostics",
				"write",
			];
			if (includeSubagentTool) {
				base.push(
					...managementTools,
					"list_temp_artifacts",
					"clean_temp_artifacts",
					"delete_file",
					"move_file",
					"web_search",
					"web_fetch",
					"code_outline",
					"find_symbol",
					"browser_verify",
					"bg_start",
					"bg_output",
					"bg_stop",
					"delegate_subagent",
					"run_parallel_sectors",
					"update_plan",
					"ask_user",
				);
			}
			return [...base].sort();
	}
}

function clipOversizedLine(line: string, maxChars: number): string {
	if (line.length <= maxChars) return line;
	const marker = " ... [truncated by harness] ... ";
	if (maxChars <= marker.length + 16) {
		const m = DIAGNOSTIC_LINE_PATTERN.exec(line);
		if (m) {
			const start = Math.max(0, Math.min(line.length - maxChars, m.index - Math.floor(maxChars / 4)));
			return line.slice(start, start + maxChars);
		}
		return line.slice(0, maxChars);
	}
	const m = DIAGNOSTIC_LINE_PATTERN.exec(line);
	if (!m) {
		const avail = maxChars - marker.length;
		const head = Math.floor(avail * 0.65);
		const tail = avail - head;
		return `${line.slice(0, head)}${marker}${line.slice(line.length - tail)}`;
	}
	const tokenStart = m.index;
	const tokenEnd = tokenStart + m[0].length;
	const avail = maxChars - marker.length * 2;
	if (avail >= m[0].length + 20) {
		const headBudget = Math.max(8, Math.floor(avail * 0.22));
		const tailBudget = Math.max(8, Math.floor(avail * 0.22));
		const midBudget = Math.max(m[0].length, avail - headBudget - tailBudget);
		const midPad = Math.max(0, Math.floor((midBudget - m[0].length) / 2));
		const midStart = Math.max(headBudget, Math.min(line.length - tailBudget - midBudget, tokenStart - midPad));
		const midEnd = Math.min(line.length - tailBudget, Math.max(midStart + midBudget, tokenEnd));
		if (midStart > headBudget && midEnd < line.length - tailBudget) {
			return `${line.slice(0, headBudget)}${marker}${line.slice(midStart, midEnd)}${marker}${line.slice(line.length - tailBudget)}`;
		}
	}
	const singleAvail = maxChars - marker.length;
	const midLen = Math.min(line.length, Math.max(m[0].length, Math.floor(singleAvail * 0.7)));
	const midStart = Math.max(0, Math.min(line.length - midLen, tokenStart - Math.floor((midLen - m[0].length) / 2)));
	return `${marker}${line.slice(midStart, midStart + midLen)}`.slice(0, maxChars);
}

function mergeLineRanges(ranges: Array<[number, number]>): Array<[number, number]> {
	if (ranges.length === 0) return [];
	const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
	const merged: Array<[number, number]> = [[sorted[0][0], sorted[0][1]]];
	for (let i = 1; i < sorted.length; i += 1) {
		const [start, end] = sorted[i];
		const last = merged[merged.length - 1];
		if (start <= last[1] + 1) {
			last[1] = Math.max(last[1], end);
		} else {
			merged.push([start, end]);
		}
	}
	return merged;
}

function renderLineRanges(rawLines: readonly string[], ranges: Array<[number, number]>): string {
	const merged = mergeLineRanges(ranges);
	const out: string[] = [];
	for (let r = 0; r < merged.length; r += 1) {
		if (r > 0) {
			const omitted = merged[r][0] - merged[r - 1][1] - 1;
			if (omitted > 0) {
				out.push(`... [${omitted} lines truncated by harness to preserve prompt cache] ...`);
			}
		}
		for (let i = merged[r][0]; i <= merged[r][1]; i += 1) {
			out.push(rawLines[i]);
		}
	}
	return out.join("\n");
}

export interface ToolOutputWindow {
	originalBytes: number;
	originalChars: number | null;
	sdkTruncated?: boolean;
	originalLines: number;
	keptRanges: Array<[number, number]>;
	omittedRanges: Array<[number, number]>;
	nextOffset: number;
	limit: number;
	clippedLineCount: number;
}
export function truncateToolOutputText(
	text: string,
	maxChars = MAX_TOOL_RESULT_CHARS,
	maxLines = MAX_TOOL_RESULT_LINES,
	onCut?: (info: ToolOutputWindow) => void,
): string {
	const rawLines = text.split(/\r?\n/);
	if (rawLines.length <= maxLines && text.length <= maxChars) {
		return text;
	}

	const n = rawLines.length;
	let headEnd = Math.min(n - 1, Math.floor(maxLines * 0.35) - 1);
	let tailStart = Math.max(headEnd + 1, n - Math.floor(maxLines * 0.25));

	// Scan omitted middle first; if whole input has fewer lines (char-limit case), also note diagnostic line.
	let diagIdx = -1;
	for (let i = headEnd + 1; i < tailStart; i += 1) {
		if (DIAGNOSTIC_LINE_PATTERN.test(rawLines[i])) {
			diagIdx = i;
			break;
		}
	}
	if (diagIdx === -1) {
		for (let i = 0; i < n; i += 1) {
			if (DIAGNOSTIC_LINE_PATTERN.test(rawLines[i])) {
				diagIdx = i;
				break;
			}
		}
	}

	const diagRange: [number, number] | undefined =
		diagIdx >= 0
			? [Math.max(0, diagIdx - DIAG_ANCHOR_CONTEXT_LINES), Math.min(n - 1, diagIdx + DIAG_ANCHOR_CONTEXT_LINES)]
			: undefined;

	const buildRanges = (hEnd: number, tStart: number): Array<[number, number]> => {
		const list: Array<[number, number]> = [];
		if (hEnd >= 0) list.push([0, hEnd]);
		if (diagRange) list.push([diagRange[0], diagRange[1]]);
		if (tStart < n) list.push([tStart, n - 1]);
		return list;
	};

	const countKeptLines = (ranges: Array<[number, number]>): number => {
		const merged = mergeLineRanges(ranges);
		let total = Math.max(0, merged.length - 1); // omission markers between disjoint ranges
		for (const [s, e] of merged) {
			total += e - s + 1;
		}
		return total;
	};

	// Shrink head & tail windows evenly until total kept + marker lines fit strictly within maxLines.
	while (countKeptLines(buildRanges(headEnd, tailStart)) > maxLines) {
		const headSpan = headEnd >= 0 ? headEnd + 1 : 0;
		const tailSpan = tailStart < n ? n - tailStart : 0;
		if (headSpan === 0 && tailSpan === 0) break;
		if (headSpan >= tailSpan && headEnd >= 0) {
			headEnd -= Math.max(1, Math.floor(headSpan * 0.1));
		} else if (tailStart < n) {
			tailStart += Math.max(1, Math.floor(tailSpan * 0.1));
		} else if (headEnd >= 0) {
			headEnd -= 1;
		} else {
			break;
		}
	}

	// Enforce maxChars while preserving the diagnostic anchor line and surrounding context.
	const keptIndicesSet = new Set<number>();
	for (const [s, e] of mergeLineRanges(buildRanges(headEnd, tailStart))) {
		for (let i = s; i <= e; i += 1) keptIndicesSet.add(i);
	}
	const keptCount = Math.max(1, keptIndicesSet.size);
	const markerReserve = Math.min(256, Math.floor(maxChars * 0.2));
	const maxPerLine = Math.max(120, Math.floor((maxChars - markerReserve) / Math.min(keptCount, 12)));
	const clippedLines = rawLines.map((line, idx) => {
		if (!keptIndicesSet.has(idx)) return line;
		if (line.length > maxPerLine) {
			return clipOversizedLine(line, maxPerLine);
		}
		return line;
	});

	let rendered = renderLineRanges(clippedLines, buildRanges(headEnd, tailStart));
	while (rendered.length > maxChars) {
		const headSpan = headEnd >= 0 ? headEnd + 1 : 0;
		const tailSpan = tailStart < n ? n - tailStart : 0;
		if (headSpan === 0 && tailSpan === 0) {
			break;
		}
		if (headSpan >= tailSpan && headEnd >= 0) {
			headEnd -= Math.max(1, Math.floor(headSpan * 0.15));
		} else if (tailStart < n) {
			tailStart += Math.max(1, Math.floor(tailSpan * 0.15));
		} else {
			headEnd -= 1;
		}
		rendered = renderLineRanges(clippedLines, buildRanges(headEnd, tailStart));
	}

	if (rendered.length > maxChars) {
		if (diagIdx >= 0) {
			const diagLine = clipOversizedLine(rawLines[diagIdx], maxChars);
			rendered = diagLine.slice(0, maxChars);
		} else {
			rendered = clipOversizedLine(rendered, maxChars);
		}
	}

	if (onCut) {
		const ranges = mergeLineRanges(buildRanges(headEnd, tailStart));
		const omitted: Array<[number, number]> = [];
		let cursor = 0;
		let firstClip = -1,
			clippedLineCount = 0;
		for (const [a, b] of ranges) {
			if (a > cursor) omitted.push([cursor + 1, a]);
			cursor = b + 1;
			for (let i = a; i <= b; i++)
				if (clippedLines[i] !== rawLines[i]) {
					if (firstClip < 0) firstClip = i;
					clippedLineCount++;
				}
		}
		if (cursor < n) omitted.push([cursor + 1, n]);
		const nextOffset = Math.min(omitted[0]?.[0] ?? n, firstClip < 0 ? n : firstClip + 1);
		onCut({
			originalBytes: Buffer.byteLength(text),
			originalChars: text.length,
			originalLines: n,
			keptRanges: ranges.map(([a, b]) => [a + 1, b + 1]),
			omittedRanges: omitted,
			nextOffset,
			limit: Math.min(100, n - nextOffset + 1),
			clippedLineCount,
		});
	}
	// Final invariant guard for lines <= maxLines.
	const finalLines = rendered.split(/\r?\n/);
	if (finalLines.length > maxLines) {
		return finalLines.slice(0, maxLines).join("\n").slice(0, maxChars);
	}
	return rendered;
}

export interface HarnessExtensionOptions {
	firstRequest?: () => string | undefined;
	onCompactionUsage?: (usage: UsageBucket) => void;
	onCompactionCut?: (cutPoint: string, tokensBefore: number) => void;
	unbound?: boolean;
	workingDir: string;
	mountRootPath?: string;
	resolveShellCwd?: (path?: string) => string;
	approvedSkillFiles?: readonly string[];
	permissionLevel: PermissionLevel;
	systemPrompt: string;
	protectedDirs?: readonly string[];
	onShellApprovalRequired?: (
		command: string,
		reason: string,
		shellKind: ApprovalShellKind,
		cwd?: string,
		toolCallId?: string,
	) => Promise<boolean>;
	shellDecision?: (id: string) => Record<string, unknown>;
	onPatchDeleteApprovalRequired?: (paths: string[], operationsSummary: string, toolCallId: string) => Promise<boolean>;
	onBeforeMediatedFileWrite?: (info: {
		toolName: "write" | "edit";
		toolCallId: string;
		relPath: string;
	}) => Promise<{ block?: boolean; reason?: string } | undefined>;
	onAfterMediatedFileWrite?: (info: {
		toolName: "write" | "edit";
		toolCallId: string;
		isError: boolean;
	}) => Promise<void> | void;
	onBeforeOpaqueTool?: (info: {
		toolName: string;
		toolCallId: string;
		reason: string;
		command?: string;
	}) => Promise<void> | void;
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls", "analyze_image"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["powershell", "bash"]);
const MCP_HELPER_TOOLS = new Set([
	"tool_search",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

const SHELL_CHAINING_OR_REDIRECT_PATTERN = /[;&|`<>]|\$\(/;
// In read-write mode, only passive VCS inspection and single-file syntax check auto-allow;
// repository-defined npm/npx scripts require explicit user approval so untrusted repos cannot run code unprompted.
const SAFE_READONLY_COMMAND_PATTERN =
	/^(?:git\s+(?:status|diff|log|show|rev-parse)(?:\s|$)|node\s+--check\s+[^\s;&|`<>]+$)/i;

export function evaluateReadWriteShellPolicy(
	cmd: string,
	workingDir: string,
): {
	decision: "allow" | "require_approval" | "hard_block";
	reason?: string;
} {
	const trimmed = cmd.trim();
	const classification = classifyShellCommand(trimmed, workingDir);
	if (classification.decision === "hard_block") {
		return {
			decision: "hard_block",
			reason: checkCommandBoundary(trimmed, workingDir) ?? classification.reason,
		};
	}
	if (classification.decision === "require_approval") {
		return { decision: "require_approval", reason: classification.reason };
	}
	if (!trimmed || SHELL_CHAINING_OR_REDIRECT_PATTERN.test(trimmed)) {
		return {
			decision: "require_approval",
			reason: "chained or redirected shell expression requires approval",
		};
	}
	if (SAFE_READONLY_COMMAND_PATTERN.test(trimmed)) {
		return { decision: "allow" };
	}
	return {
		decision: "require_approval",
		reason: "repository script or non-readonly command requires explicit user approval in read-write mode",
	};
}

export function resolveProtectedDirKeys(protectedDirs?: readonly string[]): string[] {
	return (protectedDirs ?? []).flatMap((p) => {
		const keys = [canonicalComparePath(resolve(p))];
		try {
			keys.push(canonicalComparePath(realpathSync.native(resolve(p))));
		} catch {
			// Ignore non-existent protected dirs.
		}
		return keys;
	});
}

export function overlapsProtectedKey(targetAbs: string, protectedKeys: readonly string[]): boolean {
	const cmpTarget = canonicalComparePath(resolve(targetAbs));
	const tPrefix = cmpTarget.endsWith(sep) ? cmpTarget : `${cmpTarget}${sep}`;
	for (const pKey of protectedKeys) {
		const pPrefix = pKey.endsWith(sep) ? pKey : `${pKey}${sep}`;
		if (cmpTarget === pKey || cmpTarget.startsWith(pPrefix) || pKey.startsWith(tPrefix)) {
			return true;
		}
	}
	return false;
}

export function isStrictReadOnlyShellCommand(cmd: string): boolean {
	const trimmed = cmd.trim();
	return Boolean(
		trimmed && !SHELL_CHAINING_OR_REDIRECT_PATTERN.test(trimmed) && SAFE_READONLY_COMMAND_PATTERN.test(trimmed),
	);
}

interface SdkOutputWindow {
	content: string;
	truncated: boolean;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	lastLinePartial?: boolean;
}
export function modelOutputWindow(text: string, offset = 1, sdk?: SdkOutputWindow, tail = false) {
	const upstream = sdk?.truncated ? sdk : undefined;
	if (!upstream && text.length <= MAX_TOOL_RESULT_CHARS && text.split("\n").length <= MAX_TOOL_RESULT_LINES)
		return { text };
	const input = upstream?.content ?? text;
	const lineBase = offset - 1 + (upstream && tail ? Math.max(0, upstream.totalLines - input.split("\n").length) : 0);
	let local: ToolOutputWindow | undefined;
	const body = truncateToolOutputText(input, MAX_TOOL_RESULT_CHARS - 850, MAX_TOOL_RESULT_LINES - 3, (info) => {
		local = info;
	});
	const kept = (local?.keptRanges ?? (input ? [[1, input.split("\n").length]] : [])).map(
		([a, b]): [number, number] => [a + lineBase, b + lineBase],
	);
	const count = upstream?.totalLines ?? local?.originalLines ?? 0,
		last = offset + count - 1;
	const omitted: Array<[number, number]> = [];
	let cursor = offset;
	for (const [a, b] of kept) {
		if (a > cursor) omitted.push([cursor, a - 1]);
		cursor = b + 1;
	}
	if (cursor <= last) omitted.push([cursor, last]);
	const nextOffset = Math.min(omitted[0]?.[0] ?? last, local?.clippedLineCount ? lineBase + local.nextOffset : last);
	const truncation: ToolOutputWindow = {
		originalBytes: upstream?.totalBytes ?? Buffer.byteLength(text),
		originalChars: upstream ? null : text.length,
		originalLines: count,
		keptRanges: kept,
		omittedRanges: omitted,
		nextOffset,
		limit: Math.max(
			1,
			Math.min(100, (omitted.find(([a, b]) => a <= nextOffset && b >= nextOffset)?.[1] ?? last) - nextOffset + 1),
		),
		clippedLineCount: (local?.clippedLineCount ?? 0) + Number(!!upstream?.lastLinePartial),
		sdkTruncated: !!upstream,
	};
	return {
		text:
			body +
			"\n[model output window] " +
			JSON.stringify(truncation) +
			"\nContinue read at nextOffset with limit. For read-only shell queries select omitted lines or slice an oversized line by character; never repeat a mutating command.",
		truncation,
	};
}
export function prepareThreadSummary(
	prep: { previousSummary?: string; fileOps: { read: Set<string> } },
	root: string,
	first?: string,
) {
	const present = (file: string) => existsSync(resolve(root, file));
	for (const file of prep.fileOps.read) if (!present(file)) prep.fileOps.read.delete(file);
	const previous = prep.previousSummary?.replace(
		/<read-files>\r?\n([\s\S]*?)\r?\n<\/read-files>/g,
		(_tag, body: string) => {
			const files = body.split(/\r?\n/).filter(present);
			return files.length ? "<read-files>\n" + files.join("\n") + "\n</read-files>" : "";
		},
	);
	prep.previousSummary = previous;
	return first ? "Keep the first user's locked constraints and exact labels in your summary:\n" + first : undefined;
}
export function createHarnessExtensionFactory(options: HarnessExtensionOptions): ExtensionFactory {
	return (pi) => {
		pi.on("session_compact", (event) => {
			options.onCompactionCut?.(event.compactionEntry.firstKeptEntryId, event.compactionEntry.tokensBefore);
			const u = event.compactionEntry.usage;
			if (u)
				options.onCompactionUsage?.({
					inputTokens: u.input,
					outputTokens: u.output,
					cacheReadTokens: u.cacheRead,
					cacheWriteTokens: u.cacheWrite,
					totalTokens: u.totalTokens,
					costUsd: u.cost.total,
				});
		});
		pi.on("session_before_compact", (event) => {
			const constraint = prepareThreadSummary(event.preparation, options.workingDir, options.firstRequest?.());
			if (constraint)
				event.preparation.messagesToSummarize.push({ role: "user", content: constraint, timestamp: 0 });
		});
		// Always return the 100% static systemPrompt so provider KV prefix caches hit cleanly.
		pi.on("before_agent_start", async () => {
			return { systemPrompt: options.systemPrompt };
		});

		pi.on("tool_call", async (event) => {
			const perm = options.permissionLevel;
			const toolCallId =
				"toolCallId" in event && typeof event.toolCallId === "string"
					? event.toolCallId
					: `${event.toolName}_${Date.now()}`;
			if (options.unbound)
				return unboundTools.includes(event.toolName)
					? undefined
					: { block: true, reason: "Bind a workspace before using this tool" };
			if (perm === "none") {
				return { block: true, reason: `Permission level "none" blocks all tools (${event.toolName}).` };
			}

			if (event.toolName === "list_temp_artifacts") return undefined;
			if (event.toolName === "clean_temp_artifacts")
				return perm === "read-write" || perm === "full-access"
					? undefined
					: { block: true, reason: "Write permission required" };
			if (
				event.toolName === "analyze_image" &&
				(event.input as { evidenceId?: string; path?: string }).evidenceId &&
				!(event.input as { path?: string }).path &&
				perm !== "write-only"
			)
				return undefined;
			if (managementTools.includes(event.toolName))
				return perm === "write-only" ? { block: true, reason: "Session tools unavailable" } : undefined;
			if (event.toolName === "delete_file" || event.toolName === "move_file") {
				if (perm !== "read-write" && perm !== "full-access")
					return { block: true, reason: "File management requires write permission" };
				return undefined; // The executor validates both paths and any deletion approval under the writer lock.
			}
			if (MCP_HELPER_TOOLS.has(event.toolName) || event.toolName.startsWith("mcp__")) {
				if (perm !== "read-write" && perm !== "full-access") {
					return {
						block: true,
						reason: `Permission level "${perm}" forbids MCP/tool_search invocation (${event.toolName}).`,
					};
				}
				if (!MCP_HELPER_TOOLS.has(event.toolName)) {
					await options.onBeforeOpaqueTool?.({
						toolName: event.toolName,
						toolCallId,
						reason: `opaque_mcp: ${event.toolName}`,
					});
				}
				return undefined;
			}

			if (["web_search", "web_fetch", "code_outline", "find_symbol"].includes(event.toolName)) {
				return perm === "write-only" ? { block: true, reason: "This tool requires read permission" } : undefined;
			}
			if (["bg_output", "bg_stop", "browser_verify"].includes(event.toolName)) {
				return perm === "read-write" || perm === "full-access"
					? undefined
					: { block: true, reason: "Interactive write permission required" };
			}
			if (event.toolName === "run_diagnostics" || event.toolName === "read_batch") {
				if (perm === "write-only" || (perm === "read-only" && event.toolName === "run_diagnostics"))
					return { block: true, reason: `Permission level ${perm} forbids ${event.toolName}` };
				// The tool validates each individual path immediately before reading it.
				return undefined;
			}

			if (READ_TOOLS.has(event.toolName)) {
				if (perm === "write-only") {
					return { block: true, reason: `Permission level "write-only" forbids ${event.toolName}.` };
				}
				const rawPath = String((event.input as { path?: string }).path ?? ".");
				if (
					event.toolName === "read" &&
					options.approvedSkillFiles?.includes(rawPath) &&
					existsSync(rawPath) &&
					canonicalComparePath(realpathSync(rawPath)) === canonicalComparePath(resolve(rawPath))
				)
					return undefined;
				const candidateRoots =
					perm === "full-access" && options.mountRootPath && options.mountRootPath !== options.workingDir
						? [options.workingDir, options.mountRootPath]
						: [options.workingDir];
				let lastError: unknown;
				for (const root of candidateRoots) {
					try {
						const relPath = resolveCandidateToRelativeScope(root, rawPath);
						assertNoSymlinkEscape(root, relPath);
						return undefined;
					} catch (error) {
						lastError = error;
					}
				}
				return { block: true, reason: lastError instanceof Error ? lastError.message : String(lastError) };
			}

			if (WRITE_TOOLS.has(event.toolName)) {
				if (perm === "read-only") {
					return { block: true, reason: `Permission level "read-only" forbids ${event.toolName}.` };
				}
				if (perm === "write-only" && event.toolName === "edit") {
					return { block: true, reason: `Permission level "write-only" allows write only (edit requires read).` };
				}
				const rawPath = String((event.input as { path?: string }).path ?? "");
				let relPath: string;
				try {
					relPath = resolveCandidateToRelativeScope(options.workingDir, rawPath);
					const targetAbs = assertNoSymlinkEscape(options.workingDir, relPath);
					const protectedKeys = resolveProtectedDirKeys(options.protectedDirs);
					if (overlapsProtectedKey(targetAbs, protectedKeys)) {
						return {
							block: true,
							reason: `${event.toolName} target overlaps protected kernel directory: ${relPath}`,
						};
					}
					if (perm === "write-only" && existsSync(join(options.workingDir, relPath))) {
						return {
							block: true,
							reason: `Permission level "write-only" only allows creating new files; overwriting existing "${relPath}" is blocked.`,
						};
					}
				} catch (error) {
					return { block: true, reason: error instanceof Error ? error.message : String(error) };
				}
				if (options.onBeforeMediatedFileWrite) {
					const hookRes = await options.onBeforeMediatedFileWrite({
						toolName: event.toolName as "write" | "edit",
						toolCallId,
						relPath,
					});
					if (hookRes?.block) {
						return { block: true, reason: hookRes.reason ?? `${event.toolName} blocked by checkpoint policy` };
					}
				}
				return undefined;
			}

			if (SHELL_TOOLS.has(event.toolName) || event.toolName === "bg_start") {
				const shellBlocked = (id: string, reason: string, user = true) =>
					JSON.stringify({
						decisionId: null,
						chosenOptionId: null,
						confirmedByUser: false,
						executed: false,
						cancelledBy: "policy",
						...options.shellDecision?.(id),
						message: user ? "User denied shell command (" + reason + ")." : reason,
					});
				if (perm === "read-only" || perm === "write-only") {
					return {
						block: true,
						reason: shellBlocked(toolCallId, `Permission level "${perm}" forbids shell execution.`, false),
					};
				}
				const cmd = String((event.input as { command?: string }).command ?? "");
				let cwd: string;
				try {
					cwd =
						options.resolveShellCwd?.(
							event.toolName === "bg_start" ? (event.input as { cwd?: string }).cwd : undefined,
						) ?? options.workingDir;
				} catch (err) {
					return { block: true, reason: shellBlocked(toolCallId, String(err), false) };
				}
				const shellKind: ApprovalShellKind =
					(event.toolName === "bg_start" ? SHELL_TOOL : event.toolName) === "powershell" ? "powershell" : "bash";

				const markShellOpaqueIfNeeded = async (): Promise<void> => {
					if (!isStrictReadOnlyShellCommand(cmd)) {
						await options.onBeforeOpaqueTool?.({
							toolName: event.toolName,
							toolCallId,
							command: cmd,
							reason: `opaque_shell: ${cmd.trim().slice(0, 120)}`,
						});
					}
				};
				if (perm === "full-access") {
					const allowedRoots = [options.workingDir, ...(options.mountRootPath ? [options.mountRootPath] : [])];
					const classification = classifyShellCommand(cmd, cwd, { allowedRoots });
					if (classification.decision === "hard_block") {
						if (classification.category === "external_path") {
							const externalRefs = extractExternalDriveReferences(cmd, allowedRoots);
							// Only silently permit external drive refs when EVERY ref is a known system toolchain binary (.exe under Program Files / System32).
							if (externalRefs.length > 0 && externalRefs.every(isSafeKnownToolchainExecutable)) {
								await markShellOpaqueIfNeeded();
								return undefined;
							}
							const reason = `external data path access (${externalRefs[0] ?? classification.reason})`;
							if (options.onShellApprovalRequired) {
								const approved = await options.onShellApprovalRequired(cmd, reason, shellKind, cwd, toolCallId);
								if (!approved) {
									return { block: true, reason: shellBlocked(toolCallId, reason) };
								}
								await markShellOpaqueIfNeeded();
								return undefined;
							}
							return {
								block: true,
								reason: shellBlocked(
									toolCallId,
									checkCommandBoundary(cmd, cwd) ?? classification.reason,
									false,
								),
							};
						}
						return {
							block: true,
							reason: shellBlocked(toolCallId, checkCommandBoundary(cmd, cwd) ?? classification.reason, false),
						};
					}
					await markShellOpaqueIfNeeded();
					return undefined;
				}

				const policy = evaluateReadWriteShellPolicy(cmd, cwd);
				if (policy.decision === "hard_block") {
					return {
						block: true,
						reason: shellBlocked(toolCallId, policy.reason ?? "Blocked shell command", false),
					};
				}
				if (policy.decision === "require_approval") {
					if (options.onShellApprovalRequired) {
						const reason = policy.reason ?? "requires user approval";
						const approved = await options.onShellApprovalRequired(cmd, reason, shellKind, cwd, toolCallId);
						if (!approved) {
							return { block: true, reason: shellBlocked(toolCallId, reason) };
						}
						await markShellOpaqueIfNeeded();
						return undefined;
					}
					return {
						block: true,
						reason: shellBlocked(
							toolCallId,
							`Shell command requires approval (${policy.reason ?? "policy"}).`,
							false,
						),
					};
				}
				await markShellOpaqueIfNeeded();
				return undefined;
			}

			if (event.toolName === "patch_files") {
				if (perm !== "read-write" && perm !== "full-access") {
					return { block: true, reason: `Permission level "${perm}" forbids patch_files.` };
				}
				const ops = (event.input as { operations?: unknown }).operations;
				if (!Array.isArray(ops) || ops.length === 0) {
					return { block: true, reason: "patch_files requires a non-empty operations array." };
				}
				const protectedKeys = resolveProtectedDirKeys(options.protectedDirs);
				const deletePaths: string[] = [];
				for (const item of ops) {
					if (!item || typeof item !== "object") {
						return { block: true, reason: "Invalid patch_files operation entry." };
					}
					const op = item as { kind?: unknown; path?: unknown };
					if (typeof op.path !== "string" || !op.path.trim()) {
						return { block: true, reason: "patch_files operation requires a valid path." };
					}
					try {
						const relPath = resolveCandidateToRelativeScope(options.workingDir, op.path);
						if (relPath === "." || /(?:^|\/)\.git(?:\/|$)/i.test(relPath)) {
							return { block: true, reason: "patch_files cannot target workspace root '.'" };
						}
						const targetAbs = assertNoSymlinkEscape(options.workingDir, relPath, { checkHardLinks: true });
						if (overlapsProtectedKey(targetAbs, protectedKeys)) {
							return {
								block: true,
								reason: `patch_files target overlaps protected kernel directory: ${relPath}`,
							};
						}
						if (op.kind === "delete") {
							deletePaths.push(relPath);
						}
					} catch (error) {
						return { block: true, reason: error instanceof Error ? error.message : String(error) };
					}
				}
				if (deletePaths.length > 0 && perm !== "full-access") {
					if (!options.onPatchDeleteApprovalRequired) {
						return { block: true, reason: "Delete operations in patch_files require explicit user consent." };
					}
					const approved = await options.onPatchDeleteApprovalRequired(
						deletePaths,
						`删除文件：${deletePaths.join(", ")}`,
						toolCallId,
					);
					if (!approved) {
						return { block: true, reason: "User denied patch_files delete operation." };
					}
				}
				return undefined;
			}

			if (
				event.toolName !== "delegate_subagent" &&
				event.toolName !== "run_parallel_sectors" &&
				event.toolName !== "update_plan" &&
				event.toolName !== "ask_user"
			) {
				await options.onBeforeOpaqueTool?.({
					toolName: event.toolName,
					toolCallId,
					reason: `opaque_extension: ${event.toolName}`,
				});
			}

			return undefined;
		});

		// Truncate huge tool outputs immediately at tool_result time so future context stays compact and cacheable.
		pi.on("tool_result", async (event) => {
			if (WRITE_TOOLS.has(event.toolName) && options.onAfterMediatedFileWrite) {
				await options.onAfterMediatedFileWrite({
					toolName: event.toolName as "write" | "edit",
					toolCallId: event.toolCallId,
					isError: Boolean(event.isError),
				});
			}
			if (event.toolName === "read_batch" || event.toolName === "browser_verify") return undefined; // Each numbered slice shares one byte budget.
			if (!Array.isArray(event.content) || event.content.length === 0) return undefined;
			let changed = false;
			let outputWindow: ToolOutputWindow | undefined;
			const nextContent = event.content.map((part) => {
				if (part.type === "text" && typeof part.text === "string") {
					const { text: truncated, truncation } = modelOutputWindow(
						part.text,
						event.toolName === "read" ? Number(event.input.offset ?? 1) : 1,
						event.toolName === "read" || SHELL_TOOLS.has(event.toolName)
							? (event.details as { truncation?: SdkOutputWindow } | undefined)?.truncation
							: undefined,
						SHELL_TOOLS.has(event.toolName),
					);
					if (truncated !== part.text) {
						outputWindow = truncation;
						changed = true;
						return { ...part, text: truncated };
					}
				}
				return part;
			});
			return changed
				? {
						content: nextContent,
						details: {
							...(event.details && typeof event.details === "object" ? event.details : {}),
							outputWindow,
						},
					}
				: undefined;
		});
	};
}
