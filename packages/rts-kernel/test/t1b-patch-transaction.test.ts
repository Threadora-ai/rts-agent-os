import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyPatchTransaction,
	createHarnessExtensionFactory,
	createRtsKernelRuntime,
	getPermissionTools,
	PatchConflictError,
	PatchValidationError,
	recoverIncompletePatchTransactions,
	resolvePosixCreateMode,
} from "../src/index.ts";

const tempDirs: string[] = [];
const spawnedChildren: Array<{ kill: () => void }> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (spawnedChildren.length > 0) {
		try {
			spawnedChildren.pop()?.kill();
		} catch {
			// Ignore already exited child.
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

async function spawnCrashAtBarrier(params: {
	barrier: string;
	workspaceId: string;
	workingDir: string;
	journalsDir: string;
	locksDir: string;
	failAtOp1?: boolean;
}): Promise<void> {
	const moduleUrl = new URL("../src/harness/patch-transaction.ts", import.meta.url).href;
	const script = `
		import { applyPatchTransaction } from ${JSON.stringify(moduleUrl)};
		const failOnSecond = ${JSON.stringify(Boolean(params.failAtOp1))};
		const ac = new AbortController();
		await applyPatchTransaction(
			{
				operations: [
					{ kind: "replace", path: "a.txt", oldText: "alpha_old", newText: "alpha_new" },
					{ kind: "create", path: "created.txt", newText: "fresh_content" },
				],
			},
			{
				workspaceId: ${JSON.stringify(params.workspaceId)},
				workingDir: ${JSON.stringify(params.workingDir)},
				journalsDir: ${JSON.stringify(params.journalsDir)},
				locksDir: ${JSON.stringify(params.locksDir)},
				approvedDeletePaths: new Set(),
				signal: ac.signal,
				testBarrier: async (stage) => {
					if (failOnSecond && stage === "after_op:0") {
						ac.abort();
						return;
					}
					if (stage === ${JSON.stringify(params.barrier)}) {
						process.stdout.write("BARRIER_HIT\\n");
						await new Promise(() => {});
					}
				},
			},
		);
	`;

	const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	spawnedChildren.push({ kill: () => child.kill("SIGKILL") });

	await new Promise<void>((resolveBarrier, rejectBarrier) => {
		let out = "";
		let err = "";
		child.stdout?.on("data", (d: Buffer) => {
			out += d.toString("utf8");
			if (out.includes("BARRIER_HIT")) resolveBarrier();
		});
		child.stderr?.on("data", (d: Buffer) => {
			err += d.toString("utf8");
		});
		child.once("exit", (code) => {
			if (!out.includes("BARRIER_HIT")) {
				rejectBarrier(new Error(`Crash fixture exited before barrier ${params.barrier} (${code}): ${err}`));
			}
		});
	});

	const exited = new Promise<void>((r) => child.once("exit", () => r()));
	child.kill("SIGKILL");
	await exited;
}

describe("T1-B-03: Transactional Multi-File Patch & Boot Recovery", () => {
	it("rejects overlapping matches, invalid UTF-8, duplicate physical targets, unconsented delete, and leaves bytes intact including BOM+CRLF", async () => {
		const root = makeTempDir("rts-patch-preflight-");
		const workDir = join(root, "ws");
		const journalsDir = join(root, "patch-journals");
		const locksDir = join(root, "locks");
		mkdirSync(workDir, { recursive: true });

		const origABytes = Buffer.concat([
			Buffer.from([0xef, 0xbb, 0xbf]),
			Buffer.from("line1=alpha\r\nline2=beta\r\n", "utf8"),
		]);
		writeFileSync(join(workDir, "a.txt"), origABytes);
		writeFileSync(join(workDir, "overlap.txt"), "aaa\n", "utf8");
		writeFileSync(join(workDir, "bad.bin"), Buffer.from([0xff, 0xfe, 0xfa, 0xfb]));
		writeFileSync(join(workDir, "del.txt"), "delete me\r\n", "utf8");

		// Overlapping match on last op leaves earlier ops untouched
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "replace", path: "a.txt", oldText: "line1=alpha", newText: "line1=CHANGED" },
						{ kind: "create", path: "new.txt", newText: "should not exist" },
						{ kind: "replace", path: "overlap.txt", oldText: "aa", newText: "zz" },
					],
				},
				{ workspaceId: "ws_1", workingDir: workDir, journalsDir, locksDir },
			),
		).rejects.toThrow(PatchValidationError);

		expect(readFileSync(join(workDir, "a.txt")).equals(origABytes)).toBe(true);
		expect(existsSync(join(workDir, "new.txt"))).toBe(false);

		// Invalid UTF-8 rejected
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "replace", path: "bad.bin", oldText: "x", newText: "y" }] },
				{ workspaceId: "ws_1", workingDir: workDir, journalsDir, locksDir },
			),
		).rejects.toThrow(PatchValidationError);

		// Duplicate physical target rejected
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "replace", path: "a.txt", oldText: "line1=alpha", newText: "x" },
						{ kind: "replace", path: "./A.txt", oldText: "line2=beta", newText: "y" },
					],
				},
				{ workspaceId: "ws_1", workingDir: workDir, journalsDir, locksDir },
			),
		).rejects.toThrow(PatchValidationError);

		// Delete without explicit consent rejected; mismatched oldText rejected
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "delete", path: "del.txt", oldText: "delete me\r\n" }] },
				{ workspaceId: "ws_1", workingDir: workDir, journalsDir, locksDir },
			),
		).rejects.toThrow(PatchValidationError);
		expect(existsSync(join(workDir, "del.txt"))).toBe(true);

		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "delete", path: "del.txt", oldText: "wrong" }] },
				{
					workspaceId: "ws_1",
					workingDir: workDir,
					journalsDir,
					locksDir,
					approvedDeletePaths: new Set(["del.txt"]),
				},
			),
		).rejects.toThrow(PatchValidationError);

		// Combined replace + create + consented delete preserves BOM and untouched CRLF
		const ok = await applyPatchTransaction(
			{
				operations: [
					{ kind: "replace", path: "a.txt", oldText: "line1=alpha", newText: "line1=ALPHA_V2" },
					{ kind: "create", path: "new.txt", newText: "hello created\n" },
					{ kind: "delete", path: "del.txt", oldText: "delete me\r\n" },
				],
			},
			{
				workspaceId: "ws_1",
				workingDir: workDir,
				journalsDir,
				locksDir,
				approvedDeletePaths: new Set(["del.txt"]),
			},
		);
		expect(ok.changedPaths).toEqual(["a.txt", "new.txt", "del.txt"]);
		const expectedAfterA = Buffer.concat([
			Buffer.from([0xef, 0xbb, 0xbf]),
			Buffer.from("line1=ALPHA_V2\r\nline2=beta\r\n", "utf8"),
		]);
		expect(readFileSync(join(workDir, "a.txt")).equals(expectedAfterA)).toBe(true);
		expect(readFileSync(join(workDir, "new.txt"), "utf8")).toBe("hello created\n");
		expect(existsSync(join(workDir, "del.txt"))).toBe(false);
		expect(readdirSync(journalsDir)).toEqual([]);
	});

	it("recovers deterministically from child SIGKILL crashes across prepare, apply, rollback, commit, and conflicts", async () => {
		const root = makeTempDir("rts-patch-crash-");
		const origA = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha_old\r\nkeep\r\n", "utf8")]);

		// Case 1: Kill after prepare, after op 0, and during rollback -> double recovery restores originals idempotently
		for (const scenario of [
			{ name: "after_prepare", barrier: "after_prepare", failAtOp1: false },
			{ name: "after_op_0", barrier: "after_op:0", failAtOp1: false },
			{ name: "before_rollback_op_0", barrier: "before_rollback_op:0", failAtOp1: true },
		]) {
			const sub = join(root, scenario.name);
			const workDir = join(sub, "ws");
			const journalsDir = join(sub, "patch-journals");
			const locksDir = join(sub, "locks");
			mkdirSync(workDir, { recursive: true });
			writeFileSync(join(workDir, "a.txt"), origA);

			await spawnCrashAtBarrier({
				barrier: scenario.barrier,
				workspaceId: "ws_crash",
				workingDir: workDir,
				journalsDir,
				locksDir,
				failAtOp1: scenario.failAtOp1,
			});

			const r1 = await recoverIncompletePatchTransactions({
				journalsDir,
				locksDir,
				workspaceLookup: (id) => (id === "ws_crash" ? workDir : undefined),
			});
			expect(r1.conflicts, scenario.name).toEqual([]);
			expect(r1.recovered.length, scenario.name).toBe(1);
			expect(readFileSync(join(workDir, "a.txt")).equals(origA), scenario.name).toBe(true);
			expect(existsSync(join(workDir, "created.txt")), scenario.name).toBe(false);

			// Double recovery pass is strictly idempotent
			const r2 = await recoverIncompletePatchTransactions({
				journalsDir,
				locksDir,
				workspaceLookup: (id) => (id === "ws_crash" ? workDir : undefined),
			});
			expect(r2).toEqual({ recovered: [], conflicts: [] });
			expect(readdirSync(workDir)).toEqual(["a.txt"]);
		}

		// Case 2: Kill after commit before cleanup -> committed writes RETAINED, staging & journal cleaned
		{
			const sub = join(root, "after_commit");
			const workDir = join(sub, "ws");
			const journalsDir = join(sub, "patch-journals");
			const locksDir = join(sub, "locks");
			mkdirSync(workDir, { recursive: true });
			writeFileSync(join(workDir, "a.txt"), origA);

			await spawnCrashAtBarrier({
				barrier: "after_commit_before_cleanup",
				workspaceId: "ws_commit",
				workingDir: workDir,
				journalsDir,
				locksDir,
			});

			const rc = await recoverIncompletePatchTransactions({
				journalsDir,
				locksDir,
				workspaceLookup: (id) => (id === "ws_commit" ? workDir : undefined),
			});
			expect(rc.conflicts).toEqual([]);
			expect(rc.recovered.length).toBe(1);
			const expectedA = Buffer.concat([
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from("alpha_new\r\nkeep\r\n", "utf8"),
			]);
			expect(readFileSync(join(workDir, "a.txt")).equals(expectedA)).toBe(true);
			expect(readFileSync(join(workDir, "created.txt"), "utf8")).toBe("fresh_content");
			expect(readdirSync(workDir).sort()).toEqual(["a.txt", "created.txt"]);
		}

		// Case 3: External edit after partial apply -> recovery marks conflict, preserves external bytes, blocks new writes
		{
			const sub = join(root, "external_conflict");
			const workDir = join(sub, "ws");
			const journalsDir = join(sub, "patch-journals");
			const locksDir = join(sub, "locks");
			mkdirSync(workDir, { recursive: true });
			writeFileSync(join(workDir, "a.txt"), origA);

			await spawnCrashAtBarrier({
				barrier: "after_op:0",
				workspaceId: "ws_conflict",
				workingDir: workDir,
				journalsDir,
				locksDir,
			});

			writeFileSync(join(workDir, "a.txt"), "EXTERNAL_USER_EDIT", "utf8");
			const rConflict = await recoverIncompletePatchTransactions({
				journalsDir,
				locksDir,
				workspaceLookup: (id) => (id === "ws_conflict" ? workDir : undefined),
			});
			expect(rConflict.recovered).toEqual([]);
			expect(rConflict.conflicts.length).toBe(1);
			expect(readFileSync(join(workDir, "a.txt"), "utf8")).toBe("EXTERNAL_USER_EDIT");
			expect(readdirSync(journalsDir).length).toBe(1);

			await expect(
				applyPatchTransaction(
					{ operations: [{ kind: "create", path: "other.txt", newText: "blocked" }] },
					{ workspaceId: "ws_conflict", workingDir: workDir, journalsDir, locksDir },
				),
			).rejects.toThrow(PatchConflictError);
		}
	}, 25_000);

	it("serializes concurrent patch callers, enforces read-only denial, and runs patch_files cleanly inside ThreadRuntime", async () => {
		const root = makeTempDir("rts-patch-live-");
		const repoDir = join(root, "repo");
		const journalsDir = join(root, "data", "patch-journals");
		const locksDir = join(root, "data", "locks");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "shared.txt"), "v0\n", "utf8");

		// 1. Concurrent callers serialize preflight -> commit without racing
		const order: string[] = [];
		let releaseTx1!: () => void;
		const tx1BarrierGate = new Promise<void>((r) => {
			releaseTx1 = r;
		});
		const p1 = applyPatchTransaction(
			{ operations: [{ kind: "replace", path: "shared.txt", oldText: "v0", newText: "v1" }] },
			{
				workspaceId: "ws_conc",
				workingDir: repoDir,
				journalsDir,
				locksDir,
				testBarrier: async (stage) => {
					if (stage === "after_prepare") {
						order.push("tx1_prepared");
						await tx1BarrierGate;
					} else if (stage === "after_commit_before_cleanup") {
						order.push("tx1_committed");
					}
				},
			},
		);
		await new Promise((r) => setTimeout(r, 30));
		const p2 = applyPatchTransaction(
			{ operations: [{ kind: "replace", path: "shared.txt", oldText: "v1", newText: "v2" }] },
			{
				workspaceId: "ws_conc",
				workingDir: repoDir,
				journalsDir,
				locksDir,
				testBarrier: async (stage) => {
					if (stage === "after_prepare") {
						order.push("tx2_prepared");
					} else if (stage === "after_commit_before_cleanup") {
						order.push("tx2_committed");
					}
				},
			},
		);
		await new Promise((r) => setTimeout(r, 50));
		expect(order).toEqual(["tx1_prepared"]);
		releaseTx1();
		await Promise.all([p1, p2]);
		expect(order).toEqual(["tx1_prepared", "tx1_committed", "tx2_prepared", "tx2_committed"]);
		expect(readFileSync(join(repoDir, "shared.txt"), "utf8")).toBe("v2\n");

		// 2. Permission gating: read-only forbids patch_files
		expect(getPermissionTools("read-only", true)).not.toContain("patch_files");
		expect(getPermissionTools("write-only", true)).not.toContain("patch_files");
		expect(getPermissionTools("read-write", true)).toContain("patch_files");
		expect(getPermissionTools("full-access", true)).toContain("patch_files");

		const roHandlers: Record<string, (ev: unknown) => Promise<{ block?: boolean } | undefined>> = {};
		createHarnessExtensionFactory({
			workingDir: repoDir,
			permissionLevel: "read-only",
			systemPrompt: "static",
		})({
			on(name: string, fn: (ev: unknown) => Promise<{ block?: boolean } | undefined>) {
				roHandlers[name] = fn;
			},
		} as never);
		const roDecision = await roHandlers.tool_call({
			toolName: "patch_files",
			toolCallId: "tc_ro",
			input: { operations: [{ kind: "create", path: "x.txt", newText: "nope" }] },
		});
		expect(roDecision?.block).toBe(true);

		// 3. End-to-end ThreadRuntime patch_files tool call with OpenAI SSE server
		const sseServer = http.createServer(async (req, res) => {
			const bufs: Buffer[] = [];
			for await (const c of req) bufs.push(c as Buffer);
			const body = JSON.parse(Buffer.concat(bufs).toString("utf8")) as { messages?: Array<{ role?: string }> };
			const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));
			res.writeHead(200, { "content-type": "text/event-stream" });
			const emit = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			if (!hasTool) {
				emit({
					id: "c1",
					object: "chat.completion.chunk",
					created: 1,
					model: "mock-model",
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: "call_patch_1",
										type: "function",
										function: {
											name: "patch_files",
											arguments: JSON.stringify({
												operations: [
													{ kind: "replace", path: "shared.txt", oldText: "v2", newText: "v3" },
													{ kind: "create", path: "note.md", newText: "# Created via patch_files\n" },
												],
											}),
										},
									},
								],
							},
							finish_reason: null,
						},
					],
				});
				emit({
					id: "c1",
					object: "chat.completion.chunk",
					created: 1,
					model: "mock-model",
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				});
			} else {
				emit({
					id: "c2",
					object: "chat.completion.chunk",
					created: 2,
					model: "mock-model",
					choices: [{ index: 0, delta: { role: "assistant", content: "PATCHED" }, finish_reason: null }],
				});
				emit({
					id: "c2",
					object: "chat.completion.chunk",
					created: 2,
					model: "mock-model",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				});
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
		await new Promise<void>((r) => sseServer.listen(0, "127.0.0.1", r));
		const ssePort = (sseServer.address() as { port: number }).port;

		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		try {
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-patch",
				baseUrl: `http://127.0.0.1:${ssePort}/v1`,
				modelId: "mock-model",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-patch", "sk-mock-patch");
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "mock-patch",
				mainModelId: "mock-model",
				subProviderId: "mock-patch",
				subModelId: "mock-model",
			});
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Patch shared.txt and add note.md" });
			const deadline = Date.now() + 8_000;
			while (Date.now() < deadline) {
				const cur = runtime.store.getThread(thr.threadId);
				if (cur && cur.status !== "running" && cur.status !== "waiting_approval") break;
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(runtime.store.getThread(thr.threadId)?.status).toBe("idle");
			expect(readFileSync(join(repoDir, "shared.txt"), "utf8")).toBe("v3\n");
			expect(readFileSync(join(repoDir, "note.md"), "utf8")).toBe("# Created via patch_files\n");
		} finally {
			await runtime.close();
			sseServer.close();
		}
	}, 25_000);

	it("rolls back published mutations on post-mutate sync failure, preserves committed state on post-commit error, and refuses sibling worktree mismatch", async () => {
		const root = makeTempDir("rts-patch-t1b1-");
		const repoMain = join(root, "repo-main");
		const repoWorktreeA = join(root, "wt-a");
		const repoWorktreeB = join(root, "wt-b");
		const journalsDir = join(root, "data", "patch-journals");
		const locksDir = join(root, "data", "locks");
		mkdirSync(repoMain, { recursive: true });
		mkdirSync(repoWorktreeA, { recursive: true });
		mkdirSync(repoWorktreeB, { recursive: true });

		writeFileSync(join(repoMain, "first.txt"), "orig-1\n", "utf8");
		writeFileSync(join(repoMain, "second.txt"), "orig-2\n", "utf8");
		writeFileSync(join(repoMain, "keep.txt"), "orig-keep\n", "utf8");

		// 1. EIO injected right after replace rename (entry 1) before fsyncDirectory -> must roll back BOTH entry 0 and entry 1 and clean journal!
		const eioMutate = Object.assign(new Error("Simulated EIO after rename"), { code: "EIO" });
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "delete", path: "first.txt", oldText: "orig-1\n" },
						{ kind: "replace", path: "second.txt", oldText: "orig-2\n", newText: "mutated-2\n" },
					],
				},
				{
					workspaceId: "ws_sync_err",
					workingDir: repoMain,
					journalsDir,
					locksDir,
					approvedDeletePaths: new Set(["first.txt"]),
					testHooks: {
						afterEntryMutateBeforeSync: (index) => {
							if (index === 1) throw eioMutate;
						},
					},
				},
			),
		).rejects.toThrow("Simulated EIO after rename");
		expect(readFileSync(join(repoMain, "first.txt"), "utf8")).toBe("orig-1\n");
		expect(readFileSync(join(repoMain, "second.txt"), "utf8")).toBe("orig-2\n");

		// 2. EIO injected right after committed journal rename -> must preserve applied files AND committed journal, then recovery cleans up keeping committed edits.
		const eioCommit = Object.assign(new Error("Simulated EIO after commit rename"), { code: "EIO" });
		await expect(
			applyPatchTransaction(
				{
					operations: [{ kind: "replace", path: "keep.txt", oldText: "orig-keep\n", newText: "committed-keep\n" }],
				},
				{
					workspaceId: "ws_commit_err",
					workingDir: repoMain,
					journalsDir,
					locksDir,
					testHooks: {
						afterCommitRenameBeforeSync: () => {
							throw eioCommit;
						},
					},
				},
			),
		).rejects.toThrow("Simulated EIO after commit rename");
		expect(readFileSync(join(repoMain, "keep.txt"), "utf8")).toBe("committed-keep\n");
		const recAfterCommitErr = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_commit_err" ? repoMain : undefined),
		});
		expect(recAfterCommitErr.recovered.length).toBe(1);
		expect(recAfterCommitErr.conflicts).toEqual([]);
		expect(readFileSync(join(repoMain, "keep.txt"), "utf8")).toBe("committed-keep\n");

		// 3. Staged create: cleans linked/staged artifacts on abort and rejects pre-existing create target cleanly.
		writeFileSync(join(repoMain, "existing.txt"), "already-here\n", "utf8");
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "create", path: "existing.txt", newText: "overwrite-attempt\n" }] },
				{ workspaceId: "ws_exists", workingDir: repoMain, journalsDir, locksDir },
			),
		).rejects.toThrow();
		expect(readFileSync(join(repoMain, "existing.txt"), "utf8")).toBe("already-here\n");

		// 4. Sibling-worktree canonical mismatch in trustedRecoveryRoot -> must NOT touch wt-b and must record conflict!
		writeFileSync(join(repoWorktreeB, "secret.txt"), "wt-b-untouched\n", "utf8");
		const staleJournal = {
			version: 1,
			txId: "tx_sibling_mismatch",
			workspaceId: "ws_wt",
			workingDir: repoWorktreeA,
			state: "prepared",
			createdAt: new Date().toISOString(),
			entries: [
				{
					index: 0,
					kind: "create",
					relPath: "secret.txt",
					stageName: ".rts-stage-tx_sibling_mismatch-0",
					hadOriginal: false,
					postimageSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
					postimageMissing: true,
				},
			],
		};
		// Even with a single wrong candidate (wt-b) matching nothing in wt-a, trustedRecoveryRoot must refuse!
		staleJournal.entries[0].postimageMissing = false;
		mkdirSync(journalsDir, { recursive: true });
		writeFileSync(join(journalsDir, "tx-tx_sibling_mismatch.json"), JSON.stringify(staleJournal), "utf8");
		const recMismatch = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_wt" ? [repoWorktreeB] : undefined),
		});
		expect(recMismatch.recovered).toEqual([]);
		expect(recMismatch.conflicts).toContain("tx_sibling_mismatch");
		expect(readFileSync(join(repoWorktreeB, "secret.txt"), "utf8")).toBe("wt-b-untouched\n");

		// Clean conflict journal and test originalMode persistence in prepared journal before apply finishes.
		rmSync(join(journalsDir, "tx-tx_sibling_mismatch.json"), { force: true });
		writeFileSync(join(repoMain, "script.sh"), "echo v1\n", { encoding: "utf8", mode: 0o755 });
		let capturedMode: number | undefined;
		await applyPatchTransaction(
			{ operations: [{ kind: "replace", path: "script.sh", oldText: "echo v1", newText: "echo v2" }] },
			{
				workspaceId: "ws_mode",
				workingDir: repoMain,
				journalsDir,
				locksDir,
				testBarrier: (stage) => {
					if (stage === "after_prepare") {
						const jFiles = existsSync(journalsDir)
							? readFileSync(
									join(journalsDir, readdirSync(journalsDir).find((f) => f.endsWith(".json"))!),
									"utf8",
								)
							: "";
						const parsed = JSON.parse(jFiles) as { entries: Array<{ originalMode?: number }> };
						capturedMode = parsed.entries[0]?.originalMode;
					}
				},
			},
		);
		expect(typeof capturedMode).toBe("number");
		expect(readFileSync(join(repoMain, "script.sh"), "utf8")).toBe("echo v2\n");
	});

	it("enforces atomic no-replace create, recovers 2-link pairs, preserves ambiguous empty files, and stages delete restores", async () => {
		const root = makeTempDir("rts-patch-t1b2-");
		const repo = join(root, "repo");
		const journalsDir = join(root, "journals");
		const locksDir = join(root, "locks");
		mkdirSync(repo, { recursive: true });

		// 1. Atomic no-replace create: concurrent destination appearing before linkSync OR ENOTSUP link error
		//    must NOT overwrite destination and must roll back earlier ops in batch.
		writeFileSync(join(repo, "base.txt"), "base-v1\n", "utf8");
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "replace", path: "base.txt", oldText: "base-v1\n", newText: "base-v2\n" },
						{ kind: "create", path: "race.txt", newText: "tx-create\n" },
					],
				},
				{
					workspaceId: "ws_race",
					workingDir: repo,
					journalsDir,
					locksDir,
					testHooks: {
						beforeCreateLink: (index) => {
							if (index === 1) writeFileSync(join(repo, "race.txt"), "external-winner\n", "utf8");
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "race.txt"), "utf8")).toBe("external-winner\n");
		expect(readFileSync(join(repo, "base.txt"), "utf8")).toBe("base-v1\n");

		// Even when linkSync fails with ENOTSUP, create MUST fail without unsafe renameSync fallback.
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "replace", path: "base.txt", oldText: "base-v1\n", newText: "base-v2\n" },
						{ kind: "create", path: "no-link.txt", newText: "should-not-publish\n" },
					],
				},
				{
					workspaceId: "ws_enotsup",
					workingDir: repo,
					journalsDir,
					locksDir,
					testHooks: {
						forceCreateLinkError: (index) =>
							index === 1 ? Object.assign(new Error("Operation not supported"), { code: "ENOTSUP" }) : undefined,
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(existsSync(join(repo, "no-link.txt"))).toBe(false);
		expect(readFileSync(join(repo, "base.txt"), "utf8")).toBe("base-v1\n");

		// In-tx rollback when crash/error happens after linkSync and before unlinkSync on create.
		await expect(
			applyPatchTransaction(
				{
					operations: [{ kind: "create", path: "linked-abort.txt", newText: "linked-payload\n" }],
				},
				{
					workspaceId: "ws_link_abort",
					workingDir: repo,
					journalsDir,
					locksDir,
					testHooks: {
						afterCreateLinkBeforeUnlink: () => {
							throw new Error("Abort right after linkSync");
						},
					},
				},
			),
		).rejects.toThrow("Abort right after linkSync");
		expect(existsSync(join(repo, "linked-abort.txt"))).toBe(false);
		expect(readdirSync(repo).filter((n) => n.startsWith(".rts-stage-"))).toEqual([]);

		// 2. Crash recovery when linkSync(stage, target) succeeded (nlink === 2 on BOTH) before unlinkSync(stage):
		const txLink = "tx_recover_2link";
		const linkBytes = Buffer.from("two-link-payload\n", "utf8");
		const linkStagePath = join(repo, `.rts-stage-${txLink}-0`);
		const linkTargetPath = join(repo, "two-link.txt");
		writeFileSync(linkStagePath, linkBytes);
		const stageBig = lstatSync(linkStagePath, { bigint: true });
		linkSync(linkStagePath, linkTargetPath);
		expect(lstatSync(linkStagePath).nlink).toBe(2);
		expect(lstatSync(linkTargetPath).nlink).toBe(2);
		mkdirSync(journalsDir, { recursive: true });
		writeFileSync(
			join(journalsDir, `tx-${txLink}.json`),
			JSON.stringify({
				version: 1,
				txId: txLink,
				workspaceId: "ws_2link",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "create",
						relPath: "two-link.txt",
						stageName: `.rts-stage-${txLink}-0`,
						stageIdentity: { dev: stageBig.dev.toString(), ino: stageBig.ino.toString() },
						hadOriginal: false,
						postimageSha256: createHash("sha256").update(linkBytes).digest("hex"),
						postimageMissing: false,
					},
				],
			}),
			"utf8",
		);
		const rec2Link = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_2link" ? repo : undefined),
		});
		expect(rec2Link).toEqual({ recovered: [txLink], conflicts: [] });
		expect(existsSync(linkStagePath)).toBe(false);
		expect(existsSync(linkTargetPath)).toBe(false);

		// 3. Prepare-only crash + independently created empty target (matching SHA-256 of "", different inode):
		//    recovery MUST preserve independent file untouched and report a conflict!
		const txEmpty = "tx_empty_ambiguous";
		const emptyStagePath = join(repo, `.rts-stage-${txEmpty}-0`);
		const emptyTargetPath = join(repo, "empty.txt");
		writeFileSync(emptyStagePath, "", "utf8");
		const emptyStageBig = lstatSync(emptyStagePath, { bigint: true });
		writeFileSync(emptyTargetPath, "", "utf8"); // Independent empty file with its own inode!
		writeFileSync(
			join(journalsDir, `tx-${txEmpty}.json`),
			JSON.stringify({
				version: 1,
				txId: txEmpty,
				workspaceId: "ws_empty",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "create",
						relPath: "empty.txt",
						stageName: `.rts-stage-${txEmpty}-0`,
						stageIdentity: { dev: emptyStageBig.dev.toString(), ino: emptyStageBig.ino.toString() },
						hadOriginal: false,
						postimageSha256: createHash("sha256").update("").digest("hex"),
						postimageMissing: false,
					},
				],
			}),
			"utf8",
		);
		const recEmpty = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_empty" ? repo : undefined),
		});
		expect(recEmpty.recovered).toEqual([]);
		expect(recEmpty.conflicts).toContain(txEmpty);
		expect(existsSync(emptyStagePath)).toBe(false);
		expect(existsSync(emptyTargetPath)).toBe(true);
		rmSync(join(journalsDir, `tx-${txEmpty}.json`), { force: true });

		// 4. Atomic move delete restore, SIGKILL during staging intent, in-place stage tampering, and provenance conflict preservation.
		const txDelMove = "tx_del_atomic_move";
		const origDelBytes = Buffer.from("restored-original-secret\n", "utf8");
		const origDelSha = createHash("sha256").update(origDelBytes).digest("hex");
		const delStagePath = join(repo, `.rts-stage-${txDelMove}-0`);
		writeFileSync(delStagePath, origDelBytes);
		const delStageBig = lstatSync(delStagePath, { bigint: true });
		writeFileSync(
			join(journalsDir, `tx-${txDelMove}.json`),
			JSON.stringify({
				version: 1,
				txId: txDelMove,
				workspaceId: "ws_del",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "delete",
						relPath: "deleted-a.txt",
						stageName: `.rts-stage-${txDelMove}-0`,
						originalIdentity: { dev: delStageBig.dev.toString(), ino: delStageBig.ino.toString() },
						hadOriginal: true,
						originalMode: 0o644,
						originalBase64: origDelBytes.toString("base64"),
						originalSha256: origDelSha,
						postimageMissing: true,
					},
				],
			}),
			"utf8",
		);
		let sawStagedRestoreHook = false;
		const recDelMove = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_del" ? repo : undefined),
			testHooks: {
				afterRestoreStageBeforeLink: () => {
					sawStagedRestoreHook = existsSync(delStagePath) && !existsSync(join(repo, "deleted-a.txt"));
				},
			},
		});
		expect(sawStagedRestoreHook).toBe(true);
		expect(recDelMove).toEqual({ recovered: [txDelMove], conflicts: [] });
		expect(readFileSync(join(repo, "deleted-a.txt"), "utf8")).toBe("restored-original-secret\n");
		const restoredBig = lstatSync(join(repo, "deleted-a.txt"), { bigint: true });
		expect(restoredBig.ino).toBe(delStageBig.ino);

		// External deletion when target & stage are BOTH missing during prepared delete recovery -> preserve absence & report conflict!
		const txExtDel = "tx_ext_del_preserve";
		writeFileSync(
			join(journalsDir, `tx-${txExtDel}.json`),
			JSON.stringify({
				version: 1,
				txId: txExtDel,
				workspaceId: "ws_ext_del",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "delete",
						relPath: "ext-deleted.txt",
						stageName: `.rts-stage-${txExtDel}-0`,
						originalIdentity: { dev: delStageBig.dev.toString(), ino: "999999999999" },
						hadOriginal: true,
						originalMode: 0o644,
						originalBase64: origDelBytes.toString("base64"),
						originalSha256: origDelSha,
						postimageMissing: true,
					},
				],
			}),
			"utf8",
		);
		const recExtDel = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_ext_del" ? repo : undefined),
		});
		expect(recExtDel.recovered).toEqual([]);
		expect(recExtDel.conflicts).toContain(txExtDel);
		expect(existsSync(join(repo, "ext-deleted.txt"))).toBe(false);
		rmSync(join(journalsDir, `tx-${txExtDel}.json`), { force: true });

		// Single-link unrelated replacement at stagePath -> MUST be preserved and flagged as conflict!
		const txForeignStage = "tx_foreign_stage";
		const foreignStagePath = join(repo, `.rts-stage-${txForeignStage}-0`);
		writeFileSync(foreignStagePath, "UNRELATED_USER_FILE", "utf8");
		writeFileSync(
			join(journalsDir, `tx-${txForeignStage}.json`),
			JSON.stringify({
				version: 1,
				txId: txForeignStage,
				workspaceId: "ws_foreign_stage",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "create",
						relPath: "never-created.txt",
						stageName: `.rts-stage-${txForeignStage}-0`,
						stageIdentity: { dev: delStageBig.dev.toString(), ino: "888888888888" },
						hadOriginal: false,
						postimageSha256: createHash("sha256").update("expected").digest("hex"),
						postimageMissing: false,
					},
				],
			}),
			"utf8",
		);
		const recForeignStage = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_foreign_stage" ? repo : undefined),
		});
		expect(recForeignStage.recovered).toEqual([]);
		expect(recForeignStage.conflicts).toContain(txForeignStage);
		expect(readFileSync(foreignStagePath, "utf8")).toBe("UNRELATED_USER_FILE");
		rmSync(foreignStagePath, { force: true });
		rmSync(join(journalsDir, `tx-${txForeignStage}.json`), { force: true });

		// External matching edit on replace target (same postimage SHA-256, different inode) -> preserved & conflict!
		const postBytes = Buffer.from("matching-postimage\n", "utf8");
		const extMatchPath = join(repo, "ext-match.txt");
		writeFileSync(extMatchPath, postBytes);
		const extMatchBig = lstatSync(extMatchPath, { bigint: true });
		const txExtMatch = "tx_ext_match_replace";
		writeFileSync(
			join(journalsDir, `tx-${txExtMatch}.json`),
			JSON.stringify({
				version: 1,
				txId: txExtMatch,
				workspaceId: "ws_ext_match",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "replace",
						relPath: "ext-match.txt",
						stageName: `.rts-stage-${txExtMatch}-0`,
						originalIdentity: { dev: extMatchBig.dev.toString(), ino: "777777777771" },
						stageIdentity: { dev: extMatchBig.dev.toString(), ino: "777777777772" },
						hadOriginal: true,
						originalMode: 0o644,
						originalBase64: origDelBytes.toString("base64"),
						originalSha256: origDelSha,
						postimageSha256: createHash("sha256").update(postBytes).digest("hex"),
						postimageMissing: false,
					},
				],
			}),
			"utf8",
		);
		const recExtMatch = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_ext_match" ? repo : undefined),
		});
		expect(recExtMatch.recovered).toEqual([]);
		expect(recExtMatch.conflicts).toContain(txExtMatch);
		expect(readFileSync(extMatchPath, "utf8")).toBe("matching-postimage\n");
		rmSync(join(journalsDir, `tx-${txExtMatch}.json`), { force: true });

		// In-place stage tampering at after_prepare + external target tamper at beforePreCommitVerify -> PatchConflictError!
		let tamperedTxId = "";
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "create", path: "tamper-stage.txt", newText: "clean-content\n" }] },
				{
					workspaceId: "ws_tamper_stage",
					workingDir: repo,
					journalsDir,
					locksDir,
					testBarrier: (stage) => {
						if (stage === "after_prepare") {
							const jName = readdirSync(journalsDir).find((f) => f.endsWith(".json"))!;
							tamperedTxId = jName.slice(3, -5);
							// Same-inode in-place overwrite inside private staging dir keeps (dev, ino) identical while altering bytes!
							writeFileSync(join(repo, `.rts-tx-${tamperedTxId}`, "stage-0"), "TAMPERED-IN-PLACE", "utf8");
						}
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(existsSync(join(repo, "tamper-stage.txt"))).toBe(false);
		expect(readdirSync(repo).some((n) => n.includes(tamperedTxId))).toBe(false);
		rmSync(join(journalsDir, `tx-${tamperedTxId}.json`), { force: true });

		writeFileSync(join(repo, "commit-verify.txt"), "before\n", "utf8");
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "replace", path: "commit-verify.txt", oldText: "before\n", newText: "after\n" }] },
				{
					workspaceId: "ws_precommit",
					workingDir: repo,
					journalsDir,
					locksDir,
					testHooks: {
						beforePreCommitVerify: () => {
							writeFileSync(join(repo, "commit-verify.txt"), "CORRUPTED_BEFORE_COMMIT", "utf8");
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "commit-verify.txt"), "utf8")).toBe("CORRUPTED_BEFORE_COMMIT");
		const jConflictPreCommit = readdirSync(journalsDir).find((f) => f.endsWith(".json"));
		if (jConflictPreCommit) rmSync(join(journalsDir, jConflictPreCommit), { force: true });

		// SIGKILL between staging files creation and prepared journal -> recovery cleans ONLY tx-owned stages!
		const stageCrashDir = join(root, "stage-crash");
		const stageCrashRepo = join(stageCrashDir, "ws");
		const stageCrashJournals = join(stageCrashDir, "journals");
		const stageCrashLocks = join(stageCrashDir, "locks");
		mkdirSync(stageCrashRepo, { recursive: true });
		writeFileSync(join(stageCrashRepo, "a.txt"), "alpha_old\n", "utf8");
		await spawnCrashAtBarrier({
			barrier: "after_stage_files_before_prepare",
			workspaceId: "ws_stage_kill",
			workingDir: stageCrashRepo,
			journalsDir: stageCrashJournals,
			locksDir: stageCrashLocks,
		});
		const crashPrivDir = readdirSync(stageCrashRepo).find((n) => n.startsWith(".rts-tx-"));
		expect(crashPrivDir).toBeDefined();
		expect(existsSync(join(stageCrashRepo, crashPrivDir!, "stage-0"))).toBe(true);
		const recStageKill = await recoverIncompletePatchTransactions({
			journalsDir: stageCrashJournals,
			locksDir: stageCrashLocks,
			workspaceLookup: (id) => (id === "ws_stage_kill" ? stageCrashRepo : undefined),
		});
		expect(recStageKill.conflicts).toEqual([]);
		expect(recStageKill.recovered).toHaveLength(1);
		expect(readdirSync(stageCrashRepo)).toEqual(["a.txt"]);
		expect(readFileSync(join(stageCrashRepo, "a.txt"), "utf8")).toBe("alpha_old\n");
	}, 25_000);

	it("uses atomic no-replace delete moves, supports idempotent replace restore recovery, and never deletes single-link files without identity", async () => {
		const root = makeTempDir("rts-patch-t1b4-");
		const repo = join(root, "ws");
		const journalsDir = join(root, "journals");
		const locksDir = join(root, "locks");
		mkdirSync(repo, { recursive: true });
		mkdirSync(journalsDir, { recursive: true });

		// 1a. Forward delete capture-path collision: occupying private capture path at beforeDeleteLink preserves BOTH files and throws conflict.
		writeFileSync(join(repo, "del-fwd.txt"), "delete-forward-orig\n", "utf8");
		let occFwdStagePath = "";
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "delete", path: "del-fwd.txt", oldText: "delete-forward-orig\n" }] },
				{
					workspaceId: "ws_del_fwd",
					workingDir: repo,
					journalsDir,
					locksDir,
					approvedDeletePaths: new Set(["del-fwd.txt"]),
					testHooks: {
						beforeDeleteLink: (idx) => {
							const jName = readdirSync(journalsDir).find((f) => f.endsWith(".json"))!;
							const txId = jName.slice(3, -5);
							occFwdStagePath = join(repo, `.rts-tx-${txId}`, `captured-${idx}`);
							writeFileSync(occFwdStagePath, "FOREIGN_STAGE_OCCUPANT", "utf8");
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "del-fwd.txt"), "utf8")).toBe("delete-forward-orig\n");
		expect(readFileSync(occFwdStagePath, "utf8")).toBe("FOREIGN_STAGE_OCCUPANT");
		rmSync(occFwdStagePath, { force: true });
		rmdirSync(join(occFwdStagePath, ".."));
		for (const j of readdirSync(journalsDir)) rmSync(join(journalsDir, j), { force: true });

		// 1b. Reverse delete rollback no-replace: target reappearing before delete rollback preserves BOTH target & stage and reports conflict.
		const txDelOcc = "tx_del_rev_occ";
		const delOrigBytes = Buffer.from("delete-rollback-stage\n", "utf8");
		const delStageFile = join(repo, `.rts-stage-${txDelOcc}-0`);
		writeFileSync(delStageFile, delOrigBytes);
		const delOrigStat = lstatSync(delStageFile, { bigint: true });
		writeFileSync(
			join(journalsDir, `tx-${txDelOcc}.json`),
			JSON.stringify({
				version: 1,
				txId: txDelOcc,
				workspaceId: "ws_del_occ",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "delete",
						relPath: "rev-target.txt",
						stageName: `.rts-stage-${txDelOcc}-0`,
						originalIdentity: { dev: delOrigStat.dev.toString(), ino: delOrigStat.ino.toString() },
						hadOriginal: true,
						originalMode: 0o644,
						originalBase64: delOrigBytes.toString("base64"),
						originalSha256: createHash("sha256").update(delOrigBytes).digest("hex"),
						postimageMissing: true,
					},
				],
			}),
			"utf8",
		);
		const recRevOcc = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_del_occ" ? repo : undefined),
			testHooks: {
				afterRestoreStageBeforeLink: () => {
					writeFileSync(join(repo, "rev-target.txt"), "EXTERNAL_NEW_TARGET", "utf8");
				},
			},
		});
		expect(recRevOcc.recovered).toEqual([]);
		expect(recRevOcc.conflicts).toContain(txDelOcc);
		expect(readFileSync(join(repo, "rev-target.txt"), "utf8")).toBe("EXTERNAL_NEW_TARGET");
		expect(readFileSync(delStageFile, "utf8")).toBe("delete-rollback-stage\n");
		rmSync(join(repo, "rev-target.txt"), { force: true });
		rmSync(delStageFile, { force: true });
		rmSync(join(journalsDir, `tx-${txDelOcc}.json`), { force: true });

		// 1c. Intermediate 2-link delete state (linkSync done, unlinkSync not yet done) recovers cleanly in BOTH directions.
		const txDel2Link = "tx_del_2link";
		const target2Path = join(repo, "del-2link.txt");
		const stage2Path = join(repo, `.rts-stage-${txDel2Link}-0`);
		writeFileSync(target2Path, delOrigBytes);
		const stat2 = lstatSync(target2Path, { bigint: true });
		linkSync(target2Path, stage2Path);
		expect(lstatSync(target2Path).nlink).toBe(2);
		writeFileSync(
			join(journalsDir, `tx-${txDel2Link}.json`),
			JSON.stringify({
				version: 1,
				txId: txDel2Link,
				workspaceId: "ws_del_2link",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "delete",
						relPath: "del-2link.txt",
						stageName: `.rts-stage-${txDel2Link}-0`,
						originalIdentity: { dev: stat2.dev.toString(), ino: stat2.ino.toString() },
						hadOriginal: true,
						originalMode: 0o644,
						originalBase64: delOrigBytes.toString("base64"),
						originalSha256: createHash("sha256").update(delOrigBytes).digest("hex"),
						postimageMissing: true,
					},
				],
			}),
			"utf8",
		);
		const recDel2Link = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_del_2link" ? repo : undefined),
		});
		expect(recDel2Link).toEqual({ recovered: [txDel2Link], conflicts: [] });
		expect(existsSync(stage2Path)).toBe(false);
		expect(readFileSync(target2Path, "utf8")).toBe("delete-rollback-stage\n");
		expect(lstatSync(target2Path).nlink).toBe(1);
		rmSync(target2Path, { force: true });

		// 2. Replace rollback crashes AFTER restore renameSync and BEFORE journal removal -> second recovery succeeds using restoreIdentity!
		const repCrashRoot = join(root, "rep-restore-crash");
		const repCrashRepo = join(repCrashRoot, "ws");
		const repCrashJournals = join(repCrashRoot, "journals");
		const repCrashLocks = join(repCrashRoot, "locks");
		mkdirSync(repCrashRepo, { recursive: true });
		writeFileSync(join(repCrashRepo, "r.txt"), "replace_orig\n", "utf8");
		const patchModuleUrl = new URL("../src/harness/patch-transaction.ts", import.meta.url).href;
		const childScript = `
			import fs from "node:fs";
			import { applyPatchTransaction } from ${JSON.stringify(patchModuleUrl)};
			const ac = new AbortController();
			await applyPatchTransaction(
				{
					operations: [
						{ kind: "replace", path: "r.txt", oldText: "replace_orig\\n", newText: "replace_next\\n" },
						{ kind: "create", path: "c.txt", newText: "never_created\\n" },
					],
				},
				{
					workspaceId: "ws_rep_crash",
					workingDir: ${JSON.stringify(repCrashRepo)},
					journalsDir: ${JSON.stringify(repCrashJournals)},
					locksDir: ${JSON.stringify(repCrashLocks)},
					signal: ac.signal,
					testBarrier: (stage) => {
						if (stage === "after_op:0") ac.abort();
					},
					testHooks: {
						afterRestoreRenameBeforeSync: () => {
							fs.writeSync(1, Buffer.from("RESTORE_RENAMED\\n"));
							Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
						},
					},
				},
			);
		`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		spawnedChildren.push({ kill: () => child.kill("SIGKILL") });
		await new Promise<void>((res, rej) => {
			let out = "";
			let err = "";
			child.stdout?.on("data", (d: Buffer) => {
				out += d.toString("utf8");
				if (out.includes("RESTORE_RENAMED")) res();
			});
			child.stderr?.on("data", (d: Buffer) => {
				err += d.toString("utf8");
			});
			child.once("exit", (code) => {
				if (!out.includes("RESTORE_RENAMED")) {
					rej(new Error(`Restore child exited early (${code}): ${err}`));
				}
			});
		});
		const childDone = new Promise<void>((r) => child.once("exit", () => r()));
		child.kill("SIGKILL");
		await childDone;

		expect(readFileSync(join(repCrashRepo, "r.txt"), "utf8")).toBe("replace_orig\n");
		const recRepCrash = await recoverIncompletePatchTransactions({
			journalsDir: repCrashJournals,
			locksDir: repCrashLocks,
			workspaceLookup: (id) => (id === "ws_rep_crash" ? repCrashRepo : undefined),
		});
		expect(recRepCrash.conflicts).toEqual([]);
		expect(recRepCrash.recovered).toHaveLength(1);
		expect(readdirSync(repCrashRepo)).toEqual(["r.txt"]);
		// Workspace MUST remain unblocked for subsequent writes!
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "replace", path: "r.txt", oldText: "replace_orig\n", newText: "replace_v2\n" }] },
				{
					workspaceId: "ws_rep_crash",
					workingDir: repCrashRepo,
					journalsDir: repCrashJournals,
					locksDir: repCrashLocks,
				},
			),
		).resolves.toMatchObject({ changedPaths: ["r.txt"] });

		// 3. No expectedDigestOnly deletion: independent empty staging file (no stageIdentity) & foreign restore file (no restoreIdentity) MUST be preserved!
		const txStgNoId = "tx_staging_no_id";
		const emptyForeignStage = join(repo, `.rts-stage-${txStgNoId}-0`);
		writeFileSync(emptyForeignStage, "", "utf8");
		writeFileSync(
			join(journalsDir, `tx-${txStgNoId}.json`),
			JSON.stringify({
				version: 1,
				txId: txStgNoId,
				workspaceId: "ws_stg_no_id",
				workingDir: repo,
				state: "staging",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "create",
						relPath: "empty-create.txt",
						stageName: `.rts-stage-${txStgNoId}-0`,
						hadOriginal: false,
						postimageSha256: createHash("sha256").update("").digest("hex"),
						postimageMissing: false,
					},
				],
			}),
			"utf8",
		);
		const recStgNoId = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_stg_no_id" ? repo : undefined),
		});
		expect(recStgNoId.conflicts).toContain(txStgNoId);
		expect(existsSync(emptyForeignStage)).toBe(true);
		rmSync(emptyForeignStage, { force: true });
		rmSync(join(journalsDir, `tx-${txStgNoId}.json`), { force: true });

		const txRepNoRestoreId = "tx_rep_no_restore_id";
		const foreignRestoreFile = join(repo, `.rts-restore-${txRepNoRestoreId}-0`);
		const repOrigBytes = Buffer.from("same-bytes-foreign-restore\n", "utf8");
		const repTargetFile = join(repo, "rep-restore-no-id.txt");
		writeFileSync(repTargetFile, repOrigBytes);
		const repTargetStat = lstatSync(repTargetFile, { bigint: true });
		writeFileSync(foreignRestoreFile, repOrigBytes);
		writeFileSync(
			join(journalsDir, `tx-${txRepNoRestoreId}.json`),
			JSON.stringify({
				version: 1,
				txId: txRepNoRestoreId,
				workspaceId: "ws_rep_no_rid",
				workingDir: repo,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "replace",
						relPath: "rep-restore-no-id.txt",
						stageName: `.rts-stage-${txRepNoRestoreId}-0`,
						originalIdentity: { dev: repTargetStat.dev.toString(), ino: repTargetStat.ino.toString() },
						stageIdentity: { dev: repTargetStat.dev.toString(), ino: "999888777666" },
						hadOriginal: true,
						originalMode: 0o644,
						originalBase64: repOrigBytes.toString("base64"),
						originalSha256: createHash("sha256").update(repOrigBytes).digest("hex"),
						postimageSha256: createHash("sha256").update("modified\n").digest("hex"),
						postimageMissing: false,
					},
				],
			}),
			"utf8",
		);
		const recRepNoRid = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_rep_no_rid" ? repo : undefined),
		});
		expect(recRepNoRid.conflicts).toContain(txRepNoRestoreId);
		expect(readFileSync(foreignRestoreFile, "utf8")).toBe("same-bytes-foreign-restore\n");
	}, 25_000);

	it("preserves concurrent editor saves via atomic capture + no-replace publish, safely abandons incomplete private allocations, and scopes apply recovery by workspace", async () => {
		const root = makeTempDir("rts-patch-t1b5-");
		const repo = join(root, "ws-a");
		const repoB = join(root, "ws-b");
		const journalsDir = join(root, "journals");
		const locksDir = join(root, "locks");
		mkdirSync(repo, { recursive: true });
		mkdirSync(repoB, { recursive: true });

		// 1a. Pre-mutation FS no-replace link probe rejects BEFORE mutating any target or writing conflict journals.
		writeFileSync(join(repo, "probe.txt"), "untouched-probe\n", "utf8");
		const probeStatBefore = lstatSync(join(repo, "probe.txt"), { bigint: true });
		let touchedOp0 = false;
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "replace", path: "probe.txt", oldText: "untouched-probe", newText: "mutated" }] },
				{
					workspaceId: "ws_a",
					workingDir: repo,
					journalsDir,
					locksDir,
					testBarrier: (stage) => {
						if (stage === "after_op:0") touchedOp0 = true;
					},
					testHooks: {
						forceLinkProbeError: () => Object.assign(new Error("Operation not supported"), { code: "ENOTSUP" }),
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(touchedOp0).toBe(false);
		expect(readFileSync(join(repo, "probe.txt"), "utf8")).toBe("untouched-probe\n");
		expect(lstatSync(join(repo, "probe.txt"), { bigint: true }).ino).toBe(probeStatBefore.ino);
		expect(readdirSync(repo)).toEqual(["probe.txt"]);
		expect(readdirSync(journalsDir)).toEqual([]);

		// 1b. Concurrent editor save on forward delete:
		//     - Before capture (beforeDeleteLink replaces file): editor save stays at targetPath, clean error!
		//     - After capture (afterCaptureBeforePublish creates new file at targetPath): BOTH editor save & original preserved!
		writeFileSync(join(repo, "del-before.txt"), "del-orig-before\n", "utf8");
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "delete", path: "del-before.txt", oldText: "del-orig-before\n" }] },
				{
					workspaceId: "ws_a",
					workingDir: repo,
					journalsDir,
					locksDir,
					approvedDeletePaths: new Set(["del-before.txt"]),
					testHooks: {
						beforeDeleteLink: () => {
							const tmpSave = join(repo, "del-before.tmp");
							writeFileSync(tmpSave, "EDITOR_DEL_BEFORE_SAVE\n", "utf8");
							rmSync(join(repo, "del-before.txt"));
							linkSync(tmpSave, join(repo, "del-before.txt"));
							rmSync(tmpSave);
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "del-before.txt"), "utf8")).toBe("EDITOR_DEL_BEFORE_SAVE\n");
		expect(readdirSync(journalsDir)).toEqual([]);
		expect(readdirSync(repo).some((n) => n.startsWith(".rts-tx-"))).toBe(false);

		writeFileSync(join(repo, "del-after.txt"), "del-orig-after\n", "utf8");
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "delete", path: "del-after.txt", oldText: "del-orig-after\n" }] },
				{
					workspaceId: "ws_a",
					workingDir: repo,
					journalsDir,
					locksDir,
					approvedDeletePaths: new Set(["del-after.txt"]),
					testHooks: {
						afterCaptureBeforePublish: () => {
							writeFileSync(join(repo, "del-after.txt"), "EDITOR_DEL_AFTER_SAVE\n", "utf8");
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "del-after.txt"), "utf8")).toBe("EDITOR_DEL_AFTER_SAVE\n");
		const delAfterPrivDir = readdirSync(repo).find((n) => n.startsWith(".rts-tx-"));
		expect(delAfterPrivDir).toBeDefined();
		expect(readFileSync(join(repo, delAfterPrivDir!, "captured-0"), "utf8")).toBe("del-orig-after\n");
		rmSync(join(repo, delAfterPrivDir!), { recursive: true, force: true });
		for (const j of readdirSync(journalsDir)) rmSync(join(journalsDir, j), { force: true });

		// 1c. Concurrent editor save on forward replace between capture & publish -> BOTH editor save & captured original preserved!
		writeFileSync(join(repo, "rep-fwd.txt"), "rep-orig-fwd\n", "utf8");
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "replace", path: "rep-fwd.txt", oldText: "rep-orig-fwd", newText: "rep-new-fwd" }] },
				{
					workspaceId: "ws_a",
					workingDir: repo,
					journalsDir,
					locksDir,
					testHooks: {
						afterCaptureBeforePublish: () => {
							writeFileSync(join(repo, "rep-fwd.txt"), "EDITOR_REP_FWD_RACE\n", "utf8");
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "rep-fwd.txt"), "utf8")).toBe("EDITOR_REP_FWD_RACE\n");
		const repFwdPrivDir = readdirSync(repo).find((n) => n.startsWith(".rts-tx-"));
		expect(repFwdPrivDir).toBeDefined();
		expect(readFileSync(join(repo, repFwdPrivDir!, "captured-0"), "utf8")).toBe("rep-orig-fwd\n");
		rmSync(join(repo, repFwdPrivDir!), { recursive: true, force: true });
		for (const j of readdirSync(journalsDir)) rmSync(join(journalsDir, j), { force: true });

		// 1d. Concurrent editor save during replace rollback between eviction & restore publish -> BOTH editor save & backup preserved!
		writeFileSync(join(repo, "rep-rb.txt"), "rep-orig-rb\n", "utf8");
		const acRb = new AbortController();
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "replace", path: "rep-rb.txt", oldText: "rep-orig-rb", newText: "rep-new-rb" },
						{ kind: "create", path: "never-rb.txt", newText: "x" },
					],
				},
				{
					workspaceId: "ws_a",
					workingDir: repo,
					journalsDir,
					locksDir,
					signal: acRb.signal,
					testBarrier: (stage) => {
						if (stage === "after_op:0") acRb.abort();
					},
					testHooks: {
						afterEvictBeforeRestore: () => {
							writeFileSync(join(repo, "rep-rb.txt"), "EDITOR_ROLLBACK_RACE\n", "utf8");
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "rep-rb.txt"), "utf8")).toBe("EDITOR_ROLLBACK_RACE\n");
		const repRbPrivDir = readdirSync(repo).find((n) => n.startsWith(".rts-tx-"));
		expect(repRbPrivDir).toBeDefined();
		expect(readFileSync(join(repo, repRbPrivDir!, "captured-0"), "utf8")).toBe("rep-orig-rb\n");
		rmSync(join(repo, repRbPrivDir!), { recursive: true, force: true });
		for (const j of readdirSync(journalsDir)) rmSync(join(journalsDir, j), { force: true });

		// 2. Process-exit (SIGKILL) recovery after EVERY private allocation BEFORE identity write:
		//    - afterPrivateDirMkdirBeforeIdentity
		//    - afterPrivateStageWriteBeforeIdentity
		//    - afterPrivateRestoreWriteBeforeIdentity
		const patchModuleUrl = new URL("../src/harness/patch-transaction.ts", import.meta.url).href;
		const runCrashChild = async (scriptBody: string, expectedBanner: string): Promise<void> => {
			const child = spawn(process.execPath, ["--input-type=module", "-e", scriptBody], {
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			spawnedChildren.push({ kill: () => child.kill("SIGKILL") });
			await new Promise<void>((resolveReady, rejectReady) => {
				let out = "";
				let err = "";
				child.stdout?.on("data", (d: Buffer) => {
					out += d.toString("utf8");
					if (out.includes(expectedBanner)) resolveReady();
				});
				child.stderr?.on("data", (d: Buffer) => {
					err += d.toString("utf8");
				});
				child.once("exit", (code) => {
					if (!out.includes(expectedBanner)) {
						rejectReady(new Error(`Crash child exited before ${expectedBanner} (${code}): ${err}`));
					}
				});
			});
			const exited = new Promise<void>((r) => child.once("exit", () => r()));
			child.kill("SIGKILL");
			await exited;
		};

		for (const hookName of ["afterPrivateDirMkdirBeforeIdentity", "afterPrivateStageWriteBeforeIdentity"] as const) {
			const sub = join(root, `crash-${hookName}`);
			const crashRepo = join(sub, "ws");
			const crashJournals = join(sub, "journals");
			const crashLocks = join(sub, "locks");
			mkdirSync(crashRepo, { recursive: true });
			writeFileSync(join(crashRepo, "target.txt"), "before\n", "utf8");
			await runCrashChild(
				`
				import { applyPatchTransaction } from ${JSON.stringify(patchModuleUrl)};
				await applyPatchTransaction(
					{ operations: [{ kind: "replace", path: "target.txt", oldText: "before", newText: "after" }] },
					{
						workspaceId: ${JSON.stringify(`ws_${hookName}`)},
						workingDir: ${JSON.stringify(crashRepo)},
						journalsDir: ${JSON.stringify(crashJournals)},
						locksDir: ${JSON.stringify(crashLocks)},
						testHooks: {
							${hookName}: () => {
								process.stdout.write("HOOK_HIT\\n");
								Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
							},
						},
					},
				);
			`,
				"HOOK_HIT",
			);
			const rec = await recoverIncompletePatchTransactions({
				journalsDir: crashJournals,
				locksDir: crashLocks,
				workspaceLookup: (id) => (id === `ws_${hookName}` ? crashRepo : undefined),
			});
			expect(rec.conflicts, hookName).toEqual([]);
			expect(rec.recovered, hookName).toHaveLength(1);
			expect(readdirSync(crashRepo), hookName).toEqual(["target.txt"]);
			await expect(
				applyPatchTransaction(
					{ operations: [{ kind: "replace", path: "target.txt", oldText: "before", newText: "after" }] },
					{
						workspaceId: `ws_${hookName}`,
						workingDir: crashRepo,
						journalsDir: crashJournals,
						locksDir: crashLocks,
					},
				),
			).resolves.toMatchObject({ changedPaths: ["target.txt"] });
			expect(readFileSync(join(crashRepo, "target.txt"), "utf8")).toBe("after\n");
		}

		// Crash during recovery right after writing privDir/restore-0 and BEFORE persisting restoreIdentity!
		{
			const sub = join(root, "crash-afterPrivateRestoreWriteBeforeIdentity");
			const crashRepo = join(sub, "ws");
			const crashJournals = join(sub, "journals");
			const crashLocks = join(sub, "locks");
			mkdirSync(crashRepo, { recursive: true });
			mkdirSync(crashJournals, { recursive: true });
			const origBytes = Buffer.from("orig-restore-crash\n", "utf8");
			const postBytes = Buffer.from("post-restore-crash\n", "utf8");
			const targetFile = join(crashRepo, "res.txt");
			writeFileSync(targetFile, postBytes);
			const postBig = lstatSync(targetFile, { bigint: true });
			const txRestCrash = "tx_restore_crash_id";
			writeFileSync(
				join(crashJournals, `tx-${txRestCrash}.json`),
				JSON.stringify({
					version: 1,
					txId: txRestCrash,
					workspaceId: "ws_rest_crash",
					workingDir: crashRepo,
					state: "prepared",
					createdAt: new Date().toISOString(),
					entries: [
						{
							index: 0,
							kind: "replace",
							relPath: "res.txt",
							stageName: `.rts-stage-${txRestCrash}-0`,
							originalIdentity: { dev: postBig.dev.toString(), ino: "1234567890" },
							stageIdentity: { dev: postBig.dev.toString(), ino: postBig.ino.toString() },
							hadOriginal: true,
							originalMode: 0o644,
							originalBase64: origBytes.toString("base64"),
							originalSha256: createHash("sha256").update(origBytes).digest("hex"),
							postimageSha256: createHash("sha256").update(postBytes).digest("hex"),
							postimageMissing: false,
						},
					],
				}),
				"utf8",
			);
			await runCrashChild(
				`
				import { recoverIncompletePatchTransactions } from ${JSON.stringify(patchModuleUrl)};
				const wd = ${JSON.stringify(crashRepo)};
				await recoverIncompletePatchTransactions({
					journalsDir: ${JSON.stringify(crashJournals)},
					locksDir: ${JSON.stringify(crashLocks)},
					workspaceLookup: (id) => (id === "ws_rest_crash" ? wd : undefined),
					testHooks: {
						afterPrivateRestoreWriteBeforeIdentity: () => {
							process.stdout.write("RESTORE_HOOK_HIT\\n");
							Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
						},
					},
				});
			`,
				"RESTORE_HOOK_HIT",
			);
			const rec2 = await recoverIncompletePatchTransactions({
				journalsDir: crashJournals,
				locksDir: crashLocks,
				workspaceLookup: (id) => (id === "ws_rest_crash" ? crashRepo : undefined),
			});
			expect(rec2).toEqual({ recovered: [txRestCrash], conflicts: [] });
			expect(readFileSync(targetFile, "utf8")).toBe("orig-restore-crash\n");
			expect(readdirSync(crashRepo)).toEqual(["res.txt"]);
			await expect(
				applyPatchTransaction(
					{ operations: [{ kind: "replace", path: "res.txt", oldText: "orig-restore-crash", newText: "v2" }] },
					{
						workspaceId: "ws_rest_crash",
						workingDir: crashRepo,
						journalsDir: crashJournals,
						locksDir: crashLocks,
					},
				),
			).resolves.toMatchObject({ changedPaths: ["res.txt"] });
		}

		// 3. Shared journalsDir + locksDir: applying a patch in Workspace A with default workspaceLookup
		//    MUST leave Workspace B's incomplete prepared journal byte-for-byte intact and recoverable!
		writeFileSync(join(repo, "ws-a-file.txt"), "a-v1\n", "utf8");
		const origBBytes = Buffer.from("b-orig\n", "utf8");
		const postBBytes = Buffer.from("b-mid\n", "utf8");
		const fileB = join(repoB, "b.txt");
		writeFileSync(fileB, postBBytes);
		const fileBBig = lstatSync(fileB, { bigint: true });
		const txWsB = "tx_wsb_isolated";
		const journalBPath = join(journalsDir, `tx-${txWsB}.json`);
		writeFileSync(
			journalBPath,
			JSON.stringify({
				version: 1,
				txId: txWsB,
				workspaceId: "ws_b",
				workingDir: repoB,
				state: "prepared",
				createdAt: new Date().toISOString(),
				entries: [
					{
						index: 0,
						kind: "replace",
						relPath: "b.txt",
						stageName: `.rts-stage-${txWsB}-0`,
						originalIdentity: { dev: fileBBig.dev.toString(), ino: "55555555555" },
						stageIdentity: { dev: fileBBig.dev.toString(), ino: fileBBig.ino.toString() },
						hadOriginal: true,
						originalMode: 0o644,
						originalBase64: origBBytes.toString("base64"),
						originalSha256: createHash("sha256").update(origBBytes).digest("hex"),
						postimageSha256: createHash("sha256").update(postBBytes).digest("hex"),
						postimageMissing: false,
					},
				],
			}),
			"utf8",
		);
		const journalBBytesBefore = readFileSync(journalBPath);

		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "replace", path: "ws-a-file.txt", oldText: "a-v1", newText: "a-v2" }] },
				{ workspaceId: "ws_a", workingDir: repo, journalsDir, locksDir },
			),
		).resolves.toMatchObject({ changedPaths: ["ws-a-file.txt"] });
		expect(readFileSync(join(repo, "ws-a-file.txt"), "utf8")).toBe("a-v2\n");
		// Workspace B's journal MUST NOT be touched or turned into a conflict!
		expect(readFileSync(journalBPath).equals(journalBBytesBefore)).toBe(true);

		// Boot recovery (authoritative lookup) recovers Workspace B cleanly!
		const recWsB = await recoverIncompletePatchTransactions({
			journalsDir,
			locksDir,
			workspaceLookup: (id) => (id === "ws_b" ? repoB : undefined),
		});
		expect(recWsB).toEqual({ recovered: [txWsB], conflicts: [] });
		expect(readFileSync(fileB, "utf8")).toBe("b-orig\n");
	}, 35_000);

	it("evicts create targets into private storage on rollback, restores captured files on post-capture fsync failure, pins ancestor directories, and respects POSIX umask", async () => {
		const root = makeTempDir("rts-patch-t1b6-");
		const repo = join(root, "ws");
		const journalsDir = join(root, "journals");
		const locksDir = join(root, "locks");
		mkdirSync(repo, { recursive: true });
		mkdirSync(journalsDir, { recursive: true });

		// 1a. Create rollback contention: editor saves new file at targetPath right before create rollback eviction -> editor file preserved!
		const acCreateRace = new AbortController();
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "create", path: "cr-race.txt", newText: "tx-create-payload\n" },
						{ kind: "create", path: "never.txt", newText: "never" },
					],
				},
				{
					workspaceId: "ws_cr_race",
					workingDir: repo,
					journalsDir,
					locksDir,
					signal: acCreateRace.signal,
					testBarrier: (stage) => {
						if (stage === "after_op:0") acCreateRace.abort();
					},
					testHooks: {
						beforeCreateRollbackEvict: () => {
							const tmp = join(repo, "cr-race.tmp");
							writeFileSync(tmp, "EDITOR_CREATE_RB_SAVE\n", "utf8");
							rmSync(join(repo, "cr-race.txt"));
							linkSync(tmp, join(repo, "cr-race.txt"));
							rmSync(tmp);
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "cr-race.txt"), "utf8")).toBe("EDITOR_CREATE_RB_SAVE\n");
		rmSync(join(repo, "cr-race.txt"), { force: true });
		for (const n of readdirSync(repo)) {
			if (n.startsWith(".rts-tx-")) rmSync(join(repo, n), { recursive: true, force: true });
		}
		for (const j of readdirSync(journalsDir)) rmSync(join(journalsDir, j), { force: true });

		// 1b. Interrupted create eviction recovery (crash at afterCreateRollbackEvictBeforeUnlink) -> cleanly finishes eviction!
		const crCrashDir = join(root, "create-evict-crash");
		const crRepo = join(crCrashDir, "ws");
		const crJournals = join(crCrashDir, "journals");
		const crLocks = join(crCrashDir, "locks");
		mkdirSync(crRepo, { recursive: true });
		const patchModuleUrl = new URL("../src/harness/patch-transaction.ts", import.meta.url).href;
		const crScript = `
			import { applyPatchTransaction } from ${JSON.stringify(patchModuleUrl)};
			const ac = new AbortController();
			await applyPatchTransaction(
				{
					operations: [
						{ kind: "create", path: "evict-me.txt", newText: "transient-create\\n" },
						{ kind: "create", path: "second.txt", newText: "never" },
					],
				},
				{
					workspaceId: "ws_cr_evict",
					workingDir: ${JSON.stringify(crRepo)},
					journalsDir: ${JSON.stringify(crJournals)},
					locksDir: ${JSON.stringify(crLocks)},
					signal: ac.signal,
					testBarrier: (stage) => {
						if (stage === "after_op:0") ac.abort();
					},
					testHooks: {
						afterCreateRollbackEvictBeforeUnlink: () => {
							process.stdout.write("CR_EVICT_HIT\\n");
							Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
						},
					},
				},
			);
		`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", crScript], {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		spawnedChildren.push({ kill: () => child.kill("SIGKILL") });
		await new Promise<void>((res, rej) => {
			let out = "";
			let err = "";
			child.stdout?.on("data", (d: Buffer) => {
				out += d.toString("utf8");
				if (out.includes("CR_EVICT_HIT")) res();
			});
			child.stderr?.on("data", (d: Buffer) => {
				err += d.toString("utf8");
			});
			child.once("exit", (code) => {
				if (!out.includes("CR_EVICT_HIT")) rej(new Error(`Create evict child exited (${code}): ${err}`));
			});
		});
		const childDone = new Promise<void>((r) => child.once("exit", () => r()));
		child.kill("SIGKILL");
		await childDone;
		const recCr = await recoverIncompletePatchTransactions({
			journalsDir: crJournals,
			locksDir: crLocks,
			workspaceLookup: (id) => (id === "ws_cr_evict" ? crRepo : undefined),
		});
		expect(recCr.conflicts).toEqual([]);
		expect(recCr.recovered).toHaveLength(1);
		expect(readdirSync(crRepo)).toEqual([]);

		// 2. One-shot fsync/post-capture error right after capture renameSync on BOTH delete & replace -> restores workspace file!
		writeFileSync(join(repo, "cap-del.txt"), "capture-del-orig\n", "utf8");
		let throwCapDel = true;
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "delete", path: "cap-del.txt", oldText: "capture-del-orig\n" }] },
				{
					workspaceId: "ws_cap_del",
					workingDir: repo,
					journalsDir,
					locksDir,
					approvedDeletePaths: new Set(["cap-del.txt"]),
					testHooks: {
						afterCaptureRenameBeforeSync: () => {
							if (throwCapDel) {
								throwCapDel = false;
								throw Object.assign(new Error("Simulated EIO after delete capture rename"), { code: "EIO" });
							}
						},
					},
				},
			),
		).rejects.toThrow("Simulated EIO after delete capture rename");
		expect(readFileSync(join(repo, "cap-del.txt"), "utf8")).toBe("capture-del-orig\n");
		expect(readdirSync(journalsDir)).toEqual([]);
		expect(readdirSync(repo).some((n) => n.startsWith(".rts-tx-"))).toBe(false);

		writeFileSync(join(repo, "cap-rep.txt"), "capture-rep-orig\n", "utf8");
		let throwCapRep = true;
		await expect(
			applyPatchTransaction(
				{
					operations: [
						{ kind: "replace", path: "cap-rep.txt", oldText: "capture-rep-orig", newText: "capture-rep-new" },
					],
				},
				{
					workspaceId: "ws_cap_rep",
					workingDir: repo,
					journalsDir,
					locksDir,
					testHooks: {
						afterCaptureRenameBeforeSync: () => {
							if (throwCapRep) {
								throwCapRep = false;
								throw Object.assign(new Error("Simulated EIO after replace capture rename"), { code: "EIO" });
							}
						},
					},
				},
			),
		).rejects.toThrow("Simulated EIO after replace capture rename");
		expect(readFileSync(join(repo, "cap-rep.txt"), "utf8")).toBe("capture-rep-orig\n");
		expect(readdirSync(journalsDir)).toEqual([]);
		expect(readdirSync(repo).some((n) => n.startsWith(".rts-tx-"))).toBe(false);

		// 3. Ancestor directory replacement between preflight and apply -> PatchConflictError before mutating swapped directory!
		mkdirSync(join(repo, "sub"), { recursive: true });
		writeFileSync(join(repo, "sub", "nested.txt"), "nested-v1\n", "utf8");
		await expect(
			applyPatchTransaction(
				{
					operations: [{ kind: "replace", path: "sub/nested.txt", oldText: "nested-v1", newText: "nested-v2" }],
				},
				{
					workspaceId: "ws_anc",
					workingDir: repo,
					journalsDir,
					locksDir,
					testHooks: {
						beforeApplyMutate: () => {
							renameSync(join(repo, "sub"), join(repo, "sub-old"));
							mkdirSync(join(repo, "sub"), { recursive: true });
							writeFileSync(join(repo, "sub", "nested.txt"), "SWAPPED_DIR_CONTENT\n", "utf8");
						},
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repo, "sub", "nested.txt"), "utf8")).toBe("SWAPPED_DIR_CONTENT\n");
		expect(readFileSync(join(repo, "sub-old", "nested.txt"), "utf8")).toBe("nested-v1\n");

		// 4. POSIX create mode respects process umask (never hardcodes world/group-readable 0644 under umask 0077).
		expect(resolvePosixCreateMode(0o077)).toBe(0o600);
		expect(resolvePosixCreateMode(0o022)).toBe(0o644);
		if (process.platform !== "win32") {
			const prevUmask = process.umask(0o077);
			try {
				await applyPatchTransaction(
					{ operations: [{ kind: "create", path: "umask-secret.txt", newText: "secret\n" }] },
					{ workspaceId: "ws_umask", workingDir: repo, journalsDir, locksDir },
				);
				expect(statSync(join(repo, "umask-secret.txt")).mode & 0o777).toBe(0o600);
			} finally {
				process.umask(prevUmask);
			}
		}
	}, 25_000);

	it("persists ancestor identities for restart recovery against swapped parents and collects delete consent outside the global writer lock", async () => {
		const root = makeTempDir("rts-patch-t1b7-");
		const patchModuleUrl = new URL("../src/harness/patch-transaction.ts", import.meta.url).href;

		// 1. Restart recovery after swapping parent directory to an empty directory post-capture -> conflict, capture preserved!
		const swapDir = join(root, "parent-swap-recover");
		const swapRepo = join(swapDir, "ws");
		const swapJournals = join(swapDir, "journals");
		const swapLocks = join(swapDir, "locks");
		mkdirSync(join(swapRepo, "sub"), { recursive: true });
		mkdirSync(swapJournals, { recursive: true });
		writeFileSync(join(swapRepo, "sub", "nested.txt"), "nested-orig\n", "utf8");

		const swapScript = `
			import { applyPatchTransaction } from ${JSON.stringify(patchModuleUrl)};
			await applyPatchTransaction(
				{ operations: [{ kind: "replace", path: "sub/nested.txt", oldText: "nested-orig", newText: "nested-new" }] },
				{
					workspaceId: "ws_parent_rec",
					workingDir: ${JSON.stringify(swapRepo)},
					journalsDir: ${JSON.stringify(swapJournals)},
					locksDir: ${JSON.stringify(swapLocks)},
					testHooks: {
						afterCaptureBeforePublish: () => {
							process.stdout.write("CAPTURE_READY\\n");
							Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
						},
					},
				},
			);
		`;
		const swapChild = spawn(process.execPath, ["--input-type=module", "-e", swapScript], {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		spawnedChildren.push({ kill: () => swapChild.kill("SIGKILL") });
		await new Promise<void>((res, rej) => {
			let out = "";
			let err = "";
			swapChild.stdout?.on("data", (d: Buffer) => {
				out += d.toString("utf8");
				if (out.includes("CAPTURE_READY")) res();
			});
			swapChild.stderr?.on("data", (d: Buffer) => {
				err += d.toString("utf8");
			});
			swapChild.once("exit", (code) => {
				if (!out.includes("CAPTURE_READY")) rej(new Error(`Capture child exited (${code}): ${err}`));
			});
		});
		const swapChildDone = new Promise<void>((r) => swapChild.once("exit", () => r()));
		swapChild.kill("SIGKILL");
		await swapChildDone;

		// Replace sub/ with a brand-new empty directory before restart recovery!
		renameSync(join(swapRepo, "sub"), join(swapRepo, "sub-old"));
		mkdirSync(join(swapRepo, "sub"), { recursive: true });
		const recSwap = await recoverIncompletePatchTransactions({
			journalsDir: swapJournals,
			locksDir: swapLocks,
			workspaceLookup: (id) => (id === "ws_parent_rec" ? swapRepo : undefined),
		});
		expect(recSwap.recovered).toEqual([]);
		expect(recSwap.conflicts).toHaveLength(1);
		expect(readdirSync(join(swapRepo, "sub"))).toEqual([]);
		const privDirs = readdirSync(swapRepo).filter((n) => n.startsWith(".rts-tx-"));
		expect(privDirs).toHaveLength(1);
		expect(readFileSync(join(swapRepo, privDirs[0], "captured-0"), "utf8")).toBe("nested-orig\n");

		// 2. Unapproved delete consent runs outside global withWriterLock: unrelated workspace completes unblocked!
		const consentDir = join(root, "consent-lock");
		const repoA = join(consentDir, "ws-a");
		const repoB = join(consentDir, "ws-b");
		const cJournals = join(consentDir, "journals");
		const cLocks = join(consentDir, "locks");
		mkdirSync(repoA, { recursive: true });
		mkdirSync(repoB, { recursive: true });
		writeFileSync(join(repoA, "del-a.txt"), "delete-a\n", "utf8");
		writeFileSync(join(repoA, "del-drift.txt"), "before-drift\n", "utf8");

		let enteredConfirm!: () => void;
		const confirmEntered = new Promise<void>((r) => {
			enteredConfirm = r;
		});
		let releaseConfirm!: (ok: boolean) => void;
		const confirmPromise = new Promise<boolean>((r) => {
			releaseConfirm = r;
		});

		const pendingDeleteA = applyPatchTransaction(
			{ operations: [{ kind: "delete", path: "del-a.txt", oldText: "delete-a\n" }] },
			{
				workspaceId: "ws_del_a",
				workingDir: repoA,
				journalsDir: cJournals,
				locksDir: cLocks,
				confirmDelete: async (paths) => {
					expect(paths).toEqual(["del-a.txt"]);
					enteredConfirm();
					return confirmPromise;
				},
			},
		);

		await confirmEntered;
		// While ws_del_a is waiting inside confirmDelete, ws_other_b sharing cLocks + cJournals MUST NOT block!
		const resB = await applyPatchTransaction(
			{ operations: [{ kind: "create", path: "file-b.txt", newText: "unblocked-b\n" }] },
			{ workspaceId: "ws_other_b", workingDir: repoB, journalsDir: cJournals, locksDir: cLocks },
		);
		expect(resB.changedPaths).toEqual(["file-b.txt"]);
		expect(readFileSync(join(repoB, "file-b.txt"), "utf8")).toBe("unblocked-b\n");

		releaseConfirm(true);
		const resA = await pendingDeleteA;
		expect(resA.changedPaths).toEqual(["del-a.txt"]);
		expect(existsSync(join(repoA, "del-a.txt"))).toBe(false);

		// If target inode changes (same bytes, new file) while awaiting consent -> PatchConflictError when re-acquiring lock!
		await expect(
			applyPatchTransaction(
				{ operations: [{ kind: "delete", path: "del-drift.txt", oldText: "before-drift\n" }] },
				{
					workspaceId: "ws_del_drift",
					workingDir: repoA,
					journalsDir: cJournals,
					locksDir: cLocks,
					confirmDelete: async () => {
						renameSync(join(repoA, "del-drift.txt"), join(consentDir, "del-drift.old"));
						writeFileSync(join(repoA, "del-drift.txt"), "before-drift\n", "utf8");
						return true;
					},
				},
			),
		).rejects.toThrow(PatchConflictError);
		expect(readFileSync(join(repoA, "del-drift.txt"), "utf8")).toBe("before-drift\n");
	}, 25_000);
});
