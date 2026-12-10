import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { EcosystemClientFormat, EcosystemDiagnostic, EcosystemPluginBundleRecord } from "../contracts/types.ts";
import { parseJsonMcpConfig } from "./mcp-config.ts";

export const MAX_BUNDLE_FILES = 500;
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
export const MAX_ZIP_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_ARCHIVE_BYTES = 16 * 1024 * 1024;

export class BundleImportError extends Error {
	override name = "BundleImportError";
}

const WINDOWS_DEVICE_NAMES = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)/iu;

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i += 1) {
		let c = i;
		for (let k = 0; k < 8; k += 1) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32Unsigned(buf: Buffer): number {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

export function validateBundleRelativePath(rawPath: string): string {
	const converted = rawPath.replaceAll("\\", "/").replace(/\/+$/u, "");
	if (!converted) {
		throw new BundleImportError("Bundle entry has an empty path");
	}
	if (converted.startsWith("/") || /^[A-Za-z]:/u.test(converted)) {
		throw new BundleImportError(`Bundle entry cannot use an absolute path: ${rawPath}`);
	}
	if (/[\x00-\x1f\x7f]/u.test(converted)) {
		throw new BundleImportError(`Bundle entry contains control characters: ${rawPath}`);
	}
	const segments = converted.split("/");
	for (const seg of segments) {
		if (!seg || seg === "." || seg === "..") {
			throw new BundleImportError(`Bundle entry contains path traversal or empty segment: ${rawPath}`);
		}
		if (seg.includes(":")) {
			throw new BundleImportError(`Bundle entry contains forbidden colon/ADS character: ${rawPath}`);
		}
		if (/[ .]$/u.test(seg) || WINDOWS_DEVICE_NAMES.test(seg) || /[<>:"|?*]/u.test(seg)) {
			throw new BundleImportError(`Bundle entry uses unsafe Windows filename: ${rawPath}`);
		}
	}
	return posix.normalize(segments.join("/"));
}

export interface ExtractedBundleFile {
	relPath: string;
	content: Buffer;
}

export function extractBoundedZipBuffer(zipBuf: Buffer): ExtractedBundleFile[] {
	if (zipBuf.length > MAX_ZIP_ARCHIVE_BYTES) {
		throw new BundleImportError(`ZIP archive (${zipBuf.length} bytes) exceeds ${MAX_ZIP_ARCHIVE_BYTES} byte limit`);
	}
	if (zipBuf.length < 22) {
		throw new BundleImportError("Invalid ZIP archive: file too small");
	}

	let eocdOffset = -1;
	const minOffset = Math.max(0, zipBuf.length - 65_557);
	for (let pos = zipBuf.length - 22; pos >= minOffset; pos -= 1) {
		if (zipBuf.readUInt32LE(pos) === 0x06054b50) {
			const commentLen = zipBuf.readUInt16LE(pos + 20);
			if (pos + 22 + commentLen === zipBuf.length) {
				eocdOffset = pos;
				break;
			}
		}
	}
	if (eocdOffset < 0) {
		throw new BundleImportError("Invalid ZIP archive: missing End of Central Directory record");
	}

	const diskNumber = zipBuf.readUInt16LE(eocdOffset + 4);
	const cdStartDisk = zipBuf.readUInt16LE(eocdOffset + 6);
	const diskEntries = zipBuf.readUInt16LE(eocdOffset + 8);
	const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
	const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
	const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

	if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
		throw new BundleImportError("Unsupported multi-disk ZIP archive");
	}
	if (totalEntries > MAX_BUNDLE_FILES) {
		throw new BundleImportError(`ZIP contains ${totalEntries} entries, exceeding ${MAX_BUNDLE_FILES} limit`);
	}
	if (cdOffset + cdSize > eocdOffset) {
		throw new BundleImportError("Invalid ZIP central directory bounds");
	}

	const rawEntries: Array<{ relPath: string; isDir: boolean; content: Buffer }> = [];
	const seenDirsLower = new Set<string>();
	let cursor = cdOffset;
	let totalExtractedBytes = 0;

	for (let idx = 0; idx < totalEntries; idx += 1) {
		if (cursor + 46 > cdOffset + cdSize || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
			throw new BundleImportError("Corrupt ZIP central directory entry header");
		}
		const flags = zipBuf.readUInt16LE(cursor + 8);
		const method = zipBuf.readUInt16LE(cursor + 10);
		const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
		const compSize = zipBuf.readUInt32LE(cursor + 20);
		const uncompSize = zipBuf.readUInt32LE(cursor + 24);
		const nameLen = zipBuf.readUInt16LE(cursor + 28);
		const extraLen = zipBuf.readUInt16LE(cursor + 30);
		const commentLen = zipBuf.readUInt16LE(cursor + 32);
		const externalAttrs = zipBuf.readUInt32LE(cursor + 38);
		const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

		if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
			throw new BundleImportError("Truncated ZIP central directory metadata");
		}
		if ((flags & 0x1) !== 0) {
			throw new BundleImportError("Encrypted ZIP entries are not supported");
		}
		const unixMode = (externalAttrs >>> 16) & 0o170000;
		if (unixMode === 0o120000) {
			throw new BundleImportError("ZIP symbolic link entries are forbidden");
		}
		if (method !== 0 && method !== 8) {
			throw new BundleImportError(
				`Unsupported ZIP compression method ${method}; only store(0) and deflate(8) are allowed`,
			);
		}
		if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
			throw new BundleImportError("ZIP64 oversized archives are not supported");
		}
		if (uncompSize > MAX_ZIP_ENTRY_BYTES) {
			throw new BundleImportError(`ZIP entry exceeds per-file limit (${MAX_ZIP_ENTRY_BYTES} bytes)`);
		}

		const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
		cursor += 46 + nameLen + extraLen + commentLen;

		const isDir =
			rawName.endsWith("/") || rawName.endsWith("\\") || ((externalAttrs & 0x10) !== 0 && uncompSize === 0);
		if (isDir) {
			const cleanDir = validateBundleRelativePath(rawName);
			const lower = cleanDir.toLowerCase();
			if (seenDirsLower.has(lower)) {
				throw new BundleImportError(`Case-insensitive directory collision in ZIP: ${cleanDir}`);
			}
			seenDirsLower.add(lower);
			rawEntries.push({ relPath: cleanDir, isDir: true, content: Buffer.alloc(0) });
			continue;
		}

		const relPath = validateBundleRelativePath(rawName);
		if (localHeaderOffset + 30 > cdOffset || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
			throw new BundleImportError(`Invalid ZIP local header for "${relPath}"`);
		}
		const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
		const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
		const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
		const dataEnd = dataStart + compSize;
		if (dataEnd > cdOffset) {
			throw new BundleImportError(`Compressed data out of bounds for "${relPath}"`);
		}

		const compressedSlice = zipBuf.subarray(dataStart, dataEnd);
		let inflated: Buffer;
		if (method === 0) {
			if (compSize !== uncompSize) {
				throw new BundleImportError(`Stored ZIP entry size mismatch for "${relPath}"`);
			}
			inflated = Buffer.from(compressedSlice);
		} else {
			try {
				inflated = inflateRawSync(compressedSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
			} catch (err) {
				throw new BundleImportError(
					`Deflate decompression failed or exceeded budget for "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			if (inflated.length !== uncompSize) {
				throw new BundleImportError(`ZIP uncompressed size mismatch for "${relPath}"`);
			}
		}

		if (crc32Unsigned(inflated) !== expectedCrc) {
			throw new BundleImportError(`ZIP CRC-32 mismatch for "${relPath}"`);
		}

		totalExtractedBytes += inflated.length;
		if (totalExtractedBytes > MAX_BUNDLE_BYTES) {
			throw new BundleImportError(`ZIP decompressed size exceeds ${MAX_BUNDLE_BYTES} byte total budget`);
		}

		rawEntries.push({ relPath, isDir: false, content: inflated });
	}

	const fileEntries = rawEntries.filter((e) => !e.isDir);
	if (fileEntries.length === 0) {
		throw new BundleImportError("ZIP archive contains no regular files");
	}
	if (fileEntries.length > MAX_BUNDLE_FILES) {
		throw new BundleImportError(`Bundle exceeds ${MAX_BUNDLE_FILES} file limit`);
	}

	// Strip single common wrapper directory (e.g. GitHub repo zip archive "my-plugin-main/...") when valid.
	let finalFiles = fileEntries.map((e) => ({ relPath: e.relPath, content: e.content }));
	const firstSegs = new Set(finalFiles.map((f) => f.relPath.split("/")[0]));
	if (firstSegs.size === 1) {
		const wrapper = [...firstSegs][0];
		const prefix = `${wrapper}/`;
		const allInsideWrapper = finalFiles.every((f) => f.relPath.startsWith(prefix));
		const looksLikeWrappedBundle = finalFiles.some(
			(f) =>
				f.relPath === `${prefix}.claude-plugin/plugin.json` ||
				f.relPath.startsWith(`${prefix}skills/`) ||
				f.relPath.startsWith(`${prefix}commands/`) ||
				f.relPath === `${prefix}.mcp.json` ||
				f.relPath === `${prefix}SKILL.md`,
		);
		if (allInsideWrapper && looksLikeWrappedBundle) {
			finalFiles = finalFiles.map((f) => ({
				relPath: validateBundleRelativePath(f.relPath.slice(prefix.length)),
				content: f.content,
			}));
		}
	}

	const seenLowerFiles = new Set<string>();
	for (const file of finalFiles) {
		const lower = file.relPath.toLowerCase();
		if (seenLowerFiles.has(lower)) {
			throw new BundleImportError(`Case-insensitive file collision in bundle: ${file.relPath}`);
		}
		seenLowerFiles.add(lower);
	}

	return finalFiles;
}

function collectDirectoryBundleFiles(sourceDir: string): ExtractedBundleFile[] {
	const files: ExtractedBundleFile[] = [];
	const seenLower = new Set<string>();
	let totalBytes = 0;

	const walk = (absDir: string, relPrefix: string): void => {
		const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const childRelRaw = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			const childAbs = join(absDir, entry.name);
			const st = lstatSync(childAbs);
			if (st.isSymbolicLink()) {
				throw new BundleImportError(`Symbolic links/reparse points are forbidden in bundles: ${childRelRaw}`);
			}
			if (entry.name === ".git" && st.isDirectory()) {
				continue;
			}
			const relPath = validateBundleRelativePath(childRelRaw);
			if (st.isDirectory()) {
				walk(childAbs, relPath);
				continue;
			}
			if (!st.isFile()) {
				throw new BundleImportError(`Unsupported special filesystem object in bundle: ${relPath}`);
			}
			if (files.length + 1 > MAX_BUNDLE_FILES) {
				throw new BundleImportError(`Bundle exceeds ${MAX_BUNDLE_FILES} file limit`);
			}
			if (st.size > MAX_ZIP_ENTRY_BYTES) {
				throw new BundleImportError(`Bundle file "${relPath}" exceeds ${MAX_ZIP_ENTRY_BYTES} byte limit`);
			}
			totalBytes += st.size;
			if (totalBytes > MAX_BUNDLE_BYTES) {
				throw new BundleImportError(`Bundle exceeds ${MAX_BUNDLE_BYTES} byte total size limit`);
			}
			const lower = relPath.toLowerCase();
			if (seenLower.has(lower)) {
				throw new BundleImportError(`Case-insensitive file collision in bundle: ${relPath}`);
			}
			seenLower.add(lower);
			files.push({ relPath, content: readFileSync(childAbs) });
		}
	};

	const rootStat = lstatSync(sourceDir);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new BundleImportError(`Bundle source must be a non-symlink directory: ${sourceDir}`);
	}
	walk(sourceDir, "");
	if (files.length === 0) {
		throw new BundleImportError(`Bundle directory contains no files: ${sourceDir}`);
	}
	return files;
}

function validateDeclaredBundleSubpaths(rawVal: unknown, fieldName: string): string[] {
	if (rawVal === undefined) return [];
	const values = typeof rawVal === "string" ? [rawVal] : Array.isArray(rawVal) ? rawVal : null;
	if (!values) {
		throw new BundleImportError(`Claude plugin manifest field "${fieldName}" must be a string or string[]`);
	}
	const normalized: string[] = [];
	for (const item of values) {
		if (typeof item !== "string" || !item.trim()) {
			throw new BundleImportError(`Claude plugin manifest field "${fieldName}" contains invalid path`);
		}
		const trimmed = item.trim().replace(/^\.\//u, "");
		if (trimmed === "." || trimmed === "") {
			normalized.push(".");
		} else {
			normalized.push(validateBundleRelativePath(trimmed));
		}
	}
	return normalized;
}

export interface ImportBundleOptions {
	sourcePath: string;
	bundlesRoot: string;
	bundleId?: string;
	sourceType?: "local_dir" | "local_git" | "zip_import";
}

export function importEcosystemBundle(options: ImportBundleOptions): EcosystemPluginBundleRecord {
	const resolvedSource = resolve(options.sourcePath);
	if (!existsSync(resolvedSource)) {
		throw new BundleImportError(`Bundle source does not exist: ${resolvedSource}`);
	}
	const srcStat = lstatSync(resolvedSource);
	if (srcStat.isSymbolicLink()) {
		throw new BundleImportError(`Bundle source cannot be a symlink: ${resolvedSource}`);
	}

	const isZip = srcStat.isFile() && resolvedSource.toLowerCase().endsWith(".zip");
	if (!isZip && !srcStat.isDirectory()) {
		throw new BundleImportError(`Bundle source must be a directory or .zip archive: ${resolvedSource}`);
	}

	const inferredSourceType: EcosystemPluginBundleRecord["sourceType"] =
		options.sourceType ??
		(isZip ? "zip_import" : existsSync(join(resolvedSource, ".git")) ? "local_git" : "local_dir");

	const files = isZip
		? extractBoundedZipBuffer(readFileSync(resolvedSource))
		: collectDirectoryBundleFiles(resolvedSource);

	const diagnostics: EcosystemDiagnostic[] = [];
	const fileMap = new Map(files.map((f) => [f.relPath, f.content]));

	// Compute deterministic content revision before staging.
	const revHasher = createHash("sha256");
	for (const f of [...files].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
		revHasher.update(f.relPath, "utf8");
		revHasher.update("\0");
		revHasher.update(createHash("sha256").update(f.content).digest("hex"), "utf8");
		revHasher.update("\n");
	}
	const revision = revHasher.digest("hex");

	let format: EcosystemClientFormat = "imported-bundle";
	let pluginName =
		resolvedSource
			.replace(/[\\/]+$/u, "")
			.split(/[\\/]/)
			.pop()
			?.replace(/\.zip$/iu, "") || "bundle";
	let version: string | undefined;
	let description: string | undefined;

	const pluginJsonBuf = fileMap.get(".claude-plugin/plugin.json");
	let declaredSkillDirs: string[] = [];
	let declaredCommandDirs: string[] = [];
	let declaredMcpPaths: string[] = [];
	let declaredHookPaths: string[] = [];

	if (pluginJsonBuf) {
		format = "claude-plugin";
		let parsed: unknown;
		try {
			parsed = JSON.parse(pluginJsonBuf.toString("utf8").replace(/^\uFEFF/, ""));
		} catch (err) {
			throw new BundleImportError(
				`Invalid .claude-plugin/plugin.json: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new BundleImportError(".claude-plugin/plugin.json must be a JSON object");
		}
		const obj = parsed as Record<string, unknown>;
		if (typeof obj.name === "string" && obj.name.trim()) pluginName = obj.name.trim();
		if (typeof obj.version === "string" && obj.version.trim()) version = obj.version.trim();
		if (typeof obj.description === "string" && obj.description.trim()) description = obj.description.trim();

		declaredSkillDirs = validateDeclaredBundleSubpaths(obj.skills, "skills");
		declaredCommandDirs = validateDeclaredBundleSubpaths(obj.commands, "commands");
		declaredMcpPaths = validateDeclaredBundleSubpaths(obj.mcpServers, "mcpServers");
		declaredHookPaths = validateDeclaredBundleSubpaths(obj.hooks, "hooks");
	}

	const rawBundleId =
		options.bundleId?.trim() ||
		`${
			pluginName
				.toLowerCase()
				.replace(/[^a-z0-9._-]+/g, "-")
				.replace(/^-+|-+$/g, "") || "bundle"
		}-${revision.slice(0, 8)}`;
	if (!/^[A-Za-z0-9._-]+$/.test(rawBundleId)) {
		throw new BundleImportError(`Invalid bundleId "${rawBundleId}"`);
	}

	const bundleParentDir = join(resolve(options.bundlesRoot), rawBundleId);
	const stagingDir = join(bundleParentDir, `staging-${randomUUID().slice(0, 8)}`);
	const activeDir = join(bundleParentDir, "active");
	mkdirSync(stagingDir, { recursive: true });

	try {
		for (const file of files) {
			const dest = join(stagingDir, file.relPath);
			mkdirSync(dirname(dest), { recursive: true });
			writeFileSync(dest, file.content);
		}

		// Quick component count census on validated tree before atomic promotion.
		const skillRoots =
			declaredSkillDirs.length > 0 ? declaredSkillDirs : ["skills", ".cursor/skills", ".agents/skills"];
		const skillSet = new Set<string>();
		const ruleSet = new Set<string>();
		const commandSet = new Set<string>();
		const mcpPathCandidates = new Set<string>(
			declaredMcpPaths.length > 0 ? declaredMcpPaths : [".mcp.json", ".cursor/mcp.json"],
		);
		const hookPathCandidates = new Set<string>(
			declaredHookPaths.length > 0 ? declaredHookPaths : ["hooks/hooks.json"],
		);

		for (const rel of fileMap.keys()) {
			if (posix.basename(rel) === "SKILL.md") {
				const matchedRoot = skillRoots.some((sr) => sr === "." || rel === "SKILL.md" || rel.startsWith(`${sr}/`));
				if (matchedRoot || rel === "SKILL.md") {
					skillSet.add(rel);
				}
			}
			if (
				rel === ".cursorrules" ||
				rel === "CLAUDE.md" ||
				rel === "AGENTS.md" ||
				rel.startsWith("rules/") ||
				rel.startsWith(".cursor/rules/")
			) {
				if (rel.endsWith(".md") || rel.endsWith(".mdc") || rel === ".cursorrules") {
					ruleSet.add(rel);
				}
			}
			const isCmdRoot =
				declaredCommandDirs.length > 0
					? declaredCommandDirs.some((cd) => rel === cd || rel.startsWith(`${cd}/`))
					: rel.startsWith("commands/") || rel.startsWith(".cursor/commands/");
			if (isCmdRoot && rel.endsWith(".md")) {
				commandSet.add(rel);
			}
		}

		let mcpCount = 0;
		for (const mcpRel of mcpPathCandidates) {
			const raw = fileMap.get(mcpRel);
			if (!raw) continue;
			const parsed = parseJsonMcpConfig(raw.toString("utf8"), join(activeDir, mcpRel), {
				format,
				scope: "bundle",
				workspaceRoot: activeDir,
				bundleId: rawBundleId,
				bundleRevision: revision,
			});
			mcpCount += parsed.servers.length;
			diagnostics.push(...parsed.diagnostics);
		}

		let hookCount = 0;
		for (const hookRel of hookPathCandidates) {
			const raw = fileMap.get(hookRel);
			if (!raw) continue;
			try {
				const hJson = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
				const hooksObj =
					hJson.hooks && typeof hJson.hooks === "object" && !Array.isArray(hJson.hooks)
						? (hJson.hooks as Record<string, unknown>)
						: hJson;
				for (const val of Object.values(hooksObj)) {
					if (Array.isArray(val)) hookCount += val.length;
				}
			} catch {
				diagnostics.push({
					severity: "warning",
					code: "BUNDLE_INVALID_HOOKS_JSON",
					message: `Malformed hooks JSON at ${hookRel}`,
					sourcePath: join(activeDir, hookRel),
				});
			}
		}

		if (existsSync(activeDir)) {
			rmSync(activeDir, { recursive: true, force: true });
		}
		renameSync(stagingDir, activeDir);

		return {
			bundleId: rawBundleId,
			name: pluginName,
			...(version ? { version } : {}),
			...(description ? { description } : {}),
			format,
			sourceType: inferredSourceType,
			sourceLocation: resolvedSource,
			stagedPath: activeDir,
			revision,
			importedAt: new Date().toISOString(),
			enabled: true,
			componentCounts: {
				skills: skillSet.size,
				rules: ruleSet.size,
				commands: commandSet.size,
				mcpServers: mcpCount,
				hooks: hookCount,
			},
			diagnostics,
		};
	} catch (error) {
		try {
			if (existsSync(stagingDir)) {
				rmSync(stagingDir, { recursive: true, force: true });
			}
		} catch {
			// Best-effort cleanup of failed staging tree.
		}
		throw error;
	}
}
