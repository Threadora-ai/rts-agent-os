import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createTwoFilesPatch } from "diff";
import type { ThreadDiffFile, WorkspaceMountRecord, WorkspaceSandboxMode } from "../contracts/types.ts";
import {
	assertNoSymlinkEscape,
	canonicalComparePath,
	InvalidScopePathError,
	resolveCandidateToRelativeScope,
} from "./path-guard.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", ".turbo", "dist", "campaigns", ".rts-worktrees"]);
const MAX_PREVIEW_FILE_BYTES = 1024 * 1024;
const MAX_DIFF_TEXT_BYTES = 512 * 1024;

export class WorkspaceApplyConflictError extends Error {
	readonly conflictingPaths: string[];

	constructor(conflictingPaths: string[]) {
		super(`Destination workspace changed outside this thread: ${conflictingPaths.join(", ")}`);
		this.name = "WorkspaceApplyConflictError";
		this.conflictingPaths = conflictingPaths;
	}
}

interface BaselineEntry {
	hash: string;
	size: number;
}

export type BaselineManifest = Record<string, BaselineEntry>;

function execGit(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		return { ok: true, stdout: stdout.trimEnd(), stderr: "" };
	} catch (error) {
		const err = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
		const stdout = typeof err.stdout === "string" ? err.stdout : (err.stdout?.toString("utf8") ?? "");
		const stderr = typeof err.stderr === "string" ? err.stderr : (err.stderr?.toString("utf8") ?? err.message ?? "");
		return { ok: false, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
	}
}

function sha256Buffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function isLikelyBinary(buf: Buffer): boolean {
	const sampleLen = Math.min(buf.length, 8192);
	for (let i = 0; i < sampleLen; i += 1) {
		if (buf[i] === 0) return true;
	}
	return false;
}

function assertValidWorkspaceInputPath(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) {
		throw new InvalidScopePathError("Workspace folder path must not be empty");
	}
	if (trimmed.includes("\0")) {
		throw new InvalidScopePathError("Workspace folder path must not contain null bytes");
	}
	if (/^\\\\[.?]\\/.test(trimmed)) {
		throw new InvalidScopePathError("Device namespace paths are rejected");
	}
	const resolved = resolve(trimmed);
	if (/^[a-zA-Z]:[\\/]?$/.test(resolved) || resolved === "/") {
		throw new InvalidScopePathError(`Mounting a drive/filesystem root directly is rejected: ${resolved}`);
	}
	if (!existsSync(resolved)) {
		throw new InvalidScopePathError(`Workspace directory does not exist: ${resolved}`);
	}
	const lst = lstatSync(resolved);
	if (lst.isSymbolicLink()) {
		throw new InvalidScopePathError(`Workspace root must not be a symlink/junction: ${resolved}`);
	}
	const real = realpathSync(resolved);
	if (!statSync(real).isDirectory()) {
		throw new InvalidScopePathError(`Workspace path is not a directory: ${real}`);
	}
	return real;
}

export function inspectLocalWorkspace(
	rawPath: string,
): Omit<WorkspaceMountRecord, "workspaceId" | "createdAt" | "updatedAt"> {
	const rootPath = assertValidWorkspaceInputPath(rawPath);
	const parts = rootPath.split(/[\\/]+/).filter(Boolean);
	const name = parts[parts.length - 1] ?? rootPath;

	const topRes = execGit(rootPath, ["rev-parse", "--show-toplevel"]);
	if (!topRes.ok || !topRes.stdout) {
		return {
			name,
			rootPath,
			kind: "folder",
		};
	}

	const gitRoot = realpathSync(resolve(topRes.stdout));
	const branchRes = execGit(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const headRes = execGit(rootPath, ["rev-parse", "HEAD"]);
	const statusRes = execGit(rootPath, ["status", "--porcelain"]);

	return {
		name,
		rootPath,
		kind: "git",
		gitRoot,
		currentBranch: branchRes.ok && branchRes.stdout ? branchRes.stdout : "detached",
		headCommit: headRes.ok && headRes.stdout ? headRes.stdout : undefined,
		isDirty: Boolean(statusRes.ok && statusRes.stdout.trim().length > 0),
	};
}

export function buildDirectoryManifest(rootDir: string, maxFiles = 2000): BaselineManifest {
	const manifest: BaselineManifest = {};
	let count = 0;

	const walk = (relPrefix: string): void => {
		if (count >= maxFiles) return;
		const dir = relPrefix ? join(rootDir, relPrefix) : rootDir;
		if (!existsSync(dir)) return;
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (count >= maxFiles) break;
			if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
			const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			const full = join(rootDir, rel);
			if (entry.isDirectory()) {
				walk(rel);
			} else if (entry.isFile()) {
				const st = statSync(full);
				if (st.size <= 2 * 1024 * 1024) {
					const buf = readFileSync(full);
					manifest[rel] = { hash: sha256Buffer(buf), size: st.size };
				} else {
					manifest[rel] = { hash: `size:${st.size}`, size: st.size };
				}
				count += 1;
			}
		}
	};

	walk("");
	return manifest;
}

function copyDirectoryFiltered(srcDir: string, destDir: string): void {
	mkdirSync(destDir, { recursive: true });
	const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
		const srcPath = join(srcDir, entry.name);
		const destPath = join(destDir, entry.name);
		if (entry.isDirectory()) {
			copyDirectoryFiltered(srcPath, destPath);
		} else if (entry.isFile()) {
			cpSync(srcPath, destPath);
		}
	}
}

export function prepareThreadWorkspace(params: {
	mount: WorkspaceMountRecord;
	threadId: string;
	sandboxMode: WorkspaceSandboxMode;
	worktreesRoot: string;
}): {
	workingDir: string;
	worktreeBranch?: string;
	baseCommit?: string;
	baselineManifestJson?: string;
} {
	const { mount, threadId, sandboxMode, worktreesRoot } = params;
	if (sandboxMode === "direct") {
		if (mount.kind === "git" && mount.headCommit) {
			return { workingDir: mount.rootPath, baseCommit: mount.headCommit };
		}
		const manifest = buildDirectoryManifest(mount.rootPath);
		return {
			workingDir: mount.rootPath,
			baselineManifestJson: JSON.stringify(manifest),
		};
	}

	mkdirSync(worktreesRoot, { recursive: true });
	const targetDir = join(worktreesRoot, threadId);
	if (existsSync(targetDir)) {
		throw new Error(`Worktree target already exists for thread ${threadId}: ${targetDir}`);
	}

	if (mount.kind === "git" && mount.gitRoot && mount.headCommit) {
		let branchName = `rts-thread/${threadId}`;
		const existingBranch = execGit(mount.gitRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`]);
		if (existingBranch.ok) {
			branchName = `rts-thread/${threadId}-${Date.now().toString(36)}`;
		}
		const addRes = execGit(mount.gitRoot, ["worktree", "add", "-b", branchName, targetDir, mount.headCommit]);
		if (!addRes.ok) {
			throw new Error(`Failed to create Git worktree for thread ${threadId}: ${addRes.stderr}`);
		}
		const relSub = relative(mount.gitRoot, mount.rootPath);
		const effectiveWorkingDir = relSub && !relSub.startsWith("..") ? resolve(targetDir, relSub) : targetDir;
		return {
			workingDir: realpathSync(effectiveWorkingDir),
			worktreeBranch: branchName,
			baseCommit: mount.headCommit,
		};
	}

	const baseCopyDir = join(worktreesRoot, `${threadId}.base`);
	if (existsSync(baseCopyDir)) {
		throw new Error(`Shadow baseline already exists for thread ${threadId}: ${baseCopyDir}`);
	}
	copyDirectoryFiltered(mount.rootPath, targetDir);
	copyDirectoryFiltered(mount.rootPath, baseCopyDir);
	const manifest = buildDirectoryManifest(targetDir);
	return {
		workingDir: realpathSync(targetDir),
		baselineManifestJson: JSON.stringify(manifest),
	};
}

function resolveGitRelPrefix(mount: WorkspaceMountRecord): string {
	if (!mount.gitRoot) return "";
	const rel = relative(mount.gitRoot, mount.rootPath).split(sep).join("/");
	return rel && !rel.startsWith("..") ? rel : "";
}

function buildUnifiedDiffEntry(
	relPath: string,
	status: ThreadDiffFile["status"],
	origBuf: Buffer | undefined,
	modBuf: Buffer | undefined,
): ThreadDiffFile {
	const origBinary = origBuf ? isLikelyBinary(origBuf) : false;
	const modBinary = modBuf ? isLikelyBinary(modBuf) : false;

	if (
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

function parsePorcelainStatusLine(rawLine: string): { code: string; relPath: string } | undefined {
	if (rawLine.length < 4) return undefined;
	const code = rawLine.slice(0, 2);
	let pathPart = rawLine.slice(3).trim();
	if (pathPart.startsWith('"') && pathPart.endsWith('"')) {
		pathPart = pathPart.slice(1, -1);
	}
	const arrowIdx = pathPart.indexOf(" -> ");
	if (arrowIdx >= 0) {
		pathPart = pathPart.slice(arrowIdx + 4);
	}
	return { code, relPath: pathPart.split(sep).join("/") };
}

function gitShowFileBuffer(gitRoot: string, commit: string, repoRelPath: string): Buffer | undefined {
	try {
		return execFileSync("git", ["show", `${commit}:${repoRelPath}`], {
			cwd: gitRoot,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
	} catch {
		return undefined;
	}
}

export function computeThreadDiff(params: {
	mount: WorkspaceMountRecord;
	workingDir: string;
	baseCommit?: string;
	baselineManifestJson?: string;
	worktreesRoot?: string;
	threadId?: string;
}): ThreadDiffFile[] {
	const { mount, workingDir, baseCommit } = params;
	if (mount.kind === "unbound") return [];
	if (!existsSync(workingDir)) return [];

	if (mount.kind === "git" && baseCommit && mount.gitRoot) {
		const relPrefix = resolveGitRelPrefix(mount);
		const toWorkAndRepoRel = (rawRepoPath: string): { workRel: string; repoRel: string } => {
			const clean = rawRepoPath.split(sep).join("/").replace(/^\/+/, "");
			const workRel = relPrefix && clean.startsWith(`${relPrefix}/`) ? clean.slice(relPrefix.length + 1) : clean;
			const repoRel = relPrefix && !clean.startsWith(`${relPrefix}/`) ? `${relPrefix}/${workRel}` : clean;
			return { workRel, repoRel };
		};

		const candidateMap = new Map<string, { workRel: string; repoRel: string; isUntracked: boolean }>();

		// 1. Detect committed changes on the thread branch relative to pinned baseCommit.
		const diffRes = execGit(workingDir, ["diff", "--name-status", baseCommit, "--", "."]);
		if (diffRes.ok && diffRes.stdout) {
			for (const line of diffRes.stdout.split(/\r?\n/)) {
				if (!line.trim()) continue;
				const parts = line.split("\t");
				const st = parts[0] ?? "";
				if (st.startsWith("R") && parts.length >= 3) {
					const oldPaths = toWorkAndRepoRel(parts[1]);
					const newPaths = toWorkAndRepoRel(parts[2]);
					candidateMap.set(oldPaths.workRel, { ...oldPaths, isUntracked: false });
					candidateMap.set(newPaths.workRel, { ...newPaths, isUntracked: false });
				} else if (parts[1]) {
					const mapped = toWorkAndRepoRel(parts[1]);
					candidateMap.set(mapped.workRel, { ...mapped, isUntracked: false });
				}
			}
		}

		// 2. Overlay uncommitted & untracked working tree entries.
		const statusRes = execGit(workingDir, ["status", "--porcelain", "-uall", "."]);
		if (statusRes.ok && statusRes.stdout) {
			for (const line of statusRes.stdout.split(/\r?\n/)) {
				if (!line.trim()) continue;
				const parsed = parsePorcelainStatusLine(line);
				if (!parsed) continue;
				const mapped = toWorkAndRepoRel(parsed.relPath);
				candidateMap.set(mapped.workRel, {
					...mapped,
					isUntracked: parsed.code === "??",
				});
			}
		}

		if (candidateMap.size === 0) return [];

		const results: ThreadDiffFile[] = [];
		for (const workRel of [...candidateMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
			const entry = candidateMap.get(workRel)!;
			const origBuf = gitShowFileBuffer(mount.gitRoot, baseCommit, entry.repoRel);
			let modBuf: Buffer | undefined;
			try {
				const safePath = assertNoSymlinkEscape(workingDir, workRel);
				if (existsSync(safePath) && statSync(safePath).isFile()) {
					modBuf = readFileSync(safePath);
				}
			} catch {
				modBuf = undefined;
			}
			if (!origBuf && !modBuf) continue;
			if (origBuf && modBuf && origBuf.equals(modBuf)) continue;
			const status: ThreadDiffFile["status"] =
				origBuf === undefined ? "added" : modBuf === undefined ? "deleted" : "modified";
			results.push(buildUnifiedDiffEntry(workRel, status, origBuf, modBuf));
		}
		return results;
	}

	const baseline: BaselineManifest = params.baselineManifestJson
		? (JSON.parse(params.baselineManifestJson) as BaselineManifest)
		: {};
	const current = buildDirectoryManifest(workingDir);
	const allPaths = new Set([...Object.keys(baseline), ...Object.keys(current)]);
	const baseCopyDir =
		params.worktreesRoot && params.threadId ? join(params.worktreesRoot, `${params.threadId}.base`) : undefined;

	const diffs: ThreadDiffFile[] = [];
	for (const relPath of [...allPaths].sort()) {
		const prev = baseline[relPath];
		const curr = current[relPath];
		if (prev && curr && prev.hash === curr.hash) continue;

		let origBuf: Buffer | undefined;
		if (prev) {
			const candidateOrig =
				baseCopyDir && existsSync(join(baseCopyDir, relPath))
					? join(baseCopyDir, relPath)
					: join(mount.rootPath, relPath);
			if (existsSync(candidateOrig) && statSync(candidateOrig).isFile()) {
				origBuf = readFileSync(candidateOrig);
			}
		}

		let modBuf: Buffer | undefined;
		if (curr) {
			const safeCur = assertNoSymlinkEscape(workingDir, relPath);
			if (existsSync(safeCur) && statSync(safeCur).isFile()) {
				modBuf = readFileSync(safeCur);
			}
		}

		const status: ThreadDiffFile["status"] = !prev ? "added" : !curr ? "deleted" : "modified";
		diffs.push(buildUnifiedDiffEntry(relPath, status, origBuf, modBuf));
	}
	return diffs;
}

export function applyThreadChanges(params: {
	mount: WorkspaceMountRecord;
	workingDir: string;
	sandboxMode: WorkspaceSandboxMode;
	baseCommit?: string;
	baselineManifestJson?: string;
	worktreesRoot?: string;
	threadId?: string;
	selectedPaths?: readonly string[];
}): { appliedPaths: string[] } {
	const { mount, workingDir, sandboxMode, baseCommit } = params;
	if (sandboxMode === "direct") {
		const diffs = computeThreadDiff(params);
		return { appliedPaths: diffs.map((d) => d.path) };
	}

	const diffs = computeThreadDiff(params);
	if (params.selectedPaths !== undefined && params.selectedPaths.length === 0) {
		return { appliedPaths: [] };
	}
	const filterSet = params.selectedPaths !== undefined ? new Set(params.selectedPaths) : undefined;
	const targetDiffs = filterSet ? diffs.filter((d) => filterSet.has(d.path)) : diffs;
	if (targetDiffs.length === 0) {
		return { appliedPaths: [] };
	}

	const conflicts: string[] = [];
	const relPrefix = resolveGitRelPrefix(mount);
	const baseline: BaselineManifest = params.baselineManifestJson
		? (JSON.parse(params.baselineManifestJson) as BaselineManifest)
		: {};

	for (const item of targetDiffs) {
		const destSafe = assertNoSymlinkEscape(mount.rootPath, item.path);
		const destExists = existsSync(destSafe);
		if (destExists) {
			const lst = lstatSync(destSafe);
			if (!lst.isFile() || lst.isSymbolicLink()) {
				conflicts.push(item.path);
				continue;
			}
		}
		const destHash = destExists ? sha256Buffer(readFileSync(destSafe)) : undefined;

		if (mount.kind === "git" && baseCommit && mount.gitRoot) {
			const repoRel = relPrefix ? `${relPrefix}/${item.path}` : item.path;
			const baseBuf = gitShowFileBuffer(mount.gitRoot, baseCommit, repoRel);
			const baseHash = baseBuf ? sha256Buffer(baseBuf) : undefined;
			if (destHash !== baseHash) {
				conflicts.push(item.path);
			}
		} else {
			const baseHash = baseline[item.path]?.hash;
			if (destHash !== baseHash) {
				conflicts.push(item.path);
			}
		}
	}

	if (conflicts.length > 0) {
		throw new WorkspaceApplyConflictError(conflicts);
	}

	const appliedPaths: string[] = [];
	const rollbackStack: Array<{ destSafe: string; prevBytes?: Buffer }> = [];
	try {
		for (const item of targetDiffs) {
			const destSafe = assertNoSymlinkEscape(mount.rootPath, item.path);
			const hadPrev = existsSync(destSafe);
			const prevBytes = hadPrev ? readFileSync(destSafe) : undefined;
			if (item.status === "deleted") {
				if (hadPrev) {
					unlinkSync(destSafe);
					rollbackStack.push({ destSafe, prevBytes });
				}
			} else {
				const srcSafe = assertNoSymlinkEscape(workingDir, item.path);
				mkdirSync(dirname(destSafe), { recursive: true });
				writeFileSync(destSafe, readFileSync(srcSafe));
				rollbackStack.push({ destSafe, prevBytes });
			}
			appliedPaths.push(item.path);
		}
	} catch (error) {
		for (let i = rollbackStack.length - 1; i >= 0; i -= 1) {
			const undo = rollbackStack[i];
			try {
				if (undo.prevBytes !== undefined) {
					mkdirSync(dirname(undo.destSafe), { recursive: true });
					writeFileSync(undo.destSafe, undo.prevBytes);
				} else if (existsSync(undo.destSafe)) {
					unlinkSync(undo.destSafe);
				}
			} catch {
				// Best-effort rollback
			}
		}
		throw error;
	}

	return { appliedPaths };
}

export function discardThreadChanges(params: {
	mount: WorkspaceMountRecord;
	workingDir: string;
	sandboxMode: WorkspaceSandboxMode;
	baseCommit?: string;
	worktreesRoot?: string;
	threadId?: string;
}): void {
	const { mount, workingDir, sandboxMode, baseCommit } = params;
	if (sandboxMode === "direct") {
		throw new Error("Cannot discard changes in direct workspace mode; direct edits modify the repository directly.");
	}
	if (canonicalComparePath(workingDir) === canonicalComparePath(mount.rootPath)) {
		throw new Error("Refusing to discard when workingDir points at original workspace root.");
	}
	if (!existsSync(workingDir)) return;

	if (mount.kind === "git" && baseCommit) {
		execGit(workingDir, ["reset", "--hard", baseCommit]);
		execGit(workingDir, ["clean", "-fd"]);
		return;
	}

	if (params.worktreesRoot && params.threadId) {
		const baseCopyDir = join(params.worktreesRoot, `${params.threadId}.base`);
		if (existsSync(baseCopyDir)) {
			rmSync(workingDir, { recursive: true, force: true });
			copyDirectoryFiltered(baseCopyDir, workingDir);
		}
	}
}

export function cleanupThreadWorktree(params: {
	mount: WorkspaceMountRecord;
	workingDir: string;
	sandboxMode: WorkspaceSandboxMode;
	worktreeBranch?: string;
	worktreesRoot?: string;
	threadId?: string;
}): void {
	if (params.sandboxMode !== "worktree") return;

	if (params.mount.kind === "git" && params.mount.gitRoot && params.worktreesRoot && params.threadId) {
		const worktreeDir = join(params.worktreesRoot, params.threadId);
		if (existsSync(worktreeDir)) {
			execGit(params.mount.gitRoot, ["worktree", "remove", "--force", worktreeDir]);
			execGit(params.mount.gitRoot, ["worktree", "prune"]);
		}
		if (params.worktreeBranch) {
			execGit(params.mount.gitRoot, ["branch", "-D", params.worktreeBranch]);
		}
	}

	if (
		existsSync(params.workingDir) &&
		canonicalComparePath(params.workingDir) !== canonicalComparePath(params.mount.rootPath)
	) {
		rmSync(params.workingDir, { recursive: true, force: true });
	}
	if (params.worktreesRoot && params.threadId) {
		const baseCopyDir = join(params.worktreesRoot, `${params.threadId}.base`);
		if (existsSync(baseCopyDir)) {
			rmSync(baseCopyDir, { recursive: true, force: true });
		}
	}
}

export function listWorkspaceFiles(rootDir: string, maxFiles = 500): Array<{ path: string; size: number }> {
	if (!existsSync(rootDir)) return [];
	const files: Array<{ path: string; size: number }> = [];

	const walk = (relPrefix: string): void => {
		if (files.length >= maxFiles) return;
		const dir = relPrefix ? join(rootDir, relPrefix) : rootDir;
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (files.length >= maxFiles) break;
			if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
			const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				walk(rel);
			} else if (entry.isFile()) {
				const st = statSync(join(rootDir, rel));
				files.push({ path: rel, size: st.size });
			}
		}
	};

	walk("");
	return files;
}

export function readWorkspaceFile(
	rootDir: string,
	rawRelPath: string,
): { path: string; size: number; content: string } {
	const normalized = resolveCandidateToRelativeScope(rootDir, rawRelPath);
	if (normalized === "." || normalized === ".git" || normalized.startsWith(".git/")) {
		throw new InvalidScopePathError("Path not readable");
	}
	const fullPath = assertNoSymlinkEscape(rootDir, normalized);
	if (!existsSync(fullPath)) {
		throw new Error(`File not found: ${normalized}`);
	}
	const st = statSync(fullPath);
	if (!st.isFile()) {
		throw new InvalidScopePathError("Target is not a file");
	}
	if (st.size > MAX_PREVIEW_FILE_BYTES) {
		throw new InvalidScopePathError("File exceeds 1 MiB preview limit");
	}
	return {
		path: normalized,
		size: st.size,
		content: readFileSync(fullPath, "utf8"),
	};
}
