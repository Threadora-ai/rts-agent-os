import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { FogMeasurement, SectorBlueprintInput } from "../contracts/types.ts";
import { truncateToolOutputText } from "../harness/permission-policy.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { EventEmitterFn, MineLeaseStore } from "../workspace/mine-leases.ts";
import {
	assertNoSymlinkEscape,
	isPathWithinRoots,
	PathEscapeError,
	resolveCandidateToRelativeScope,
} from "../workspace/path-guard.ts";

const EXCLUDED_DIRS = new Set([".git", "node_modules", "dist"]);

const HARD_BLOCK_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
	{ pattern: /(?:^|\s)rm\s+-rf\s+\/(?:\s|$)/i, reason: "destructive root deletion" },
	{
		pattern: /(?:^|\s)(?:del|erase|rmdir|rd|Remove-Item)\b.*(?:[A-Za-z]:\\|\.\.)/i,
		reason: "cross-boundary deletion",
	},
	{
		pattern: /(?:^|\s)(?:format(?:\.com)?\s+[A-Za-z]:|diskpart\b|bcdedit\b|reg\s+delete\b|shutdown\b)/i,
		reason: "host system modification",
	},
];

const APPROVAL_REQUIRED_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
	{
		pattern: /(?:^|\s)(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr)\b/i,
		reason: "unapproved outbound network transfer",
	},
	{
		pattern:
			/(?:^|\s)(?:npm\s+(?:install|i\b|uninstall|publish)|npx|pip\s+install|winget|choco|git\s+(?:push|reset\s+--hard))\b/i,
		reason: "privileged package or repository mutation",
	},
];

export type ShellBlockCategory = "destructive" | "traversal" | "external_path";
export type ShellApprovalCategory = "network" | "privileged";

export type ShellCommandClassification =
	| { decision: "allow" }
	| { decision: "require_approval"; category: ShellApprovalCategory; reason: string }
	| { decision: "hard_block"; category: ShellBlockCategory; reason: string };

export function estimateTokensHeuristic(text: string): number {
	if (!text) return 0;
	let cjkCount = 0;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0x4e00 && code <= 0x9fff) {
			cjkCount += 1;
		}
	}
	const nonCjk = text.length - cjkCount;
	return Math.max(1, Math.ceil(cjkCount * 1.4 + nonCjk / 3.8));
}

export interface CorpusStats {
	files: number;
	bytes: number;
	estimatedTokens: number;
	snippets: Array<{ path: string; content: string; bytes: number }>;
}

export function collectCorpusStats(
	workspaceDir: string,
	roots?: readonly string[],
	options?: { includeContent?: boolean; maxSnippetBytes?: number },
): CorpusStats {
	if (!existsSync(workspaceDir)) {
		return { files: 0, bytes: 0, estimatedTokens: 0, snippets: [] };
	}
	// Fail-closed: an explicit empty scope means zero readable files, never unrestricted access.
	if (roots !== undefined && roots.length === 0) {
		return { files: 0, bytes: 0, estimatedTokens: 0, snippets: [] };
	}
	const maxSnippetBytes = options?.maxSnippetBytes ?? 16_384;
	const includeContent = options?.includeContent ?? false;
	const snippets: CorpusStats["snippets"] = [];
	let files = 0;
	let bytes = 0;
	let estimatedTokens = 0;

	const walk = (relPrefix: string): void => {
		const currentDir = relPrefix ? join(workspaceDir, relPrefix) : workspaceDir;
		const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (EXCLUDED_DIRS.has(entry.name)) continue;
			if (entry.isSymbolicLink()) continue;
			const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				walk(relPath);
			} else if (entry.isFile()) {
				if (roots !== undefined && !isPathWithinRoots(relPath, roots)) {
					continue;
				}
				const fullPath = join(workspaceDir, relPath);
				const st = statSync(fullPath);
				files += 1;
				bytes += st.size;
				if (st.size <= 256_000) {
					const raw = readFileSync(fullPath, "utf8");
					estimatedTokens += estimateTokensHeuristic(raw);
					if (includeContent) {
						const clipped =
							raw.length > maxSnippetBytes ? `${raw.slice(0, maxSnippetBytes)}\n... [TRUNCATED]` : raw;
						snippets.push({ path: relPath, content: clipped, bytes: st.size });
					}
				} else {
					estimatedTokens += Math.ceil(st.size / 4);
				}
			}
		}
	};

	walk("");
	return { files, bytes, estimatedTokens, snippets };
}

const MAX_INLINE_FILE_BYTES = 4_096;
const MAX_TOTAL_INLINE_BYTES = 8_192;

function truncateUtf8ToBytes(text: string, maxBytes: number): { text: string; truncated: boolean; totalBytes: number } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) {
		return { text, truncated: false, totalBytes: buf.length };
	}
	let cut = buf.subarray(0, maxBytes).toString("utf8");
	if (cut.endsWith("\uFFFD")) {
		cut = buf.subarray(0, Math.max(0, maxBytes - 3)).toString("utf8");
	}
	return { text: cut, truncated: true, totalBytes: buf.length };
}

function isStandaloneHtmlOrSvg(relPath: string): boolean {
	return /\.(?:html?|svg)$/i.test(relPath);
}

function isPathReferencedByTask(relPath: string, goal: string, sector: SectorBlueprintInput): boolean {
	const clean = relPath.replace(/\\/g, "/").trim();
	const basename = clean.split("/").pop() || clean;
	const haystack =
		`${goal}\n${sector.objective}\n${sector.contracts.join("\n")}\n${sector.acceptanceChecks.join("\n")}`.toLowerCase();
	if (haystack.includes(clean.toLowerCase()) || haystack.includes(basename.toLowerCase())) {
		return true;
	}
	return isPathWithinRoots(clean, sector.writeRoots);
}

export function buildScopedSectorPrompt(params: {
	goal: string;
	sector: SectorBlueprintInput;
	roleInstruction: string;
	neighborContracts: string[];
	scopedFiles: Array<{ path: string; content: string; bytes?: number }>;
	mountRootPath?: string;
}): string {
	const permittedRoots = [...new Set([...params.sector.readRoots, ...params.sector.writeRoots])];
	const filteredFiles =
		permittedRoots.length === 0 ? [] : params.scopedFiles.filter((f) => isPathWithinRoots(f.path, permittedRoots));

	// Prioritize files inside writeRoots first, then explicitly referenced readRoots; never inline unrelated sibling HTML/SVG artifacts.
	const prioritized = [...filteredFiles].sort((a, b) => {
		const aWrite = isPathWithinRoots(a.path, params.sector.writeRoots) ? 0 : 1;
		const bWrite = isPathWithinRoots(b.path, params.sector.writeRoots) ? 0 : 1;
		if (aWrite !== bWrite) return aWrite - bWrite;
		return a.path.localeCompare(b.path);
	});

	let inlinedBytes = 0;
	const fileChunks: string[] = [];
	const deferredFiles: string[] = [];
	for (const f of prioritized) {
		const isWriteTarget = isPathWithinRoots(f.path, params.sector.writeRoots);
		const explicitlyReferenced = isPathReferencedByTask(f.path, params.goal, params.sector);
		const byteLen = f.bytes ?? Buffer.byteLength(f.content, "utf8");
		if (!isWriteTarget && isStandaloneHtmlOrSvg(f.path) && !explicitlyReferenced) {
			deferredFiles.push(
				`- ${f.path} (${byteLen} bytes — omitted unrelated standalone artifact; read only if needed)`,
			);
			continue;
		}
		const remaining = MAX_TOTAL_INLINE_BYTES - inlinedBytes;
		if (remaining <= 256) {
			deferredFiles.push(
				`- ${f.path} (${byteLen} bytes — deferred beyond 8 KiB auto-inline budget; use read tool with offset/limit)`,
			);
			continue;
		}
		const clip = truncateUtf8ToBytes(f.content, Math.min(MAX_INLINE_FILE_BYTES, remaining));
		inlinedBytes += Buffer.byteLength(clip.text, "utf8");
		const suffix = clip.truncated
			? `\n... [TRUNCATED at ${Buffer.byteLength(clip.text, "utf8")} / ${clip.totalBytes} bytes; inspect remaining sections via read tool with offset/limit]`
			: "";
		fileChunks.push(`### File: ${f.path}\n\`\`\`\n${clip.text}${suffix}\n\`\`\``);
	}

	const fileSectionsParts: string[] = [];
	if (fileChunks.length > 0) {
		fileSectionsParts.push(fileChunks.join("\n\n"));
	}
	if (deferredFiles.length > 0) {
		fileSectionsParts.push(`### Referenced / Deferred Paths (not auto-inlined)\n${deferredFiles.join("\n")}`);
	}
	const fileSections =
		fileSectionsParts.length > 0
			? fileSectionsParts.join("\n\n")
			: "(No pre-existing files inside your write/read roots; create the required artifacts cleanly.)";
	const rules = [
		"1. Only read/search within your permitted Read + Write roots.",
		"2. Only create/edit files inside your permitted Write roots.",
		"3. Do NOT inspect unrelated files or invent mock/TODO placeholders.",
		...(params.mountRootPath
			? [
					`4. Mounted workspace rule: your isolated sandbox "." is ALREADY a copy of "${params.mountRootPath}". Every tool call must use workspace-relative paths without drive prefixes.`,
				]
			: []),
	];

	return [
		`# RTS Sector Assignment: ${params.sector.name} (${params.sector.sectorId})`,
		`## Campaign Goal\n${params.goal}`,
		`## Role Doctrine\n${params.roleInstruction}`,
		`## Sector Objective\n${params.sector.objective}`,
		`## Permitted Read Roots (Fog-of-War Visibility)\n${params.sector.readRoots.map((r) => `- ${r}`).join("\n")}`,
		`## Permitted Write Roots (Mine Lease)\n${params.sector.writeRoots.map((r) => `- ${r}`).join("\n")}`,
		`## Interface Contracts\n${params.sector.contracts.length > 0 ? params.sector.contracts.map((c) => `- ${c}`).join("\n") : "- Follow sector objective cleanly."}`,
		`## Neighbor Sector Contracts\n${params.neighborContracts.length > 0 ? params.neighborContracts.map((c) => `- ${c}`).join("\n") : "- None"}`,
		`## Acceptance Checks\n${params.sector.acceptanceChecks.length > 0 ? params.sector.acceptanceChecks.map((a) => `- ${a}`).join("\n") : "- Code compiles/runs cleanly without placeholders."}`,
		`## Scoped Visible Files\n${fileSections}`,
		`## Rules\n${rules.join("\n")}`,
	].join("\n\n");
}

export interface FogExtensionOptions {
	store: SqliteStore;
	leaseStore?: MineLeaseStore;
	onEvent?: EventEmitterFn;
	campaignId: string;
	sectorId: string;
	attemptId: string;
	stagingDir: string;
	workspaceDir: string;
	mountRootPath?: string;
	readRoots: readonly string[];
	writeRoots: readonly string[];
	leaseId?: string;
	fenceToken?: number;
	systemPrompt: string;
	modelContextWindow: number;
	allowShellCommands?: boolean;
	telemetryOnly?: boolean;
	onShellApprovalRequired?: (command: string, reason: string) => Promise<boolean>;
}

function normalizeDrivePath(rawPath: string): string {
	const clean = resolve(rawPath).replace(/\//g, sep);
	return clean.toLowerCase();
}

function isDrivePathWithinAnyRoot(candidatePath: string, allowedRoots: readonly string[]): boolean {
	if (candidatePath.includes("..") || candidatePath.includes("\0")) return false;
	const cmpRef = normalizeDrivePath(candidatePath);
	for (const root of allowedRoots) {
		if (!root) continue;
		const cmpRoot = normalizeDrivePath(root);
		const prefix = cmpRoot.endsWith(sep) ? cmpRoot : `${cmpRoot}${sep}`;
		if (cmpRef === cmpRoot || cmpRef.startsWith(prefix)) {
			return true;
		}
	}
	return false;
}

export function extractExternalDriveReferences(command: string, allowedRoots: readonly string[]): string[] {
	// Capture both quoted Windows paths (supporting spaces like "C:\Program Files\...") and unquoted drive paths.
	const driveMatchRegex =
		/(?:^|[\s=])(?:"([A-Za-z]:[\\/][^"]+)"|'([A-Za-z]:[\\/][^']+)'|`([A-Za-z]:[\\/][^`]+)`|([A-Za-z]:[\\/][^\s"'`]+))/g;
	const external: string[] = [];
	for (const match of command.matchAll(driveMatchRegex)) {
		const ref = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").trim();
		if (!ref) continue;
		if (!isDrivePathWithinAnyRoot(ref, allowedRoots)) {
			external.push(ref);
		}
	}
	return external;
}

const KNOWN_WINDOWS_TOOLCHAIN_PREFIXES = [
	"c:\\program files\\",
	"c:\\program files (x86)\\",
	"c:\\windows\\system32\\",
];

export function isSafeKnownToolchainExecutable(ref: string): boolean {
	if (!ref || ref.includes("..") || ref.includes("\0")) return false;
	const slashNorm = ref.replace(/\//g, "\\").replace(/\\+/g, "\\").toLowerCase();
	if (!slashNorm.endsWith(".exe")) return false;
	return KNOWN_WINDOWS_TOOLCHAIN_PREFIXES.some((prefix) => slashNorm.startsWith(prefix));
}

export function classifyShellCommand(
	command: string,
	stagingDir: string,
	options?: { allowedRoots?: readonly string[] },
): ShellCommandClassification {
	for (const rule of HARD_BLOCK_COMMAND_PATTERNS) {
		if (rule.pattern.test(command)) {
			return { decision: "hard_block", category: "destructive", reason: rule.reason };
		}
	}
	if (/(^|[\s"'])\.\.[/\\]/.test(command)) {
		return { decision: "hard_block", category: "traversal", reason: "containing parent-directory traversal (..)" };
	}
	// Reject explicit Windows drive paths outside permitted roots using separator-aware boundary checks.
	const allowedRoots = [stagingDir, ...(options?.allowedRoots ?? [])];
	const externalRefs = extractExternalDriveReferences(command, allowedRoots);
	if (externalRefs.length > 0) {
		return {
			decision: "hard_block",
			category: "external_path",
			reason: `referencing external drive path: ${externalRefs[0]}`,
		};
	}
	for (const rule of APPROVAL_REQUIRED_COMMAND_PATTERNS) {
		if (rule.pattern.test(command)) {
			const category: ShellApprovalCategory = rule.reason.includes("network") ? "network" : "privileged";
			return { decision: "require_approval", category, reason: rule.reason };
		}
	}
	return { decision: "allow" };
}

export function checkCommandBoundary(command: string, stagingDir: string): string | undefined {
	const result = classifyShellCommand(command, stagingDir);
	if (result.decision === "allow") {
		return undefined;
	}
	if (result.reason.startsWith("containing ") || result.reason.startsWith("referencing ")) {
		return `Blocked shell command ${result.reason}`;
	}
	return `Blocked shell command (${result.reason})`;
}

export function createFogExtensionFactory(options: FogExtensionOptions): InlineExtension {
	const readableRoots = [...new Set([...options.readRoots, ...options.writeRoots])];
	let turnCounter = 0;

	const formatPathErrorReason = (rawPath: string, error: unknown): string => {
		if (error instanceof PathEscapeError && options.mountRootPath) {
			try {
				const suggestedRel = resolveCandidateToRelativeScope(options.mountRootPath, rawPath);
				return `Path "${rawPath}" points to the host mounted directory ("${options.mountRootPath}"). Your isolated sandbox "." mirrors it—retry using workspace-relative path "${suggestedRel}" instead.`;
			} catch {
				// Fall through to default error message.
			}
		}
		return error instanceof Error ? error.message : String(error);
	};

	return (pi) => {
		pi.on("before_agent_start", async () => {
			return { systemPrompt: options.systemPrompt };
		});

		pi.on("context", async (event) => {
			turnCounter += 1;
			const serialized = JSON.stringify({ system: options.systemPrompt, messages: event.messages });
			const scopedBytes = Buffer.byteLength(serialized, "utf8");
			const scopedEstimatedTokens = estimateTokensHeuristic(serialized);

			const scopedStats = collectCorpusStats(options.stagingDir, readableRoots);
			const baselineStats = collectCorpusStats(options.workspaceDir);
			// Apples-to-apples unscoped baseline = current outbound payload + out-of-scope workspace corpus hidden by Fog-of-War.
			const unscopedExtraBytes = Math.max(0, baselineStats.bytes - scopedStats.bytes);
			const unscopedExtraTokens = Math.max(0, baselineStats.estimatedTokens - scopedStats.estimatedTokens);
			const baselineBytes = scopedBytes + unscopedExtraBytes;
			const baselineEstimatedTokens = scopedEstimatedTokens + unscopedExtraTokens;
			const savedBytes = Math.max(0, baselineBytes - scopedBytes);
			const savedEstimatedTokens = Math.max(0, baselineEstimatedTokens - scopedEstimatedTokens);
			const savingsPct =
				baselineEstimatedTokens > 0
					? Number(((savedEstimatedTokens / baselineEstimatedTokens) * 100).toFixed(2))
					: 0;

			const measurement: FogMeasurement = {
				campaignId: options.campaignId,
				sectorId: options.sectorId,
				attemptId: options.attemptId,
				turnIndex: turnCounter,
				scopedBytes,
				scopedFiles: scopedStats.files,
				scopedEstimatedTokens,
				baselineBytes,
				baselineFiles: baselineStats.files,
				baselineEstimatedTokens,
				baselineExceedsWindow: baselineEstimatedTokens > options.modelContextWindow,
				modelContextWindow: options.modelContextWindow,
				savedBytes,
				savedEstimatedTokens,
				savingsPct,
				tokenizerProvenance: "char_bytes_heuristic_v1",
				payloadDigest: createHash("sha256").update(serialized).digest("hex").slice(0, 16),
				createdAt: new Date().toISOString(),
			};

			const saved = options.store.recordFogMetric(measurement);
			const totals = options.store.getFogTotals(options.campaignId);
			const env = options.store.appendEvent(options.campaignId, "fog.measured", {
				measurement: saved,
				totals,
			});
			options.onEvent?.(env);
			return undefined;
		});

		if (options.telemetryOnly) {
			return;
		}

		pi.on("tool_call", async (event) => {
			if (
				event.toolName === "read" ||
				event.toolName === "grep" ||
				event.toolName === "find" ||
				event.toolName === "ls"
			) {
				const rawPath = String((event.input as { path?: string }).path ?? ".");
				try {
					const relPath = resolveCandidateToRelativeScope(options.stagingDir, rawPath);
					assertNoSymlinkEscape(options.stagingDir, relPath);
					if (readableRoots.length === 0 || !isPathWithinRoots(relPath, readableRoots)) {
						return {
							block: true,
							reason: `Fog-of-War denied ${event.toolName} on "${relPath}": outside sector readable roots (${readableRoots.join(", ")})`,
						};
					}
				} catch (error) {
					return {
						block: true,
						reason: formatPathErrorReason(rawPath, error),
					};
				}
				return undefined;
			}

			if (event.toolName === "edit" || event.toolName === "write") {
				const rawPath = String((event.input as { path?: string }).path ?? "");
				try {
					const relPath = resolveCandidateToRelativeScope(options.stagingDir, rawPath);
					assertNoSymlinkEscape(options.stagingDir, relPath);
					if (options.writeRoots.length === 0 || !isPathWithinRoots(relPath, options.writeRoots)) {
						return {
							block: true,
							reason: `Mine-Lease denied ${event.toolName} on "${relPath}": outside sector write roots (${options.writeRoots.join(", ")})`,
						};
					}
					if (options.leaseStore && options.leaseId !== undefined && options.fenceToken !== undefined) {
						options.leaseStore.verifyFence(options.leaseId, options.fenceToken);
					}
				} catch (error) {
					return {
						block: true,
						reason: formatPathErrorReason(rawPath, error),
					};
				}
				return undefined;
			}

			if (event.toolName === "bash" || event.toolName === "powershell") {
				if (options.allowShellCommands === false) {
					return {
						block: true,
						reason: `Role "${options.sectorId}" does not permit shell execution`,
					};
				}
				const cmd = String((event.input as { command?: string }).command ?? "");
				const classification = classifyShellCommand(cmd, options.stagingDir);
				if (classification.decision === "hard_block") {
					const reason = checkCommandBoundary(cmd, options.stagingDir) ?? classification.reason;
					return { block: true, reason };
				}
				if (classification.decision === "require_approval") {
					if (options.onShellApprovalRequired) {
						const approved = await options.onShellApprovalRequired(cmd, classification.reason);
						if (!approved) {
							return {
								block: true,
								reason: `Commander denied shell command (${classification.reason})`,
							};
						}
						return undefined;
					}
					return { block: true, reason: `Blocked shell command (${classification.reason})` };
				}
				return undefined;
			}

			return undefined;
		});

		pi.on("tool_result", async (event) => {
			if (!Array.isArray(event.content) || event.content.length === 0) return undefined;
			let changed = false;
			const nextContent = event.content.map((part) => {
				if (part.type === "text" && typeof part.text === "string") {
					const truncated = truncateToolOutputText(part.text);
					if (truncated !== part.text) {
						changed = true;
						return { ...part, text: truncated };
					}
				}
				return part;
			});
			return changed ? { content: nextContent } : undefined;
		});
	};
}
