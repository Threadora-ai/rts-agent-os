import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireWorkspaceWriterLockAsync } from "../harness/patch-transaction.ts";
import { inspectionPath } from "../harness/workspace-inspection.ts";

function sizeOf(path: string): number {
	const stat = lstatSync(path);
	if (stat.isSymbolicLink()) throw new Error("Linked temporary artifacts cannot be cleaned");
	if (stat.isFile()) return stat.size;
	if (!stat.isDirectory()) throw new Error("Unsupported artifact type");
	let bytes = 0;
	for (const name of readdirSync(path)) {
		const child = join(path, name);
		if (
			lstatSync(child).isFile() &&
			!/^(?:cache\.txt|local state|preferences|secure preferences|history|visited links|web data|cookies|login data|network persistent state|last version|first run|lock|log(?:\.old)?|current|manifest-\d+|data_\d+|f_[\da-f]+|index|the-real-index|[\da-f]{8,}(?:_\d+)?|.+\.(?:bin|dat|log|ldb|sst|db|db-wal|db-shm|sqlite|tmp|pma|dmp|lock))$/i.test(
				name,
			)
		)
			throw new Error("Contains an unrecognized file; preserve the directory");
		if ([".git", ".svn", ".hg"].includes(name)) throw new Error("Contains project metadata");
		bytes += sizeOf(child);
	}
	return bytes;
}
export function listTempArtifacts(root: string, keys: readonly string[]) {
	const artifacts = [];
	for (const item of readdirSync(root, { withFileTypes: true })) {
		if (
			!(item.isDirectory() && /^\.ud_[\w-]+$/i.test(item.name)) &&
			!(item.isFile() && /^_(?:c_|preview|shot)[\w.-]*\.png$/i.test(item.name))
		)
			continue;
		try {
			const { full } = inspectionPath(root, item.name, keys);
			artifacts.push({
				path: item.name,
				bytes: sizeOf(full),
				kind: item.isDirectory() ? "browser_profile" : "preview_image",
			});
		} catch {
			/* Links and directories containing user source stay outside cleanup. */
		}
	}
	return { artifacts, totalBytes: artifacts.reduce((s, x) => s + x.bytes, 0) };
}
export async function cleanTempArtifacts(
	root: string,
	keys: readonly string[],
	locks: string,
	trash: string,
	paths?: readonly string[],
	dryRun = true,
	signal?: AbortSignal,
) {
	const unlock = await acquireWorkspaceWriterLockAsync(locks, signal);
	try {
		const scan = listTempArtifacts(root, keys);
		const byPath = new Map(scan.artifacts.map((a) => [a.path, a]));
		const artifacts = paths
			? [...new Set(paths)].map((p) => {
					const a = byPath.get(p);
					if (!a) throw new Error("Unrecognized temporary artifact: " + p);
					return a;
				})
			: scan.artifacts;
		const totalBytes = artifacts.reduce((s, a) => s + a.bytes, 0);
		if (dryRun || !artifacts.length) return { dryRun, artifacts, totalBytes, executed: false };
		const receiptId = randomUUID(),
			dest = join(trash, receiptId);
		mkdirSync(dest, { recursive: true });
		const moved: string[] = [];
		const manifest = join(dest, "receipt.json");
		const crossed = lstatSync(root).dev !== lstatSync(dest).dev;
		const stage = crossed ? join(root, ".rts-clean-" + receiptId) : dest;
		if (crossed) mkdirSync(stage);
		writeFileSync(
			manifest,
			JSON.stringify({ receiptId, root, stage, paths: artifacts.map((a) => a.path), state: "moving" }),
		);
		try {
			for (const a of artifacts) {
				signal?.throwIfAborted();
				const { full } = inspectionPath(root, a.path, keys);
				sizeOf(full);
				renameSync(full, join(stage, a.path));
				moved.push(a.path);
				if (crossed)
					cpSync(join(stage, a.path), join(dest, a.path), { recursive: true, force: false, errorOnExist: true });
			}
			writeFileSync(manifest, JSON.stringify({ receiptId, root, artifacts, state: "completed" }));
		} catch (e) {
			for (const p of moved.reverse()) if (!existsSync(join(root, p))) renameSync(join(stage, p), join(root, p));
			throw e;
		}
		if (crossed) rmSync(stage, { recursive: true, force: true });
		return { dryRun: false, executed: true, receiptId, artifacts, totalBytes };
	} finally {
		unlock();
	}
}
