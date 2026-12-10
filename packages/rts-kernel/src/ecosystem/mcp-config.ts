import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type {
	EcosystemClientFormat,
	EcosystemDiagnostic,
	EcosystemMcpServerEntry,
	EcosystemResourceScope,
	EcosystemRiskLevel,
} from "../contracts/types.ts";
import { canonicalComparePath } from "../workspace/path-guard.ts";

export interface ParseMcpConfigResult {
	servers: EcosystemMcpServerEntry[];
	diagnostics: EcosystemDiagnostic[];
}

const SCOPE_PRECEDENCE: Readonly<Record<EcosystemResourceScope, number>> = {
	settings: 4,
	project: 3,
	bundle: 2,
	user: 1,
};

const SENSITIVE_KEY_PATTERN = /(?:key|token|secret|password|auth|credential|bearer|cookie|session)/iu;
const ENV_REF_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu;

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractEnvRefNames(text: string): string[] {
	const refs = new Set<string>();
	ENV_REF_PATTERN.lastIndex = 0;
	for (const match of text.matchAll(ENV_REF_PATTERN)) {
		const name = match[1] ?? match[2];
		if (name) refs.add(name);
	}
	return [...refs];
}

function hasEnvRef(text: string): boolean {
	ENV_REF_PATTERN.lastIndex = 0;
	return ENV_REF_PATTERN.test(text);
}

function sanitizeTemplateRecord(
	rawMap: Record<string, string>,
	sourcePath: string,
	serverName: string,
	diagnostics: EcosystemDiagnostic[],
	kindLabel: "env" | "headers",
): {
	sanitized: Record<string, string>;
	sortedKeys: string[];
	digestEntries: Array<[string, string]>;
	referencedEnvVars: string[];
	hasShellCommand: boolean;
} {
	const sanitized: Record<string, string> = {};
	const digestEntries: Array<[string, string]> = [];
	const refVars = new Set<string>();
	let hasShellCommand = false;

	const keys = Object.keys(rawMap).sort((a, b) => a.localeCompare(b));
	for (const key of keys) {
		const rawVal = rawMap[key];
		if (rawVal.startsWith("!")) {
			hasShellCommand = true;
			diagnostics.push({
				severity: "error",
				code: "MCP_SHELL_INTERPOLATION_BLOCKED",
				message: `Disabled MCP server "${serverName}": !cmd shell interpolation in ${kindLabel}.${key} is forbidden for imported/configured servers`,
				sourcePath,
				component: serverName,
			});
			sanitized[key] = "[BLOCKED_SHELL_INTERPOLATION]";
			digestEntries.push([key, sha256Hex(rawVal)]);
			continue;
		}
		for (const envName of extractEnvRefNames(rawVal)) {
			refVars.add(envName);
		}
		// Keep plaintext secret literals out of templates/diagnostics while hashing their digest accurately.
		const sensitiveKey = SENSITIVE_KEY_PATTERN.test(key) || kindLabel === "headers";
		if (sensitiveKey && rawVal.trim().length > 0 && !hasEnvRef(rawVal)) {
			sanitized[key] = "[REDACTED_INLINE_SECRET]";
			digestEntries.push([key, `sha256:${sha256Hex(rawVal)}`]);
			diagnostics.push({
				severity: "warning",
				code: "MCP_PLAINTEXT_SECRET_REDACTED",
				message: `MCP server "${serverName}" has inline literal in ${kindLabel}.${key}; redacted in stored template (prefer \${ENV_VAR})`,
				sourcePath,
				component: serverName,
			});
		} else {
			sanitized[key] = rawVal;
			digestEntries.push([key, rawVal]);
		}
	}

	return {
		sanitized,
		sortedKeys: keys,
		digestEntries,
		referencedEnvVars: [...refVars].sort(),
		hasShellCommand,
	};
}

function isLoopbackUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		const host = parsed.hostname.toLowerCase();
		return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
	} catch {
		return false;
	}
}

function makeMcpResourceId(scope: EcosystemResourceScope, name: string, sourcePath: string, bundleId?: string): string {
	const ns = mcpNamespace(name);
	if (bundleId) {
		return `mcp:bundle:${bundleId}:${ns}`;
	}
	if (scope === "project" || scope === "user" || scope === "settings") {
		return `mcp:${scope}:${ns}`;
	}
	return `mcp:${scope}:${sha256Hex(sourcePath).slice(0, 8)}:${ns}`;
}

export function computeMcpLaunchSpecDigest(spec: {
	transport: "stdio" | "http";
	command?: string;
	args?: string[];
	cwdCanonical?: string;
	url?: string;
	envDigestEntries: Array<[string, string]>;
	headerDigestEntries: Array<[string, string]>;
	bundleRevision?: string;
}): string {
	return sha256Hex(
		JSON.stringify({
			transport: spec.transport,
			command: spec.command ?? null,
			args: spec.args ?? [],
			cwd: spec.cwdCanonical ?? null,
			url: spec.url ?? null,
			env: spec.envDigestEntries,
			headers: spec.headerDigestEntries,
			bundleRevision: spec.bundleRevision ?? null,
		}),
	);
}

export interface NormalizeMcpOptions {
	name: string;
	rawConfig: unknown;
	format: EcosystemClientFormat;
	scope: EcosystemResourceScope;
	sourcePath: string;
	workspaceRoot: string;
	bundleId?: string;
	bundleRevision?: string;
	line?: number;
}

export function normalizeMcpServerEntry(options: NormalizeMcpOptions): {
	entry?: EcosystemMcpServerEntry;
	diagnostics: EcosystemDiagnostic[];
} {
	const diagnostics: EcosystemDiagnostic[] = [];
	const { name, rawConfig, format, scope, sourcePath, workspaceRoot, bundleId, bundleRevision, line } = options;

	if (!name.trim() || !isRecord(rawConfig)) {
		diagnostics.push({
			severity: "error",
			code: "MCP_INVALID_ENTRY",
			message: `MCP server "${name}" configuration must be a JSON/TOML object`,
			sourcePath,
			...(line !== undefined ? { line } : {}),
			component: name,
		});
		return { diagnostics };
	}

	const rawCommand = typeof rawConfig.command === "string" ? rawConfig.command.trim() : undefined;
	const rawUrl = typeof rawConfig.url === "string" ? rawConfig.url.trim() : undefined;
	const hasBoth = Boolean(rawCommand && rawUrl);
	const hasNeither = !rawCommand && !rawUrl;

	let rawExposure: EcosystemMcpServerEntry["exposure"] = "deferred";
	if (rawConfig.exposure !== undefined) {
		if (rawConfig.exposure === "deferred" || rawConfig.exposure === "direct" || rawConfig.exposure === "hidden") {
			rawExposure = rawConfig.exposure;
		} else {
			diagnostics.push({
				severity: "warning",
				code: "MCP_UNKNOWN_EXPOSURE",
				message: `MCP server "${name}" has unsupported exposure "${String(rawConfig.exposure)}"; defaulting to "deferred"`,
				sourcePath,
				...(line !== undefined ? { line } : {}),
				component: name,
			});
		}
	}

	const rawEnvMap: Record<string, string> = {};
	let invalidEnvOrHeaders = false;
	if (rawConfig.env !== undefined) {
		if (!isRecord(rawConfig.env)) {
			invalidEnvOrHeaders = true;
			diagnostics.push({
				severity: "error",
				code: "MCP_INVALID_ENV",
				message: `MCP server "${name}" env must be a string map`,
				sourcePath,
				...(line !== undefined ? { line } : {}),
				component: name,
			});
		} else {
			for (const [k, v] of Object.entries(rawConfig.env)) {
				if (typeof v !== "string") {
					invalidEnvOrHeaders = true;
					diagnostics.push({
						severity: "error",
						code: "MCP_INVALID_ENV_VALUE",
						message: `MCP server "${name}" env.${k} must be a string`,
						sourcePath,
						...(line !== undefined ? { line } : {}),
						component: name,
					});
				} else {
					rawEnvMap[k] = v;
				}
			}
		}
	}

	const rawHeaderMap: Record<string, string> = {};
	const mergedRawHeaders = rawConfig.headers ?? rawConfig.http_headers;
	if (mergedRawHeaders !== undefined) {
		if (!isRecord(mergedRawHeaders)) {
			invalidEnvOrHeaders = true;
			diagnostics.push({
				severity: "error",
				code: "MCP_INVALID_HEADERS",
				message: `MCP server "${name}" headers must be a string map`,
				sourcePath,
				...(line !== undefined ? { line } : {}),
				component: name,
			});
		} else {
			for (const [k, v] of Object.entries(mergedRawHeaders)) {
				if (typeof v !== "string") {
					invalidEnvOrHeaders = true;
					diagnostics.push({
						severity: "error",
						code: "MCP_INVALID_HEADER_VALUE",
						message: `MCP server "${name}" header "${k}" must be a string`,
						sourcePath,
						...(line !== undefined ? { line } : {}),
						component: name,
					});
				} else {
					rawHeaderMap[k] = v;
				}
			}
		}
	}

	const authObj = isRecord(rawConfig.auth) ? rawConfig.auth : undefined;
	const projectAuthProviderBlocked =
		(scope === "project" || scope === "bundle") && typeof authObj?.provider === "string";
	if (projectAuthProviderBlocked) {
		diagnostics.push({
			severity: "error",
			code: "MCP_PROJECT_AUTH_PROVIDER_BLOCKED",
			message: `Disabled MCP server "${name}": project/bundle configs cannot select host auth.provider ("${String(authObj?.provider)}")`,
			sourcePath,
			...(line !== undefined ? { line } : {}),
			component: name,
		});
	}

	const envInfo = sanitizeTemplateRecord(rawEnvMap, sourcePath, name, diagnostics, "env");
	const headerInfo = sanitizeTemplateRecord(rawHeaderMap, sourcePath, name, diagnostics, "headers");

	let args: string[] | undefined;
	let invalidArgs = false;
	if (rawConfig.args !== undefined) {
		if (!Array.isArray(rawConfig.args) || rawConfig.args.some((a) => typeof a !== "string")) {
			invalidArgs = true;
			diagnostics.push({
				severity: "error",
				code: "MCP_INVALID_ARGS",
				message: `MCP server "${name}" args must be an array of strings`,
				sourcePath,
				...(line !== undefined ? { line } : {}),
				component: name,
			});
		} else {
			args = [...(rawConfig.args as string[])];
		}
	}

	const cwdRaw = typeof rawConfig.cwd === "string" && rawConfig.cwd.trim() ? rawConfig.cwd.trim() : undefined;
	const cwdCanonical = cwdRaw ? canonicalComparePath(resolve(workspaceRoot, cwdRaw)) : undefined;

	let invalidUrl = false;
	if (rawUrl) {
		try {
			const u = new URL(rawUrl);
			if (u.protocol !== "http:" && u.protocol !== "https:") {
				invalidUrl = true;
				diagnostics.push({
					severity: "error",
					code: "MCP_UNSUPPORTED_URL_SCHEME",
					message: `Disabled MCP server "${name}": unsupported URL scheme "${u.protocol}"`,
					sourcePath,
					...(line !== undefined ? { line } : {}),
					component: name,
				});
			}
		} catch {
			invalidUrl = true;
			diagnostics.push({
				severity: "error",
				code: "MCP_INVALID_URL",
				message: `Disabled MCP server "${name}": malformed URL "${rawUrl}"`,
				sourcePath,
				...(line !== undefined ? { line } : {}),
				component: name,
			});
		}
	}

	if (hasBoth || hasNeither) {
		diagnostics.push({
			severity: "error",
			code: "MCP_AMBIGUOUS_TRANSPORT",
			message: `Disabled MCP server "${name}": must define exactly one of "command" (stdio) or "url" (http)`,
			sourcePath,
			...(line !== undefined ? { line } : {}),
			component: name,
		});
	}

	const isInvalid =
		hasBoth ||
		hasNeither ||
		invalidEnvOrHeaders ||
		invalidArgs ||
		invalidUrl ||
		projectAuthProviderBlocked ||
		envInfo.hasShellCommand ||
		headerInfo.hasShellCommand;

	const transport: "stdio" | "http" = rawUrl && !rawCommand ? "http" : "stdio";
	const launchSpecDigest = computeMcpLaunchSpecDigest({
		transport,
		command: rawCommand,
		args,
		cwdCanonical,
		url: rawUrl,
		envDigestEntries: envInfo.digestEntries,
		headerDigestEntries: headerInfo.digestEntries,
		bundleRevision,
	});

	const envKeysAll = [
		...new Set([...envInfo.sortedKeys, ...envInfo.referencedEnvVars, ...headerInfo.referencedEnvVars]),
	].sort();
	const riskReasons: string[] = [];
	let riskLevel: EcosystemRiskLevel = "medium";

	if (transport === "stdio") {
		riskLevel = "high";
		const argPreview = args && args.length > 0 ? ` ${args.join(" ")}` : "";
		riskReasons.push(`启动本地子进程 (${rawCommand ?? ""}${argPreview})`);
		if (cwdRaw) {
			riskReasons.push(`工作目录: ${cwdRaw}`);
		}
	} else if (rawUrl) {
		const loopback = isLoopbackUrl(rawUrl);
		const origin = (() => {
			try {
				return new URL(rawUrl).origin;
			} catch {
				return rawUrl;
			}
		})();
		if (!loopback) {
			riskLevel = "high";
			riskReasons.push(`连接外部远程 HTTP/SSE 端点: ${origin}`);
		} else {
			riskLevel = headerInfo.sortedKeys.length > 0 || envKeysAll.length > 0 ? "high" : "medium";
			riskReasons.push(`连接本机回环 HTTP MCP 端点: ${origin}`);
		}
	}
	if (envKeysAll.length > 0) {
		riskReasons.push(`传递/引用环境变量: ${envKeysAll.join(", ")}`);
	}
	if (headerInfo.sortedKeys.length > 0) {
		riskReasons.push(`发送 HTTP 请求头: ${headerInfo.sortedKeys.join(", ")}`);
	}

	const id = makeMcpResourceId(scope, name, sourcePath, bundleId);
	const qualifiedName = bundleId ? `${scope}:${bundleId}:${name}` : `${scope}:${name}`;

	const entry: EcosystemMcpServerEntry = {
		id,
		qualifiedName,
		name,
		kind: "mcp_server",
		format,
		scope,
		sourcePath,
		transport,
		...(transport === "stdio" && rawCommand ? { command: rawCommand } : {}),
		...(transport === "stdio" && args ? { args } : {}),
		...(transport === "stdio" && cwdRaw ? { cwd: cwdRaw } : {}),
		...(transport === "http" && rawUrl ? { url: rawUrl } : {}),
		envKeys: envKeysAll,
		...(envInfo.sortedKeys.length > 0 ? { envTemplate: envInfo.sanitized } : {}),
		headerKeys: headerInfo.sortedKeys,
		...(headerInfo.sortedKeys.length > 0 ? { headerTemplate: headerInfo.sanitized } : {}),
		exposure: rawExposure,
		riskLevel,
		riskReasons,
		launchSpecDigest,
		...(bundleId ? { bundleId } : {}),
		...(bundleRevision ? { bundleRevision } : {}),
		enabled: false,
		trustStatus: isInvalid ? "invalid" : "requires_secondary_confirmation",
		diagnostics: [...diagnostics],
	};

	return { entry, diagnostics };
}

export function parseJsonMcpConfig(
	rawText: string,
	sourcePath: string,
	options: {
		format: EcosystemClientFormat;
		scope: EcosystemResourceScope;
		workspaceRoot: string;
		claudeUserMode?: boolean;
		bundleId?: string;
		bundleRevision?: string;
	},
): ParseMcpConfigResult {
	const diagnostics: EcosystemDiagnostic[] = [];
	const servers: EcosystemMcpServerEntry[] = [];

	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(rawText));
	} catch (error) {
		diagnostics.push({
			severity: "error",
			code: "MCP_JSON_PARSE_ERROR",
			message: `Failed to parse MCP JSON (${sourcePath}): ${error instanceof Error ? error.message : String(error)}`,
			sourcePath,
		});
		return { servers, diagnostics };
	}

	if (!isRecord(parsed)) {
		diagnostics.push({
			severity: "error",
			code: "MCP_JSON_INVALID_ROOT",
			message: `Expected JSON object in ${sourcePath}`,
			sourcePath,
		});
		return { servers, diagnostics };
	}

	const collectMap = (mapObj: unknown, effectiveScope: EcosystemResourceScope, sectionLabel: string): void => {
		if (mapObj === undefined) return;
		if (!isRecord(mapObj)) {
			diagnostics.push({
				severity: "error",
				code: "MCP_INVALID_SERVERS_MAP",
				message: `Expected "${sectionLabel}" object in ${sourcePath}`,
				sourcePath,
			});
			return;
		}
		for (const [name, configVal] of Object.entries(mapObj)) {
			const res = normalizeMcpServerEntry({
				name,
				rawConfig: configVal,
				format: options.format,
				scope: effectiveScope,
				sourcePath,
				workspaceRoot: options.workspaceRoot,
				bundleId: options.bundleId,
				bundleRevision: options.bundleRevision,
			});
			diagnostics.push(...res.diagnostics);
			if (res.entry) {
				servers.push(res.entry);
			}
		}
	};

	collectMap(parsed.mcpServers, options.scope, "mcpServers");

	if (options.claudeUserMode && isRecord(parsed.projects)) {
		const targetCanonical = canonicalComparePath(resolve(options.workspaceRoot));
		for (const [projKey, projVal] of Object.entries(parsed.projects)) {
			if (!isRecord(projVal) || !projVal.mcpServers) continue;
			const keyCanonical = canonicalComparePath(resolve(projKey));
			if (keyCanonical === targetCanonical) {
				collectMap(projVal.mcpServers, "project", `projects[${projKey}].mcpServers`);
			}
		}
	}

	return { servers, diagnostics };
}

interface ParsedTomlKeyResult {
	ok: true;
	parts: string[];
}

function parseTomlHeaderPath(rawHeader: string): ParsedTomlKeyResult | { ok: false; error: string } {
	const parts: string[] = [];
	let idx = 0;
	const len = rawHeader.length;
	while (idx < len) {
		while (idx < len && /\s/.test(rawHeader[idx])) idx += 1;
		if (idx >= len) break;
		const ch = rawHeader[idx];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			idx += 1;
			let token = "";
			let closed = false;
			while (idx < len) {
				const c = rawHeader[idx];
				if (quote === '"' && c === "\\") {
					if (idx + 1 >= len) return { ok: false, error: "Unterminated escape in table header" };
					token += rawHeader[idx + 1];
					idx += 2;
					continue;
				}
				if (c === quote) {
					closed = true;
					idx += 1;
					break;
				}
				token += c;
				idx += 1;
			}
			if (!closed) return { ok: false, error: "Unterminated quoted table segment" };
			parts.push(token);
		} else {
			let token = "";
			while (idx < len && /[A-Za-z0-9_-]/.test(rawHeader[idx])) {
				token += rawHeader[idx];
				idx += 1;
			}
			if (!token) return { ok: false, error: `Unexpected character "${rawHeader[idx]}" in table header` };
			parts.push(token);
		}
		while (idx < len && /\s/.test(rawHeader[idx])) idx += 1;
		if (idx < len) {
			if (rawHeader[idx] !== ".") {
				return { ok: false, error: `Expected "." in table header, got "${rawHeader[idx]}"` };
			}
			idx += 1;
			if (idx >= len) {
				return { ok: false, error: "Trailing dot in table header" };
			}
		}
	}
	return parts.length > 0 ? { ok: true, parts } : { ok: false, error: "Empty table header" };
}

function stripTomlLineComment(line: string): string {
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (quote === '"' && ch === "\\") {
			i += 1;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === "#") {
			return line.slice(0, i);
		}
	}
	return line;
}

function hasBalancedBracketsOutsideQuotes(text: string): number {
	let quote: '"' | "'" | undefined;
	let depth = 0;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote === '"' && ch === "\\") {
			i += 1;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === "[") depth += 1;
		else if (ch === "]") depth -= 1;
	}
	return quote ? -1 : depth;
}

function parseTomlValue(rawValue: string): { ok: true; value: unknown } | { ok: false; error: string } {
	const v = rawValue.trim();
	if (!v) return { ok: false, error: "Missing value" };
	if (v === "true") return { ok: true, value: true };
	if (v === "false") return { ok: true, value: false };
	if (/^[+-]?\d+$/.test(v)) return { ok: true, value: Number(v) };
	if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
		let out = "";
		for (let i = 1; i < v.length - 1; i += 1) {
			const c = v[i];
			if (c === "\\") {
				const next = v[i + 1];
				if (next === undefined) return { ok: false, error: "Trailing backslash in string" };
				if (next === "n") out += "\n";
				else if (next === "r") out += "\r";
				else if (next === "t") out += "\t";
				else if (next === '"' || next === "\\") out += next;
				else return { ok: false, error: `Unsupported TOML string escape \\${next}` };
				i += 1;
				continue;
			}
			if (c === '"') return { ok: false, error: "Unescaped quote inside TOML string" };
			out += c;
		}
		return { ok: true, value: out };
	}
	if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
		const inner = v.slice(1, -1);
		if (inner.includes("'")) return { ok: false, error: "Unescaped single quote inside literal string" };
		return { ok: true, value: inner };
	}
	if (v.startsWith("[") && v.endsWith("]")) {
		const items: string[] = [];
		const inner = v.slice(1, -1).trim();
		if (!inner) return { ok: true, value: items };
		let idx = 0;
		while (idx < inner.length) {
			while (idx < inner.length && /\s/.test(inner[idx])) idx += 1;
			if (idx >= inner.length) break;
			const ch = inner[idx];
			if (ch !== '"' && ch !== "'") {
				return { ok: false, error: "TOML array elements must be quoted strings in supported subset" };
			}
			const start = idx;
			idx += 1;
			let closed = false;
			while (idx < inner.length) {
				const c = inner[idx];
				if (ch === '"' && c === "\\") {
					idx += 2;
					continue;
				}
				if (c === ch) {
					closed = true;
					idx += 1;
					break;
				}
				idx += 1;
			}
			if (!closed) return { ok: false, error: "Unterminated string element inside array" };
			const parsedElem = parseTomlValue(inner.slice(start, idx));
			if (!parsedElem.ok || typeof parsedElem.value !== "string") {
				return { ok: false, error: parsedElem.ok ? "Non-string array element" : parsedElem.error };
			}
			items.push(parsedElem.value);
			while (idx < inner.length && /\s/.test(inner[idx])) idx += 1;
			if (idx < inner.length) {
				if (inner[idx] !== ",") return { ok: false, error: `Expected "," in array at offset ${idx}` };
				idx += 1;
			}
		}
		return { ok: true, value: items };
	}
	if (v.startsWith("{")) {
		return { ok: false, error: "Inline TOML tables are not supported for [mcp_servers] security subset" };
	}
	return { ok: false, error: `Unsupported TOML value syntax: ${v}` };
}

interface CodexServerDraft {
	fields: Record<string, unknown>;
	env: Record<string, unknown>;
	headers: Record<string, unknown>;
	seenKeys: Set<string>;
	seenTables: Set<string>;
	line: number;
	invalidReason?: { message: string; line: number };
}

export function parseCodexTomlMcpServers(
	tomlText: string,
	sourcePath: string,
	workspaceRoot: string,
): ParseMcpConfigResult {
	const diagnostics: EcosystemDiagnostic[] = [];
	const servers: EcosystemMcpServerEntry[] = [];
	const normalized = stripBom(tomlText).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const lines = normalized.split("\n");

	const drafts = new Map<string, CodexServerDraft>();
	const ensureDraft = (name: string, lineNum: number): CodexServerDraft => {
		let draft = drafts.get(name);
		if (!draft) {
			draft = {
				fields: {},
				env: {},
				headers: {},
				seenKeys: new Set<string>(),
				seenTables: new Set<string>(),
				line: lineNum,
			};
			drafts.set(name, draft);
		}
		return draft;
	};

	let activeSection: { kind: "other" } | { kind: "mcp"; serverName: string; subTable: "root" | "env" | "headers" } = {
		kind: "other",
	};

	for (let i = 0; i < lines.length; i += 1) {
		const lineNum = i + 1;
		const stripped = stripTomlLineComment(lines[i]).trim();
		if (!stripped) continue;

		if (stripped.startsWith("[") && !stripped.startsWith("[[")) {
			if (!stripped.endsWith("]")) {
				if (activeSection.kind === "mcp") {
					const draft = ensureDraft(activeSection.serverName, lineNum);
					draft.invalidReason ??= { message: "Malformed table header", line: lineNum };
				} else {
					diagnostics.push({
						severity: "error",
						code: "CODEX_TOML_SYNTAX_ERROR",
						message: `Malformed TOML table header at line ${lineNum}`,
						sourcePath,
						line: lineNum,
					});
				}
				activeSection = { kind: "other" };
				continue;
			}
			const parsedPath = parseTomlHeaderPath(stripped.slice(1, -1));
			if (!parsedPath.ok) {
				diagnostics.push({
					severity: "error",
					code: "CODEX_TOML_INVALID_TABLE",
					message: `${parsedPath.error} at line ${lineNum}`,
					sourcePath,
					line: lineNum,
				});
				activeSection = { kind: "other" };
				continue;
			}
			const parts = parsedPath.parts;
			if (parts[0] === "mcp_servers") {
				if (parts.length < 2 || !parts[1].trim()) {
					diagnostics.push({
						severity: "error",
						code: "CODEX_TOML_INVALID_SERVER_HEADER",
						message: `Invalid [mcp_servers] table header at line ${lineNum}`,
						sourcePath,
						line: lineNum,
					});
					activeSection = { kind: "other" };
					continue;
				}
				const serverName = parts[1];
				const draft = ensureDraft(serverName, lineNum);
				if (parts.length === 2) {
					if (draft.seenTables.has("root")) {
						draft.invalidReason ??= {
							message: `Duplicate [mcp_servers.${serverName}] table definition`,
							line: lineNum,
						};
					}
					draft.seenTables.add("root");
					activeSection = { kind: "mcp", serverName, subTable: "root" };
				} else if (parts.length === 3 && parts[2] === "env") {
					if (draft.seenTables.has("env")) {
						draft.invalidReason ??= {
							message: `Duplicate [mcp_servers.${serverName}.env] table definition`,
							line: lineNum,
						};
					}
					draft.seenTables.add("env");
					activeSection = { kind: "mcp", serverName, subTable: "env" };
				} else if (parts.length === 3 && (parts[2] === "http_headers" || parts[2] === "headers")) {
					if (draft.seenTables.has("headers")) {
						draft.invalidReason ??= {
							message: `Duplicate [mcp_servers.${serverName}.${parts[2]}] table definition`,
							line: lineNum,
						};
					}
					draft.seenTables.add("headers");
					activeSection = { kind: "mcp", serverName, subTable: "headers" };
				} else {
					draft.invalidReason ??= {
						message: `Unsupported nested table [${parts.join(".")}] inside mcp_servers`,
						line: lineNum,
					};
					activeSection = { kind: "mcp", serverName, subTable: "root" };
				}
			} else {
				activeSection = { kind: "other" };
			}
			continue;
		}

		if (activeSection.kind !== "mcp") {
			continue;
		}

		const draft = ensureDraft(activeSection.serverName, lineNum);
		const eqIdx = stripped.indexOf("=");
		if (eqIdx < 0) {
			draft.invalidReason ??= {
				message: `Invalid TOML key/value syntax "${stripped}"`,
				line: lineNum,
			};
			continue;
		}
		const rawKey = stripped.slice(0, eqIdx).trim();
		const parsedKey = parseTomlHeaderPath(rawKey);
		if (!parsedKey.ok || parsedKey.parts.length !== 1) {
			draft.invalidReason ??= {
				message: `Invalid key "${rawKey}" inside [mcp_servers.${activeSection.serverName}]`,
				line: lineNum,
			};
			continue;
		}
		const keyName = parsedKey.parts[0];
		let rhs = stripped.slice(eqIdx + 1).trim();

		// Support multiline arrays ending on subsequent lines.
		if (rhs.startsWith("[") && hasBalancedBracketsOutsideQuotes(rhs) > 0) {
			while (i + 1 < lines.length && hasBalancedBracketsOutsideQuotes(rhs) > 0) {
				i += 1;
				rhs += ` ${stripTomlLineComment(lines[i]).trim()}`;
			}
			if (hasBalancedBracketsOutsideQuotes(rhs) !== 0) {
				draft.invalidReason ??= {
					message: `Unterminated multiline array for "${keyName}"`,
					line: lineNum,
				};
				continue;
			}
		}

		const fullKey = `${activeSection.subTable}:${keyName}`;
		if (draft.seenKeys.has(fullKey)) {
			draft.invalidReason ??= {
				message: `Duplicate key "${keyName}" in [mcp_servers.${activeSection.serverName}]`,
				line: lineNum,
			};
			continue;
		}
		draft.seenKeys.add(fullKey);

		const parsedVal = parseTomlValue(rhs);
		if (!parsedVal.ok) {
			draft.invalidReason ??= {
				message: `${parsedVal.error} for key "${keyName}"`,
				line: lineNum,
			};
			continue;
		}

		if (activeSection.subTable === "env") {
			draft.env[keyName] = parsedVal.value;
		} else if (activeSection.subTable === "headers") {
			draft.headers[keyName] = parsedVal.value;
		} else {
			draft.fields[keyName] = parsedVal.value;
		}
	}

	for (const [serverName, draft] of drafts.entries()) {
		if (draft.invalidReason) {
			diagnostics.push({
				severity: "error",
				code: "CODEX_TOML_SERVER_DISABLED",
				message: `Disabled Codex MCP server "${serverName}": ${draft.invalidReason.message}`,
				sourcePath,
				line: draft.invalidReason.line,
				component: serverName,
			});
			continue;
		}

		const synthesizedHeaders: Record<string, unknown> = { ...draft.headers };
		const bearerVar = draft.fields.bearer_token_env_var;
		if (typeof bearerVar === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(bearerVar)) {
			if (!("Authorization" in synthesizedHeaders) && !("authorization" in synthesizedHeaders)) {
				synthesizedHeaders.Authorization = `Bearer \${${bearerVar}}`;
			}
		}

		const rawObj: Record<string, unknown> = {
			...draft.fields,
			...(Object.keys(draft.env).length > 0 ? { env: draft.env } : {}),
			...(Object.keys(synthesizedHeaders).length > 0 ? { headers: synthesizedHeaders } : {}),
		};
		const normalizedRes = normalizeMcpServerEntry({
			name: serverName,
			rawConfig: rawObj,
			format: "codex",
			scope: "user",
			sourcePath,
			workspaceRoot,
			line: draft.line,
		});
		diagnostics.push(...normalizedRes.diagnostics);
		if (normalizedRes.entry) {
			if (draft.fields.enabled === false) {
				normalizedRes.entry.trustStatus = "disabled_by_user";
				normalizedRes.entry.enabled = false;
			}
			servers.push(normalizedRes.entry);
		}
	}

	return { servers, diagnostics };
}

export function mergeMcpServersByPrecedence(entries: readonly EcosystemMcpServerEntry[]): EcosystemMcpServerEntry[] {
	const ranked = [...entries].sort((a, b) => {
		const precDiff = SCOPE_PRECEDENCE[b.scope] - SCOPE_PRECEDENCE[a.scope];
		if (precDiff !== 0) return precDiff;
		const nameCmp = a.name.localeCompare(b.name);
		if (nameCmp !== 0) return nameCmp;
		return a.sourcePath.localeCompare(b.sourcePath);
	});

	const winners = new Map<string, EcosystemMcpServerEntry>();
	const result: EcosystemMcpServerEntry[] = [];

	for (const entry of ranked) {
		const nsKey = mcpNamespace(entry.name).toLowerCase();
		const existingWinner = winners.get(nsKey);
		if (!existingWinner) {
			winners.set(nsKey, entry);
			result.push(entry);
			continue;
		}
		const shadowed: EcosystemMcpServerEntry = {
			...entry,
			enabled: false,
			shadowedBy: existingWinner.qualifiedName,
			diagnostics: [
				...entry.diagnostics,
				{
					severity: "info",
					code: "MCP_SHADOWED",
					message: `MCP server "${entry.name}" (${entry.scope}) shadowed by ${existingWinner.qualifiedName} (${existingWinner.scope})`,
					sourcePath: entry.sourcePath,
					component: entry.name,
				},
			],
		};
		result.push(shadowed);
	}

	return result;
}
