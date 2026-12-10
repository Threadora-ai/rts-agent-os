import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import {
	createMcpExtension,
	createSyntheticSourceInfo,
	createToolSearchExtension,
	type ExtensionFactory,
	type McpServerConfig,
	type McpTransportFactory,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { type McpTransport, mcpNamespace, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type {
	EcosystemHookEntry,
	EcosystemManifest,
	EcosystemMcpServerEntry,
	EcosystemRuleEntry,
	EcosystemTrustGrantRecord,
	PermissionLevel,
} from "../contracts/types.ts";
import { MAX_CONTEXT_ENVELOPE_BYTES, MAX_RULE_BYTES } from "./ecosystem-registry.ts";
import type { EcosystemStore } from "./ecosystem-store.ts";

export const SAFE_STDIO_BASE_ENV_KEYS: readonly string[] = [
	"PATH",
	"Path",
	"PATHEXT",
	"SystemRoot",
	"SYSTEMROOT",
	"ComSpec",
	"COMSPEC",
	"WINDIR",
	"TEMP",
	"TMP",
	"HOME",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"LANG",
	"LC_ALL",
	"NODE_ENV",
];

const ENV_REF_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu;

function stripBomAndNormalizeEol(text: string): string {
	const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	return clean.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

function stripMdcFrontmatter(text: string): string {
	const normalized = stripBomAndNormalizeEol(text);
	if (!normalized.startsWith("---\n")) {
		return normalized;
	}
	const endIdx = normalized.indexOf("\n---", 4);
	if (endIdx < 0) {
		return normalized;
	}
	const afterClose = normalized.slice(endIdx + 4);
	return afterClose.startsWith("\n") ? afterClose.slice(1) : afterClose;
}

function normalizePosixRelative(rawPath: string): string {
	return posix.normalize(
		rawPath
			.replaceAll("\\", "/")
			.replace(/^(?:\.\/)+/u, "")
			.replace(/^\/+/u, ""),
	);
}

/**
 * Convert a `.mdc` path glob pattern into a safe anchored RegExp.
 */
export function globToRegExp(glob: string): RegExp {
	const cleaned = normalizePosixRelative(glob);
	let pattern = "^";
	let i = 0;

	while (i < cleaned.length) {
		const ch = cleaned[i];
		if (ch === "*") {
			if (cleaned[i + 1] === "*") {
				if (cleaned[i + 2] === "/") {
					pattern += "(?:.+/)?";
					i += 3;
					continue;
				}
				pattern += ".*";
				i += 2;
				continue;
			}
			pattern += "[^/]*";
			i += 1;
			continue;
		}
		if (ch === "?") {
			pattern += "[^/]";
			i += 1;
			continue;
		}
		if (ch === "{") {
			const closeIdx = cleaned.indexOf("}", i + 1);
			if (closeIdx > i + 1) {
				const parts = cleaned
					.slice(i + 1, closeIdx)
					.split(",")
					.map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
				pattern += `(?:${parts.join("|")})`;
				i = closeIdx + 1;
				continue;
			}
		}
		if (ch === "[") {
			const closeIdx = cleaned.indexOf("]", i + 1);
			if (closeIdx > i + 1) {
				let inner = cleaned.slice(i + 1, closeIdx);
				if (inner.startsWith("!")) {
					inner = `^${inner.slice(1)}`;
				}
				pattern += `[${inner}]`;
				i = closeIdx + 1;
				continue;
			}
		}
		pattern += ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
		i += 1;
	}

	pattern += "$";
	return new RegExp(pattern, process.platform === "win32" ? "iu" : "u");
}

export function matchesRuleGlob(workspaceRelPath: string, glob: string): boolean {
	const cleanRel = normalizePosixRelative(workspaceRelPath);
	const cleanGlob = normalizePosixRelative(glob);
	if (!cleanRel || !cleanGlob || cleanGlob === ".") return false;
	const regex = globToRegExp(cleanGlob);
	if (regex.test(cleanRel)) {
		return true;
	}
	if (!cleanGlob.includes("/")) {
		return regex.test(posix.basename(cleanRel));
	}
	return false;
}

function tryNormalizeToWorkspaceRelative(candidateRaw: string, workspaceRoot: string): string | undefined {
	let candidate = candidateRaw.trim().replace(/^['"`([]+|['"`,;.)\]]+$/gu, "");
	if (!candidate || candidate.includes("://")) return undefined;
	if (candidate.startsWith("./") || candidate.startsWith(".\\")) {
		candidate = candidate.slice(2);
	}
	if (isAbsolute(candidate)) {
		const absRoot = resolve(workspaceRoot);
		const absCandidate = resolve(candidate);
		const rel = relative(absRoot, absCandidate);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
		return normalizePosixRelative(rel);
	}
	const posixRel = normalizePosixRelative(candidate);
	if (!posixRel || posixRel === "." || posixRel === ".." || posixRel.startsWith("../")) {
		return undefined;
	}
	if (!posixRel.includes("/") && !posixRel.includes(".")) {
		return undefined;
	}
	return posixRel;
}

/**
 * Extract workspace-relative file path hints from user prompt text and explicitly supplied active paths.
 */
export function extractWorkspaceRelativePathsFromText(
	text: string,
	workspaceRoot: string,
	extraPaths?: readonly string[],
): string[] {
	const paths = new Set<string>();
	for (const p of extraPaths ?? []) {
		const norm = tryNormalizeToWorkspaceRelative(p, workspaceRoot);
		if (norm) paths.add(norm);
	}
	const tokenMatches =
		text.match(
			/`([^`\n]+)`|([A-Za-z0-9_.\-:/\\]+(?:\/|\\)[A-Za-z0-9_.\-/\\]+|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10})/gu,
		) ?? [];
	for (const rawToken of tokenMatches) {
		const clean = rawToken.startsWith("`") && rawToken.endsWith("`") ? rawToken.slice(1, -1) : rawToken;
		const norm = tryNormalizeToWorkspaceRelative(clean, workspaceRoot);
		if (norm) paths.add(norm);
	}
	return [...paths].sort((a, b) => a.localeCompare(b));
}

export interface SelectEcosystemRulesResult {
	selected: EcosystemRuleEntry[];
	renderedBlock: string;
	totalBytes: number;
	omittedRules: string[];
}

export function selectEcosystemRules(params: {
	manifest: EcosystemManifest;
	workspaceRelativePaths?: readonly string[];
	includeAlwaysApply: boolean;
	maxEnvelopeBytes?: number;
}): SelectEcosystemRulesResult {
	const maxEnvelopeBytes = params.maxEnvelopeBytes ?? MAX_CONTEXT_ENVELOPE_BYTES;
	const relPaths = (params.workspaceRelativePaths ?? [])
		.map((p) => normalizePosixRelative(p))
		.filter((p) => p.length > 0 && p !== ".");

	const candidates = params.manifest.rules
		.filter((rule) => rule.enabled && !rule.oversized)
		.filter((rule) => {
			if (params.includeAlwaysApply && rule.alwaysApply) {
				return true;
			}
			if (rule.globs.length > 0 && relPaths.length > 0) {
				return relPaths.some((relPath) => rule.globs.some((glob) => matchesRuleGlob(relPath, glob)));
			}
			return false;
		});

	const selected: EcosystemRuleEntry[] = [];
	const chunks: string[] = [];
	const omittedRules: string[] = [];
	let totalBytes = Buffer.byteLength("<ecosystem_rules>\n</ecosystem_rules>", "utf8");

	for (const rule of candidates) {
		if (!existsSync(rule.sourcePath)) {
			continue;
		}
		let rawContent: string;
		try {
			rawContent = readFileSync(rule.sourcePath, "utf8");
		} catch {
			continue;
		}
		const body = rule.sourcePath.toLowerCase().endsWith(".mdc")
			? stripMdcFrontmatter(rawContent).trim()
			: stripBomAndNormalizeEol(rawContent).trim();
		if (!body) continue;
		if (Buffer.byteLength(body, "utf8") > MAX_RULE_BYTES) {
			omittedRules.push(rule.qualifiedName);
			continue;
		}
		const block = `<rule name="${rule.qualifiedName}" format="${rule.format}" scope="${rule.scope}">\n${body}\n</rule>`;
		const blockBytes = Buffer.byteLength(block, "utf8") + 1;
		if (totalBytes + blockBytes > maxEnvelopeBytes) {
			omittedRules.push(rule.qualifiedName);
			continue;
		}
		selected.push(rule);
		chunks.push(block);
		totalBytes += blockBytes;
	}

	if (chunks.length === 0) {
		return { selected: [], renderedBlock: "", totalBytes: 0, omittedRules };
	}

	const renderedBlock = `<ecosystem_rules>\n${chunks.join("\n")}\n</ecosystem_rules>`;
	return {
		selected,
		renderedBlock,
		totalBytes: Buffer.byteLength(renderedBlock, "utf8"),
		omittedRules,
	};
}

export function selectApprovedStaticHooks(
	manifest: EcosystemManifest,
	event: "SessionStart" | "TurnEnd",
): EcosystemHookEntry[] {
	return manifest.hooks.filter(
		(hook) =>
			hook.enabled &&
			hook.trustStatus === "trusted" &&
			(hook.actionType === "static_text" || hook.actionType === "local_notification") &&
			hook.event === event &&
			Boolean(hook.staticText?.trim()),
	);
}

export function formatStaticSessionHooksText(manifest: EcosystemManifest): string {
	const hooks = selectApprovedStaticHooks(manifest, "SessionStart");
	if (hooks.length === 0) return "";
	const lines = hooks.map((h) => `<hook name="${h.qualifiedName}" event="${h.event}">${h.staticText!.trim()}</hook>`);
	return `<ecosystem_hooks>\n${lines.join("\n")}\n</ecosystem_hooks>`;
}

export function loadApprovedSdkSkills(manifest: EcosystemManifest): Skill[] {
	return manifest.skills
		.filter((skill) => skill.enabled && !skill.disableModelInvocation && existsSync(skill.sourcePath))
		.slice()
		.sort((a, b) => a.name.localeCompare(b.name) || a.canonicalPath.localeCompare(b.canonicalPath))
		.map((skill) => ({
			name: skill.name,
			description: skill.description,
			filePath: skill.sourcePath,
			baseDir: skill.baseDir,
			disableModelInvocation: skill.disableModelInvocation,
			sourceInfo: createSyntheticSourceInfo(skill.sourcePath, {
				source: skill.format,
				scope: skill.scope === "user" ? "user" : skill.scope === "bundle" ? "temporary" : "project",
				origin: skill.scope === "bundle" ? "package" : "top-level",
				baseDir: skill.baseDir,
			}),
		}));
}

export function resolveApprovedTemplateValue(
	rawVal: string,
	allowedEnvKeys: ReadonlySet<string>,
	hostEnv: NodeJS.ProcessEnv,
	contextLabel: string,
): string | undefined {
	if (rawVal.startsWith("!") || rawVal === "[BLOCKED_SHELL_INTERPOLATION]") {
		throw new Error(`Blocked shell command interpolation in ${contextLabel}`);
	}
	if (rawVal === "[REDACTED_INLINE_SECRET]") {
		return undefined;
	}
	ENV_REF_PATTERN.lastIndex = 0;
	return rawVal.replace(ENV_REF_PATTERN, (_full, braced?: string, bare?: string) => {
		const varName = braced ?? bare;
		if (!varName) return "";
		if (!allowedEnvKeys.has(varName)) {
			throw new Error(
				`Environment variable "${varName}" referenced by ${contextLabel} was not granted during secondary confirmation`,
			);
		}
		return hostEnv[varName] ?? "";
	});
}

export function buildSanitizedChildEnv(
	entry: EcosystemMcpServerEntry,
	grant: EcosystemTrustGrantRecord,
	hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const baseKey of SAFE_STDIO_BASE_ENV_KEYS) {
		const val = hostEnv[baseKey];
		if (typeof val === "string") {
			env[baseKey] = val;
		}
	}

	const allowedSet = new Set(grant.allowedEnvKeys);
	for (const [key, rawTemplateVal] of Object.entries(entry.envTemplate ?? {})) {
		const resolved = resolveApprovedTemplateValue(
			rawTemplateVal,
			allowedSet,
			hostEnv,
			`MCP "${entry.name}" env.${key}`,
		);
		if (resolved !== undefined) {
			env[key] = resolved;
		}
	}

	const declaredEnvKeys = new Set(entry.envKeys);
	for (const approvedKey of grant.allowedEnvKeys) {
		if (!declaredEnvKeys.has(approvedKey)) continue;
		if (env[approvedKey] !== undefined) continue;
		const val = hostEnv[approvedKey];
		if (typeof val === "string") {
			env[approvedKey] = val;
		}
	}

	return env;
}

export function buildSanitizedHttpHeaders(
	entry: EcosystemMcpServerEntry,
	grant: EcosystemTrustGrantRecord,
	hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const headers: Record<string, string> = {};
	const allowedSet = new Set(grant.allowedEnvKeys);
	for (const [key, rawTemplateVal] of Object.entries(entry.headerTemplate ?? {})) {
		const resolved = resolveApprovedTemplateValue(
			rawTemplateVal,
			allowedSet,
			hostEnv,
			`MCP "${entry.name}" header.${key}`,
		);
		if (resolved !== undefined) {
			headers[key] = resolved;
		}
	}
	return headers;
}

export function createEcosystemMcpTransportFactory(params: {
	trustedEntries: readonly EcosystemMcpServerEntry[];
	grantsById: ReadonlyMap<string, EcosystemTrustGrantRecord>;
	bundleRootsById: ReadonlyMap<string, string>;
	workspaceRoot: string;
	hostEnv?: NodeJS.ProcessEnv;
	onTransportCreated?: (transport: McpTransport) => void;
}): McpTransportFactory {
	const byName = new Map(params.trustedEntries.map((entry) => [entry.name, entry]));
	const hostEnv = params.hostEnv ?? process.env;

	return (mcpEntry) => {
		const record = byName.get(mcpEntry.name);
		if (!record) {
			throw new Error(`Refused to spawn untrusted MCP server "${mcpEntry.name}"`);
		}
		const grant = params.grantsById.get(record.id);
		if (!grant) {
			throw new Error(`Missing secondary confirmation trust grant for MCP server "${record.qualifiedName}"`);
		}
		const expectedBundleRev = record.bundleRevision ?? "";
		const grantedBundleRev = grant.bundleRevision ?? "";
		if (grant.launchSpecDigest !== record.launchSpecDigest || expectedBundleRev !== grantedBundleRev) {
			throw new Error(
				`MCP launch specification digest changed for "${record.qualifiedName}"; re-confirmation required`,
			);
		}

		let transport: McpTransport;
		if (record.transport === "http") {
			if (!record.url) {
				throw new Error(`MCP HTTP server "${record.qualifiedName}" is missing URL`);
			}
			const headers = buildSanitizedHttpHeaders(record, grant, hostEnv);
			transport = new StreamableHttpTransport({
				url: record.url,
				headers,
			});
		} else {
			if (!record.command) {
				throw new Error(`MCP stdio server "${record.qualifiedName}" is missing command`);
			}
			const baseDir =
				record.bundleId && params.bundleRootsById.has(record.bundleId)
					? (params.bundleRootsById.get(record.bundleId) as string)
					: params.workspaceRoot;
			const resolvedCwd = record.cwd ? resolve(baseDir, record.cwd) : baseDir;
			const sanitizedEnv = buildSanitizedChildEnv(record, grant, hostEnv);
			transport = new StdioTransport({
				command: record.command,
				args: record.args ?? [],
				cwd: resolvedCwd,
				env: sanitizedEnv,
				inheritEnv: false,
				stderr: "pipe",
			});
		}

		params.onTransportCreated?.(transport);
		return transport;
	};
}

export interface EcosystemSessionBundle {
	sdkSkills: Skill[];
	trustedMcpServers: EcosystemMcpServerEntry[];
	mcpToolAllowlistPatterns: string[];
	mcpPromptSummaryLines: string[];
	hasDeferredMcp: boolean;
	extensionFactories: ExtensionFactory[];
	closeTransports: () => Promise<void>;
}

export function buildEcosystemSessionBundle(params: {
	manifest: EcosystemManifest;
	store: EcosystemStore;
	permissionLevel: PermissionLevel;
	sessionDir: string;
	hostEnv?: NodeJS.ProcessEnv;
}): EcosystemSessionBundle {
	const sdkSkills = loadApprovedSdkSkills(params.manifest);
	const canMountMcp = params.permissionLevel === "read-write" || params.permissionLevel === "full-access";
	const noopClose = async () => {};

	if (!canMountMcp) {
		return {
			sdkSkills,
			trustedMcpServers: [],
			mcpToolAllowlistPatterns: [],
			mcpPromptSummaryLines: [],
			hasDeferredMcp: false,
			extensionFactories: [],
			closeTransports: noopClose,
		};
	}

	const grantsById = new Map<string, EcosystemTrustGrantRecord>();
	const trustedMcpServers: EcosystemMcpServerEntry[] = [];

	for (const server of params.manifest.mcpServers) {
		if (!server.enabled || server.trustStatus !== "trusted" || server.shadowedBy || server.exposure === "hidden") {
			continue;
		}
		const grant = params.store.getActiveTrustGrant(params.manifest.workspaceRoot, "mcp_server", server.id);
		if (!grant) continue;
		const expectedRev = server.bundleRevision ?? "";
		const grantedRev = grant.bundleRevision ?? "";
		if (grant.launchSpecDigest !== server.launchSpecDigest || expectedRev !== grantedRev) {
			continue;
		}
		grantsById.set(server.id, grant);
		trustedMcpServers.push(server);
	}

	trustedMcpServers.sort((a, b) => mcpNamespace(a.name).localeCompare(mcpNamespace(b.name)));

	if (trustedMcpServers.length === 0) {
		return {
			sdkSkills,
			trustedMcpServers: [],
			mcpToolAllowlistPatterns: [],
			mcpPromptSummaryLines: [],
			hasDeferredMcp: false,
			extensionFactories: [],
			closeTransports: noopClose,
		};
	}

	const hasDeferredMcp = trustedMcpServers.some((srv) => srv.exposure === "deferred");
	const mcpToolAllowlistPatterns = [
		...(hasDeferredMcp ? ["tool_search"] : []),
		"list_mcp_resources",
		"list_mcp_resource_templates",
		"read_mcp_resource",
		...trustedMcpServers.map((srv) => `mcp__${srv.name.replace(/[^A-Za-z0-9_]/gu, "_")}__*`),
	];
	const mcpPromptSummaryLines = trustedMcpServers
		.map((srv) => `- \`${mcpNamespace(srv.name)}\` (exposure: ${srv.exposure})`)
		.sort();

	const createdTransports = new Set<McpTransport>();
	const bundleRootsById = new Map(params.manifest.bundles.map((b) => [b.bundleId, b.stagedPath]));
	const registerExtension: ExtensionFactory = (pi) => {
		for (const srv of trustedMcpServers) {
			const exposure = srv.exposure === "direct" ? "direct" : "deferred";
			if (srv.transport === "http" && srv.url) {
				const cfg: McpServerConfig = {
					url: srv.url,
					exposure,
				};
				pi.registerMcpServer(srv.name, cfg);
			} else if (srv.command) {
				const baseDir =
					srv.bundleId && bundleRootsById.has(srv.bundleId)
						? (bundleRootsById.get(srv.bundleId) as string)
						: params.manifest.workspaceRoot;
				const resolvedCwd = srv.cwd ? resolve(baseDir, srv.cwd) : baseDir;
				const cfg: McpServerConfig = {
					command: srv.command,
					...(srv.args ? { args: [...srv.args] } : {}),
					cwd: resolvedCwd,
					env: {},
					exposure,
				};
				pi.registerMcpServer(srv.name, cfg);
			}
		}
	};

	const createTransport = createEcosystemMcpTransportFactory({
		trustedEntries: trustedMcpServers,
		grantsById,
		bundleRootsById,
		workspaceRoot: params.manifest.workspaceRoot,
		hostEnv: params.hostEnv,
		onTransportCreated: (transport) => {
			createdTransports.add(transport);
			transport.onClose(() => {
				createdTransports.delete(transport);
			});
		},
	});

	const mcpExtension = createMcpExtension({
		loadConfig: () => ({ servers: [], errors: [] }),
		createTransport,
		logPath: join(params.sessionDir, "mcp.log"),
		startupWaitMs: 5_000,
	});

	const closeTransports = async () => {
		const active = [...createdTransports];
		createdTransports.clear();
		await Promise.allSettled(active.map((t) => t.close()));
	};

	return {
		sdkSkills,
		trustedMcpServers,
		mcpToolAllowlistPatterns,
		mcpPromptSummaryLines,
		hasDeferredMcp,
		extensionFactories: [createToolSearchExtension(), registerExtension, mcpExtension],
		closeTransports,
	};
}
