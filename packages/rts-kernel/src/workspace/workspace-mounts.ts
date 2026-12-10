import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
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
export function ignoredWorkspaceEntry(name: string): boolean {
	return IGNORED_DIRS.has(name);
}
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
	preview?: string;
}

interface WorkspaceBaseline {
	baselineId: string;
	workspaceId: string;
	threadId: string;
	mode: WorkspaceSandboxMode;
	headCommit?: string;
	capturedAt: string;
	completeness: "complete" | "truncated";
	entries: BaselineManifest;
}

function fingerprint(path: string): BaselineEntry {
	const fd = openSync(path, "r");
	const buf = Buffer.allocUnsafe(65536);
	const digest = createHash("sha256");
	let size = 0;
	try {
		for (let n = readSync(fd, buf); n; n = readSync(fd, buf)) {
			size += n;
			digest.update(buf.subarray(0, n));
		}
	} finally {
		closeSync(fd);
	}
	return { hash: digest.digest("hex"), size };
}

function gitPaths(dir: string, prefix: string, base?: string): Set<string> {
	const result = execGit(dir, ["status", "--porcelain", "-z", "-uall", "--", "."]);
	if (!result.ok) throw new Error(result.stderr);
	const paths = new Set<string>();
	const add = (path: string) => {
		if (path && (!prefix || path.startsWith(prefix + "/"))) paths.add(prefix ? path.slice(prefix.length + 1) : path);
	};
	const fields = result.stdout.split("\0");
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		add(field.slice(3));
		if (/[RC]/.test(field.slice(0, 2))) add(fields[++i]);
	}
	if (base) {
		const diff = execGit(dir, ["diff", "--no-relative", "--no-renames", "--name-only", "-z", base, "--", "."]);
		if (!diff.ok) throw new Error(diff.stderr);
		for (const path of diff.stdout.split("\0")) add(path);
	}
	return paths;
}

function hasExactSpelling(dir: string, relativePath: string, absolutePath: string): boolean {
	return (
		process.platform !== "win32" ||
		!existsSync(absolutePath) ||
		relative(realpathSync.native(dir), realpathSync.native(absolutePath)).split(sep).join("/") === relativePath
	);
}

function captureBaseline(
	mount: WorkspaceMountRecord,
	threadId: string,
	mode: WorkspaceSandboxMode,
	dir: string,
	overlayPaths?: ReadonlySet<string>,
): string {
	const entries: BaselineManifest = Object.create(null);
	let truncated = false;
	if (mount.kind === "git" && mount.headCommit) {
		const paths = gitPaths(dir, resolveGitRelPrefix(mount), mount.headCommit);
		for (const path of overlayPaths ?? []) paths.add(path);
		let previewBudget = 1024 * 1024;
		for (const rel of paths) {
			const path = assertNoSymlinkEscape(dir, rel);
			if (!existsSync(path) || !statSync(path).isFile() || !hasExactSpelling(dir, rel, path)) {
				entries[rel] = { hash: "", size: 0 };
				continue;
			}
			const entry = fingerprint(path);
			if (entry.size <= Math.min(previewBudget, MAX_DIFF_TEXT_BYTES)) {
				entry.preview = readFileSync(path).toString("base64");
				previewBudget -= entry.size;
			}
			entries[rel] = entry;
		}
	} else if (mount.kind !== "unbound") {
		if (mount.kind === "git") gitPaths(dir, resolveGitRelPrefix(mount));
		const files = listWorkspaceFiles(dir, 2001);
		truncated = files.length > 2000;
		let previewBudget = 1024 * 1024;
		for (const file of files.slice(0, 2000)) {
			const path = join(dir, file.path);
			const entry = fingerprint(path);
			if (mode === "direct" && entry.size <= Math.min(MAX_DIFF_TEXT_BYTES, previewBudget)) {
				const bytes = readFileSync(path);
				if (!isLikelyBinary(bytes)) {
					entry.preview = bytes.toString("base64");
					previewBudget -= bytes.length;
				}
			}
			entries[file.path] = entry;
		}
	}
	const baseline: WorkspaceBaseline = {
		baselineId: randomUUID(),
		threadId,
		workspaceId: mount.workspaceId,
		mode,
		headCommit: mount.headCommit,
		capturedAt: new Date().toISOString(),
		completeness: truncated ? "truncated" : "complete",
		entries,
	};
	return JSON.stringify(baseline);
}

export type BaselineManifest = Record<string, BaselineEntry>;

function execGit(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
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
	const statusRes = execGit(rootPath, ["status", "--porcelain", "-z", "-uall"]);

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
	const manifest: BaselineManifest = Object.create(null);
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
				manifest[rel] = fingerprint(full);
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
		return {
			workingDir: mount.rootPath,
			baseCommit: mount.headCommit,
			baselineManifestJson: captureBaseline(mount, threadId, sandboxMode, mount.rootPath),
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
		mkdirSync(effectiveWorkingDir, { recursive: true });
		// Include the user's uncommitted working bytes in the isolated starting snapshot.
		const overlay = gitPaths(mount.rootPath, resolveGitRelPrefix(mount), mount.headCommit);
		const shadow = join(worktreesRoot, threadId + ".base");
		if (existsSync(shadow)) throw new Error("Shadow baseline already exists: " + shadow);
		const sources = new Map<string, string>();
		for (const path of overlay) {
			const src = assertNoSymlinkEscape(mount.rootPath, path);
			const dest = assertNoSymlinkEscape(effectiveWorkingDir, path);
			if (existsSync(src) && statSync(src).isFile() && hasExactSpelling(mount.rootPath, path, src)) {
				sources.set(path, src);
			} else if (existsSync(dest) && lstatSync(dest).isFile() && hasExactSpelling(effectiveWorkingDir, path, dest)) {
				unlinkSync(dest);
			}
		}
		for (const [path, src] of sources) {
			const dest = assertNoSymlinkEscape(effectiveWorkingDir, path);
			const saved = join(shadow, path);
			mkdirSync(dirname(dest), { recursive: true });
			mkdirSync(dirname(saved), { recursive: true });
			cpSync(src, dest);
			cpSync(dest, saved);
		}
		return {
			workingDir: realpathSync(effectiveWorkingDir),
			worktreeBranch: branchName,
			baselineManifestJson: captureBaseline(mount, threadId, sandboxMode, effectiveWorkingDir, overlay),
			baseCommit: mount.headCommit,
		};
	}

	const baseCopyDir = join(worktreesRoot, `${threadId}.base`);
	if (existsSync(baseCopyDir)) {
		throw new Error(`Shadow baseline already exists for thread ${threadId}: ${baseCopyDir}`);
	}
	copyDirectoryFiltered(mount.rootPath, targetDir);
	copyDirectoryFiltered(targetDir, baseCopyDir);
	return {
		workingDir: realpathSync(targetDir),
		baselineManifestJson: captureBaseline({ ...mount, kind: "folder" }, threadId, sandboxMode, targetDir),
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

function gitShowFileBuffer(gitRoot: string, commit: string, repoRelPath: string): Buffer | undefined {
	const object = commit + ":" + repoRelPath;
	const size = execGit(gitRoot, ["cat-file", "-s", object]);
	if (!size.ok) return undefined;
	return execFileSync("git", ["cat-file", "blob", object], {
		cwd: gitRoot,
		maxBuffer: Math.max(1024 * 1024, Number(size.stdout) + 1),
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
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

	const stored = JSON.parse(params.baselineManifestJson ?? "{}");
	const envelope: WorkspaceBaseline | undefined = typeof stored.baselineId === "string" ? stored : undefined;
	const baseline: BaselineManifest = Object.assign(Object.create(null), envelope?.entries ?? stored);
	if (mount.kind === "git" && baseCommit && mount.gitRoot) {
		const prefix = resolveGitRelPrefix(mount);
		const candidates = gitPaths(workingDir, prefix, baseCommit);
		for (const path of Object.keys(baseline)) candidates.add(path);
		const results: ThreadDiffFile[] = [];
		for (const path of [...candidates].sort()) {
			const entry = baseline[path];
			const original = entry
				? entry.preview !== undefined
					? Buffer.from(entry.preview, "base64")
					: undefined
				: gitShowFileBuffer(mount.gitRoot, baseCommit, prefix ? prefix + "/" + path : path);
			const beforeHash = entry ? entry.hash || undefined : original && sha256Buffer(original);
			const current = assertNoSymlinkEscape(workingDir, path);
			const spellingMatches = hasExactSpelling(workingDir, path, current);
			const file =
				spellingMatches && existsSync(current) && statSync(current).isFile() ? fingerprint(current) : undefined;
			if (file?.hash === beforeHash) continue;
			const status: ThreadDiffFile["status"] = !file ? "deleted" : !beforeHash ? "added" : "modified";
			const modified = file && file.size <= MAX_DIFF_TEXT_BYTES ? readFileSync(current) : undefined;
			const preview =
				(beforeHash && !original) || (file && !modified)
					? { path, status, additions: 0, deletions: 0, patch: "Content preview unavailable: " + path }
					: buildUnifiedDiffEntry(path, status, original, modified);
			results.push({ ...preview, beforeHash, afterHash: file?.hash });
		}
		return results;
	}

	const current = buildDirectoryManifest(workingDir);
	const allPaths = new Set([...Object.keys(baseline), ...Object.keys(current)]);
	const baseCopyDir =
		params.worktreesRoot && params.threadId ? join(params.worktreesRoot, `${params.threadId}.base`) : undefined;

	const diffs: ThreadDiffFile[] = [];
	for (const relPath of [...allPaths].sort()) {
		let prev = baseline[relPath];
		const diskPath = assertNoSymlinkEscape(workingDir, relPath);
		const curr =
			current[relPath] ??
			(prev && existsSync(diskPath) && statSync(diskPath).isFile() ? fingerprint(diskPath) : undefined);
		if (!envelope && prev?.hash.startsWith("size:")) {
			const shadow =
				baseCopyDir && existsSync(baseCopyDir) ? assertNoSymlinkEscape(baseCopyDir, relPath) : undefined;
			if (shadow && existsSync(shadow)) prev = fingerprint(shadow);
			else if (prev.size === curr?.size)
				continue; // Legacy direct baselines stored no original bytes.
			else prev = { ...prev, hash: "" };
		}
		if (!prev && envelope?.completeness === "truncated") continue;
		if (prev && curr && prev.hash === curr.hash) continue;

		let origBuf: Buffer | undefined;
		if (prev?.preview !== undefined) origBuf = Buffer.from(prev.preview, "base64");
		else if (prev && prev.size <= MAX_DIFF_TEXT_BYTES && baseCopyDir && existsSync(join(baseCopyDir, relPath))) {
			origBuf = readFileSync(assertNoSymlinkEscape(baseCopyDir, relPath));
		}
		const modBuf = curr && curr.size <= MAX_DIFF_TEXT_BYTES ? readFileSync(diskPath) : undefined;

		const status: ThreadDiffFile["status"] = !prev ? "added" : !curr ? "deleted" : "modified";
		if (origBuf && sha256Buffer(origBuf) !== prev?.hash) origBuf = undefined;
		const preview =
			(prev && !origBuf) || (curr && !modBuf)
				? { path: relPath, status, additions: 0, deletions: 0, patch: "Content preview unavailable: " + relPath }
				: buildUnifiedDiffEntry(relPath, status, origBuf, modBuf);
		diffs.push({ ...preview, beforeHash: prev?.hash || undefined, afterHash: curr?.hash });
	}
	return diffs;
}

export interface ThreadApplyPreimage {
	path: string;
	before?: string;
	beforeHash?: string;
	afterHash?: string;
}

function replaceApplyFile(path: string, bytes?: Buffer): void {
	if (bytes === undefined) {
		unlinkSync(path);
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	const temporary = join(dirname(path), ".rts-apply-" + randomUUID());
	try {
		writeFileSync(temporary, bytes, {
			flag: "wx",
			flush: true,
			mode: existsSync(path) ? statSync(path).mode : undefined,
		});
		renameSync(temporary, path);
	} finally {
		if (existsSync(temporary)) unlinkSync(temporary);
	}
}

export function restoreThreadApply(root: string, files: readonly ThreadApplyPreimage[]): void {
	const restore: ThreadApplyPreimage[] = [];
	for (const file of files) {
		const path = assertNoSymlinkEscape(root, file.path, { checkHardLinks: true });
		const hash = existsSync(path) ? fingerprint(path).hash : undefined;
		if (hash === file.beforeHash) continue;
		if (hash !== file.afterHash) throw new WorkspaceApplyConflictError([file.path]);
		restore.push(file);
	}
	for (const file of restore.reverse()) {
		const path = assertNoSymlinkEscape(root, file.path, { checkHardLinks: true });
		if ((existsSync(path) ? fingerprint(path).hash : undefined) !== file.afterHash)
			throw new WorkspaceApplyConflictError([file.path]);
		replaceApplyFile(path, file.before === undefined ? undefined : Buffer.from(file.before, "base64"));
	}
}

export function applyThreadChanges(params: {
	onPrepared?: (files: ThreadApplyPreimage[]) => void;
	mount: WorkspaceMountRecord;
	workingDir: string;
	sandboxMode: WorkspaceSandboxMode;
	baseCommit?: string;
	baselineManifestJson?: string;
	worktreesRoot?: string;
	threadId?: string;
	selectedPaths?: readonly string[];
}): { appliedPaths: string[] } {
	const { mount, workingDir, sandboxMode } = params;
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
		const destHash = destExists ? fingerprint(destSafe).hash : undefined;
		if (destHash !== item.beforeHash) conflicts.push(item.path);
	}

	if (conflicts.length > 0) {
		throw new WorkspaceApplyConflictError(conflicts);
	}

	const files = targetDiffs.map((item) => {
		const dest = assertNoSymlinkEscape(mount.rootPath, item.path, { checkHardLinks: true });
		const before = existsSync(dest) ? readFileSync(dest) : undefined;
		const next = item.status === "deleted" ? undefined : readFileSync(assertNoSymlinkEscape(workingDir, item.path));
		const beforeHash = before && sha256Buffer(before);
		const afterHash = next && sha256Buffer(next);
		if (beforeHash !== item.beforeHash || afterHash !== item.afterHash)
			throw new WorkspaceApplyConflictError([item.path]);
		return { preimage: { path: item.path, before: before?.toString("base64"), beforeHash, afterHash }, next };
	});
	const preimages = files.map((file) => file.preimage);
	params.onPrepared?.(preimages);
	const applied: ThreadApplyPreimage[] = [];
	try {
		for (const { preimage, next } of files) {
			const dest = assertNoSymlinkEscape(mount.rootPath, preimage.path, { checkHardLinks: true });
			if ((existsSync(dest) ? fingerprint(dest).hash : undefined) !== preimage.beforeHash)
				throw new WorkspaceApplyConflictError([preimage.path]);
			replaceApplyFile(dest, next);
			applied.push(preimage);
		}
	} catch (error) {
		restoreThreadApply(mount.rootPath, applied);
		throw error;
	}
	return { appliedPaths: applied.map((file) => file.path) };
}

export function discardThreadChanges(params: {
	baselineManifestJson?: string;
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
		const stored = JSON.parse(params.baselineManifestJson ?? "{}") as Partial<WorkspaceBaseline>;
		const entries = Object.entries(stored.entries ?? {});
		const shadow = params.worktreesRoot && params.threadId && join(params.worktreesRoot, params.threadId + ".base");
		for (const [path, entry] of entries) {
			if (entry.hash && (!shadow || fingerprint(assertNoSymlinkEscape(shadow, path)).hash !== entry.hash))
				throw new Error("Cannot restore baseline bytes for " + path);
		}
		for (const args of [
			["reset", "--hard", baseCommit],
			["clean", "-fd"],
		]) {
			const result = execGit(workingDir, args);
			if (!result.ok) throw new Error(result.stderr);
		}
		for (const [path, entry] of entries) {
			const dest = assertNoSymlinkEscape(workingDir, path);
			if (!entry.hash && existsSync(dest) && hasExactSpelling(workingDir, path, dest) && lstatSync(dest).isFile())
				unlinkSync(dest);
		}
		for (const [path, entry] of entries) {
			if (!entry.hash || !shadow) continue;
			const dest = assertNoSymlinkEscape(workingDir, path);
			mkdirSync(dirname(dest), { recursive: true });
			cpSync(assertNoSymlinkEscape(shadow, path), dest);
		}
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
