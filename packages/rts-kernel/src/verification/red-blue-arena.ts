import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { BarracksRegistry } from "../barracks/registry.ts";
import type {
	CampaignRecord,
	CodeEvidenceRef,
	CommandEvidenceRef,
	RedBlueArenaMessage,
	RedBlueCheckRun,
	RedBlueCheckStatus,
	RedBlueClearanceStatus,
	RedBlueEvidenceRef,
	RedBlueStreamDeltaPayload,
	RedBlueWaveSource,
	SectorBlueprint,
	SectorBlueprintInput,
	SquadMemberProfile,
	UsageBucket,
	VerificationFinding,
	WorkerAssignment,
} from "../contracts/types.ts";
import { DEFAULT_RED_FOCUS_AREAS, isRedAuditCategory, type RedAuditCategory } from "../contracts/types.ts";
import type { EconomyPowerGovernor } from "../governor/economy-power.ts";
import type { RuntimeKeyStore } from "../providers/presets.ts";
import {
	prepareExclusiveLowIntegrityDir,
	runSandboxedProcess,
	runSandboxedProcessSync,
} from "../sandbox/sandbox-runner.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { WorkerRunner } from "../workers/pi-worker.ts";
import type { EventEmitterFn } from "../workspace/mine-leases.ts";
import { isPathWithinRoots, normalizeRelativeScope, resolveCandidateToRelativeScope } from "../workspace/path-guard.ts";
import type { WorkspacePublisher } from "../workspace/publisher.ts";
import {
	createHttpRuntimeBrowserProbe,
	type RuntimeBrowserProbe,
	type RuntimeScreenshot,
} from "./runtime-browser-probe.ts";
import { inspectBrowserEntry } from "./runtime-review.ts";
import { stageVerificationFiles, type VerificationStaging, verificationFiles } from "./verification-staging.ts";

export interface RedBlueVerificationResult {
	revision: number;
	findings: VerificationFinding[];
	blockingFindings: VerificationFinding[];
	sectorDamage: Record<string, number>;
	wavesRun: Array<1 | 2 | 3>;
	llmCriticUsed: boolean;
	reviewRunId?: string;
	checkRuns?: RedBlueCheckRun[];
	messages?: RedBlueArenaMessage[];
	coverage?: VerificationCoverage;
	cancelled?: boolean;
}

export interface RedBlueVerifyCallbacks {
	onCriticUsage?: (usage: UsageBucket) => void;
	onStreamDelta?: (delta: RedBlueStreamDeltaPayload) => void;
	onCheckRun?: (run: RedBlueCheckRun) => void;
	onFinding?: (finding: VerificationFinding) => void;
	onArenaMessage?: (message: RedBlueArenaMessage) => void;
}

async function runStreamingCritic(
	worker: WorkerRunner,
	assignment: WorkerAssignment,
	signal: AbortSignal,
	stream: Pick<RedBlueStreamDeltaPayload, "conversationId" | "reviewRunId" | "checkRunId" | "round" | "revision">,
	emit?: RedBlueVerifyCallbacks["onStreamDelta"],
) {
	signal.throwIfAborted();
	if (!emit) return worker.run(assignment, signal);
	let buffer = "";
	let kind: "thinking" | "text" = "text";
	let timer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		if (buffer) {
			const delta = buffer;
			buffer = "";
			emit({ ...stream, kind, delta });
		}
	};
	const finish = () => {
		if (closed) return;
		closed = true;
		flush();
		emit({ ...stream, kind: "text", done: true });
	};
	const onStreamDelta: NonNullable<WorkerAssignment["onStreamDelta"]> = (event) => {
		if (closed) return;
		if (event.kind === "tool") {
			flush();
			emit({ ...stream, kind: "tool", toolName: event.toolName, toolSummary: event.toolSummary });
			return;
		}
		if (event.kind !== kind) flush();
		kind = event.kind;
		buffer += event.delta ?? "";
		if (buffer.length >= 48 || buffer.includes("\n")) flush();
		else timer ??= setTimeout(flush, 60);
	};
	signal.addEventListener("abort", finish, { once: true });
	try {
		if (signal.aborted) finish();
		return await worker.run({ ...assignment, onStreamDelta }, signal);
	} finally {
		signal.removeEventListener("abort", finish);
		finish();
	}
}

export interface VerificationCoverage {
	runtimeRechecks?: ReadonlyMap<string, string>;
	verifiedBehaviorFindingIds?: ReadonlySet<string>;
	revision: number;
	round: number;
	auditedFiles: Set<string>;
	deletedFiles: Set<string>;
	wave1SyntaxComplete: boolean;
	wave1TestsExecuted: boolean;
	wave1TestsPassed: boolean;
	wave2aComplete: boolean;
	wave2bComplete: boolean;
	wave3Complete: boolean;
	checkRunIdsBySource: Partial<Record<RedBlueWaveSource, string>>;
	cancelled: boolean;
}

export interface FindingClearanceDecision {
	finding: VerificationFinding;
	action: "still_failing" | "cleared" | "not_rechecked";
	nextStatus: VerificationFinding["status"];
	clearanceStatus: RedBlueClearanceStatus;
	clearanceNote: string;
	clearedAtRevision?: number;
	clearedByCheckRunId?: string;
	matchedNewFinding?: VerificationFinding;
}

export interface HtmlSvgCheckIssue {
	severity: VerificationFinding["severity"];
	ruleId: string;
	lineStart?: number;
	summary: string;
	evidence: string;
	verifierCmd?: string;
}

interface CandidateFinding {
	category?: RedAuditCategory;
	wave: 1 | 2 | 3;
	source: RedBlueWaveSource;
	severity: VerificationFinding["severity"];
	ruleId: string;
	filePath: string;
	lineStart?: number;
	lineEnd?: number;
	summary: string;
	evidence: string;
	verifierCmd?: string;
	suggestedVerifierCmd?: string;
	checkRunId?: string;
	evidenceRefs?: RedBlueEvidenceRef[];
	verdict?: "confirmed" | "advisory" | "unverified";
}

const AUDIT_LENSES: Record<RedAuditCategory, string> = {
	bug: "Logic boundaries, races, empty and error states, broken imports or selectors.",
	motion_physics:
		"Check stationary motion (原地骑车 / 原地踏步), joint contact, keyframes and animation-induced reflow.",
	visual_craft: "Inspect type hierarchy, contrast, CJK clipping at narrow widths, spacing and alignment.",
	interaction_ux: "Trace controls and feedback through hover, focus, loading, disabled and error states.",
	architecture_perf: "Look for duplicated logic, avoidable renders or loops, coupling and monolithic blocks.",
};

export const HP_DAMAGE_BY_SEVERITY: Readonly<Record<VerificationFinding["severity"], number>> = {
	P0: 35,
	P1: 20,
	P2: 5,
};

const EXCLUDED_DIRS = new Set([".git", "node_modules", "dist"]);
const BINARY_OR_LOCK_FILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml"]);
const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf"]);

function lineAtOffset(content: string, offset: number): number {
	if (offset <= 0) return 1;
	return content.slice(0, offset).split("\n").length;
}

function listFilesForVerify(rootDir: string, includeDist = false): string[] {
	if (!existsSync(rootDir)) return [];
	const out: string[] = [];
	const walk = (relPrefix: string): void => {
		const dirPath = relPrefix ? join(rootDir, relPrefix) : rootDir;
		const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if ((EXCLUDED_DIRS.has(entry.name) && !(includeDist && entry.name === "dist")) || entry.isSymbolicLink())
				continue;
			const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				walk(relPath);
			} else if (entry.isFile()) {
				out.push(relPath);
			}
		}
	};
	walk("");
	return out;
}

interface DeterministicReceipt {
	checks: {
		checkId: string;
		artifactHash: string;
		outcome: "passed" | "failed" | "not-run" | "unknown";
		coveredFindingIds: string[];
		run: RedBlueCheckRun;
	}[];
	candidates: CandidateFinding[];
	coverage: Pick<
		VerificationCoverage,
		"wave1SyntaxComplete" | "wave1TestsExecuted" | "wave1TestsPassed" | "wave2aComplete" | "wave3Complete"
	>;
}

function verificationDigest(root: string, files: string[], signal: AbortSignal): string {
	const digest = createHash("sha256");
	const buf = Buffer.allocUnsafe(65536);
	for (const path of [...files].sort()) {
		signal.throwIfAborted();
		const fd = openSync(join(root, path), "r");
		const hash = createHash("sha256");
		try {
			for (let n = readSync(fd, buf); n; n = readSync(fd, buf)) hash.update(buf.subarray(0, n));
		} finally {
			closeSync(fd);
		}
		digest.update(path).update("\0").update(hash.digest());
	}
	return digest.digest("hex");
}

/** Recognize completed, non-skipped cases in common runner summaries. */
export function hasPassingTestCases(output: string): boolean {
	return /(?:\b[1-9]\d*\s+(?:passed|passing|tests? passed)\b|^\s*(?:[#ℹ]\s*)?pass\s+[1-9]\d*\b|^\s*ok\s+\d+\s+-\s+(?![^\n]*#\s*(?:skip|todo))\S)/im.test(
		output,
	);
}

const STREAM_HASH_CHUNK_BYTES = 64 * 1024;

function fileDiffersFromBaseline(
	fullPath: string,
	expected: { hash: string; size: number },
	signal: AbortSignal,
): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(fullPath, "r");
		if (fstatSync(fd).size !== expected.size) {
			return true;
		}
		const hasher = createHash("sha256");
		const buf = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
		for (;;) {
			if (signal.aborted) {
				return true;
			}
			const bytesRead = readSync(fd, buf, 0, STREAM_HASH_CHUNK_BYTES, null);
			if (bytesRead <= 0) break;
			hasher.update(buf.subarray(0, bytesRead));
		}
		return hasher.digest("hex") !== expected.hash;
	} catch {
		return true;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close failure
			}
		}
	}
}

function readSmallTextFile(fullPath: string): string | undefined {
	const st = statSync(fullPath);
	if (st.size > 512_000) return undefined;
	return readFileSync(fullPath, "utf8");
}

async function runWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	await Promise.all(
		Array.from({ length: limit }, async () => {
			while (nextIndex < items.length) {
				const idx = nextIndex;
				nextIndex += 1;
				results[idx] = await worker(items[idx]);
			}
		}),
	);
	return results;
}

function nodeExecExtraEnv(): Record<string, string> | undefined {
	return (process.versions as Record<string, string | undefined>).electron ? { ELECTRON_RUN_AS_NODE: "1" } : undefined;
}

function checkInlineScriptSyntax(scriptBody: string, isModule: boolean): string | undefined {
	const tempDir = mkdtempSync(join(tmpdir(), "rts-script-check-"));
	try {
		const tempFile = join(tempDir, isModule ? "inline.mjs" : "inline.cjs");
		writeFileSync(tempFile, scriptBody, "utf8");
		const extraEnv = nodeExecExtraEnv();
		const res = runSandboxedProcessSync(process.execPath, ["--check", tempFile], {
			mode: "low-integrity",
			workingDir: tempDir,
			networkGuard: "node-and-proxy-deny",
			timeoutMs: 10_000,
			...(extraEnv ? { extraEnv } : {}),
		});
		if (res.exitCode !== 0) {
			return (res.stderr || res.stdout || "Inline <script> syntax check failed").trim();
		}
		return undefined;
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

export function verifyHtmlSvgContent(relPath: string, content: string, goal: string): HtmlSvgCheckIssue[] {
	const issues: HtmlSvgCheckIssue[] = [];
	const lowerPath = relPath.toLowerCase();
	const isSvgFile = lowerPath.endsWith(".svg");
	const svgGoal = /\bsvg\b/i.test(goal) || isSvgFile;

	if (!isSvgFile) {
		const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
		for (const match of content.matchAll(scriptRegex)) {
			const attrs = match[1] ?? "";
			const body = (match[2] ?? "").trim();
			if (!body || /\bsrc\s*=/i.test(attrs)) continue;
			const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
			const mime = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").toLowerCase();
			if (mime && mime !== "text/javascript" && mime !== "application/javascript" && mime !== "module") {
				continue;
			}
			const isModule = mime === "module" || /^\s*(?:import|export)\b/m.test(body);
			const err = checkInlineScriptSyntax(body, isModule);
			if (err) {
				issues.push({
					severity: "P0",
					ruleId: "wave1-html-inline-script-syntax",
					lineStart: lineAtOffset(content, match.index ?? 0),
					summary: `Inline <script> syntax error in ${relPath}`,
					evidence: err.slice(0, 600),
				});
			}
		}
	}

	const openSvgMatches = [...content.matchAll(/<svg\b([^>]*)>/gi)];
	const closeSvgMatches = [...content.matchAll(/<\/svg\s*>/gi)];

	if (openSvgMatches.length === 0) {
		if (svgGoal) {
			issues.push({
				severity: "P0",
				ruleId: "wave1-missing-svg",
				lineStart: 1,
				summary: `Expected an <svg> illustration in ${relPath} for SVG goal, but none was found`,
				evidence: `No <svg> element present in ${relPath}`,
			});
		}
		return issues;
	}

	if (closeSvgMatches.length < openSvgMatches.length) {
		issues.push({
			severity: "P0",
			ruleId: "wave1-unclosed-svg",
			lineStart: lineAtOffset(content, openSvgMatches[openSvgMatches.length - 1]?.index ?? 0),
			summary: `Unclosed <svg> tag in ${relPath}`,
			evidence: `Found ${openSvgMatches.length} <svg> opening tags vs ${closeSvgMatches.length} </svg> closing tags`,
		});
	}

	for (const svgMatch of openSvgMatches) {
		const attrs = svgMatch[1] ?? "";
		const line = lineAtOffset(content, svgMatch.index ?? 0);
		const vbMatch = attrs.match(/\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
		const rawVb = (vbMatch?.[1] ?? vbMatch?.[2] ?? "").trim();
		if (!rawVb) {
			issues.push({
				severity: "P1",
				ruleId: "wave1-svg-missing-viewbox",
				lineStart: line,
				summary: `<svg> in ${relPath} is missing a viewBox attribute`,
				evidence: `<svg${attrs.slice(0, 120)}>`,
			});
		} else {
			const parts = rawVb.split(/[\s,]+/).map(Number);
			if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) {
				issues.push({
					severity: "P1",
					ruleId: "wave1-svg-invalid-viewbox",
					lineStart: line,
					summary: `<svg> in ${relPath} has invalid viewBox "${rawVb}"`,
					evidence: `Expected 4 finite numbers with positive width/height`,
				});
			}
		}
	}

	const primitiveMatches = [...content.matchAll(/<(?:path|circle|ellipse|rect|polygon|polyline|line)\b/gi)];
	if (primitiveMatches.length === 0) {
		issues.push({
			severity: "P0",
			ruleId: "wave1-svg-empty-primitives",
			lineStart: lineAtOffset(content, openSvgMatches[0]?.index ?? 0),
			summary: `<svg> in ${relPath} contains zero drawable vector primitives`,
			evidence: "Expected <path>, <circle>, <ellipse>, <rect>, <polygon>, <polyline>, or <line> elements",
		});
	} else if (/(?:\bscenes?\b|complex landscape|复杂插画|场景)/i.test(goal) && primitiveMatches.length < 4) {
		issues.push({
			severity: "P1",
			ruleId: "wave1-svg-minimal-primitives",
			lineStart: lineAtOffset(content, openSvgMatches[0]?.index ?? 0),
			summary: `<svg> in ${relPath} has only ${primitiveMatches.length} vector primitives (too sparse for visual scene)`,
			evidence: `Primitive count=${primitiveMatches.length}, minimum expected=4`,
		});
	}

	const coordAttrRegex =
		/\b(?:d|cx|cy|r|rx|ry|x|y|x1|y1|x2|y2|width|height|points|viewBox)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
	for (const attrMatch of content.matchAll(coordAttrRegex)) {
		const val = attrMatch[1] ?? attrMatch[2] ?? "";
		if (/\b(?:NaN|undefined|Infinity|-Infinity)\b/.test(val)) {
			issues.push({
				severity: "P0",
				ruleId: "wave1-svg-invalid-coords",
				lineStart: lineAtOffset(content, attrMatch.index ?? 0),
				summary: `Invalid numeric geometry coordinate in ${relPath}`,
				evidence: `${attrMatch[0].slice(0, 140)}`,
			});
		}
	}

	return issues;
}

const FILE_SCOPED_ISSUE_RULES = new Set([
	"wave1-npm-test-failed",
	"wave1-node-test-failed",
	"wave1-test-timeout",
	"wave1-js-syntax",
	"wave1-json-syntax",
	"wave1-missing-svg",
	"wave1-unclosed-svg",
	"wave3-ai-disclosure",
]);

export function computeStableIssueKey(input: {
	ruleId: string;
	filePath: string;
	evidence?: string;
	summary?: string;
}): string {
	const cleanRule = (input.ruleId || "unknown").trim().toLowerCase();
	const cleanPath = normalizeRelativeScope(input.filePath || "unknown").toLowerCase();
	let anchor = "";
	if (!FILE_SCOPED_ISSUE_RULES.has(cleanRule)) {
		anchor = (input.evidence || input.summary || "")
			.replace(/:\d+(?::\d+)?\b/g, "")
			.replace(/\bline\s+\d+\b/gi, "")
			.replace(/\s+/g, " ")
			.trim()
			.toLowerCase()
			.slice(0, 120);
	}
	return createHash("sha256").update(`${cleanRule}|${cleanPath}|${anchor}`).digest("hex").slice(0, 16);
}

function buildCodeQuoteFromContent(
	content: string,
	relPath: string,
	revision: number,
	lineStart?: number,
	lineEnd?: number,
): CodeEvidenceRef {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	const start = Math.max(1, Math.min(lines.length, lineStart ?? 1));
	const end = Math.max(start, Math.min(lines.length, lineEnd ?? start));
	const sliceEnd = Math.min(lines.length, start + 5, end + 1);
	const quote = lines
		.slice(start - 1, sliceEnd)
		.join("\n")
		.trim()
		.slice(0, 320);
	return {
		kind: "code",
		revision,
		relPath,
		side: "new",
		lineStart: start,
		lineEnd: end,
		quote: quote || `(empty line ${start})`,
	};
}

function scanStaticRules(
	relPath: string,
	content: string,
	wave: 2 | 3,
	revision: number,
	enableForbiddenIp = false,
): Array<Omit<CandidateFinding, "wave" | "source">> {
	const findings: Array<Omit<CandidateFinding, "wave" | "source">> = [];
	const rules: Array<{
		ruleId: string;
		severity: VerificationFinding["severity"];
		pattern: RegExp;
		summary: string;
	}> =
		wave === 2
			? [
					{
						ruleId: "wave2-hardcoded-secret",
						severity: "P0",
						pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/,
						summary: "发现硬编码密钥或私钥 (Hardcoded secret / private key)",
					},
					{
						ruleId: "wave2-shell-injection",
						severity: "P0",
						pattern: /\b(?:exec|execSync)\s*\([^)]*\$\{/,
						summary: "exec() 调用存在模板字符串拼接，可能导致命令注入",
					},
					{
						ruleId: "wave2-dynamic-eval",
						severity: "P1",
						pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
						summary: "发现不安全的动态代码执行 (eval / new Function)",
					},
					{
						ruleId: "wave2-unsafe-dom-xss",
						severity: "P1",
						pattern: /\bdocument\.write\s*\(|javascript\s*:|\.innerHTML\s*=\s*[^"'`\s;]+(?:\+|\$\{)/i,
						summary: "发现不安全的 DOM 注入或 XSS 风险点",
					},
					{
						ruleId: "wave2-sql-interpolation",
						severity: "P1",
						pattern: /(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^;\n]*\$\{/i,
						summary: "SQL 语句存在字符串插值，可能导致注入风险",
					},
				]
			: [
					{
						ruleId: "wave3-placeholder-marker",
						severity: "P1",
						pattern:
							/\b(?:TODO|FIXME|XXX|PLACEHOLDER)\b|throw\s+new\s+Error\s*\(\s*["']not\s+implemented|\blorem\s+ipsum\b/i,
						summary: "产物中包含未完成的 placeholder 或 stub 占位标记",
					},
					{
						ruleId: "wave3-forbidden-ip",
						severity: "P0",
						pattern:
							/\b(?:Electronic Arts|EA Games|Command\s*&\s*Conquer|Red Alert\s*3|Yuri's Revenge|Kirov Reporting)\b/i,
						summary: "检测到禁止使用的第三方游戏 IP 或 trademark 引用",
					},
				];

	const lines = content.replace(/\r\n/g, "\n").split("\n");
	const codeLines = lines
		.join("\n")
		.replace(
			/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|<!--[\s\S]*?(?:-->|(?![\s\S]))|\/\/[^\n]*|^\s*#[^\n]*)/gm,
			(match, quoted: string | undefined) => quoted ?? match.replace(/[^\n]/g, " "),
		)
		.split("\n");
	const document = /\.(?:mdx?|txt|rst|adoc)$/i.test(relPath);
	for (const rule of rules) {
		for (let idx = 0; idx < lines.length; idx += 1) {
			const line = lines[idx];
			if (rule.ruleId === "wave3-forbidden-ip" && !enableForbiddenIp) continue;
			const codeOnly = rule.ruleId === "wave3-placeholder-marker" || rule.ruleId === "wave2-dynamic-eval";
			if (codeOnly && document) continue;
			if (rule.pattern.test(codeOnly ? codeLines[idx] : line)) {
				const quote = line.trim().slice(0, 200);
				const lineNum = idx + 1;
				findings.push({
					severity: rule.severity,
					ruleId: rule.ruleId,
					filePath: relPath,
					lineStart: lineNum,
					lineEnd: lineNum,
					summary: `${rule.summary} (${relPath}:${lineNum})`,
					evidence: quote,
					verdict: "confirmed",
					evidenceRefs: [
						buildCodeQuoteFromContent(content, relPath, revision, lineNum, lineNum),
						{
							kind: "rule",
							ruleId: rule.ruleId,
							confidence: "static_high",
						},
					],
				});
			}
		}
	}
	return findings;
}

export interface ParsedCriticFinding {
	category?: RedAuditCategory;
	severity: VerificationFinding["severity"];
	filePath: string;
	lineStart?: number;
	lineEnd?: number;
	summary: string;
	evidence: string;
	verifierCmd?: string;
}

export interface ParsedRedCriticResult {
	ok: boolean;
	findings: ParsedCriticFinding[];
	rejectedCount: number;
	error?: string;
}

export function parseRedCriticResponse(assistantText: string): ParsedRedCriticResult {
	const trimmed = assistantText.trim();
	if (!trimmed) {
		return { ok: false, findings: [], rejectedCount: 0, error: "Empty red-critic response" };
	}
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced ? fenced[1].trim() : trimmed;
	const firstBrace = candidate.indexOf("{");
	const firstBracket = candidate.indexOf("[");

	let slice = "";
	if (firstBrace >= 0 && (firstBracket < 0 || firstBrace < firstBracket)) {
		const lastBrace = candidate.lastIndexOf("}");
		if (lastBrace > firstBrace) slice = candidate.slice(firstBrace, lastBrace + 1);
	} else if (firstBracket >= 0) {
		const lastBracket = candidate.lastIndexOf("]");
		if (lastBracket > firstBracket) slice = candidate.slice(firstBracket, lastBracket + 1);
	}
	if (!slice) {
		return { ok: false, findings: [], rejectedCount: 0, error: "No JSON payload found in red-critic response" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(slice) as unknown;
	} catch (err) {
		return {
			ok: false,
			findings: [],
			rejectedCount: 0,
			error: err instanceof Error ? err.message : String(err),
		};
	}

	let rawList: unknown[];
	if (Array.isArray(parsed)) {
		rawList = parsed;
	} else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown }).findings)) {
		rawList = (parsed as { findings: unknown[] }).findings;
	} else {
		return { ok: false, findings: [], rejectedCount: 0, error: "JSON payload missing findings array" };
	}

	const valid: ParsedCriticFinding[] = [];
	let rejectedCount = 0;
	for (const item of rawList) {
		if (!item || typeof item !== "object") {
			rejectedCount += 1;
			continue;
		}
		const rec = item as Record<string, unknown>;
		const sev = rec.severity;
		if (sev !== "P0" && sev !== "P1" && sev !== "P2") {
			rejectedCount += 1;
			continue;
		}
		if (typeof rec.filePath !== "string" || !rec.filePath.trim()) {
			rejectedCount += 1;
			continue;
		}
		if (typeof rec.summary !== "string" || !rec.summary.trim()) {
			rejectedCount += 1;
			continue;
		}
		// Never substitute summary for missing evidence.
		if (typeof rec.evidence !== "string" || !rec.evidence.trim()) {
			rejectedCount += 1;
			continue;
		}
		const lineStart =
			typeof rec.lineStart === "number" && Number.isFinite(rec.lineStart) && rec.lineStart >= 1
				? Math.floor(rec.lineStart)
				: undefined;
		const lineEnd =
			typeof rec.lineEnd === "number" && Number.isFinite(rec.lineEnd) && rec.lineEnd >= 1
				? Math.floor(rec.lineEnd)
				: undefined;
		valid.push({
			severity: sev,
			...(isRedAuditCategory(rec.category) ? { category: rec.category } : {}),
			filePath: rec.filePath.trim(),
			...(lineStart !== undefined ? { lineStart } : {}),
			...(lineEnd !== undefined ? { lineEnd } : {}),
			summary: rec.summary.trim(),
			evidence: rec.evidence.trim(),
			...(typeof rec.verifierCmd === "string" && rec.verifierCmd.trim()
				? { verifierCmd: rec.verifierCmd.trim() }
				: {}),
		});
	}
	return { ok: true, findings: valid, rejectedCount };
}

export function extractRedCriticFindings(assistantText: string): ParsedCriticFinding[] {
	return parseRedCriticResponse(assistantText).findings;
}

function normalizeQuoteForMatch(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

function verifyWave2bCandidate(
	verifyDir: string,
	item: ParsedCriticFinding,
	auditFilesByLower: Map<string, string>,
	revision: number,
): {
	canonicalPath: string;
	lineStart: number;
	lineEnd: number;
	citedText: string;
	quote: string;
	codeRef: CodeEvidenceRef;
} | null {
	const canonicalPath = canonicalLookupFilePath(verifyDir, item.filePath, auditFilesByLower);
	if (!canonicalPath) return null;

	const fullPath = join(verifyDir, canonicalPath);
	if (!existsSync(fullPath)) return null;
	const content = readSmallTextFile(fullPath);
	if (content === undefined) return null;

	const normEvidence = normalizeQuoteForMatch(item.evidence);
	if (normEvidence.length < 3) return null;

	const lines = content.replace(/\r\n/g, "\n").split("\n");
	const totalLines = lines.length;
	const evLineSpan = Math.max(1, item.evidence.trim().split(/\r?\n/).length);

	if (item.lineStart !== undefined) {
		if (item.lineStart < 1 || item.lineStart > totalLines) return null;
		const targetEnd =
			item.lineEnd !== undefined ? item.lineEnd : Math.min(totalLines, item.lineStart + evLineSpan - 1);
		if (targetEnd < item.lineStart || targetEnd > totalLines) return null;

		const winStart = item.lineStart - 1;
		const winEnd = targetEnd - 1;
		const windowText = normalizeQuoteForMatch(lines.slice(winStart, winEnd + 1).join("\n"));
		if (!windowText.includes(normEvidence)) {
			return null;
		}
		const codeRef = buildCodeQuoteFromContent(content, canonicalPath, revision, item.lineStart, targetEnd);
		const citedText =
			lines
				.slice(item.lineStart - 1, targetEnd)
				.join("\n")
				.trim()
				.slice(0, 240) || codeRef.quote;
		return {
			canonicalPath,
			lineStart: item.lineStart,
			lineEnd: targetEnd,
			citedText,
			quote: codeRef.quote,
			codeRef,
		};
	}

	// No lineStart given: locate quote directly in real file content.
	const spanLen = Math.min(totalLines, Math.max(1, evLineSpan));
	for (let idx = 0; idx < totalLines; idx += 1) {
		const endIdx = Math.min(totalLines, idx + spanLen + 1);
		const snippet = normalizeQuoteForMatch(lines.slice(idx, endIdx).join("\n"));
		if (snippet.includes(normEvidence)) {
			const resolvedStart = idx + 1;
			const resolvedEnd = Math.min(totalLines, idx + evLineSpan);
			const codeRef = buildCodeQuoteFromContent(content, canonicalPath, revision, resolvedStart, resolvedEnd);
			const citedText =
				lines
					.slice(resolvedStart - 1, resolvedEnd)
					.join("\n")
					.trim()
					.slice(0, 240) || codeRef.quote;
			return {
				canonicalPath,
				lineStart: resolvedStart,
				lineEnd: resolvedEnd,
				citedText,
				quote: codeRef.quote,
				codeRef,
			};
		}
	}
	return null;
}

function inferFindingSource(finding: VerificationFinding): RedBlueWaveSource {
	if (finding.source) return finding.source;
	if (finding.wave === 1) return "wave1";
	if (finding.wave === 3) return "wave3";
	if (finding.ruleId === "wave2-llm-critic") return "wave2b";
	if (finding.ruleId?.startsWith("wave2-")) return "wave2a";
	return "wave2b";
}

export function reconcileFindingsClearance(params: {
	previousOpenFindings: readonly VerificationFinding[];
	newFindings: readonly VerificationFinding[];
	coverage: VerificationCoverage;
	revision: number;
}): FindingClearanceDecision[] {
	const { previousOpenFindings, newFindings, coverage, revision } = params;
	const newByKey = new Map<string, VerificationFinding>();
	for (const f of newFindings) {
		newByKey.set(f.issueKey || f.fingerprint, f);
	}

	const decisions: FindingClearanceDecision[] = [];
	for (const prev of previousOpenFindings) {
		if (prev.status !== "open" || prev.clearanceStatus === "accepted_exception") {
			continue;
		}
		const prevKey = prev.issueKey || prev.fingerprint;
		const matched = newByKey.get(prevKey);
		if (matched) {
			decisions.push({
				finding: prev,
				action: "still_failing",
				nextStatus: "open",
				clearanceStatus: "rechecked_still_failing",
				clearanceNote: `第 ${revision} 版复检仍稳定复现该问题`,
				matchedNewFinding: matched,
			});
			continue;
		}

		if (coverage.cancelled) {
			decisions.push({
				finding: prev,
				action: "not_rechecked",
				nextStatus: "open",
				clearanceStatus: "not_rechecked",
				clearanceNote: "本轮审查被取消，既有问题保持未关闭",
			});
			continue;
		}

		const source = inferFindingSource(prev);
		const normPath = normalizeRelativeScope(prev.filePath).toLowerCase();
		const fileCovered = coverage.auditedFiles.has(normPath) || coverage.deletedFiles.has(normPath);

		if (source === "wave1") {
			if (prev.ruleId?.startsWith("runtime-")) {
				const checkId = coverage.runtimeRechecks?.get(normPath);
				decisions.push(
					checkId
						? {
								finding: prev,
								action: "cleared",
								nextStatus: "repaired",
								clearanceStatus: "rechecked_passed",
								clearanceNote: "Chromium 重新加载并实测后未复现",
								clearedAtRevision: revision,
								clearedByCheckRunId: checkId,
							}
						: {
								finding: prev,
								action: "not_rechecked",
								nextStatus: "open",
								clearanceStatus: "not_rechecked",
								clearanceNote: "未取得该入口的新运行时证据",
							},
				);
				continue;
			}
			const isTestRule =
				prev.ruleId === "wave1-npm-test-failed" ||
				prev.ruleId === "wave1-node-test-failed" ||
				prev.ruleId === "wave1-test-timeout";
			if (isTestRule) {
				if (coverage.wave1TestsExecuted && coverage.wave1TestsPassed) {
					decisions.push({
						finding: prev,
						action: "cleared",
						nextStatus: "repaired",
						clearanceStatus: "rechecked_passed",
						clearanceNote: `第 ${revision} 版测试已实际执行并通过`,
						clearedAtRevision: revision,
						...(coverage.checkRunIdsBySource.wave1
							? { clearedByCheckRunId: coverage.checkRunIdsBySource.wave1 }
							: {}),
					});
				} else {
					decisions.push({
						finding: prev,
						action: "not_rechecked",
						nextStatus: "open",
						clearanceStatus: "not_rechecked",
						clearanceNote: "本轮未实际通过完整测试执行，原测试失败项保持开放",
					});
				}
				continue;
			}

			if (coverage.wave1SyntaxComplete && fileCovered) {
				decisions.push({
					finding: prev,
					action: "cleared",
					nextStatus: "repaired",
					clearanceStatus: "rechecked_passed",
					clearanceNote: `第 ${revision} 版语法与结构校验已通过`,
					clearedAtRevision: revision,
					...(coverage.checkRunIdsBySource.wave1
						? { clearedByCheckRunId: coverage.checkRunIdsBySource.wave1 }
						: {}),
				});
			} else {
				decisions.push({
					finding: prev,
					action: "not_rechecked",
					nextStatus: "open",
					clearanceStatus: "not_rechecked",
					clearanceNote: "本轮未完整覆盖目标文件的 Wave 1 校验，保持开放",
				});
			}
			continue;
		}

		if (source === "wave2a") {
			if (coverage.wave2aComplete && fileCovered) {
				decisions.push({
					finding: prev,
					action: "cleared",
					nextStatus: "repaired",
					clearanceStatus: "rechecked_passed",
					clearanceNote: `第 ${revision} 版静态安全规则复扫未再检出`,
					clearedAtRevision: revision,
					...(coverage.checkRunIdsBySource.wave2a
						? { clearedByCheckRunId: coverage.checkRunIdsBySource.wave2a }
						: {}),
				});
			} else {
				decisions.push({
					finding: prev,
					action: "not_rechecked",
					nextStatus: "open",
					clearanceStatus: "not_rechecked",
					clearanceNote: "本轮未完成对目标文件的 Wave 2A 安全扫描，保持开放",
				});
			}
			continue;
		}

		if (source === "wave2b") {
			const behavioral =
				prev.category === "motion_physics" ||
				prev.category === "interaction_ux" ||
				prev.category === "visual_craft";
			if (
				coverage.wave2bComplete &&
				fileCovered &&
				(!behavioral || coverage.verifiedBehaviorFindingIds?.has(prev.findingId))
			) {
				const withTests = coverage.wave1TestsExecuted && coverage.wave1TestsPassed;
				decisions.push({
					finding: prev,
					action: "cleared",
					nextStatus: "repaired",
					clearanceStatus: withTests ? "rechecked_passed" : "rechecked_code_reviewed",
					clearanceNote: withTests
						? `第 ${revision} 版红方 LLM 复审已清除且测试通过`
						: `第 ${revision} 版红方 LLM 复审代码已消除该隐患（无新增失败测试）`,
					clearedAtRevision: revision,
					...(coverage.checkRunIdsBySource.wave2b
						? { clearedByCheckRunId: coverage.checkRunIdsBySource.wave2b }
						: {}),
				});
			} else {
				decisions.push({
					finding: prev,
					action: "not_rechecked",
					nextStatus: "open",
					clearanceStatus: "not_rechecked",
					clearanceNote: "红方 LLM 对抗审查本轮未完成有效复审（跳过/异常/解析失败），保持开放",
				});
			}
			continue;
		}

		// Wave 3 advisory rules
		if (coverage.wave3Complete && fileCovered) {
			decisions.push({
				finding: prev,
				action: "cleared",
				nextStatus: "repaired",
				clearanceStatus: "rechecked_passed",
				clearanceNote: `第 ${revision} 版规范检查已通过`,
				clearedAtRevision: revision,
				...(coverage.checkRunIdsBySource.wave3 ? { clearedByCheckRunId: coverage.checkRunIdsBySource.wave3 } : {}),
			});
		} else {
			decisions.push({
				finding: prev,
				action: "not_rechecked",
				nextStatus: "open",
				clearanceStatus: "not_rechecked",
				clearanceNote: "本轮未覆盖该文件的 Wave 3 规范检查，保持开放",
			});
		}
	}
	return decisions;
}

function attachNodeModulesJunction(workspaceDir: string, verifyDir: string): string | undefined {
	const srcNodeModules = join(workspaceDir, "node_modules");
	const dstNodeModules = join(verifyDir, "node_modules");
	if (existsSync(srcNodeModules) && !existsSync(dstNodeModules)) {
		try {
			symlinkSync(srcNodeModules, dstNodeModules, process.platform === "win32" ? "junction" : "dir");
			return dstNodeModules;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function resolveOwningSector(relPath: string, sectors: readonly SectorBlueprint[]): string {
	let bestSectorId: string | undefined;
	let bestSpecificity = -1;
	const normalizedTarget = normalizeRelativeScope(relPath);

	for (const sector of sectors) {
		if (!isPathWithinRoots(normalizedTarget, sector.writeRoots)) continue;
		for (const root of sector.writeRoots) {
			const cleanRoot = normalizeRelativeScope(root);
			if (!isPathWithinRoots(normalizedTarget, [cleanRoot])) continue;
			const specificity = cleanRoot === "." ? 0 : cleanRoot.length;
			if (specificity > bestSpecificity) {
				bestSpecificity = specificity;
				bestSectorId = sector.sectorId;
			}
		}
	}

	return bestSectorId ?? sectors[0]?.sectorId ?? "campaign";
}

function canonicalLookupFilePath(
	verifyDir: string,
	rawPath: string,
	existingFilesByLower: Map<string, string>,
	deletedFilesByLower?: Map<string, string>,
): string | undefined {
	try {
		const normalized = resolveCandidateToRelativeScope(verifyDir, rawPath).toLowerCase();
		return existingFilesByLower.get(normalized) ?? deletedFilesByLower?.get(normalized);
	} catch {
		return undefined;
	}
}

export interface RedBlueArenaDependencies {
	runtimeBrowserProbe?: RuntimeBrowserProbe;
	store: SqliteStore;
	publisher?: WorkspacePublisher;
	barracks: BarracksRegistry;
	governor: EconomyPowerGovernor;
	keyStore?: RuntimeKeyStore;
	createWorker: (member: SquadMemberProfile) => WorkerRunner;
	onEvent?: EventEmitterFn;
}

export class RedBlueArena {
	private readonly deps: RedBlueArenaDependencies;
	private readonly probe?: RuntimeBrowserProbe;
	// An explicit module extension fixes the Node parser mode independently of the project. Store no file contents.
	private readonly parsedModules = new Set<string>();

	constructor(deps: RedBlueArenaDependencies) {
		this.deps = deps;
		this.probe = deps.runtimeBrowserProbe ?? createHttpRuntimeBrowserProbe();
	}

	async verifyRevision(params: {
		enableForbiddenIp?: boolean;
		includeOptimizations?: boolean;
		campaign: CampaignRecord;
		sectors: readonly SectorBlueprint[];
		verifyRoot: string;
		sessionsRoot: string;
		agentDir: string;
		round: number;
		turnId?: string;
		enableLlmRedCritic?: boolean;
		existingOpenFindings?: readonly VerificationFinding[];
		callbacks?: RedBlueVerifyCallbacks;
		signal: AbortSignal;
	}): Promise<RedBlueVerificationResult> {
		if (!this.deps.publisher) {
			throw new Error("WorkspacePublisher is required for campaign verifyRevision");
		}
		const { campaign, sectors } = params;
		const verifyDir = join(params.verifyRoot, `rev-${campaign.revision}-r${params.round}-${randomUUID()}`);
		const m2Meta = this.deps.store.getCampaignM2Meta(campaign.id);
		const mountRootPath = m2Meta?.source?.kind === "mount" ? m2Meta.source.rootPath : undefined;
		let junctionPath: string | undefined;
		try {
			const { changedPaths, staging } = await this.deps.publisher.withCampaignLock(campaign.id, () => {
				const all = listFilesForVerify(campaign.workspaceDir);
				const baseline = m2Meta?.baselineManifest;
				let changedPaths: string[] | undefined;
				if (mountRootPath && baseline) {
					const present = new Set(all);
					changedPaths = all.filter(
						(path) =>
							path !== ".rts-campaign.json" &&
							(!baseline[path] ||
								fileDiffersFromBaseline(join(campaign.workspaceDir, path), baseline[path], params.signal)),
					);
					changedPaths.push(...Object.keys(baseline).filter((path) => !present.has(path)));
				}
				const plan = verificationFiles(campaign.workspaceDir, all, changedPaths);
				const staging = { mode: plan.mode, copiedFiles: 0, copiedBytes: 0, inventoryFiles: all.length };
				stageVerificationFiles(campaign.workspaceDir, verifyDir, plan.files, staging, params.signal);
				return { changedPaths, staging };
			});
			prepareExclusiveLowIntegrityDir(verifyDir);
			junctionPath = attachNodeModulesJunction(campaign.workspaceDir, verifyDir);
			return await this.verifyTargetDir({
				mode: "campaign",
				staging,
				changedPaths,
				enableForbiddenIp: params.enableForbiddenIp ?? campaign.enableForbiddenIp,
				includeOptimizations: params.includeOptimizations ?? campaign.includeOptimizations,
				conversationId: campaign.id,
				revision: campaign.revision,
				round: params.round,
				goal: campaign.goal,
				workspaceDir: campaign.workspaceDir,
				verifyDir,
				sessionsRoot: params.sessionsRoot,
				agentDir: params.agentDir,
				defaultProviderId: campaign.defaultProviderId,
				defaultModelId: campaign.defaultModelId,
				sectors,
				isMounted: Boolean(mountRootPath),
				...(mountRootPath ? { mountRootPath } : {}),
				...(m2Meta?.baselineManifest ? { baselineManifest: m2Meta.baselineManifest } : {}),
				...(params.turnId ? { turnId: params.turnId } : {}),
				...(params.enableLlmRedCritic !== undefined ? { enableLlmRedCritic: params.enableLlmRedCritic } : {}),
				...(params.existingOpenFindings ? { existingOpenFindings: params.existingOpenFindings } : {}),
				...(params.callbacks ? { callbacks: params.callbacks } : {}),
				signal: params.signal,
			});
		} finally {
			if (junctionPath) {
				try {
					unlinkSync(junctionPath);
				} catch {
					// Best-effort cleanup of junction before removing verifyDir.
				}
			}
			rmSync(verifyDir, { recursive: true, force: true });
		}
	}

	async verifyDirectory(params: {
		enableForbiddenIp?: boolean;
		reviewRunId?: string;
		customAuditPrompt?: string;
		conversationId: string;
		workspaceDir: string;
		verifyRoot: string;
		sessionsRoot: string;
		agentDir: string;
		revision: number;
		round: number;
		goal: string;
		defaultProviderId: string;
		defaultModelId: string;
		criticThinkingLevel?: WorkerAssignment["thinkingLevel"];
		auditFocusAreas?: RedAuditCategory[];
		includeOptimizations?: boolean;
		changedPaths?: readonly string[];
		turnId?: string;
		enableLlmRedCritic?: boolean;
		existingOpenFindings?: readonly VerificationFinding[];
		callbacks?: RedBlueVerifyCallbacks;
		signal: AbortSignal;
	}): Promise<RedBlueVerificationResult> {
		const verifyDir = join(
			params.verifyRoot,
			`thread-${params.conversationId.slice(-8)}-rev-${params.revision}-r${params.round}-${randomUUID().slice(0, 6)}`,
		);
		const inventory = listFilesForVerify(params.workspaceDir, params.changedPaths !== undefined);
		const plan = verificationFiles(params.workspaceDir, inventory, params.changedPaths);
		const files = plan.files;
		const staging: VerificationStaging = {
			mode: plan.mode,
			copiedFiles: 0,
			copiedBytes: 0,
			inventoryFiles: inventory.length,
		};
		const artifactHash = verificationDigest(params.workspaceDir, files, params.signal);
		const cacheKey = JSON.stringify([
			2,
			process.version,
			params.revision,
			params.goal,
			params.changedPaths && [...params.changedPaths].sort(),
			params.includeOptimizations === true,
			params.enableForbiddenIp === true,
			artifactHash,
		]);
		const behavioralRecheck = params.existingOpenFindings?.some(
			(f) =>
				f.severity !== "P2" &&
				(f.category === "interaction_ux" || f.category === "visual_craft" || f.category === "motion_physics"),
		);
		const cached = behavioralRecheck
			? undefined
			: this.deps.store.getVerificationReceipt(params.conversationId, cacheKey);
		const receipt: DeterministicReceipt | undefined = cached ? JSON.parse(cached) : undefined;
		const needsBrowser = Boolean(
			this.probe && (params.changedPaths ?? files).some((f) => /\.(?:html?|svg)$/i.test(f)),
		);
		const reviewPlan = receipt
			? verificationFiles(params.workspaceDir, inventory, params.changedPaths, "preview")
			: plan;
		const needed = !receipt || needsBrowser || params.enableLlmRedCritic !== false ? reviewPlan.files : [];
		staging.mode = reviewPlan.mode;
		let junctionPath: string | undefined;
		try {
			stageVerificationFiles(params.workspaceDir, verifyDir, needed, staging, params.signal);
			prepareExclusiveLowIntegrityDir(verifyDir);
			if (!receipt) junctionPath = attachNodeModulesJunction(params.workspaceDir, verifyDir);

			const syntheticSector: SectorBlueprint = {
				sectorId: "main",
				name: "Primary Thread",
				role: "builder",
				objective: params.goal,
				dependsOn: [],
				readRoots: ["."],
				writeRoots: ["."],
				contracts: [],
				acceptanceChecks: [],
				status: "active",
				hp: 100,
				maxHp: 100,
				updatedAt: new Date().toISOString(),
			};

			return await this.verifyTargetDir({
				mode: "thread",
				staging,
				receipt,
				inventory: files,
				cacheKey:
					!receipt &&
					verificationDigest(verifyDir, listFilesForVerify(verifyDir, true), params.signal) === artifactHash
						? cacheKey
						: undefined,
				artifactHash,
				enableForbiddenIp: params.enableForbiddenIp,
				reviewRunId: params.reviewRunId,
				customAuditPrompt: params.customAuditPrompt,
				conversationId: params.conversationId,
				revision: params.revision,
				round: params.round,
				goal: params.goal,
				workspaceDir: params.workspaceDir,
				verifyDir,
				sessionsRoot: params.sessionsRoot,
				agentDir: params.agentDir,
				defaultProviderId: params.defaultProviderId,
				defaultModelId: params.defaultModelId,
				criticThinkingLevel: params.criticThinkingLevel,
				auditFocusAreas: params.auditFocusAreas,
				includeOptimizations: params.includeOptimizations === true,
				sectors: [syntheticSector],
				...(params.changedPaths ? { changedPaths: params.changedPaths } : {}),
				...(params.turnId ? { turnId: params.turnId } : {}),
				...(params.enableLlmRedCritic !== undefined ? { enableLlmRedCritic: params.enableLlmRedCritic } : {}),
				...(params.existingOpenFindings ? { existingOpenFindings: params.existingOpenFindings } : {}),
				...(params.callbacks ? { callbacks: params.callbacks } : {}),
				signal: params.signal,
			});
		} finally {
			if (junctionPath) {
				try {
					unlinkSync(junctionPath);
				} catch {
					// Best-effort cleanup of junction before removing verifyDir.
				}
			}
			rmSync(verifyDir, { recursive: true, force: true });
		}
	}

	private async verifyTargetDir(params: {
		staging?: VerificationStaging;
		cacheKey?: string;
		artifactHash?: string;
		receipt?: DeterministicReceipt;
		inventory?: string[];
		enableForbiddenIp?: boolean;
		reviewRunId?: string;
		customAuditPrompt?: string;
		mode: "campaign" | "thread";
		conversationId: string;
		revision: number;
		round: number;
		goal: string;
		workspaceDir: string;
		verifyDir: string;
		sessionsRoot: string;
		agentDir: string;
		defaultProviderId: string;
		defaultModelId: string;
		criticThinkingLevel?: WorkerAssignment["thinkingLevel"];
		auditFocusAreas?: RedAuditCategory[];
		includeOptimizations?: boolean;
		sectors: readonly SectorBlueprint[];
		isMounted?: boolean;
		mountRootPath?: string;
		baselineManifest?: Record<string, { hash: string; size: number }>;
		changedPaths?: readonly string[];
		turnId?: string;
		enableLlmRedCritic?: boolean;
		existingOpenFindings?: readonly VerificationFinding[];
		callbacks?: RedBlueVerifyCallbacks;
		signal: AbortSignal;
	}): Promise<RedBlueVerificationResult> {
		const { conversationId, revision, round, goal, verifyDir, sectors } = params;
		const reviewRunId = params.reviewRunId ?? `rb_${revision}_${round}_${randomUUID().slice(0, 8)}`;
		const isMounted = Boolean(params.isMounted);
		const baselineManifest = params.baselineManifest ?? {};
		const allFiles = params.inventory ?? listFilesForVerify(verifyDir);
		const existingFilesByLower = new Map(allFiles.map((f) => [f.toLowerCase(), f]));

		let auditFiles: string[];
		let deletedFiles: string[] = [];

		if (params.mode === "campaign" && isMounted && params.changedPaths === undefined) {
			auditFiles = allFiles.filter((relPath) => {
				if (relPath === ".rts-campaign.json") return false;
				const baselineEntry = baselineManifest[relPath];
				if (!baselineEntry) return true;
				return fileDiffersFromBaseline(join(verifyDir, relPath), baselineEntry, params.signal);
			});
			deletedFiles = Object.keys(baselineManifest).filter((p) => !existingFilesByLower.has(p.toLowerCase()));
		} else if (params.changedPaths !== undefined) {
			const seenChanged = new Set<string>();
			auditFiles = [];
			for (const rawChanged of params.changedPaths) {
				const norm = normalizeRelativeScope(rawChanged);
				const lower = norm.toLowerCase();
				const matched = existingFilesByLower.get(lower);
				if (matched && !seenChanged.has(matched)) {
					seenChanged.add(matched);
					auditFiles.push(matched);
				} else if (!matched && norm !== "." && !deletedFiles.includes(norm)) {
					deletedFiles.push(norm);
				}
			}
		} else {
			auditFiles = allFiles.filter((relPath) => relPath !== ".rts-campaign.json");
		}

		const auditFilesByLower = new Map(
			auditFiles.filter((f) => f !== ".rts-campaign.json").map((f) => [f.toLowerCase(), f]),
		);

		const existingByIssueKey = new Map<string, VerificationFinding>();
		for (const f of params.existingOpenFindings ?? []) {
			if (f.status === "open") {
				existingByIssueKey.set(f.issueKey || f.fingerprint, f);
			}
		}

		const checkRuns: RedBlueCheckRun[] = [];
		const messages: RedBlueArenaMessage[] = [];
		const persisted: VerificationFinding[] = [];
		const seenFingerprints = new Set<string>();
		const seenIssueKeys = new Set<string>();
		const sectorDamage: Record<string, number> = {};
		const wavesRun: Array<1 | 2 | 3> = [1, 2, 3];
		const checkRunIdsBySource: Partial<Record<RedBlueWaveSource, string>> = {};

		const emitCheckRun = (run: RedBlueCheckRun): RedBlueCheckRun => {
			if (params.staging) run.staging = params.staging;
			const existingIdx = checkRuns.findIndex((c) => c.checkRunId === run.checkRunId);
			if (existingIdx >= 0) {
				checkRuns[existingIdx] = run;
			} else {
				checkRuns.push(run);
			}
			params.callbacks?.onCheckRun?.(run);
			return run;
		};

		const emitArenaMessage = (
			input: Omit<RedBlueArenaMessage, "messageId" | "conversationId" | "createdAt">,
		): void => {
			const msg: RedBlueArenaMessage = {
				messageId: `rbm_${randomUUID().slice(0, 10)}`,
				conversationId,
				createdAt: new Date().toISOString(),
				...input,
			};
			messages.push(msg);
			params.callbacks?.onArenaMessage?.(msg);
		};

		const deterministicCandidates: CandidateFinding[] = [];
		const materializeCandidate = (c: CandidateFinding): VerificationFinding | undefined => {
			if (params.cacheKey && c.source !== "wave2b") deterministicCandidates.push(c);
			const sectorId = resolveOwningSector(c.filePath, sectors);
			const issueKey = c.ruleId.startsWith("runtime-")
				? c.ruleId + "|" + c.filePath
				: computeStableIssueKey({
						ruleId: c.ruleId,
						filePath: c.filePath,
						evidence: c.evidence,
						summary: c.summary,
					});
			const fpSeed = `${c.wave}|${c.severity}|${c.ruleId}|${sectorId}|${c.filePath}|${c.lineStart ?? 0}`;
			const fingerprint = createHash("sha256").update(fpSeed).digest("hex").slice(0, 16);
			if (seenFingerprints.has(fingerprint) || seenIssueKeys.has(issueKey)) return undefined;
			seenFingerprints.add(fingerprint);
			seenIssueKeys.add(issueKey);

			const prevMatch = existingByIssueKey.get(issueKey);
			const findingId =
				params.mode === "thread" && prevMatch ? prevMatch.findingId : `fnd_${randomUUID().slice(0, 8)}`;

			const finding: VerificationFinding = {
				findingId,
				campaignId: conversationId,
				wave: c.wave,
				severity: c.severity,
				...(c.category ? { category: c.category } : {}),
				fingerprint,
				revision,
				sectorId,
				filePath: c.filePath,
				...(c.lineStart !== undefined ? { lineStart: c.lineStart } : {}),
				...(c.lineEnd !== undefined ? { lineEnd: c.lineEnd } : {}),
				summary: c.summary,
				evidence: c.evidence,
				...(c.verifierCmd ? { verifierCmd: c.verifierCmd } : {}),
				status: "open",
				issueKey,
				ruleId: c.ruleId,
				source: c.source,
				round,
				...(c.checkRunId ? { checkRunId: c.checkRunId } : {}),
				...(c.evidenceRefs && c.evidenceRefs.length > 0 ? { evidenceRefs: c.evidenceRefs } : {}),
				...(c.verdict ? { verdict: c.verdict } : {}),
				...(c.suggestedVerifierCmd ? { suggestedVerifierCmd: c.suggestedVerifierCmd } : {}),
				clearanceStatus: prevMatch ? "rechecked_still_failing" : "open",
			};

			let savedFinding = finding;
			if (params.mode === "campaign") {
				savedFinding = this.deps.store.upsertFinding(finding);
				const env = this.deps.store.appendEvent(conversationId, "finding.changed", { finding: savedFinding });
				this.deps.onEvent?.(env);
			}
			params.callbacks?.onFinding?.(savedFinding);
			persisted.push(savedFinding);
			sectorDamage[sectorId] = (sectorDamage[sectorId] ?? 0) + HP_DAMAGE_BY_SEVERITY[savedFinding.severity];

			emitArenaMessage({
				reviewRunId,
				...(params.turnId ? { turnId: params.turnId } : {}),
				side: "red",
				phase: "response",
				source: c.source,
				...(c.checkRunId ? { checkRunId: c.checkRunId } : {}),
				findingId: savedFinding.findingId,
				issueKey,
				severity: savedFinding.severity,
				round,
				revision,
				verdict: savedFinding.verdict === "advisory" ? "advisory" : "confirmed",
				text: savedFinding.summary,
				...(savedFinding.evidenceRefs ? { evidenceRefs: savedFinding.evidenceRefs } : {}),
			});
			return savedFinding;
		};

		const runDeterministicChecks = async (): Promise<DeterministicReceipt["coverage"]> => {
			if (params.receipt) {
				const ids = new Map(
					params.receipt.checks.map(({ checkId }) => [checkId, "chk_" + randomUUID().slice(0, 10)]),
				);
				const findingsByCheck = new Map<string, string[]>();
				for (const candidate of params.receipt.candidates) {
					const checkRunId = ids.get(candidate.checkRunId ?? "");
					const saved = materializeCandidate({
						...candidate,
						checkRunId,
						evidenceRefs: candidate.evidenceRefs?.map((ref) =>
							ref.kind === "command" && checkRunId ? { ...ref, checkRunId } : ref,
						),
					});
					if (saved && checkRunId)
						findingsByCheck.set(checkRunId, [...(findingsByCheck.get(checkRunId) ?? []), saved.findingId]);
				}
				for (const { run } of params.receipt.checks) {
					const checkRunId = ids.get(run.checkRunId)!;
					if (run.source !== "wave1" || run.status !== "not_applicable")
						checkRunIdsBySource[run.source] = checkRunId;
					emitCheckRun({
						...run,
						checkRunId,
						round,
						reviewRunId,
						findingIds: findingsByCheck.get(checkRunId) ?? [],
						durationMs: 0,
						summary: "复用同内容检查收据：" + run.summary,
					});
				}
				return params.receipt.coverage;
			}
			// =========================================================================
			// Wave 1A: Deterministic Syntax, JSON & HTML/SVG Structure Check (streamed)
			// =========================================================================
			const syntaxCheckRunId = `chk_${randomUUID().slice(0, 10)}`;
			checkRunIdsBySource.wave1 = syntaxCheckRunId;
			const syntaxStartMs = Date.now();
			emitCheckRun({
				checkRunId: syntaxCheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave1",
				checkKey: "wave1:syntax-static-markup",
				title: "Wave 1 · 语法与静态结构检查",
				status: "running",
				cwdLabel: "staging-verify",
				findingIds: [],
				summary: "正在校验修改文件中的 JS/JSON/HTML/SVG 结构...",
				startedAt: new Date(syntaxStartMs).toISOString(),
			});

			const syntaxCandidates: CandidateFinding[] = [];
			const testFiles: string[] = [];
			const jsCheckTargets: Array<{ relPath: string; fullPath: string }> = [];
			let checkedStructuredTargets = 0;
			let syntaxTimedOut = false;

			for (const relPath of auditFiles) {
				if (params.signal.aborted) break;
				if (relPath === ".rts-campaign.json" || BINARY_OR_LOCK_FILES.has(relPath)) continue;
				const ext = extname(relPath).toLowerCase();
				if (BINARY_EXTENSIONS.has(ext)) continue;

				const fullPath = join(verifyDir, relPath);
				const content = readSmallTextFile(fullPath);

				if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
					jsCheckTargets.push({ relPath, fullPath });
					checkedStructuredTargets += 1;
					if (/(?:^|\/)[^/]+\.(?:test|spec)\.(?:m|c)?js$/i.test(relPath)) {
						testFiles.push(relPath);
					}
				} else if (ext === ".json" && content !== undefined) {
					checkedStructuredTargets += 1;
					try {
						JSON.parse(content);
					} catch (err) {
						syntaxCandidates.push({
							wave: 1,
							source: "wave1",
							severity: "P0",
							ruleId: "wave1-json-syntax",
							filePath: relPath,
							lineStart: 1,
							lineEnd: 1,
							summary: `JSON 语法无效: ${relPath}`,
							evidence: err instanceof Error ? err.message : String(err),
							checkRunId: syntaxCheckRunId,
							verdict: "confirmed",
							evidenceRefs: [
								buildCodeQuoteFromContent(content, relPath, revision, 1, 1),
								{ kind: "rule", ruleId: "wave1-json-syntax", confidence: "deterministic" },
							],
						});
					}
				} else if ((ext === ".html" || ext === ".htm" || ext === ".svg") && content !== undefined) {
					checkedStructuredTargets += 1;
					const htmlIssues = verifyHtmlSvgContent(relPath, content, goal);
					for (const issue of htmlIssues) {
						syntaxCandidates.push({
							wave: 1,
							source: "wave1",
							severity: issue.severity,
							ruleId: issue.ruleId,
							filePath: relPath,
							lineStart: issue.lineStart,
							lineEnd: issue.lineStart,
							summary: issue.summary,
							evidence: issue.evidence,
							verifierCmd: issue.verifierCmd,
							checkRunId: syntaxCheckRunId,
							verdict: issue.severity === "P2" ? "advisory" : "confirmed",
							evidenceRefs: [
								buildCodeQuoteFromContent(
									content,
									relPath,
									revision,
									issue.lineStart ?? 1,
									issue.lineStart ?? 1,
								),
								{ kind: "rule", ruleId: issue.ruleId, confidence: "deterministic" },
							],
						});
					}
				}
			}

			if (!params.signal.aborted && jsCheckTargets.length > 0) {
				const extraEnv = nodeExecExtraEnv();
				const jsChecks = await runWithConcurrency(jsCheckTargets, 4, async (target) => {
					const ext = extname(target.relPath);
					const key =
						ext === ".mjs" || ext === ".cjs"
							? ext + verificationDigest(verifyDir, [target.relPath], params.signal)
							: undefined;
					if (key && this.parsedModules.has(key)) return { target, check: undefined };
					const check = await runSandboxedProcess(process.execPath, ["--check", target.fullPath], {
						mode: "low-integrity",
						workingDir: verifyDir,
						networkGuard: "node-and-proxy-deny",
						timeoutMs: 15_000,
						signal: params.signal,
						...(extraEnv ? { extraEnv } : {}),
					});
					if (key && check.exitCode === 0 && !check.aborted && !check.timedOut) {
						if (this.parsedModules.size >= 1024)
							this.parsedModules.delete(this.parsedModules.values().next().value!);
						this.parsedModules.add(key);
					}
					return { target, check };
				});
				for (const { target, check } of jsChecks) {
					if (!check) continue;
					if (check.timedOut) syntaxTimedOut = true;
					if (check.aborted || params.signal.aborted) continue;
					if (check.exitCode !== 0 || check.timedOut) {
						const excerpt = (check.stderr || check.stdout || "node --check failed").trim().slice(0, 600);
						const cmdRef: CommandEvidenceRef = {
							kind: "command",
							checkRunId: syntaxCheckRunId,
							command: "node",
							args: ["--check", target.relPath],
							cwdLabel: "staging-verify",
							exitCode: check.exitCode,
							timedOut: check.timedOut,
							cancelled: check.aborted,
							excerpt,
						};
						const content = readSmallTextFile(target.fullPath) ?? "";
						syntaxCandidates.push({
							wave: 1,
							source: "wave1",
							severity: "P0",
							ruleId: "wave1-js-syntax",
							filePath: target.relPath,
							lineStart: 1,
							lineEnd: 1,
							summary: `JS 模块/语法校验失败 (${target.relPath})`,
							evidence: excerpt,
							verifierCmd: `node --check ${target.relPath}`,
							checkRunId: syntaxCheckRunId,
							verdict: "confirmed",
							evidenceRefs: [
								cmdRef,
								...(content ? [buildCodeQuoteFromContent(content, target.relPath, revision, 1, 1)] : []),
							],
						});
					}
				}
			}

			const syntaxFindingIds: string[] = [];
			for (const c of syntaxCandidates) {
				const saved = materializeCandidate(c);
				if (saved) syntaxFindingIds.push(saved.findingId);
			}
			const syntaxStatus: RedBlueCheckStatus = params.signal.aborted
				? "cancelled"
				: syntaxTimedOut
					? "timed_out"
					: syntaxFindingIds.length > 0
						? "failed"
						: checkedStructuredTargets === 0
							? "not_applicable"
							: "passed";
			const wave1SyntaxComplete =
				syntaxStatus === "passed" || syntaxStatus === "failed" || syntaxStatus === "not_applicable";
			emitCheckRun({
				checkRunId: syntaxCheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave1",
				checkKey: "wave1:syntax-static-markup",
				title: "Wave 1 · 语法与静态结构检查",
				status: syntaxStatus,
				...(jsCheckTargets.length > 0
					? { command: "node", args: ["--check", `<${jsCheckTargets.length} files>`] }
					: {}),
				cwdLabel: "staging-verify",
				exitCode: syntaxStatus === "passed" ? 0 : syntaxFindingIds.length > 0 ? 1 : null,
				durationMs: Date.now() - syntaxStartMs,
				summary:
					syntaxStatus === "cancelled"
						? "语法检查已中止"
						: syntaxStatus === "timed_out"
							? "语法检查超时"
							: syntaxStatus === "not_applicable"
								? "本次变更不含 JS/JSON/HTML/SVG 校验目标"
								: syntaxFindingIds.length > 0
									? `发现 ${syntaxFindingIds.length} 项语法或静态结构错误`
									: `已通过 ${checkedStructuredTargets} 个目标文件的语法与结构校验`,
				findingIds: syntaxFindingIds,
				startedAt: new Date(syntaxStartMs).toISOString(),
				completedAt: new Date().toISOString(),
			});

			// =========================================================================
			// Wave 1B: Deterministic Unit & Integration Tests (streamed immediately)
			// =========================================================================
			const touchedSectorIds = new Set(
				[...auditFiles.filter((f) => f !== ".rts-campaign.json"), ...deletedFiles].map((relPath) =>
					resolveOwningSector(relPath, sectors),
				),
			);
			const touchedWriteRoots = sectors.filter((s) => touchedSectorIds.has(s.sectorId)).map((s) => s.writeRoots);
			const testFileSet = new Set(testFiles);
			for (const relPath of allFiles) {
				if (testFileSet.has(relPath)) continue;
				if (!/(?:^|\/)[^/]+\.(?:test|spec)\.(?:m|c)?js$/i.test(relPath)) continue;
				if (!isMounted || touchedWriteRoots.some((roots) => isPathWithinRoots(relPath, roots))) {
					testFileSet.add(relPath);
				}
			}
			const orderedTestFiles = [...testFileSet].sort((a, b) => a.localeCompare(b));

			const pkgRel = existingFilesByLower.get("package.json");
			const shouldCheckPkgTest = !isMounted || auditFiles.length > 0 || deletedFiles.length > 0;
			let packageHasTestScript = false;
			if (pkgRel && shouldCheckPkgTest) {
				const pkgContent = readSmallTextFile(join(verifyDir, pkgRel));
				if (pkgContent !== undefined) {
					try {
						const parsed = JSON.parse(pkgContent) as Record<string, unknown>;
						if (parsed.scripts && typeof parsed.scripts === "object") {
							const testCmd = (parsed.scripts as Record<string, unknown>).test;
							if (typeof testCmd === "string" && testCmd.trim() && !/no test specified/i.test(testCmd)) {
								packageHasTestScript = true;
							}
						}
					} catch {
						// Invalid package.json syntax already captured in Wave 1A.
					}
				}
			}

			const testsCheckRunId = `chk_${randomUUID().slice(0, 10)}`;
			const testsStartMs = Date.now();
			let wave1TestsExecuted = false;
			let wave1TestsPassed = false;
			const testFindingIds: string[] = [];

			if (params.signal.aborted) {
				emitCheckRun({
					checkRunId: testsCheckRunId,
					conversationId,
					reviewRunId,
					round,
					revision,
					source: "wave1",
					checkKey: "wave1:unit-tests",
					title: "Wave 1 · 项目单测与验收命令",
					status: "cancelled",
					cwdLabel: "staging-verify",
					summary: "任务已取消，跳过单元测试",
					findingIds: [],
					startedAt: new Date(testsStartMs).toISOString(),
					completedAt: new Date().toISOString(),
				});
			} else if (packageHasTestScript) {
				checkRunIdsBySource.wave1 = testsCheckRunId;
				emitCheckRun({
					checkRunId: testsCheckRunId,
					conversationId,
					reviewRunId,
					round,
					revision,
					source: "wave1",
					checkKey: "wave1:unit-tests",
					title: "Wave 1 · 项目单测与验收命令",
					status: "running",
					command: "npm",
					args: ["test"],
					cwdLabel: "staging-verify",
					summary: "正在执行 npm test ...",
					findingIds: [],
					startedAt: new Date(testsStartMs).toISOString(),
				});
				const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
				const testRes = await runSandboxedProcess(npmCmd, ["test"], {
					mode: "low-integrity",
					workingDir: verifyDir,
					networkGuard: "node-and-proxy-deny",
					timeoutMs: 30_000,
					signal: params.signal,
				});
				const excerpt = `${testRes.stdout ?? ""}\n${testRes.stderr ?? ""}`.trim().slice(0, 800);
				let status: RedBlueCheckStatus;
				if (testRes.aborted || params.signal.aborted) {
					status = "cancelled";
				} else if (testRes.timedOut) {
					status = "timed_out";
					const cmdRef: CommandEvidenceRef = {
						kind: "command",
						checkRunId: testsCheckRunId,
						command: "npm",
						args: ["test"],
						cwdLabel: "staging-verify",
						exitCode: testRes.exitCode,
						timedOut: true,
						excerpt: excerpt || "npm test timed out",
					};
					const saved = materializeCandidate({
						wave: 1,
						source: "wave1",
						severity: "P0",
						ruleId: "wave1-test-timeout",
						filePath: existingFilesByLower.get("package.json") ?? orderedTestFiles[0] ?? ".rts-campaign.json",
						lineStart: 1,
						summary: "项目 npm test 执行超时",
						evidence: cmdRef.excerpt,
						verifierCmd: "npm test",
						checkRunId: testsCheckRunId,
						verdict: "confirmed",
						evidenceRefs: [cmdRef],
					});
					if (saved) testFindingIds.push(saved.findingId);
				} else if (testRes.exitCode !== 0) {
					status = "failed";
					wave1TestsExecuted = true;
					const cmdRef: CommandEvidenceRef = {
						kind: "command",
						checkRunId: testsCheckRunId,
						command: "npm",
						args: ["test"],
						cwdLabel: "staging-verify",
						exitCode: testRes.exitCode,
						excerpt: excerpt || "npm test failed",
					};
					const saved = materializeCandidate({
						wave: 1,
						source: "wave1",
						severity: "P0",
						ruleId: "wave1-npm-test-failed",
						filePath: existingFilesByLower.get("package.json") ?? orderedTestFiles[0] ?? ".rts-campaign.json",
						lineStart: 1,
						summary: "项目 npm test 测试未通过",
						evidence: cmdRef.excerpt,
						verifierCmd: "npm test",
						checkRunId: testsCheckRunId,
						verdict: "confirmed",
						evidenceRefs: [cmdRef],
					});
					if (saved) testFindingIds.push(saved.findingId);
				} else {
					wave1TestsExecuted = hasPassingTestCases(testRes.stdout + "\n" + testRes.stderr);
					wave1TestsPassed = wave1TestsExecuted;
					status = wave1TestsExecuted ? "passed" : "not_applicable";
				}
				emitCheckRun({
					checkRunId: testsCheckRunId,
					conversationId,
					reviewRunId,
					round,
					revision,
					source: "wave1",
					checkKey: "wave1:unit-tests",
					title: "Wave 1 · 项目单测与验收命令",
					status,
					command: "npm",
					args: ["test"],
					cwdLabel: "staging-verify",
					exitCode: testRes.exitCode,
					durationMs: testRes.durationMs,
					summary:
						status === "passed"
							? "npm test 执行通过"
							: status === "not_applicable"
								? "命令已结束，未发现实际通过的测试用例"
								: status === "cancelled"
									? "npm test 已中止"
									: status === "timed_out"
										? "npm test 执行超时"
										: `npm test 执行失败 (exit=${testRes.exitCode ?? "null"})`,
					outputExcerpt: excerpt,
					findingIds: testFindingIds,
					startedAt: new Date(testsStartMs).toISOString(),
					completedAt: new Date().toISOString(),
				});
				if (status === "passed") {
					emitArenaMessage({
						reviewRunId,
						...(params.turnId ? { turnId: params.turnId } : {}),
						side: "red",
						phase: "progress",
						source: "wave1",
						checkRunId: testsCheckRunId,
						round,
						revision,
						verdict: "passed",
						text: "Wave 1 单元测试 (npm test) 已实测通过。",
						evidenceRefs: [
							{
								kind: "command",
								checkRunId: testsCheckRunId,
								command: "npm",
								args: ["test"],
								cwdLabel: "staging-verify",
								exitCode: 0,
								excerpt: excerpt.slice(0, 260) || "exitCode=0",
							},
						],
					});
				}
			} else if (orderedTestFiles.length > 0) {
				checkRunIdsBySource.wave1 = testsCheckRunId;
				emitCheckRun({
					checkRunId: testsCheckRunId,
					conversationId,
					reviewRunId,
					round,
					revision,
					source: "wave1",
					checkKey: "wave1:unit-tests",
					title: "Wave 1 · 项目单测与验收命令",
					status: "running",
					command: "node",
					args: ["--test", ...orderedTestFiles],
					cwdLabel: "staging-verify",
					summary: `正在执行 ${orderedTestFiles.length} 个 Node 测试文件...`,
					findingIds: [],
					startedAt: new Date(testsStartMs).toISOString(),
				});
				const extraEnv = nodeExecExtraEnv();
				const testResults = await runWithConcurrency(orderedTestFiles, 4, async (testFile) => ({
					testFile,
					testRes: await runSandboxedProcess(process.execPath, ["--test", testFile], {
						mode: "low-integrity",
						workingDir: verifyDir,
						networkGuard: "node-and-proxy-deny",
						timeoutMs: 30_000,
						signal: params.signal,
						...(extraEnv ? { extraEnv } : {}),
					}),
				}));

				let anyCancelled: boolean = params.signal.aborted;
				let anyTimedOut = false;
				let anyFailed = false;
				let anyPassed = false;
				const excerptParts: string[] = [];
				for (const { testFile, testRes } of testResults) {
					if (testRes.exitCode === 0 && hasPassingTestCases(testRes.stdout + "\n" + testRes.stderr))
						anyPassed = true;
					const excerpt = `${testRes.stdout ?? ""}\n${testRes.stderr ?? ""}`.trim().slice(0, 400);
					if (excerpt) excerptParts.push(`[${testFile}]\n${excerpt}`);
					if (testRes.aborted) {
						anyCancelled = true;
						continue;
					}
					if (testRes.timedOut) {
						anyTimedOut = true;
						const cmdRef: CommandEvidenceRef = {
							kind: "command",
							checkRunId: testsCheckRunId,
							command: "node",
							args: ["--test", testFile],
							cwdLabel: "staging-verify",
							exitCode: testRes.exitCode,
							timedOut: true,
							excerpt: excerpt || `node --test ${testFile} timed out`,
						};
						const saved = materializeCandidate({
							wave: 1,
							source: "wave1",
							severity: "P0",
							ruleId: "wave1-test-timeout",
							filePath: testFile,
							lineStart: 1,
							summary: `测试执行超时 (${testFile})`,
							evidence: cmdRef.excerpt,
							verifierCmd: `node --test ${testFile}`,
							checkRunId: testsCheckRunId,
							verdict: "confirmed",
							evidenceRefs: [cmdRef],
						});
						if (saved) testFindingIds.push(saved.findingId);
					} else if (testRes.exitCode !== 0) {
						anyFailed = true;
						const cmdRef: CommandEvidenceRef = {
							kind: "command",
							checkRunId: testsCheckRunId,
							command: "node",
							args: ["--test", testFile],
							cwdLabel: "staging-verify",
							exitCode: testRes.exitCode,
							excerpt: excerpt || `node --test ${testFile} failed`,
						};
						const saved = materializeCandidate({
							wave: 1,
							source: "wave1",
							severity: "P0",
							ruleId: "wave1-node-test-failed",
							filePath: testFile,
							lineStart: 1,
							summary: `测试用例失败 (${testFile})`,
							evidence: cmdRef.excerpt,
							verifierCmd: `node --test ${testFile}`,
							checkRunId: testsCheckRunId,
							verdict: "confirmed",
							evidenceRefs: [cmdRef],
						});
						if (saved) testFindingIds.push(saved.findingId);
					}
				}

				const status: RedBlueCheckStatus = anyCancelled
					? "cancelled"
					: anyTimedOut
						? "timed_out"
						: anyFailed
							? "failed"
							: anyPassed
								? "passed"
								: "not_applicable";
				if (status === "passed" || status === "failed") {
					wave1TestsExecuted = true;
					wave1TestsPassed = status === "passed";
				}
				const combinedExcerpt = excerptParts.join("\n\n").slice(0, 800);
				emitCheckRun({
					checkRunId: testsCheckRunId,
					conversationId,
					reviewRunId,
					round,
					revision,
					source: "wave1",
					checkKey: "wave1:unit-tests",
					title: "Wave 1 · 项目单测与验收命令",
					status,
					command: "node",
					args: ["--test", ...orderedTestFiles],
					cwdLabel: "staging-verify",
					exitCode: status === "passed" ? 0 : status === "failed" ? 1 : null,
					durationMs: Date.now() - testsStartMs,
					summary:
						status === "passed"
							? `已执行 ${orderedTestFiles.length} 个测试文件并全部通过`
							: status === "cancelled"
								? "单元测试已中止"
								: status === "timed_out"
									? "部分单元测试执行超时"
									: `有 ${testFindingIds.length} 个测试文件未通过`,
					outputExcerpt: combinedExcerpt,
					findingIds: testFindingIds,
					startedAt: new Date(testsStartMs).toISOString(),
					completedAt: new Date().toISOString(),
				});
				if (status === "passed") {
					emitArenaMessage({
						reviewRunId,
						...(params.turnId ? { turnId: params.turnId } : {}),
						side: "red",
						phase: "progress",
						source: "wave1",
						checkRunId: testsCheckRunId,
						round,
						revision,
						verdict: "passed",
						text: `Wave 1 已运行 ${orderedTestFiles.length} 个测试文件并全部通过。`,
						evidenceRefs: [
							{
								kind: "command",
								checkRunId: testsCheckRunId,
								command: "node",
								args: ["--test", ...orderedTestFiles],
								cwdLabel: "staging-verify",
								exitCode: 0,
								excerpt: combinedExcerpt.slice(0, 260) || "All tests passed",
							},
						],
					});
				}
			} else {
				emitCheckRun({
					checkRunId: testsCheckRunId,
					conversationId,
					reviewRunId,
					round,
					revision,
					source: "wave1",
					checkKey: "wave1:unit-tests",
					title: "Wave 1 · 项目单测与验收命令",
					status: "not_applicable",
					cwdLabel: "staging-verify",
					summary: "未发现可执行的 npm test 或 *.test.* 文件（已标为不适用）",
					findingIds: [],
					startedAt: new Date(testsStartMs).toISOString(),
					completedAt: new Date().toISOString(),
				});
			}

			// =========================================================================
			// Wave 2A & Wave 3 Static Scans (streamed before Wave 2B LLM)
			// =========================================================================
			const wave2aCheckRunId = `chk_${randomUUID().slice(0, 10)}`;
			checkRunIdsBySource.wave2a = wave2aCheckRunId;
			const wave2aStartMs = Date.now();
			emitCheckRun({
				checkRunId: wave2aCheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave2a",
				checkKey: "wave2a:security-rules",
				title: "Wave 2A · 安全与注入静态规则",
				status: "running",
				cwdLabel: "staging-verify",
				summary: "正在扫描密钥泄漏、命令注入、eval 与 XSS 风险...",
				findingIds: [],
				startedAt: new Date(wave2aStartMs).toISOString(),
			});

			const wave3CheckRunId = `chk_${randomUUID().slice(0, 10)}`;
			checkRunIdsBySource.wave3 = wave3CheckRunId;
			const wave3StartMs = Date.now();
			emitCheckRun({
				checkRunId: wave3CheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave3",
				checkKey: "wave3:advisory-compliance",
				title: "Wave 3 · 规范与占位符检查",
				status: "running",
				cwdLabel: "staging-verify",
				summary: "正在检查规范与占位符…",
				findingIds: [],
				startedAt: new Date(wave3StartMs).toISOString(),
			});

			const wave2aFindingIds: string[] = [];
			const wave3FindingIds: string[] = [];
			let scannedTextFiles = 0;
			let hasDisclosureDoc = false;
			let hasAiDisclosureText = false;
			let firstDisclosureDocPath = "";
			let firstDisclosureDocContent = "";

			for (const relPath of auditFiles) {
				if (params.signal.aborted) break;
				if (relPath === ".rts-campaign.json" || BINARY_OR_LOCK_FILES.has(relPath)) continue;
				const ext = extname(relPath).toLowerCase();
				if (BINARY_EXTENSIONS.has(ext)) continue;
				const content = readSmallTextFile(join(verifyDir, relPath));
				if (content === undefined) continue;
				scannedTextFiles += 1;

				for (const f of scanStaticRules(relPath, content, 2, revision)) {
					const saved = materializeCandidate({ wave: 2, source: "wave2a", checkRunId: wave2aCheckRunId, ...f });
					if (saved) wave2aFindingIds.push(saved.findingId);
				}
				for (const f of scanStaticRules(relPath, content, 3, revision, params.enableForbiddenIp)) {
					const saved = materializeCandidate({ wave: 3, source: "wave3", checkRunId: wave3CheckRunId, ...f });
					if (saved) wave3FindingIds.push(saved.findingId);
				}

				if (ext === ".html" || ext === ".htm" || relPath.toLowerCase() === "readme.md") {
					hasDisclosureDoc = true;
					if (!firstDisclosureDocPath) {
						firstDisclosureDocPath = relPath;
						firstDisclosureDocContent = content;
					}
					if (
						/\bAI\b|AI[\s-]*(?:generated|assisted|创作|生成)|人工智能|智能生成|Generated by|RTS-Agent/i.test(
							content,
						)
					) {
						hasAiDisclosureText = true;
					}
				}
			}

			const wave2aStatus: RedBlueCheckStatus = params.signal.aborted
				? "cancelled"
				: wave2aFindingIds.length > 0
					? "failed"
					: scannedTextFiles === 0
						? "not_applicable"
						: "passed";
			const wave2aComplete =
				wave2aStatus === "passed" || wave2aStatus === "failed" || wave2aStatus === "not_applicable";
			emitCheckRun({
				checkRunId: wave2aCheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave2a",
				checkKey: "wave2a:security-rules",
				title: "Wave 2A · 安全与注入静态规则",
				status: wave2aStatus,
				cwdLabel: "staging-verify",
				durationMs: Date.now() - wave2aStartMs,
				summary:
					wave2aStatus === "cancelled"
						? "静态安全扫描已中止"
						: wave2aStatus === "not_applicable"
							? "本次无文本代码文件可扫描"
							: wave2aFindingIds.length > 0
								? `发现 ${wave2aFindingIds.length} 项安全静态规则命中`
								: `已扫描 ${scannedTextFiles} 个文件，未发现已知安全规则命中`,
				findingIds: wave2aFindingIds,
				startedAt: new Date(wave2aStartMs).toISOString(),
				completedAt: new Date().toISOString(),
			});

			if (
				params.includeOptimizations &&
				!params.signal.aborted &&
				hasDisclosureDoc &&
				!hasAiDisclosureText &&
				firstDisclosureDocPath
			) {
				const saved = materializeCandidate({
					wave: 3,
					source: "wave3",
					severity: "P2",
					ruleId: "wave3-ai-disclosure",
					filePath: firstDisclosureDocPath,
					lineStart: 1,
					lineEnd: 1,
					summary: `建议在交付文档补充 AI 生成声明 (${firstDisclosureDocPath})`,
					evidence: "交付建议标注 AI 辅助生成说明。",
					checkRunId: wave3CheckRunId,
					verdict: "advisory",
					evidenceRefs: [
						buildCodeQuoteFromContent(firstDisclosureDocContent, firstDisclosureDocPath, revision, 1, 1),
						{ kind: "rule", ruleId: "wave3-ai-disclosure", confidence: "static_medium" },
					],
				});
				if (saved) wave3FindingIds.push(saved.findingId);
			}

			const wave3Status: RedBlueCheckStatus = params.signal.aborted
				? "cancelled"
				: persisted.some((finding) => finding.source === "wave3" && finding.severity !== "P2")
					? "failed"
					: scannedTextFiles === 0
						? "not_applicable"
						: "passed";
			const wave3Complete = wave3Status === "passed" || wave3Status === "failed" || wave3Status === "not_applicable";
			emitCheckRun({
				checkRunId: wave3CheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave3",
				checkKey: "wave3:advisory-compliance",
				title: "Wave 3 · 规范与占位符检查",
				status: wave3Status,
				cwdLabel: "staging-verify",
				durationMs: Date.now() - wave3StartMs,
				summary:
					wave3Status === "cancelled"
						? "规范检查已中止"
						: wave3Status === "not_applicable"
							? "本次无文档或代码文件需要规范检查"
							: wave3FindingIds.length > 0
								? `发现 ${wave3FindingIds.length} 项占位符或规范建议`
								: `已检查 ${scannedTextFiles} 个文件，未发现占位符或合规问题`,
				findingIds: wave3FindingIds,
				startedAt: new Date(wave3StartMs).toISOString(),
				completedAt: new Date().toISOString(),
			});

			const coverage = { wave1SyntaxComplete, wave1TestsExecuted, wave1TestsPassed, wave2aComplete, wave3Complete };
			if (
				params.cacheKey &&
				params.artifactHash &&
				!params.signal.aborted &&
				checkRuns.every((run) => ["passed", "failed", "skipped", "not_applicable"].includes(run.status))
			) {
				const checks: DeterministicReceipt["checks"] = checkRuns.map((run) => ({
					run,
					checkId: run.checkRunId,
					artifactHash: params.artifactHash!,
					coveredFindingIds: run.findingIds,
					outcome:
						run.status === "passed" || run.status === "failed"
							? run.status
							: run.status === "not_applicable" || run.status === "skipped"
								? "not-run"
								: "unknown",
				}));
				this.deps.store.saveVerificationReceipt(
					conversationId,
					params.cacheKey,
					JSON.stringify({ coverage, candidates: deterministicCandidates, checks }),
				);
			}
			return coverage;
		};
		const deterministicCoverage = await runDeterministicChecks();
		const runtimeRechecks = new Map<string, string>();
		const runtimeSummaries: string[] = [];
		const runtimeScreenshots: RuntimeScreenshot[] = [];
		const webEntries = auditFiles.filter((f) => /\.(?:html?|svg)$/i.test(f));
		let webPassed = true;
		const stagedFiles =
			webEntries.length && this.probe && !params.signal.aborted ? listFilesForVerify(verifyDir, true) : [];
		for (const entryPath of webEntries) {
			if (params.signal.aborted) break;
			const runtimeHash = this.probe
				? verificationDigest(
						verifyDir,
						verificationFiles(verifyDir, stagedFiles, [entryPath], "preview").files,
						params.signal,
					)
				: "";
			const openRuleIds = (params.existingOpenFindings ?? []).flatMap((f) =>
				f.filePath === entryPath && f.ruleId?.startsWith("runtime-") ? [f.ruleId] : [],
			);
			const obs = await inspectBrowserEntry({
				probe: this.probe,
				store: this.deps.store,
				directory: verifyDir,
				entryPath,
				artifactHash: runtimeHash || params.artifactHash || "",
				conversationId,
				revision,
				round,
				reviewRunId,
				goal,
				openRuleIds,
				onStart: emitCheckRun,
				signal: params.signal,
			});
			if (obs.loaded && !obs.reused) runtimeRechecks.set(entryPath.toLowerCase(), obs.run.checkRunId);
			if (obs.run.status !== "passed") webPassed = false;
			for (const issue of obs.issues) {
				const finding = materializeCandidate({
					...issue,
					wave: 1,
					source: "wave1",
					filePath: entryPath,
					checkRunId: obs.run.checkRunId,
					evidenceRefs: obs.run.runtimeEvidence?.evidenceRefs,
					verdict: "confirmed",
				});
				if (finding) obs.run.findingIds.push(finding.findingId);
			}
			emitCheckRun(obs.run);
			if (obs.criticSummary) {
				runtimeSummaries.push(obs.criticSummary);
				runtimeScreenshots.push(...obs.screenshots);
			}
		}
		const deterministicBlocker = persisted.some((f) => f.severity !== "P2");
		const wave1Incomplete = checkRuns.some(
			(r) => r.source === "wave1" && ["error", "timed_out", "cancelled"].includes(r.status),
		);

		// =========================================================================
		// Wave 2B: Real LLM Red-Team Adversarial Critic (with strict evidence gate)
		// =========================================================================
		let llmCriticUsed = false;
		let wave2bComplete = false;
		const wave2bCheckRunId = `chk_${randomUUID().slice(0, 10)}`;
		checkRunIdsBySource.wave2b = wave2bCheckRunId;
		const wave2bStartMs = Date.now();
		const wave2bFindingIds: string[] = [];

		const rawRedMember =
			this.deps.barracks.findMemberForRole("red", "security") ??
			this.deps.barracks.findMemberForRole("red", "tester");
		const redMember = rawRedMember
			? params.mode === "thread" || rawRedMember.inheritDefaultModel
				? { ...rawRedMember, providerId: params.defaultProviderId, modelId: params.defaultModelId }
				: rawRedMember
			: undefined;
		const deliverableList = auditFiles.filter((f) => f !== ".rts-campaign.json");
		const hasRedKey =
			redMember?.adapterType === "external-cli" ||
			Boolean(redMember && this.deps.keyStore?.resolveApiKey(redMember.providerId));
		const shouldRunCritic =
			!deterministicBlocker &&
			!wave1Incomplete &&
			webPassed &&
			!params.signal.aborted &&
			params.enableLlmRedCritic !== false &&
			deliverableList.length > 0 &&
			Boolean(redMember) &&
			(params.enableLlmRedCritic === true || hasRedKey);

		if (!shouldRunCritic || !redMember) {
			const skipStatus: RedBlueCheckStatus = params.signal.aborted ? "cancelled" : "skipped";
			const skipReason = params.signal.aborted
				? "任务已中止，未执行红方 LLM 审查"
				: deterministicBlocker
					? "确定性检查已确认阻塞缺陷，请先修复再审查"
					: !webPassed || wave1Incomplete
						? "尚无通过的运行时或确定性验收证据，跳过模型审查"
						: params.enableLlmRedCritic === false
							? "红方 LLM 审查已关闭"
							: deliverableList.length === 0
								? "本次无文件修改内容，跳过红方 LLM 审查"
								: !redMember
									? "未配置红方 Critic 成员"
									: "未检测到可用的红方模型 API 凭据，已跳过 LLM 审查（既有阻塞项不会自动清除）";
			emitCheckRun({
				checkRunId: wave2bCheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave2b",
				checkKey: "wave2b:llm-critic",
				title: "Wave 2B · 红方 LLM 对抗审查",
				status: skipStatus,
				cwdLabel: "staging-verify",
				durationMs: Date.now() - wave2bStartMs,
				summary: skipReason,
				findingIds: [],
				startedAt: new Date(wave2bStartMs).toISOString(),
				completedAt: new Date().toISOString(),
			});
			if (!params.signal.aborted && params.enableLlmRedCritic !== false && deliverableList.length > 0) {
				emitArenaMessage({
					reviewRunId,
					...(params.turnId ? { turnId: params.turnId } : {}),
					side: "red",
					phase: "response",
					source: "wave2b",
					checkRunId: wave2bCheckRunId,
					round,
					revision,
					verdict: "skipped",
					text: skipReason,
				});
			}
		} else {
			emitCheckRun({
				checkRunId: wave2bCheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave2b",
				checkKey: "wave2b:llm-critic",
				title: "Wave 2B · 红方 LLM 对抗审查",
				status: "running",
				cwdLabel: "staging-verify",
				summary: `红方 (${redMember.name}) 正在独立审阅 ${deliverableList.length} 个变更文件...`,
				findingIds: [],
				startedAt: new Date(wave2bStartMs).toISOString(),
			});
			emitArenaMessage({
				reviewRunId,
				...(params.turnId ? { turnId: params.turnId } : {}),
				side: "red",
				phase: "progress",
				source: "wave2b",
				checkRunId: wave2bCheckRunId,
				round,
				revision,
				text: `Wave 1/2A/3 已同步提交，红方正在对第 ${revision} 版改动进行代码对抗审查...`,
			});

			const releaseSlot =
				params.mode === "campaign"
					? await this.deps.governor.acquirePowerSlot(conversationId, params.signal)
					: () => {};
			let wave2bStatus: RedBlueCheckStatus = "error";
			let wave2bSummary = "红方 LLM 审查未完成";
			let wave2bExcerpt: string | undefined;
			let unverifiedDropped = 0;

			try {
				const attemptId = params.turnId
					? `red-critic-${params.turnId.slice(-6)}-r${revision}-rnd${round}`
					: `red-critic-r${revision}-rnd${round}`;
				const criticSector: SectorBlueprintInput = {
					sectorId: "red-arena",
					name: "Red-Team Adversarial Critic",
					role: redMember.role,
					objective: `Critically audit delivered workspace for goal: ${goal}`,
					dependsOn: [],
					readRoots: isMounted ? deliverableList : ["."],
					writeRoots: [],
					contracts: [],
					acceptanceChecks: [],
				};
				const existingSummary =
					persisted.length > 0
						? persisted.map((c) => `- [${c.severity}] ${c.filePath}: ${c.summary}`).join("\n")
						: "- None so far from automated Wave 1/2A checks.";
				const isVisualAudit =
					/(?:svg|html|ui|canvas|css|bicycle|pony|pelican|动画|页面|界面|网页|骑车|自行车|画|绘制|矢量|图标|卡片|动效|配色|交互|场景)/i.test(
						goal,
					) || deliverableList.some((file) => /\.(?:html?|svg|css|jsx|tsx)$/i.test(file));
				const visualAuditExtra = isVisualAudit
					? "\nFor visual deliverables: read the actual markup, styles and scripts carefully and check: (1) viewBox & boundary framing (no clipped/cropped limbs, wheels, or elements), (2) connected geometry (no floating handlebars, detached feet/pedals, disconnected frame triangles), (3) complete anatomical/subject details matching the exact subject requested in the goal (never demand unrelated subjects), (4) responsive layout, smooth non-broken animations, and high visual contrast, (5) physical commonsense & motion realism: when travel is intended, check for spinning wheels, stepping legs or flapping wings while both the subject and road, clouds or background stay fixed (原地骑车 / 原地踏步). Check limb linkage to pedals, handlebars and joints, gravity, layering and occlusion, and whether click or hover controls actually respond. Report confirmed stationary-motion or physical-disconnect defects as P1, citing exact SVG/CSS/JS lines in evidence. NEVER emit P0 or P1 for missing AI-generation/attribution footers unless the goal explicitly asks for an attribution notice. Never invent issues without citing exact markup lines."
					: "\nNEVER emit P0 or P1 for missing AI-generation/attribution footers unless the goal explicitly asks for an attribution notice.";
				const roundGuidance =
					round <= 1
						? "Verification Round 1 (Thorough Upgrade Audit): report concrete functional bugs, security risks, or significant visual/structural craft flaws as P0/P1 so Blue fixes them."
						: `Verification Round ${round} (Post-Repair Convergence Check): verify previous fixes cleanly. Emit P0 or P1 ONLY for genuinely broken runtime behavior, security holes, syntax/broken scripts, or visibly disconnected/clipped/overlapping geometry. Report minor subjective polish preferences strictly as P2 so verified repairs converge.`;
				const optimize = params.includeOptimizations === true;
				const focus = params.auditFocusAreas ?? (optimize ? DEFAULT_RED_FOCUS_AREAS : (["bug"] as const));
				const detectiveFocusBlock = [
					"Act as a forensic detective. Trace previous repairs end-to-end: check for superficial stubs, half-fixed state or CSS, and regressions.",
					...(round > 1 && params.existingOpenFindings?.length
						? [
								"Prior findings to recheck against current code:",
								...params.existingOpenFindings.map((finding) =>
									JSON.stringify({
										severity: finding.severity,
										filePath: finding.filePath,
										lineStart: finding.lineStart,
										summary: finding.summary,
									}),
								),
							]
						: []),
					...focus.map((area) => `${area}: ${AUDIT_LENSES[area]}`),
					...(round > 1 && optimize
						? [
								"Once blocking P0/P1 defects are fixed, the review passes. Still report up to 3 high-value, actionable P2 optimization suggestions in the selected lenses. Cite the actual file, line, and verbatim evidence and specify a category for each. Never invent a suggestion to fill a quota.",
							]
						: []),
					...(!optimize ? ["Report defects only; omit optional optimization suggestions."] : []),
				].join("\n");
				const inspectionQuestion = params.customAuditPrompt?.trim();
				const criticPrompt = [
					`Goal: ${goal}`,
					...(runtimeSummaries.length
						? [
								"Only claim visual details visible in attached screenshots or explicitly measured in Chromium telemetry. Screenshot paths alone are not pixel observations.",
							]
						: []),
					...runtimeSummaries.map((summary) => "[Chromium runtime evidence] " + summary),
					roundGuidance,
					detectiveFocusBlock,
					`Audited files (${deliverableList.length}): ${deliverableList.join(", ") || "(none)"}`,
					...(deletedFiles.length > 0
						? [
								`Deleted files (${deletedFiles.length}): ${deletedFiles.join(", ")} (deleted; do not attempt to open these paths).`,
							]
						: []),
					"Focus strictly on the audited files listed above; quote verbatim code/markup from those files in `evidence`.",
					`Automated findings already recorded:\n${existingSummary}`,
					`Inspect the workspace files strictly read-only to find real remaining bugs, broken UX/flows, security vulnerabilities, or contract mismatches.${visualAuditExtra}`,
					...(inspectionQuestion
						? [
								[
									"[User-Specified Inspection Question — Mandatory Focus]",
									`The user specifically asked the Red Team to investigate: ${JSON.stringify(inspectionQuestion)}`,
									"Inspect the actual deliverable markup/code carefully to verify whether this issue exists.",
									"If confirmed, emit a concrete P0/P1 finding with a short plain-Chinese summary answering the question and explaining the user-visible impact, with verbatim evidence.",
									"Even on Round 2+, treat confirmed user-raised physics, animation or visual breaks as at least P1; do not downgrade them to P2.",
								].join("\n"),
							]
						: []),
					`Respond ONLY with valid JSON matching: {"findings":[{"severity":"P0"|"P1"|"P2","category":"bug"|"motion_physics"|"visual_craft"|"interaction_ux"|"architecture_perf","filePath":"exact/relative/path","lineStart":1,"summary":"concise defect or optimization","evidence":"exact verbatim code/markup quote from that line","verifierCmd":"optional suggested command"}]}`,
					"每条 summary 用一句简短通俗的中文大白话（最好不超过 45 个汉字）说明哪里坏了或看起来不对，以及用户会受到什么实际影响。避免编译器或规范术语，不要重复 filePath；evidence 仍须逐字引用对应代码或标记。",
					`If no evidenced defects or requested actionable improvements remain, return {"findings":[]}. Never invent nonexistent file paths or fake quotes.`,
				].join("\n\n");

				const criticWorker = this.deps.createWorker(redMember);
				let reportedUsage = false;
				const res = await runStreamingCritic(
					criticWorker,
					{
						campaignId: conversationId,
						runId: attemptId,
						attemptId,
						phase: "red_review",
						...(params.turnId ? { turnId: params.turnId } : {}),
						sector: criticSector,
						goal,
						member: redMember,
						workspaceDir: params.workspaceDir,
						stagingDir: verifyDir,
						baseRevision: revision,
						neighborContracts: [],
						sessionDir: join(params.sessionsRoot, attemptId),
						agentDir: params.agentDir,
						...(params.mountRootPath ? { mountRootPath: params.mountRootPath } : {}),
						thinkingLevel: params.criticThinkingLevel,
						overridePrompt: criticPrompt,
						runtimeScreenshots,
						onUsage: (usage) => {
							reportedUsage = true;
							params.callbacks?.onCriticUsage?.(usage);
						},
					},
					params.signal,
					{ conversationId, reviewRunId, checkRunId: wave2bCheckRunId, round, revision },
					params.callbacks?.onStreamDelta,
				);

				if (!reportedUsage && (res.totalTokens || res.totalCostUsd)) {
					// Custom workers may provide only aggregate receipts.
					params.callbacks?.onCriticUsage?.({
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalTokens: res.totalTokens,
						costUsd: res.totalCostUsd,
					});
				}
				if (params.signal.aborted || res.status === "cancelled") {
					wave2bStatus = "cancelled";
					wave2bSummary = "红方 LLM 审查已中止";
				} else if (res.status !== "completed") {
					wave2bStatus = /timeout/i.test(res.errorMessage ?? "") ? "timed_out" : "error";
					wave2bSummary = `红方 LLM 执行失败: ${res.errorMessage || res.status}`;
					wave2bExcerpt = (res.errorMessage || res.assistantText || "").slice(0, 400);
				} else {
					wave2bExcerpt = res.assistantText.slice(0, 400);
					const parsed = parseRedCriticResponse(res.assistantText);
					if (!parsed.ok) {
						wave2bStatus = "parse_error";
						wave2bSummary = `红方 LLM 返回结构无法解析 (${parsed.error ?? "parse_error"})，不会清除既有问题`;
					} else {
						llmCriticUsed = true;
						wave2bComplete = true;
						unverifiedDropped = parsed.rejectedCount;
						let blockingAdded = 0;
						let advisories = 0;

						for (const item of parsed.findings) {
							if (item.severity === "P2" && (!optimize || advisories >= 3)) continue;
							const verified = verifyWave2bCandidate(verifyDir, item, auditFilesByLower, revision);
							if (!verified) {
								unverifiedDropped += 1;
								continue;
							}
							const saved = materializeCandidate({
								wave: 2,
								source: "wave2b",
								severity: item.severity,
								category: item.category,
								ruleId: "wave2-llm-critic",
								filePath: verified.canonicalPath,
								lineStart: verified.lineStart,
								lineEnd: verified.lineEnd,
								summary: item.summary,
								evidence: verified.citedText,
								...(item.verifierCmd ? { suggestedVerifierCmd: item.verifierCmd } : {}),
								checkRunId: wave2bCheckRunId,
								verdict: item.severity === "P2" ? "advisory" : "confirmed",
								evidenceRefs: [
									verified.codeRef,
									{ kind: "rule", ruleId: "wave2-llm-critic", confidence: "llm_verified" },
								],
							});
							if (saved) {
								wave2bFindingIds.push(saved.findingId);
								if (saved.severity === "P2") advisories += 1;
								if (saved.severity === "P0" || saved.severity === "P1") {
									blockingAdded += 1;
								}
							}
						}

						wave2bStatus = blockingAdded > 0 ? "failed" : "passed";
						wave2bSummary =
							blockingAdded > 0
								? `红方核实 ${wave2bFindingIds.length} 项问题（${blockingAdded} 项阻塞）`
								: wave2bFindingIds.length > 0
									? `红方未发现 P0/P1 阻塞问题（另有 ${wave2bFindingIds.length} 项 P2 建议）`
									: unverifiedDropped > 0
										? `红方未发现可核实的阻塞缺陷（已丢弃 ${unverifiedDropped} 项无实证条目）`
										: "红方 LLM 复审通过，未发现阻塞问题";

						if (wave2bStatus === "passed" && blockingAdded === 0) {
							emitArenaMessage({
								reviewRunId,
								...(params.turnId ? { turnId: params.turnId } : {}),
								side: "red",
								phase: "response",
								source: "wave2b",
								checkRunId: wave2bCheckRunId,
								round,
								revision,
								verdict: "passed",
								text: wave2bSummary,
							});
						}
					}
				}
			} catch (err) {
				if (params.signal.aborted) {
					wave2bStatus = "cancelled";
					wave2bSummary = "红方 LLM 审查已中止";
				} else {
					wave2bStatus = "error";
					wave2bSummary = `红方 LLM 审查异常: ${err instanceof Error ? err.message : String(err)}`;
				}
			} finally {
				releaseSlot();
			}

			emitCheckRun({
				checkRunId: wave2bCheckRunId,
				conversationId,
				reviewRunId,
				round,
				revision,
				source: "wave2b",
				checkKey: "wave2b:llm-critic",
				title: "Wave 2B · 红方 LLM 对抗审查",
				status: wave2bStatus,
				cwdLabel: "staging-verify",
				durationMs: Date.now() - wave2bStartMs,
				summary: wave2bSummary,
				...(wave2bExcerpt ? { outputExcerpt: wave2bExcerpt } : {}),
				findingIds: wave2bFindingIds,
				startedAt: new Date(wave2bStartMs).toISOString(),
				completedAt: new Date().toISOString(),
			});
			if (wave2bStatus === "parse_error" || wave2bStatus === "error" || wave2bStatus === "timed_out") {
				emitArenaMessage({
					reviewRunId,
					...(params.turnId ? { turnId: params.turnId } : {}),
					side: "red",
					phase: "response",
					source: "wave2b",
					checkRunId: wave2bCheckRunId,
					round,
					revision,
					verdict: "error",
					text: wave2bSummary,
				});
			}
		}

		const verifiedBehaviorFindingIds = new Set<string>();
		if (!params.receipt && deterministicCoverage.wave1TestsPassed) {
			const commands = new Set(
				checkRuns
					.filter((run) => run.checkKey === "wave1:unit-tests" && run.status === "passed")
					.map((run) => [run.command, ...(run.args ?? [])].join(" ")),
			);
			for (const prior of params.existingOpenFindings ?? []) {
				const verifier = prior.verifierCmd ?? prior.suggestedVerifierCmd;
				if (verifier && commands.has(verifier)) verifiedBehaviorFindingIds.add(prior.findingId);
			}
		}
		const coverage: VerificationCoverage = {
			runtimeRechecks,
			verifiedBehaviorFindingIds,
			revision,
			round,
			auditedFiles: new Set(auditFiles.map((f) => normalizeRelativeScope(f).toLowerCase())),
			deletedFiles: new Set(deletedFiles.map((f) => normalizeRelativeScope(f).toLowerCase())),
			...deterministicCoverage,
			wave2bComplete,
			checkRunIdsBySource,
			cancelled: params.signal.aborted,
		};

		const blockingFindings = persisted.filter((f) => f.severity === "P0" || f.severity === "P1");
		return {
			revision,
			findings: persisted,
			blockingFindings,
			sectorDamage,
			wavesRun,
			llmCriticUsed,
			reviewRunId,
			checkRuns,
			messages,
			coverage,
			cancelled: params.signal.aborted,
		};
	}
}
