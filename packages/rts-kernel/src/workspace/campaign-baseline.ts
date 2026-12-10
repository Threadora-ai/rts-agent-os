import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	type Dirent,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
import type { CampaignApplyConflict, ThreadDiffFile } from "../contracts/types.ts";
import {
	assertNoSymlinkEscape,
	canonicalComparePath,
	PathEscapeError,
	resolveCandidateToRelativeScope,
} from "./path-guard.ts";

export const CAMPAIGN_SEED_EXCLUDED_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	".next",
	".turbo",
	".rts-worktrees",
	"campaigns",
]);
export const MAX_SEED_BINARY_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_TEXT_BYTES = 512 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const BINARY_SAMPLE_BYTES = 8 * 1024;

export class CampaignApplyConflictError extends Error {
	readonly conflicts: CampaignApplyConflict[];

	constructor(conflicts: CampaignApplyConflict[]) {
		const summary = conflicts.map((c) => `${c.path} (${c.reason})`).join(", ");
		super(`Mount apply conflict detected: ${summary}`);
		this.name = "CampaignApplyConflictError";
		this.conflicts = conflicts;
	}
}

export interface CampaignSeedResult {
	baselineId: string;
	baselineManifest: Record<string, { hash: string; size: number }>;
	skippedPaths: string[];
}

export interface ScannedFileMeta {
	hash: string;
	size: number;
	isBinary: boolean;
	fullPath: string;
}

function isLikelyBinary(buf: Buffer, length = buf.length): boolean {
	const sampleLen = Math.min(length, BINARY_SAMPLE_BYTES);
	for (let i = 0; i < sampleLen; i += 1) {
		if (buf[i] === 0) return true;
	}
	return false;
}

function sampleFileHeaderBinary(filePath: string): boolean {
	const fd = openSync(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(BINARY_SAMPLE_BYTES);
		const bytesRead = readSync(fd, buf, 0, BINARY_SAMPLE_BYTES, 0);
		return isLikelyBinary(buf, bytesRead);
	} finally {
		closeSync(fd);
	}
}

function streamHashFile(filePath: string): { hash: string; size: number; isBinary: boolean } {
	const hasher = createHash("sha256");
	const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
	const fd = openSync(filePath, "r");
	let size = 0;
	let isBinary = false;
	let firstChunk = true;
	try {
		for (;;) {
			const bytesRead = readSync(fd, chunk, 0, STREAM_CHUNK_BYTES, null);
			if (bytesRead <= 0) break;
			if (firstChunk) {
				isBinary = isLikelyBinary(chunk, bytesRead);
				firstChunk = false;
			}
			hasher.update(chunk.subarray(0, bytesRead));
			size += bytesRead;
		}
		return { hash: hasher.digest("hex"), size, isBinary };
	} finally {
		closeSync(fd);
	}
}

export function streamCopyAndHash(srcPath: string, destPath: string): { hash: string; size: number } {
	mkdirSync(dirname(destPath), { recursive: true });
	const hasher = createHash("sha256");
	const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
	const srcFd = openSync(srcPath, "r");
	let destFd: number | undefined;
	let size = 0;
	try {
		const srcMode = fstatSync(srcFd).mode & 0o777;
		destFd = openSync(destPath, "w", 0o600);
		for (;;) {
			const bytesRead = readSync(srcFd, chunk, 0, STREAM_CHUNK_BYTES, null);
			if (bytesRead <= 0) break;
			const slice = chunk.subarray(0, bytesRead);
			hasher.update(slice);
			let offset = 0;
			while (offset < bytesRead) {
				offset += writeSync(destFd, slice, offset, bytesRead - offset);
			}
			size += bytesRead;
		}
		if (process.platform !== "win32") {
			fchmodSync(destFd, srcMode);
		}
		return { hash: hasher.digest("hex"), size };
	} finally {
		closeSync(srcFd);
		if (destFd !== undefined) {
			closeSync(destFd);
		}
	}
}

function isPathInsideOrEqual(targetPath: string, rootPath: string): boolean {
	const t = canonicalComparePath(resolve(targetPath));
	const r = canonicalComparePath(resolve(rootPath));
	if (t === r) return true;
	const prefix = r.endsWith("\\") || r.endsWith("/") ? r : `${r}${process.platform === "win32" ? "\\" : "/"}`;
	return t.startsWith(prefix);
}

export function seedCampaignFromMount(params: {
	mountRoot: string;
	campaignWorkspaceDir: string;
	managedRoots?: readonly string[];
}): CampaignSeedResult {
	const mountRoot = realpathSync(resolve(params.mountRoot));
	const campaignWorkspaceDir = resolve(params.campaignWorkspaceDir);
	mkdirSync(campaignWorkspaceDir, { recursive: true });

	const resolvedManaged = (params.managedRoots ?? [])
		.map((r) => {
			const abs = resolve(r);
			return existsSync(abs) ? realpathSync(abs) : abs;
		})
		.filter(
			// Do not treat strict ancestors of mountRoot (e.g. campaignsRoot containing worktrees/thr_*) as excluded children inside mountRoot.
			(m) => !isPathInsideOrEqual(mountRoot, m) || canonicalComparePath(mountRoot) === canonicalComparePath(m),
		);
	resolvedManaged.push(campaignWorkspaceDir);

	const baselineManifest: Record<string, { hash: string; size: number }> = {};
	const skippedPaths: string[] = [];

	const walk = (relPrefix: string): void => {
		const dir = relPrefix ? join(mountRoot, relPrefix) : mountRoot;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
				a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
			);
		} catch {
			if (relPrefix) skippedPaths.push(relPrefix);
			return;
		}

		for (const entry of entries) {
			const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			const fullPath = join(mountRoot, relPath);

			if (CAMPAIGN_SEED_EXCLUDED_DIRS.has(entry.name)) {
				skippedPaths.push(relPath);
				continue;
			}
			if (resolvedManaged.some((m) => isPathInsideOrEqual(fullPath, m))) {
				skippedPaths.push(relPath);
				continue;
			}

			let lst: Stats;
			try {
				lst = lstatSync(fullPath);
			} catch {
				skippedPaths.push(relPath);
				continue;
			}
			if (entry.isSymbolicLink() || lst.isSymbolicLink()) {
				skippedPaths.push(relPath);
				continue;
			}

			let realTarget: string;
			try {
				realTarget = realpathSync(fullPath);
			} catch {
				skippedPaths.push(relPath);
				continue;
			}
			if (!isPathInsideOrEqual(realTarget, mountRoot)) {
				skippedPaths.push(relPath);
				continue;
			}

			if (lst.isDirectory()) {
				walk(relPath);
			} else if (lst.isFile()) {
				if (lst.size > MAX_SEED_BINARY_BYTES && sampleFileHeaderBinary(fullPath)) {
					skippedPaths.push(relPath);
					continue;
				}
				const destPath = join(campaignWorkspaceDir, relPath);
				const { hash, size } = streamCopyAndHash(fullPath, destPath);
				baselineManifest[relPath] = { hash, size };
			} else {
				skippedPaths.push(relPath);
			}
		}
	};

	walk("");

	const digestInput = Object.keys(baselineManifest)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		.map((relPath) => `${relPath}:${baselineManifest[relPath].hash}:${baselineManifest[relPath].size}\n`)
		.join("");
	const baselineId = createHash("sha256").update(digestInput, "utf8").digest("hex").slice(0, 24);

	return {
		baselineId,
		baselineManifest,
		skippedPaths,
	};
}

function readRev0FileBuffer(campaignWorkspaceDir: string, relPath: string, expectedSize: number): Buffer | null {
	if (expectedSize > MAX_DIFF_TEXT_BYTES) {
		return null;
	}
	try {
		return execFileSync("git", ["show", `rts-rev-0:${relPath}`], {
			cwd: campaignWorkspaceDir,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			maxBuffer: 2 * 1024 * 1024,
		});
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to read baseline rts-rev-0 content for "${relPath}": ${msg}`);
	}
}

export function collectCampaignCurrentFiles(campaignWorkspaceDir: string): {
	entries: Map<string, ScannedFileMeta>;
	symlinkPaths: string[];
} {
	if (!existsSync(campaignWorkspaceDir) || !statSync(campaignWorkspaceDir).isDirectory()) {
		throw new Error(`Campaign workspace directory is missing: ${campaignWorkspaceDir}`);
	}

	const files = new Map<string, ScannedFileMeta>();
	const symlinkPaths: string[] = [];

	const walk = (relPrefix: string): void => {
		const dir = relPrefix ? join(campaignWorkspaceDir, relPrefix) : campaignWorkspaceDir;
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (relPath === ".rts-campaign.json") continue;

			const rawFull = join(campaignWorkspaceDir, relPath);
			const lst = lstatSync(rawFull);
			if (entry.isSymbolicLink() || lst.isSymbolicLink()) {
				symlinkPaths.push(relPath);
				continue;
			}
			const safePath = assertNoSymlinkEscape(campaignWorkspaceDir, relPath);
			if (lst.isDirectory()) {
				walk(relPath);
			} else if (lst.isFile()) {
				const streamed = streamHashFile(safePath);
				files.set(relPath, { ...streamed, fullPath: safePath });
			}
		}
	};

	walk("");
	return { entries: files, symlinkPaths };
}

function buildDiffEntry(
	relPath: string,
	status: ThreadDiffFile["status"],
	origBuf: Buffer | null | undefined,
	modBuf: Buffer | null | undefined,
): ThreadDiffFile {
	const origLargeOrNull = origBuf === null;
	const modLargeOrNull = modBuf === null;
	const origBinary = origBuf ? isLikelyBinary(origBuf) : false;
	const modBinary = modBuf ? isLikelyBinary(modBuf) : false;

	if (
		origLargeOrNull ||
		modLargeOrNull ||
		origBinary ||
		modBinary ||
		(origBuf && origBuf.length > MAX_DIFF_TEXT_BYTES) ||
		(modBuf && modBuf.length > MAX_DIFF_TEXT_BYTES)
	) {
		return {
			path: relPath,
			status,
			additions: 0,
			deletions: 0,
			patch: `Binary or large file (${status}): ${relPath}`,
		};
	}

	const originalContent = origBuf ? origBuf.toString("utf8") : "";
	const modifiedContent = modBuf ? modBuf.toString("utf8") : "";
	const patch = createTwoFilesPatch(
		status === "added" ? "/dev/null" : `a/${relPath}`,
		status === "deleted" ? "/dev/null" : `b/${relPath}`,
		originalContent,
		modifiedContent,
		undefined,
		undefined,
		{ context: 3 },
	);

	let additions = 0;
	let deletions = 0;
	for (const line of patch.split(/\r?\n/)) {
		if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
		else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
	}

	return {
		path: relPath,
		status,
		additions,
		deletions,
		patch,
		originalContent,
		modifiedContent,
	};
}

export function matchesPrefixSet(relPath: string, prefixSet: Set<string>): boolean {
	if (prefixSet.size === 0) return false;
	const parts = relPath.split("/");
	let prefix = "";
	for (let i = 0; i < parts.length; i += 1) {
		prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
		if (prefixSet.has(prefix)) return true;
	}
	return false;
}

export function computeCampaignStructuredDiff(
	campaignWorkspaceDir: string,
	baselineManifest: Record<string, { hash: string; size: number }>,
): ThreadDiffFile[] {
	const { entries: current, symlinkPaths } = collectCampaignCurrentFiles(campaignWorkspaceDir);
	const symlinkSet = new Set(symlinkPaths);
	const allPaths = new Set([...Object.keys(baselineManifest), ...current.keys(), ...symlinkPaths]);
	allPaths.delete(".rts-campaign.json");

	const diffs: ThreadDiffFile[] = [];
	for (const relPath of [...allPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (matchesPrefixSet(relPath, symlinkSet)) {
			diffs.push({
				path: relPath,
				status: "modified",
				additions: 0,
				deletions: 0,
				patch: `Blocked symlink/junction type change in campaign workspace: ${relPath}`,
			});
			continue;
		}
		const baseEntry = baselineManifest[relPath];
		const curEntry = current.get(relPath);
		if (!baseEntry && curEntry) {
			const modBuf =
				curEntry.isBinary || curEntry.size > MAX_DIFF_TEXT_BYTES ? null : readFileSync(curEntry.fullPath);
			diffs.push(buildDiffEntry(relPath, "added", undefined, modBuf));
		} else if (baseEntry && !curEntry) {
			const origBuf = readRev0FileBuffer(campaignWorkspaceDir, relPath, baseEntry.size);
			diffs.push(buildDiffEntry(relPath, "deleted", origBuf, undefined));
		} else if (baseEntry && curEntry && baseEntry.hash !== curEntry.hash) {
			const origBuf = readRev0FileBuffer(campaignWorkspaceDir, relPath, baseEntry.size);
			const modBuf =
				curEntry.isBinary || curEntry.size > MAX_DIFF_TEXT_BYTES ? null : readFileSync(curEntry.fullPath);
			diffs.push(buildDiffEntry(relPath, "modified", origBuf, modBuf));
		}
	}
	return diffs;
}

const ALWAYS_BLOCKED_APPLY_DIRS = new Set([".git", "node_modules", ".rts-worktrees"]);

export function matchesSkippedOrExcluded(relPath: string, skippedSet: Set<string>): boolean {
	const parts = relPath.split("/");
	let prefix = "";
	for (let i = 0; i < parts.length; i += 1) {
		const seg = parts[i];
		if (ALWAYS_BLOCKED_APPLY_DIRS.has(seg)) return true;
		prefix = prefix ? `${prefix}/${seg}` : seg;
		if (skippedSet.has(prefix)) return true;
	}
	return false;
}

export function inspectDestinationSafety(
	mountRoot: string,
	relPath: string,
): { conflictReason?: CampaignApplyConflict["reason"]; isDir?: boolean; exists: boolean; fileHash?: string } {
	let normalized: string;
	try {
		normalized = resolveCandidateToRelativeScope(mountRoot, relPath);
		assertNoSymlinkEscape(mountRoot, normalized);
	} catch (err) {
		if (err instanceof PathEscapeError) {
			return { conflictReason: "symlink_blocked", exists: true };
		}
		return { conflictReason: "symlink_blocked", exists: true };
	}

	const segments = normalized.split("/");
	let walkDir = mountRoot;
	for (let i = 0; i < segments.length - 1; i += 1) {
		walkDir = join(walkDir, segments[i]);
		if (existsSync(walkDir)) {
			const lst = lstatSync(walkDir);
			if (lst.isSymbolicLink()) {
				return { conflictReason: "symlink_blocked", exists: true };
			}
			if (!lst.isDirectory()) {
				return { conflictReason: "type_collision", exists: true };
			}
		}
	}

	const destPath = join(mountRoot, normalized);
	if (!existsSync(destPath)) {
		return { exists: false };
	}
	const lst = lstatSync(destPath);
	if (lst.isSymbolicLink()) {
		return { conflictReason: "symlink_blocked", exists: true };
	}
	if (lst.isDirectory()) {
		return { conflictReason: "type_collision", isDir: true, exists: true };
	}
	if (!statSync(destPath).isFile()) {
		return { conflictReason: "type_collision", exists: true };
	}
	return { exists: true, fileHash: streamHashFile(destPath).hash };
}

export function applyCampaignChangesToMount(params: {
	campaignWorkspaceDir: string;
	mountRoot: string;
	baselineManifest: Record<string, { hash: string; size: number }>;
	skippedPaths?: readonly string[];
	selectedPaths?: readonly string[];
	force?: boolean;
}): { appliedPaths: string[] } {
	const mountRoot = realpathSync(resolve(params.mountRoot));
	const campaignWorkspaceDir = resolve(params.campaignWorkspaceDir);
	const { entries: current, symlinkPaths } = collectCampaignCurrentFiles(campaignWorkspaceDir);
	const symlinkSet = new Set(symlinkPaths);

	const candidates: Array<{
		relPath: string;
		status: ThreadDiffFile["status"];
		sourceFile?: string;
		symlinkBlocked?: boolean;
	}> = [];
	const allPaths = new Set([...Object.keys(params.baselineManifest), ...current.keys(), ...symlinkPaths]);
	allPaths.delete(".rts-campaign.json");

	for (const relPath of [...allPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (matchesPrefixSet(relPath, symlinkSet)) {
			candidates.push({ relPath, status: "modified", symlinkBlocked: true });
			continue;
		}
		const baseEntry = params.baselineManifest[relPath];
		const curEntry = current.get(relPath);
		if (!baseEntry && curEntry) {
			candidates.push({ relPath, status: "added", sourceFile: curEntry.fullPath });
		} else if (baseEntry && !curEntry) {
			candidates.push({ relPath, status: "deleted" });
		} else if (baseEntry && curEntry && baseEntry.hash !== curEntry.hash) {
			candidates.push({ relPath, status: "modified", sourceFile: curEntry.fullPath });
		}
	}

	let selected = candidates;
	if (params.selectedPaths && params.selectedPaths.length > 0) {
		const allowedSet = new Set(
			params.selectedPaths.map((p) => resolveCandidateToRelativeScope(campaignWorkspaceDir, p)),
		);
		selected = candidates.filter((c) => allowedSet.has(c.relPath));
	}
	if (selected.length === 0) {
		return { appliedPaths: [] };
	}

	const skippedSet = new Set(params.skippedPaths ?? []);
	const conflicts: CampaignApplyConflict[] = [];

	for (const item of selected) {
		if (item.symlinkBlocked) {
			conflicts.push({ path: item.relPath, reason: "symlink_blocked", forceable: false });
			continue;
		}
		if (matchesSkippedOrExcluded(item.relPath, skippedSet)) {
			conflicts.push({ path: item.relPath, reason: "skipped_source_path", forceable: false });
			continue;
		}
		const destInfo = inspectDestinationSafety(mountRoot, item.relPath);
		if (destInfo.conflictReason) {
			conflicts.push({ path: item.relPath, reason: destInfo.conflictReason, forceable: false });
			continue;
		}
		const baseHash = params.baselineManifest[item.relPath]?.hash;
		if (item.status === "added") {
			if (destInfo.exists) {
				conflicts.push({ path: item.relPath, reason: "created_externally", forceable: true });
			}
		} else if (item.status === "modified") {
			if (!destInfo.exists) {
				conflicts.push({ path: item.relPath, reason: "deleted_externally", forceable: true });
			} else if (destInfo.fileHash !== baseHash) {
				conflicts.push({ path: item.relPath, reason: "modified_externally", forceable: true });
			}
		} else if (item.status === "deleted") {
			if (destInfo.exists && destInfo.fileHash !== baseHash) {
				conflicts.push({ path: item.relPath, reason: "modified_externally", forceable: true });
			}
		}
	}

	if (conflicts.some((c) => !c.forceable) || (conflicts.length > 0 && !params.force)) {
		throw new CampaignApplyConflictError(conflicts);
	}

	const appliedPaths: string[] = [];
	for (const item of selected) {
		const target = join(mountRoot, item.relPath);
		if (item.status === "deleted") {
			rmSync(target, { force: true });
		} else if (item.sourceFile !== undefined) {
			const parentDir = dirname(target);
			mkdirSync(parentDir, { recursive: true });
			const tmpPath = join(parentDir, `.rts-apply-${process.pid}-${Date.now()}-${appliedPaths.length}.tmp`);
			try {
				streamCopyAndHash(item.sourceFile, tmpPath);
				renameSync(tmpPath, target);
			} catch (error) {
				rmSync(tmpPath, { force: true });
				throw error;
			}
		}
		appliedPaths.push(item.relPath);
	}
	return { appliedPaths };
}
