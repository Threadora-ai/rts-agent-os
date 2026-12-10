import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { EventEmitterFn, MineLeaseStore } from "./mine-leases.ts";
import { assertNoSymlinkEscape, isPathWithinRoots, normalizeRelativeScope } from "./path-guard.ts";

const EXCLUDED_DIRS = new Set([".git", "node_modules"]);

export class ScopeViolationError extends Error {
	readonly offendingPaths: string[];

	constructor(message: string, offendingPaths: string[]) {
		super(message);
		this.name = "ScopeViolationError";
		this.offendingPaths = offendingPaths;
	}
}

export class StaleBaseError extends Error {
	readonly stalePaths: string[];

	constructor(message: string, stalePaths: string[]) {
		super(message);
		this.name = "StaleBaseError";
		this.stalePaths = stalePaths;
	}
}

export interface StagingView {
	stagingDir: string;
	baseRevision: number;
	baseManifest: Record<string, string>;
}

export interface StagingChangeSet {
	added: string[];
	modified: string[];
	deleted: string[];
	contents: Map<string, Buffer>;
}

export interface PublishOptions {
	campaignId: string;
	workspaceDir: string;
	stagingDir: string;
	baseRevision: number;
	baseManifest: Record<string, string>;
	leaseId: string;
	fenceToken: number;
}

export interface PublishResult {
	revision: number;
	changedFiles: string[];
	unifiedDiff: string;
}

function sha256Buffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function runGit(cwd: string, args: readonly string[], input?: string): string {
	return execFileSync("git", [...args], {
		cwd,
		encoding: "utf8",
		input,
		stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		windowsHide: true,
		maxBuffer: 10 * 1024 * 1024,
	});
}

export function readHighestRtsGitRevisionTag(workspaceDir: string): number | null {
	if (!existsSync(join(workspaceDir, ".git"))) {
		return null;
	}
	try {
		const raw = runGit(workspaceDir, ["tag", "--list", "rts-rev-*"]);
		let maxRev: number | null = null;
		for (const line of raw.split(/\r?\n/)) {
			const match = line.trim().match(/^rts-rev-(\d+)$/);
			if (!match) continue;
			const rev = Number(match[1]);
			if (Number.isInteger(rev) && (maxRev === null || rev > maxRev)) {
				maxRev = rev;
			}
		}
		return maxRev;
	} catch {
		return null;
	}
}

function collectWorkspaceFiles(
	rootDir: string,
	options?: { checkHardLinks?: boolean },
): Map<string, { fullPath: string; hash: string; content: Buffer }> {
	const files = new Map<string, { fullPath: string; hash: string; content: Buffer }>();
	if (!existsSync(rootDir)) return files;

	const walk = (relPrefix: string): void => {
		const dirPath = relPrefix ? join(rootDir, relPrefix) : rootDir;
		const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (EXCLUDED_DIRS.has(entry.name)) continue;
			const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			const safePath = assertNoSymlinkEscape(rootDir, relPath, options);
			if (entry.isSymbolicLink()) {
				throw new Error(`Symbolic link rejected in workspace tree: ${relPath}`);
			}
			if (entry.isDirectory()) {
				walk(relPath);
			} else if (entry.isFile()) {
				const content = readFileSync(safePath);
				files.set(relPath, { fullPath: safePath, hash: sha256Buffer(content), content });
			}
		}
	};

	walk("");
	return files;
}

export class WorkspacePublisher {
	private readonly store: SqliteStore;
	private readonly leaseStore: MineLeaseStore;
	private readonly onEvent?: EventEmitterFn;
	private readonly publishQueues = new Map<string, Promise<unknown>>();

	constructor(store: SqliteStore, leaseStore: MineLeaseStore, onEvent?: EventEmitterFn) {
		this.store = store;
		this.leaseStore = leaseStore;
		this.onEvent = onEvent;
	}

	withCampaignLock<T>(campaignId: string, fn: () => T | Promise<T>): Promise<T> {
		const previous = this.publishQueues.get(campaignId) ?? Promise.resolve();
		const run = previous.then(fn, fn);
		const marker = run.then(
			() => undefined,
			() => undefined,
		);
		this.publishQueues.set(campaignId, marker);
		void marker.finally(() => {
			if (this.publishQueues.get(campaignId) === marker) {
				this.publishQueues.delete(campaignId);
			}
		});
		return run;
	}

	initWorkspace(workspaceDir: string, metadata?: Record<string, unknown>): void {
		mkdirSync(workspaceDir, { recursive: true });
		if (!existsSync(join(workspaceDir, ".git"))) {
			runGit(workspaceDir, ["init"]);
			runGit(workspaceDir, ["config", "user.name", "RTS-Agent-OS"]);
			runGit(workspaceDir, ["config", "user.email", "rts-agent-os@local"]);
			runGit(workspaceDir, ["config", "core.autocrlf", "false"]);
		}
		const markerPath = join(workspaceDir, ".rts-campaign.json");
		if (!existsSync(markerPath)) {
			writeFileSync(
				markerPath,
				`${JSON.stringify({ initializedAt: new Date().toISOString(), ...(metadata ?? {}) }, null, 2)}\n`,
				"utf8",
			);
		}
		const status = runGit(workspaceDir, ["status", "--porcelain"]).trim();
		const hasHead = (() => {
			try {
				runGit(workspaceDir, ["rev-parse", "--verify", "HEAD"]);
				return true;
			} catch {
				return false;
			}
		})();
		if (!hasHead || status.length > 0) {
			runGit(workspaceDir, ["add", "-A"]);
			runGit(workspaceDir, ["commit", "-m", "chore: initialize campaign workspace rev 0"]);
		}
		try {
			runGit(workspaceDir, ["rev-parse", "--verify", "refs/tags/rts-rev-0"]);
		} catch {
			runGit(workspaceDir, ["tag", "-f", "rts-rev-0", "HEAD"]);
		}
	}

	createStagingView(workspaceDir: string, stagingDir: string, baseRevision: number): StagingView {
		rmSync(stagingDir, { recursive: true, force: true });
		mkdirSync(stagingDir, { recursive: true });
		const sourceFiles = collectWorkspaceFiles(workspaceDir);
		const baseManifest: Record<string, string> = {};
		for (const [relPath, info] of sourceFiles) {
			const destPath = join(stagingDir, relPath);
			mkdirSync(dirname(destPath), { recursive: true });
			copyFileSync(info.fullPath, destPath);
			baseManifest[relPath] = info.hash;
		}
		return { stagingDir, baseRevision, baseManifest };
	}

	prepareStagingView(
		campaignId: string,
		workspaceDir: string,
		stagingDir: string,
		fallbackRevision = 0,
	): Promise<StagingView> {
		return this.withCampaignLock(campaignId, async () => {
			const liveRev = this.store.getCampaign(campaignId)?.revision ?? fallbackRevision;
			return this.createStagingView(workspaceDir, stagingDir, liveRev);
		});
	}

	computeChanges(stagingDir: string, baseManifest: Record<string, string>): StagingChangeSet {
		const stagedFiles = collectWorkspaceFiles(stagingDir, { checkHardLinks: true });
		const added: string[] = [];
		const modified: string[] = [];
		const deleted: string[] = [];
		const contents = new Map<string, Buffer>();

		for (const [relPath, info] of stagedFiles) {
			const baseHash = baseManifest[relPath];
			if (baseHash === undefined) {
				added.push(relPath);
				contents.set(relPath, info.content);
			} else if (baseHash !== info.hash) {
				modified.push(relPath);
				contents.set(relPath, info.content);
			}
		}
		for (const basePath of Object.keys(baseManifest)) {
			if (!stagedFiles.has(basePath)) {
				deleted.push(basePath);
			}
		}

		added.sort();
		modified.sort();
		deleted.sort();
		return { added, modified, deleted, contents };
	}

	publish(options: PublishOptions): Promise<PublishResult> {
		return this.withCampaignLock(options.campaignId, async () => {
			const lease = this.leaseStore.verifyFence(options.leaseId, options.fenceToken);
			const changes = this.computeChanges(options.stagingDir, options.baseManifest);
			const allChanged = [...changes.added, ...changes.modified, ...changes.deleted];

			if (allChanged.length === 0) {
				const currentRev = this.store.getCampaign(options.campaignId)?.revision ?? options.baseRevision;
				return { revision: currentRev, changedFiles: [], unifiedDiff: "" };
			}

			const outOfScope = allChanged.filter((relPath) => !isPathWithinRoots(relPath, lease.canonicalRoots));
			if (outOfScope.length > 0) {
				throw new ScopeViolationError(
					`Sector "${lease.sectorId}" modified files outside leased writeRoots (${lease.canonicalRoots.join(", ")}): ${outOfScope.join(", ")}`,
					outOfScope,
				);
			}

			// Verify every touched file still matches its base hash in the canonical workspace.
			const stalePaths = allChanged.filter((relPath) => {
				const target = assertNoSymlinkEscape(options.workspaceDir, relPath, { checkHardLinks: true });
				return (
					(existsSync(target) ? sha256Buffer(readFileSync(target)) : undefined) !== options.baseManifest[relPath]
				);
			});
			if (stalePaths.length > 0) {
				throw new StaleBaseError(
					`Stale base revision detected while publishing sector "${lease.sectorId}": ${stalePaths.join(", ")}`,
					stalePaths,
				);
			}

			// Materialize validated changes into canonical workspace.
			for (const relPath of [...changes.added, ...changes.modified]) {
				const target = assertNoSymlinkEscape(options.workspaceDir, relPath);
				mkdirSync(dirname(target), { recursive: true });
				const content = changes.contents.get(relPath)!;
				writeFileSync(target, content);
			}
			for (const relPath of changes.deleted) {
				const target = assertNoSymlinkEscape(options.workspaceDir, relPath);
				rmSync(target, { force: true });
			}

			const campaign = this.store.getCampaign(options.campaignId);
			const nextRev = (campaign?.revision ?? options.baseRevision) + 1;
			const pathspecInput = ["--pathspec-from-file=-", "--pathspec-file-nul"];
			if (changes.added.length > 0) {
				runGit(
					options.workspaceDir,
					["--literal-pathspecs", "add", "--intent-to-add", ...pathspecInput],
					changes.added.join("\0") + "\0",
				);
			}

			// Limit both the patch and the commit to the leased files, even if the index contains other work.
			let unifiedDiff = "";
			let batch: string[] = [];
			let batchLength = 0;
			const collectPatch = () =>
				runGit(options.workspaceDir, ["--literal-pathspecs", "diff", "--no-renames", "HEAD", "--", ...batch]);
			for (const path of allChanged) {
				if (batchLength + path.length > 12_000 && batch.length) {
					unifiedDiff += collectPatch();
					batch = [];
					batchLength = 0;
				}
				batch.push(path);
				batchLength += path.length + 3;
			}
			unifiedDiff += collectPatch();
			if (unifiedDiff) {
				runGit(
					options.workspaceDir,
					[
						"--literal-pathspecs",
						"commit",
						"--only",
						...pathspecInput,
						"-m",
						`rts: publish sector ${lease.sectorId} (rev ${nextRev}, fence ${lease.fenceToken})`,
					],
					allChanged.join("\0") + "\0",
				);
			}
			runGit(options.workspaceDir, ["tag", "-f", `rts-rev-${nextRev}`, "HEAD"]);

			const publishEvents = this.store.runInTransaction(() => {
				this.store.updateCampaignRevision(options.campaignId, nextRev);
				this.store.recordSectorChangedFiles(options.campaignId, lease.sectorId, allChanged);
				const revEnv = this.store.appendEvent(
					options.campaignId,
					"revision.published",
					{
						revision: nextRev,
						sectorId: lease.sectorId,
						leaseId: lease.leaseId,
						fenceToken: lease.fenceToken,
						changedFiles: allChanged,
					},
					nextRev,
				);
				const telemetry = this.store.getModuleTelemetry(options.campaignId, lease.sectorId);
				const telemetryEnv = telemetry
					? this.store.appendEvent(options.campaignId, "module.telemetry", { module: telemetry }, nextRev)
					: undefined;
				return telemetryEnv ? [revEnv, telemetryEnv] : [revEnv];
			});
			for (const ev of publishEvents) {
				this.onEvent?.(ev);
			}

			return {
				revision: nextRev,
				changedFiles: allChanged,
				unifiedDiff,
			};
		});
	}

	getDiff(workspaceDir: string, fromRev?: number, toRev?: number, relPath?: string): string {
		if (!existsSync(join(workspaceDir, ".git"))) {
			return "";
		}
		const logCountRaw = runGit(workspaceDir, ["rev-list", "--count", "HEAD"]).trim();
		const commitCount = Number(logCountRaw);
		if (!Number.isFinite(commitCount) || commitCount <= 1) {
			return "";
		}
		const resolveRef = (rev: number | undefined, fallback: string): string => {
			if (rev !== undefined && Number.isInteger(rev) && rev >= 0) {
				const tagName = `rts-rev-${rev}`;
				try {
					runGit(workspaceDir, ["rev-parse", "--verify", `refs/tags/${tagName}`]);
					return tagName;
				} catch {
					const maxOffset = commitCount - 1;
					const offset = Math.max(0, Math.min(maxOffset, maxOffset - rev));
					return `HEAD~${offset}`;
				}
			}
			return fallback;
		};
		const fromRef = resolveRef(fromRev, "HEAD~1");
		const toRef = resolveRef(toRev, "HEAD");

		const args = ["diff", fromRef, toRef];
		if (relPath) {
			const clean = normalizeRelativeScope(relPath);
			args.push("--", clean);
		}
		return runGit(workspaceDir, args);
	}
}
