import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectContextFiles, loadSkillsFromDir, type ResourceDiagnostic } from "@earendil-works/pi-coding-agent";
import { parse as parseYaml } from "yaml";
import type {
	EcosystemClientFormat,
	EcosystemCommandEntry,
	EcosystemDiagnostic,
	EcosystemHookEntry,
	EcosystemManifest,
	EcosystemMcpServerEntry,
	EcosystemPluginBundleRecord,
	EcosystemResourceOverride,
	EcosystemResourceScope,
	EcosystemRuleEntry,
	EcosystemSettingsRoots,
	EcosystemSkillEntry,
} from "../contracts/types.ts";
import { canonicalComparePath } from "../workspace/path-guard.ts";
import { type EcosystemStore, evaluateMcpTrustStatus } from "./ecosystem-store.ts";
import { validateBundleRelativePath } from "./import-bundle.ts";
import { mergeMcpServersByPrecedence, parseCodexTomlMcpServers, parseJsonMcpConfig } from "./mcp-config.ts";

export const MAX_RULE_BYTES = 32 * 1024;
export const MAX_CONTEXT_ENVELOPE_BYTES = 96 * 1024;

export const RESERVED_COMMAND_ALIASES: ReadonlySet<string> = new Set([
	"compact",
	"clear",
	"help",
	"mcp",
	"model",
	"settings",
	"status",
	"abort",
	"rewind",
]);

const SUPPORTED_HOOK_EVENTS = new Map<string, string>([
	["sessionstart", "SessionStart"],
	["session_start", "SessionStart"],
	["stop", "Stop"],
	["turnend", "TurnEnd"],
	["turn_end", "TurnEnd"],
]);

const SUPPORTED_MDC_KEYS = new Set(["alwaysApply", "globs", "description"]);

function sha256Hex(bufOrText: Buffer | string): string {
	return typeof bufOrText === "string"
		? createHash("sha256").update(bufOrText, "utf8").digest("hex")
		: createHash("sha256").update(bufOrText).digest("hex");
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function canonicalFileKey(filePath: string): string {
	const abs = resolve(filePath);
	try {
		return canonicalComparePath(realpathSync.native(abs));
	} catch {
		return canonicalComparePath(abs);
	}
}

function splitFrontmatter(text: string): { frontmatterRaw?: string; body: string } {
	const normalized = stripBom(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	if (!normalized.startsWith("---\n")) {
		return { body: normalized };
	}
	const endIdx = normalized.indexOf("\n---", 4);
	if (endIdx < 0) {
		return { body: normalized };
	}
	const afterClose = normalized.slice(endIdx + 4);
	const body = afterClose.startsWith("\n") ? afterClose.slice(1) : afterClose;
	return {
		frontmatterRaw: normalized.slice(4, endIdx),
		body,
	};
}

function normalizeGlobsValue(raw: unknown, sourcePath: string, diagnostics: EcosystemDiagnostic[]): string[] {
	if (raw === undefined || raw === null) return [];
	const items: string[] = [];
	if (typeof raw === "string") {
		for (const part of raw.split(",")) {
			const trimmed = part.trim();
			if (trimmed) items.push(trimmed);
		}
	} else if (Array.isArray(raw)) {
		for (const elem of raw) {
			if (typeof elem !== "string" || !elem.trim()) {
				diagnostics.push({
					severity: "warning",
					code: "RULE_INVALID_GLOB",
					message: `Ignored non-string or empty glob entry in ${sourcePath}`,
					sourcePath,
				});
				continue;
			}
			items.push(elem.trim());
		}
	} else {
		diagnostics.push({
			severity: "warning",
			code: "RULE_INVALID_GLOB",
			message: `Ignored malformed "globs" frontmatter in ${sourcePath}`,
			sourcePath,
		});
		return [];
	}

	const valid: string[] = [];
	for (const g of items) {
		const norm = g.replaceAll("\\", "/");
		if (norm.startsWith("/") || /^[A-Za-z]:/u.test(norm) || norm.split("/").includes("..")) {
			diagnostics.push({
				severity: "warning",
				code: "RULE_UNSAFE_GLOB",
				message: `Ignored unsafe glob "${g}" in ${sourcePath}`,
				sourcePath,
			});
			continue;
		}
		valid.push(norm);
	}
	return valid;
}

function walkSortedFiles(rootDir: string, maxDepth = 4): string[] {
	const out: string[] = [];
	if (!existsSync(rootDir)) return out;
	const rootStat = lstatSync(rootDir);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return out;

	const visit = (dir: string, depth: number): void => {
		if (depth > maxDepth) return;
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const ent of entries) {
			const abs = join(dir, ent.name);
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				if (ent.name === ".git" || ent.name === "node_modules") continue;
				visit(abs, depth + 1);
			} else if (st.isFile()) {
				out.push(abs);
			}
		}
	};
	visit(rootDir, 0);
	return out;
}

function readBundlePluginManifest(bundleRoot: string): {
	skillsDirs?: string[];
	commandsDirs?: string[];
	mcpFiles?: string[];
	hookFiles?: string[];
	diagnostics: EcosystemDiagnostic[];
} {
	const diagnostics: EcosystemDiagnostic[] = [];
	const manifestPath = join(bundleRoot, ".claude-plugin", "plugin.json");
	if (!existsSync(manifestPath)) {
		return { diagnostics };
	}
	try {
		const raw = JSON.parse(stripBom(readFileSync(manifestPath, "utf8"))) as Record<string, unknown>;
		const toRelList = (val: unknown, fallback: string[]): string[] | undefined => {
			if (val === undefined) return undefined;
			const list = typeof val === "string" ? [val] : Array.isArray(val) ? val : fallback;
			const out: string[] = [];
			for (const item of list) {
				if (typeof item !== "string") continue;
				const trimmed = item.trim().replace(/^\.\//u, "");
				if (trimmed === "." || trimmed === "") {
					out.push(".");
				} else {
					try {
						out.push(validateBundleRelativePath(trimmed));
					} catch (err) {
						diagnostics.push({
							severity: "warning",
							code: "PLUGIN_MANIFEST_INVALID_PATH",
							message: `Ignored invalid declared path "${item}" in plugin.json: ${err instanceof Error ? err.message : String(err)}`,
							sourcePath: manifestPath,
						});
					}
				}
			}
			return out;
		};
		return {
			skillsDirs: toRelList(raw.skills, ["skills"]),
			commandsDirs: toRelList(raw.commands, ["commands"]),
			mcpFiles: toRelList(raw.mcpServers, [".mcp.json"]),
			hookFiles: toRelList(raw.hooks, ["hooks/hooks.json"]),
			diagnostics,
		};
	} catch (err) {
		diagnostics.push({
			severity: "warning",
			code: "PLUGIN_MANIFEST_PARSE_ERROR",
			message: `Malformed plugin.json: ${err instanceof Error ? err.message : String(err)}`,
			sourcePath: manifestPath,
		});
		return { diagnostics };
	}
}

function detectExecutableTemplateLine(templateBody: string): { line: number; snippet: string } | undefined {
	const lines = templateBody.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const lineText = lines[i];
		if (
			/!`[^`]+`/u.test(lineText) ||
			/\$\([^)\n]+\)/u.test(lineText) ||
			/^\s*!(?:shell|bash|sh|pwsh|powershell|cmd)\b/iu.test(lineText)
		) {
			return { line: i + 1, snippet: lineText.trim().slice(0, 80) };
		}
	}
	return undefined;
}

function mapSdkSkillDiagnostic(diag: ResourceDiagnostic, fallbackPath: string): EcosystemDiagnostic {
	return {
		severity: diag.type === "error" ? "error" : "warning",
		code: diag.type === "collision" ? "SDK_SKILL_COLLISION" : "SDK_SKILL_DIAGNOSTIC",
		message: diag.message,
		sourcePath: diag.path ?? fallbackPath,
		component: diag.collision?.name,
	};
}

export interface EcosystemRegistryOptions {
	store: EcosystemStore;
	bundlesRoot: string;
	userHomeDir?: string;
	includeBuiltinEcosystem?: boolean;
}

const builtinSkillsDir = ["../../builtin-ecosystem/skills", "../builtin-ecosystem/skills"]
	.map((path) => fileURLToPath(new URL(path, import.meta.url)))
	.find((path) => existsSync(path));

export class EcosystemRegistry {
	includeUserLocalEcosystem = true;
	private readonly store: EcosystemStore;
	private readonly bundlesRoot: string;
	private readonly defaultUserHomeDir: string;
	private readonly includeBuiltinEcosystem?: boolean;

	constructor(options: EcosystemRegistryOptions) {
		this.store = options.store;
		this.bundlesRoot = resolve(options.bundlesRoot);
		this.includeBuiltinEcosystem = options.includeBuiltinEcosystem;
		this.defaultUserHomeDir = options.userHomeDir ? resolve(options.userHomeDir) : homedir();
	}

	resolve(params: {
		workspaceId: string;
		workspaceRoot: string;
		settings?: EcosystemSettingsRoots;
		userHomeDir?: string;
		builtinOnly?: boolean;
	}): EcosystemManifest {
		const workspaceRoot = resolve(params.workspaceRoot);
		const userHome = params.userHomeDir ? resolve(params.userHomeDir) : this.defaultUserHomeDir;
		// Explicit discovery roots historically select exactly those sources.
		const settings: EcosystemSettingsRoots = {
			includeBuiltinEcosystem: this.includeBuiltinEcosystem ?? params.settings === undefined,
			...params.settings,
			...(!this.includeUserLocalEcosystem ? { includeUserCodexSkills: false, includeUserClaudeConfig: false } : {}),
		};
		const diagnostics: EcosystemDiagnostic[] = [];

		const overrides = this.store.listOverrides(workspaceRoot);
		const overrideMap = new Map<string, EcosystemResourceOverride>(overrides.map((o) => [o.resourceId, o]));

		const storedBundles = params.builtinOnly ? [] : this.store.listBundles(workspaceRoot);
		const bundles: EcosystemPluginBundleRecord[] = storedBundles.map((b) => {
			const ov = overrideMap.get(`plugin:${b.bundleId}`);
			return {
				...b,
				enabled: ov?.enabled ?? b.enabled,
			};
		});
		const enabledBundles = bundles.filter((b) => b.enabled && existsSync(b.stagedPath));

		// 1. Rules discovery across user/bundle/project layers
		const rules = params.builtinOnly
			? []
			: this.resolveRules(workspaceRoot, enabledBundles, overrideMap, diagnostics);

		// 2. Skills discovery via SDK on approved roots ONLY
		const skills = this.resolveSkills(
			workspaceRoot,
			userHome,
			params.builtinOnly
				? {
						includeBuiltinEcosystem: settings.includeBuiltinEcosystem,
						includeUserClaudeConfig: false,
						includeUserCodexSkills: false,
					}
				: settings,
			enabledBundles,
			overrideMap,
			diagnostics,
			params.builtinOnly,
		);

		// 3. Commands discovery & alias reservation
		const commands = params.builtinOnly
			? []
			: this.resolveCommands(workspaceRoot, enabledBundles, overrideMap, diagnostics);

		// 4. MCP servers normalization, precedence merge, and SQLite trust status evaluation
		const mcpServers = params.builtinOnly
			? []
			: this.resolveMcpServers(workspaceRoot, userHome, settings, enabledBundles, overrideMap, diagnostics);

		// 5. Hooks parsing (static notifications/text only; executable/http disabled on Windows)
		const hooks = params.builtinOnly
			? []
			: this.resolveHooks(workspaceRoot, enabledBundles, overrideMap, diagnostics);

		const revisionPayload = {
			bundles: bundles.map((b) => ({ bundleId: b.bundleId, revision: b.revision, enabled: b.enabled })),
			rules: rules.map((r) => ({
				id: r.id,
				qualifiedName: r.qualifiedName,
				contentDigest: r.contentDigest,
				enabled: r.enabled,
				oversized: r.oversized,
			})),
			skills: skills.map((s) => ({
				id: s.id,
				qualifiedName: s.qualifiedName,
				contentDigest: s.contentDigest,
				enabled: s.enabled,
			})),
			commands: commands.map((c) => ({
				id: c.id,
				qualifiedName: c.qualifiedName,
				shortAlias: c.shortAlias ?? null,
				contentDigest: c.contentDigest,
				enabled: c.enabled,
				trustStatus: c.trustStatus,
			})),
			mcpServers: mcpServers.map((m) => ({
				id: m.id,
				qualifiedName: m.qualifiedName,
				launchSpecDigest: m.launchSpecDigest,
				exposure: m.exposure,
				enabled: m.enabled,
				trustStatus: m.trustStatus,
				shadowedBy: m.shadowedBy ?? null,
			})),
			hooks: hooks.map((h) => ({
				id: h.id,
				qualifiedName: h.qualifiedName,
				contentDigest: h.contentDigest,
				enabled: h.enabled,
				trustStatus: h.trustStatus,
			})),
		};

		const manifest: EcosystemManifest = {
			revision: sha256Hex(JSON.stringify(revisionPayload)),
			workspaceId: params.workspaceId,
			workspaceRoot,
			resolvedAt: new Date().toISOString(),
			bundles,
			skills,
			rules,
			commands,
			mcpServers,
			hooks,
			diagnostics,
		};

		this.store.saveManifestCache(manifest);
		return manifest;
	}

	private buildRuleEntry(params: {
		filePath: string;
		rawContent: string;
		format: EcosystemClientFormat;
		scope: EcosystemResourceScope;
		qualifiedName: string;
		alwaysApplyDefault: boolean;
		parseMdcFrontmatter: boolean;
		bundleId?: string;
		overrideMap: Map<string, EcosystemResourceOverride>;
	}): EcosystemRuleEntry {
		const ruleDiags: EcosystemDiagnostic[] = [];
		const bufBytes = Buffer.byteLength(params.rawContent, "utf8");
		const contentDigest = sha256Hex(params.rawContent);
		const canonicalPath = canonicalFileKey(params.filePath);
		const oversized = bufBytes > MAX_RULE_BYTES;

		let alwaysApply = params.alwaysApplyDefault;
		let globs: string[] = [];
		let description: string | undefined;

		if (oversized) {
			ruleDiags.push({
				severity: "warning",
				code: "RULE_OVERSIZED",
				message: `Skipped rule "${params.qualifiedName}" (${bufBytes} bytes exceeds ${MAX_RULE_BYTES} byte limit)`,
				sourcePath: params.filePath,
				component: params.qualifiedName,
			});
		} else if (params.parseMdcFrontmatter) {
			const { frontmatterRaw } = splitFrontmatter(params.rawContent);
			if (frontmatterRaw !== undefined) {
				try {
					const parsed = parseYaml(frontmatterRaw) as unknown;
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						const obj = parsed as Record<string, unknown>;
						for (const key of Object.keys(obj)) {
							if (!SUPPORTED_MDC_KEYS.has(key)) {
								ruleDiags.push({
									severity: "warning",
									code: "RULE_UNKNOWN_FRONTMATTER_KEY",
									message: `Ignored unsupported .mdc frontmatter key "${key}"`,
									sourcePath: params.filePath,
									component: params.qualifiedName,
								});
							}
						}
						if (typeof obj.alwaysApply === "boolean") {
							alwaysApply = obj.alwaysApply;
						}
						globs = normalizeGlobsValue(obj.globs, params.filePath, ruleDiags);
						if (typeof obj.description === "string" && obj.description.trim()) {
							description = obj.description.trim();
						}
					}
				} catch (err) {
					ruleDiags.push({
						severity: "warning",
						code: "RULE_FRONTMATTER_PARSE_ERROR",
						message: `Invalid YAML frontmatter in ${params.filePath}: ${err instanceof Error ? err.message : String(err)}`,
						sourcePath: params.filePath,
						component: params.qualifiedName,
					});
				}
			}
		}

		const id = `rule:${params.qualifiedName}`;
		const ov = params.overrideMap.get(id);
		return {
			id,
			qualifiedName: params.qualifiedName,
			kind: "rule",
			format: params.format,
			scope: params.scope,
			sourcePath: params.filePath,
			canonicalPath,
			contentDigest,
			byteLength: bufBytes,
			alwaysApply,
			globs,
			...(description ? { description } : {}),
			enabled: oversized ? false : (ov?.enabled ?? true),
			oversized,
			...(params.bundleId ? { bundleId: params.bundleId } : {}),
			diagnostics: ruleDiags,
		};
	}

	private resolveRules(
		workspaceRoot: string,
		enabledBundles: readonly EcosystemPluginBundleRecord[],
		overrideMap: Map<string, EcosystemResourceOverride>,
		diagnostics: EcosystemDiagnostic[],
	): EcosystemRuleEntry[] {
		const rawRules: EcosystemRuleEntry[] = [];

		// Layer: bundle
		for (const bundle of enabledBundles) {
			const candidates: string[] = [];
			for (const name of ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md", ".cursorrules"]) {
				const p = join(bundle.stagedPath, name);
				if (existsSync(p)) candidates.push(p);
			}
			for (const dirName of ["rules", ".cursor/rules"]) {
				const dir = join(bundle.stagedPath, ...dirName.split("/"));
				for (const f of walkSortedFiles(dir, 3)) {
					if (f.endsWith(".mdc") || f.endsWith(".md")) candidates.push(f);
				}
			}
			for (const filePath of candidates) {
				const rel = relative(bundle.stagedPath, filePath).replaceAll("\\", "/");
				const isMdc = filePath.endsWith(".mdc");
				const entry = this.buildRuleEntry({
					filePath,
					rawContent: readFileSync(filePath, "utf8"),
					format: bundle.format,
					scope: "bundle",
					qualifiedName: `bundle:${bundle.bundleId}:${rel}`,
					alwaysApplyDefault: !isMdc,
					parseMdcFrontmatter: isMdc,
					bundleId: bundle.bundleId,
					overrideMap,
				});
				rawRules.push(entry);
				diagnostics.push(...entry.diagnostics);
			}
		}

		// Layer: project — reuse SDK loadProjectContextFiles within workspace/repo boundaries.
		const isolatedAgentDir = join(this.bundlesRoot, "__isolated_no_global_agent");
		const sdkContextFiles = loadProjectContextFiles({ cwd: workspaceRoot, agentDir: isolatedAgentDir });
		let repoBoundary = workspaceRoot;
		let probeDir = workspaceRoot;
		for (;;) {
			if (existsSync(join(probeDir, ".git"))) {
				repoBoundary = probeDir;
				break;
			}
			const parentDir = dirname(probeDir);
			if (parentDir === probeDir) break;
			probeDir = parentDir;
		}
		const canonicalBoundary = canonicalFileKey(repoBoundary);
		const boundaryPrefix = canonicalBoundary.endsWith(sep) ? canonicalBoundary : `${canonicalBoundary}${sep}`;
		for (const ctxFile of sdkContextFiles) {
			const ctxCanonDir = canonicalFileKey(dirname(ctxFile.path));
			if (ctxCanonDir !== canonicalBoundary && !ctxCanonDir.startsWith(boundaryPrefix)) {
				continue;
			}
			const rel = relative(workspaceRoot, ctxFile.path).replaceAll("\\", "/");
			const relLabel = rel && !rel.startsWith("..") ? rel : basename(ctxFile.path);
			const isClaude = basename(ctxFile.path).toUpperCase().startsWith("CLAUDE");
			const entry = this.buildRuleEntry({
				filePath: ctxFile.path,
				rawContent: ctxFile.content,
				format: isClaude ? "claude-plugin" : "codex",
				scope: "project",
				qualifiedName: `project:${relLabel}`,
				alwaysApplyDefault: true,
				parseMdcFrontmatter: false,
				overrideMap,
			});
			rawRules.push(entry);
			diagnostics.push(...entry.diagnostics);
		}

		const cursorLegacy = join(workspaceRoot, ".cursorrules");
		if (existsSync(cursorLegacy) && lstatSync(cursorLegacy).isFile()) {
			const entry = this.buildRuleEntry({
				filePath: cursorLegacy,
				rawContent: readFileSync(cursorLegacy, "utf8"),
				format: "cursor",
				scope: "project",
				qualifiedName: "project:.cursorrules",
				alwaysApplyDefault: true,
				parseMdcFrontmatter: false,
				overrideMap,
			});
			rawRules.push(entry);
			diagnostics.push(...entry.diagnostics);
		}

		const cursorRulesDir = join(workspaceRoot, ".cursor", "rules");
		for (const filePath of walkSortedFiles(cursorRulesDir, 3)) {
			if (!filePath.endsWith(".mdc") && !filePath.endsWith(".md")) continue;
			const rel = relative(workspaceRoot, filePath).replaceAll("\\", "/");
			const isMdc = filePath.endsWith(".mdc");
			const entry = this.buildRuleEntry({
				filePath,
				rawContent: readFileSync(filePath, "utf8"),
				format: "cursor",
				scope: "project",
				qualifiedName: `project:${rel}`,
				alwaysApplyDefault: !isMdc,
				parseMdcFrontmatter: isMdc,
				overrideMap,
			});
			rawRules.push(entry);
			diagnostics.push(...entry.diagnostics);
		}

		// Order layers user -> bundle -> project and deduplicate by canonicalPath or identical contentDigest.
		const layerRank: Record<EcosystemResourceScope, number> = { user: 1, bundle: 2, project: 3, settings: 4 };
		const sorted = [...rawRules].sort((a, b) => {
			const r = layerRank[a.scope] - layerRank[b.scope];
			return r !== 0 ? r : a.qualifiedName.localeCompare(b.qualifiedName);
		});
		const seenPaths = new Set<string>();
		const seenDigests = new Set<string>();
		const deduped: EcosystemRuleEntry[] = [];
		for (const rule of sorted) {
			if (seenPaths.has(rule.canonicalPath) || seenDigests.has(rule.contentDigest)) {
				continue;
			}
			seenPaths.add(rule.canonicalPath);
			seenDigests.add(rule.contentDigest);
			deduped.push(rule);
		}
		return deduped;
	}

	private resolveSkills(
		workspaceRoot: string,
		userHome: string,
		settings: EcosystemSettingsRoots,
		enabledBundles: readonly EcosystemPluginBundleRecord[],
		overrideMap: Map<string, EcosystemResourceOverride>,
		diagnostics: EcosystemDiagnostic[],
		builtinOnly = false,
	): EcosystemSkillEntry[] {
		const scanSpecs: Array<{
			dir: string;
			sdkSource: "project" | "user" | "path";
			format: EcosystemClientFormat;
			scope: EcosystemResourceScope;
			prefix: string;
			bundleId?: string;
		}> = [];

		if (settings.includeUserClaudeConfig !== false) {
			scanSpecs.push({
				dir: join(userHome, ".claude", "skills"),
				sdkSource: "user",
				format: "claude-user",
				scope: "user",
				prefix: "user:claude",
			});
		}
		if (settings.includeUserCodexSkills !== false) {
			scanSpecs.push({
				dir: join(userHome, ".codex", "skills"),
				sdkSource: "user",
				format: "codex",
				scope: "user",
				prefix: "user:codex",
			});
		}

		for (const rawSelected of settings.selectedGeminiDirs ?? []) {
			if (!rawSelected.trim()) continue;
			const resolvedDir = resolve(rawSelected);
			if (!existsSync(resolvedDir)) {
				diagnostics.push({
					severity: "warning",
					code: "GEMINI_SKILL_DIR_MISSING",
					message: `Selected Gemini/Antigravity skills directory does not exist: ${resolvedDir}`,
					sourcePath: resolvedDir,
				});
				continue;
			}
			if (lstatSync(resolvedDir).isSymbolicLink()) {
				diagnostics.push({
					severity: "warning",
					code: "GEMINI_SKILL_DIR_SYMLINK",
					message: `Ignored symlinked Gemini/Antigravity skills directory: ${resolvedDir}`,
					sourcePath: resolvedDir,
				});
				continue;
			}
			scanSpecs.push({
				dir: resolvedDir,
				sdkSource: "user",
				format: "gemini-antigravity",
				scope: "user",
				prefix: `user:gemini:${basename(resolvedDir)}`,
			});
		}

		for (const bundle of enabledBundles) {
			const manifestInfo = readBundlePluginManifest(bundle.stagedPath);
			diagnostics.push(...manifestInfo.diagnostics);
			const relSkillDirs = manifestInfo.skillsDirs ?? ["skills", ".cursor/skills", ".agents/skills"];
			for (const relDir of relSkillDirs) {
				const absDir = relDir === "." ? bundle.stagedPath : join(bundle.stagedPath, relDir);
				if (existsSync(absDir)) {
					scanSpecs.push({
						dir: absDir,
						sdkSource: "path",
						format: bundle.format,
						scope: "bundle",
						prefix: `bundle:${bundle.bundleId}`,
						bundleId: bundle.bundleId,
					});
				}
			}
			if (existsSync(join(bundle.stagedPath, "SKILL.md")) && !relSkillDirs.includes(".")) {
				scanSpecs.push({
					dir: bundle.stagedPath,
					sdkSource: "path",
					format: bundle.format,
					scope: "bundle",
					prefix: `bundle:${bundle.bundleId}`,
					bundleId: bundle.bundleId,
				});
			}
		}

		if (!builtinOnly)
			for (const [subDir, fmt, tag] of [
				[".agents/skills", "codex", "agents"],
				[".cursor/skills", "cursor", "cursor"],
				[".claude/skills", "claude-plugin", "claude"],
			] as const) {
				scanSpecs.push({
					dir: join(workspaceRoot, ...subDir.split("/")),
					sdkSource: "project",
					format: fmt,
					scope: "project",
					prefix: `project:${tag}`,
				});
			}

		if (this.includeBuiltinEcosystem !== false && settings.includeBuiltinEcosystem && builtinSkillsDir) {
			scanSpecs.push({
				dir: builtinSkillsDir,
				sdkSource: "path",
				format: "rts-native",
				scope: "bundle",
				prefix: "builtin",
			});
		}

		const seenKeys = new Set<string>();
		const result: EcosystemSkillEntry[] = [];

		for (const spec of scanSpecs) {
			if (!existsSync(spec.dir)) continue;
			const loaded = loadSkillsFromDir({ dir: spec.dir, source: spec.sdkSource });
			for (const d of loaded.diagnostics) {
				diagnostics.push(mapSdkSkillDiagnostic(d, spec.dir));
			}
			for (const sk of loaded.skills.sort((a, b) => a.name.localeCompare(b.name))) {
				const canonicalPath = canonicalFileKey(sk.filePath);
				if (seenKeys.has(canonicalPath)) continue;
				seenKeys.add(canonicalPath);

				const contentDigest = sha256Hex(readFileSync(sk.filePath));
				const qualifiedName = `${spec.prefix}:${sk.name}`;
				const id = `skill:${qualifiedName}`;
				const ov = overrideMap.get(id);
				result.push({
					id,
					qualifiedName,
					name: sk.name,
					description: sk.description,
					kind: "skill",
					format: spec.format,
					scope: spec.scope,
					sourcePath: sk.filePath,
					baseDir: sk.baseDir,
					canonicalPath,
					contentDigest,
					disableModelInvocation: sk.disableModelInvocation,
					enabled: ov?.enabled ?? true,
					...(spec.bundleId ? { bundleId: spec.bundleId } : {}),
					diagnostics: [],
				});
			}
		}

		return result;
	}

	private resolveCommands(
		workspaceRoot: string,
		enabledBundles: readonly EcosystemPluginBundleRecord[],
		overrideMap: Map<string, EcosystemResourceOverride>,
		diagnostics: EcosystemDiagnostic[],
	): EcosystemCommandEntry[] {
		const rawEntries: Array<{
			name: string;
			qualifiedName: string;
			format: EcosystemClientFormat;
			scope: EcosystemResourceScope;
			filePath: string;
			bundleId?: string;
		}> = [];

		for (const bundle of enabledBundles) {
			const manifestInfo = readBundlePluginManifest(bundle.stagedPath);
			const cmdDirs = manifestInfo.commandsDirs ?? ["commands", ".cursor/commands", ".claude/commands"];
			for (const relDir of cmdDirs) {
				const absDir = join(bundle.stagedPath, relDir);
				for (const f of walkSortedFiles(absDir, 3)) {
					if (!f.endsWith(".md")) continue;
					const cmdName = basename(f, ".md").trim();
					rawEntries.push({
						name: cmdName,
						qualifiedName: `${bundle.bundleId}:${cmdName}`,
						format: bundle.format,
						scope: "bundle",
						filePath: f,
						bundleId: bundle.bundleId,
					});
				}
			}
		}

		for (const [relDir, fmt] of [
			[".cursor/commands", "cursor"],
			[".claude/commands", "claude-plugin"],
		] as const) {
			const absDir = join(workspaceRoot, ...relDir.split("/"));
			for (const f of walkSortedFiles(absDir, 3)) {
				if (!f.endsWith(".md")) continue;
				const cmdName = basename(f, ".md").trim();
				rawEntries.push({
					name: cmdName,
					qualifiedName: `project:${cmdName}`,
					format: fmt,
					scope: "project",
					filePath: f,
				});
			}
		}

		const aliasCounts = new Map<string, number>();
		for (const item of rawEntries) {
			aliasCounts.set(item.name, (aliasCounts.get(item.name) ?? 0) + 1);
		}

		const commands: EcosystemCommandEntry[] = [];
		const seenCanonical = new Set<string>();

		for (const item of rawEntries) {
			const canonicalPath = canonicalFileKey(item.filePath);
			if (seenCanonical.has(canonicalPath)) continue;
			seenCanonical.add(canonicalPath);

			const rawText = readFileSync(item.filePath, "utf8");
			const { frontmatterRaw, body } = splitFrontmatter(rawText);
			let description: string | undefined;
			if (frontmatterRaw) {
				try {
					const fm = parseYaml(frontmatterRaw) as Record<string, unknown> | null;
					if (fm && typeof fm.description === "string" && fm.description.trim()) {
						description = fm.description.trim();
					}
				} catch {
					// Ignore non-YAML frontmatter in command description extraction.
				}
			}

			const cmdDiags: EcosystemDiagnostic[] = [];
			const execHit = detectExecutableTemplateLine(body);
			let executableRisk = false;
			if (execHit) {
				executableRisk = true;
				cmdDiags.push({
					severity: "error",
					code: "COMMAND_EXECUTABLE_TEMPLATE_UNSUPPORTED",
					message: `Disabled command "${item.qualifiedName}": shell substitution or executable directive is not supported (${execHit.snippet})`,
					sourcePath: item.filePath,
					line: execHit.line,
					component: item.qualifiedName,
				});
			}

			let shortAlias: string | undefined;
			if (RESERVED_COMMAND_ALIASES.has(item.name.toLowerCase())) {
				cmdDiags.push({
					severity: "info",
					code: "COMMAND_ALIAS_RESERVED",
					message: `Command "${item.qualifiedName}" short alias "/${item.name}" is reserved; use "/${item.qualifiedName}"`,
					sourcePath: item.filePath,
					component: item.qualifiedName,
				});
			} else if ((aliasCounts.get(item.name) ?? 0) > 1) {
				cmdDiags.push({
					severity: "info",
					code: "COMMAND_ALIAS_AMBIGUOUS",
					message: `Short alias "/${item.name}" is ambiguous across sources; use "/${item.qualifiedName}"`,
					sourcePath: item.filePath,
					component: item.qualifiedName,
				});
			} else if (!executableRisk) {
				shortAlias = item.name;
			}

			const id = `command:${item.qualifiedName}`;
			const ov = overrideMap.get(id);
			const entry: EcosystemCommandEntry = {
				id,
				qualifiedName: item.qualifiedName,
				...(shortAlias ? { shortAlias } : {}),
				name: item.name,
				...(description ? { description } : {}),
				kind: "command",
				format: item.format,
				scope: item.scope,
				sourcePath: item.filePath,
				canonicalPath,
				contentDigest: sha256Hex(rawText),
				template: body,
				executableRisk,
				enabled: executableRisk ? false : (ov?.enabled ?? true),
				trustStatus: executableRisk ? "unsupported" : "auto_safe",
				...(item.bundleId ? { bundleId: item.bundleId } : {}),
				diagnostics: cmdDiags,
			};
			diagnostics.push(...cmdDiags);
			commands.push(entry);
		}

		return commands;
	}

	private resolveMcpServers(
		workspaceRoot: string,
		userHome: string,
		settings: EcosystemSettingsRoots,
		enabledBundles: readonly EcosystemPluginBundleRecord[],
		overrideMap: Map<string, EcosystemResourceOverride>,
		diagnostics: EcosystemDiagnostic[],
	): EcosystemMcpServerEntry[] {
		const rawServers: EcosystemMcpServerEntry[] = [];

		// Settings explicit MCP entries
		if (settings.explicitMcpServers && Object.keys(settings.explicitMcpServers).length > 0) {
			const res = parseJsonMcpConfig(JSON.stringify({ mcpServers: settings.explicitMcpServers }), "<settings>", {
				format: "rts-native",
				scope: "settings",
				workspaceRoot,
			});
			diagnostics.push(...res.diagnostics);
			rawServers.push(...res.servers);
		}

		// Project MCP JSON files
		for (const [relPath, fmt] of [
			[".mcp.json", "claude-plugin"],
			[".cursor/mcp.json", "cursor"],
		] as const) {
			const absPath = join(workspaceRoot, ...relPath.split("/"));
			if (!existsSync(absPath) || !lstatSync(absPath).isFile()) continue;
			const res = parseJsonMcpConfig(readFileSync(absPath, "utf8"), absPath, {
				format: fmt,
				scope: "project",
				workspaceRoot,
			});
			diagnostics.push(...res.diagnostics);
			rawServers.push(...res.servers);
		}

		// Enabled bundle MCP configs
		for (const bundle of enabledBundles) {
			const manifestInfo = readBundlePluginManifest(bundle.stagedPath);
			const mcpFiles = manifestInfo.mcpFiles ?? [".mcp.json", ".cursor/mcp.json"];
			for (const relMcp of mcpFiles) {
				const absMcp = join(bundle.stagedPath, relMcp);
				if (!existsSync(absMcp) || !lstatSync(absMcp).isFile()) continue;
				const res = parseJsonMcpConfig(readFileSync(absMcp, "utf8"), absMcp, {
					format: bundle.format,
					scope: "bundle",
					workspaceRoot: bundle.stagedPath,
					bundleId: bundle.bundleId,
					bundleRevision: bundle.revision,
				});
				diagnostics.push(...res.diagnostics);
				rawServers.push(...res.servers);
			}
		}

		// User Claude ~/.claude.json
		if (settings.includeUserClaudeConfig !== false) {
			const claudeJsonPath = join(userHome, ".claude.json");
			if (existsSync(claudeJsonPath) && lstatSync(claudeJsonPath).isFile()) {
				const res = parseJsonMcpConfig(readFileSync(claudeJsonPath, "utf8"), claudeJsonPath, {
					format: "claude-user",
					scope: "user",
					workspaceRoot,
					claudeUserMode: true,
				});
				diagnostics.push(...res.diagnostics);
				rawServers.push(...res.servers);
			}
		}

		// User Codex ~/.codex/config.toml
		if (settings.includeUserCodexSkills !== false) {
			const codexTomlPath = join(userHome, ".codex", "config.toml");
			if (existsSync(codexTomlPath) && lstatSync(codexTomlPath).isFile()) {
				const res = parseCodexTomlMcpServers(readFileSync(codexTomlPath, "utf8"), codexTomlPath, workspaceRoot);
				diagnostics.push(...res.diagnostics);
				rawServers.push(...res.servers);
			}
		}

		const merged = mergeMcpServersByPrecedence(rawServers);
		const evaluated: EcosystemMcpServerEntry[] = [];

		for (const srv of merged) {
			const activeGrant = this.store.getActiveTrustGrant(workspaceRoot, "mcp_server", srv.id);
			const ov = overrideMap.get(srv.id);
			const trustEval = evaluateMcpTrustStatus({ entry: srv, activeGrant, override: ov });
			const nextEntry: EcosystemMcpServerEntry = {
				...srv,
				trustStatus: trustEval.trustStatus,
				enabled: trustEval.enabled,
				exposure: trustEval.exposure,
			};
			if (srv.shadowedBy) {
				diagnostics.push(srv.diagnostics[srv.diagnostics.length - 1]);
			}
			evaluated.push(nextEntry);
		}

		return evaluated;
	}

	private parseHooksFile(params: {
		sourcePath: string;
		hooksMap: Record<string, unknown>;
		format: EcosystemClientFormat;
		scope: EcosystemResourceScope;
		workspaceRoot: string;
		bundleId?: string;
		overrideMap: Map<string, EcosystemResourceOverride>;
		diagnostics: EcosystemDiagnostic[];
	}): EcosystemHookEntry[] {
		const entries: EcosystemHookEntry[] = [];
		const sortedEvents = Object.keys(params.hooksMap).sort((a, b) => a.localeCompare(b));

		for (const rawEvent of sortedEvents) {
			const groupVal = params.hooksMap[rawEvent];
			if (!Array.isArray(groupVal)) continue;
			const normalizedEvent = SUPPORTED_HOOK_EVENTS.get(rawEvent.toLowerCase());

			let hookIdx = 0;
			const leafActions: Array<{ raw: Record<string, unknown>; matcher?: string }> = [];
			for (const item of groupVal) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const rec = item as Record<string, unknown>;
				if (Array.isArray(rec.hooks)) {
					const matcher = typeof rec.matcher === "string" ? rec.matcher : undefined;
					for (const nested of rec.hooks) {
						if (nested && typeof nested === "object" && !Array.isArray(nested)) {
							leafActions.push({ raw: nested as Record<string, unknown>, matcher });
						}
					}
				} else {
					leafActions.push({ raw: rec });
				}
			}

			for (const { raw } of leafActions) {
				hookIdx += 1;
				const rawType = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "unknown";
				const qualifiedName = params.bundleId
					? `bundle:${params.bundleId}:${rawEvent}:${hookIdx}`
					: `project:${rawEvent}:${hookIdx}`;
				const id = `hook:${qualifiedName}`;
				const contentDigest = sha256Hex(JSON.stringify({ event: rawEvent, raw }));
				const ov = params.overrideMap.get(id);

				let actionType: EcosystemHookEntry["actionType"] = "unknown";
				if (rawType === "static_text" || rawType === "static") actionType = "static_text";
				else if (rawType === "notification" || rawType === "local_notification") actionType = "local_notification";
				else if (rawType === "command" || rawType === "shell" || rawType === "powershell" || rawType === "bash")
					actionType = "executable";
				else if (rawType === "http" || rawType === "webhook") actionType = "http";

				const hookDiags: EcosystemDiagnostic[] = [];
				const isSafeType = actionType === "static_text" || actionType === "local_notification";

				if (!normalizedEvent || !isSafeType) {
					hookDiags.push({
						severity: "warning",
						code: "HOOK_ACTION_UNSUPPORTED",
						message: `Disabled hook "${qualifiedName}" (${rawEvent}/${rawType}): external command/HTTP/unsupported lifecycle hooks are not executed`,
						sourcePath: params.sourcePath,
						component: qualifiedName,
					});
					params.diagnostics.push(...hookDiags);
					entries.push({
						id,
						qualifiedName,
						kind: "hook",
						event: rawEvent,
						actionType,
						format: params.format,
						scope: params.scope,
						sourcePath: params.sourcePath,
						contentDigest,
						riskLevel: actionType === "executable" || actionType === "http" ? "high" : "low",
						enabled: false,
						trustStatus: "unsupported",
						...(params.bundleId ? { bundleId: params.bundleId } : {}),
						diagnostics: hookDiags,
					});
					continue;
				}

				const staticText =
					typeof raw.text === "string"
						? raw.text
						: typeof raw.message === "string"
							? raw.message
							: typeof raw.prompt === "string"
								? raw.prompt
								: undefined;
				const activeGrant = this.store.getActiveTrustGrant(params.workspaceRoot, "hook", id);
				const trusted = Boolean(activeGrant && activeGrant.launchSpecDigest === contentDigest);
				entries.push({
					id,
					qualifiedName,
					kind: "hook",
					event: normalizedEvent,
					actionType,
					format: params.format,
					scope: params.scope,
					sourcePath: params.sourcePath,
					contentDigest,
					...(staticText ? { staticText } : {}),
					riskLevel: "low",
					enabled: trusted ? (ov?.enabled ?? true) : false,
					trustStatus: trusted ? "trusted" : "requires_secondary_confirmation",
					...(params.bundleId ? { bundleId: params.bundleId } : {}),
					diagnostics: hookDiags,
				});
			}
		}

		return entries;
	}

	private resolveHooks(
		workspaceRoot: string,
		enabledBundles: readonly EcosystemPluginBundleRecord[],
		overrideMap: Map<string, EcosystemResourceOverride>,
		diagnostics: EcosystemDiagnostic[],
	): EcosystemHookEntry[] {
		const hooks: EcosystemHookEntry[] = [];

		for (const bundle of enabledBundles) {
			const manifestInfo = readBundlePluginManifest(bundle.stagedPath);
			const hookFiles = manifestInfo.hookFiles ?? ["hooks/hooks.json"];
			for (const rel of hookFiles) {
				const abs = join(bundle.stagedPath, rel);
				if (!existsSync(abs) || !lstatSync(abs).isFile()) continue;
				try {
					const parsed = JSON.parse(stripBom(readFileSync(abs, "utf8"))) as Record<string, unknown>;
					const hooksMap =
						parsed.hooks && typeof parsed.hooks === "object" && !Array.isArray(parsed.hooks)
							? (parsed.hooks as Record<string, unknown>)
							: parsed;
					hooks.push(
						...this.parseHooksFile({
							sourcePath: abs,
							hooksMap,
							format: bundle.format,
							scope: "bundle",
							workspaceRoot,
							bundleId: bundle.bundleId,
							overrideMap,
							diagnostics,
						}),
					);
				} catch (err) {
					diagnostics.push({
						severity: "warning",
						code: "HOOKS_JSON_PARSE_ERROR",
						message: `Malformed hooks JSON in ${abs}: ${err instanceof Error ? err.message : String(err)}`,
						sourcePath: abs,
					});
				}
			}
		}

		const projectClaudeSettings = join(workspaceRoot, ".claude", "settings.json");
		if (existsSync(projectClaudeSettings) && lstatSync(projectClaudeSettings).isFile()) {
			try {
				const parsed = JSON.parse(stripBom(readFileSync(projectClaudeSettings, "utf8"))) as Record<string, unknown>;
				if (parsed.hooks && typeof parsed.hooks === "object" && !Array.isArray(parsed.hooks)) {
					hooks.push(
						...this.parseHooksFile({
							sourcePath: projectClaudeSettings,
							hooksMap: parsed.hooks as Record<string, unknown>,
							format: "claude-plugin",
							scope: "project",
							workspaceRoot,
							overrideMap,
							diagnostics,
						}),
					);
				}
			} catch (err) {
				diagnostics.push({
					severity: "warning",
					code: "PROJECT_CLAUDE_SETTINGS_PARSE_ERROR",
					message: `Malformed .claude/settings.json: ${err instanceof Error ? err.message : String(err)}`,
					sourcePath: projectClaudeSettings,
				});
			}
		}

		return hooks;
	}
}
