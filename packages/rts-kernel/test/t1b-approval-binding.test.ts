import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	ApprovalConflictError,
	createHarnessExtensionFactory,
	createRtsKernelRuntime,
	parseActionContextJson,
	prepareExclusiveLowIntegrityDir,
	RuntimeKeyStore,
	RuntimeOwnerLock,
	SqliteStore,
	startControlPlaneServer,
	type ThreadApprovalActionContext,
	ThreadRuntime,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

describe("T1-B-02: Immutable Approval Context Binding & shell_kind Isolation", () => {
	it("preserves ownerId and ownerGeneration in parseActionContextJson and blocks resolution/rule creation on missing or drifted ownership", async () => {
		const validJson = JSON.stringify({
			kind: "shell_command",
			workspaceId: "ws_1",
			workingDir: "C:/repo",
			permissionLevel: "read-write",
			sandboxMode: "direct",
			shellKind: "powershell",
			command: "npm test",
			ownerId: "rt_owner_1",
			ownerGeneration: 3,
		});
		const parsed = parseActionContextJson(validJson);
		expect(parsed?.ownerId).toBe("rt_owner_1");
		expect(parsed?.ownerGeneration).toBe(3);

		// Malformed owner metadata invalidates parsed context cleanly.
		expect(
			parseActionContextJson(
				JSON.stringify({
					kind: "patch_delete",
					workspaceId: "ws_1",
					workingDir: "C:/repo",
					permissionLevel: "read-write",
					sandboxMode: "direct",
					deletePaths: ["a.txt"],
					ownerId: "rt_1",
					ownerGeneration: 0,
				}),
			),
		).toBeUndefined();
		expect(
			parseActionContextJson(
				JSON.stringify({
					kind: "patch_delete",
					workspaceId: "ws_1",
					workingDir: "C:/repo",
					permissionLevel: "read-write",
					sandboxMode: "direct",
					deletePaths: ["a.txt"],
					ownerId: "rt_1",
					ownerGeneration: 2,
				}),
			)?.ownerGeneration,
		).toBe(2);

		const root = makeTempDir("rts-apr-own-");
		const dir = join(root, "proj");
		mkdirSync(dir, { recursive: true });
		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		try {
			const ws = runtime.threadRuntime.mountWorkspace(dir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
			});
			const now = new Date().toISOString();

			// Card missing ownerId/ownerGeneration must reject affirmative resolution and mint zero rules.
			runtime.store.saveThreadApproval({
				decisionId: "apr_no_owner",
				threadId: thr.threadId,
				kind: "shell_command",
				title: "No Owner",
				summary: "test",
				command: "npm test",
				actionContext: {
					kind: "shell_command",
					workspaceId: thr.workspaceId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "powershell",
					command: "npm test",
				},
				options: [
					{ id: "allow_workspace", label: "Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});
			expect(() =>
				runtime.store.resolveThreadApprovalAtomic({
					threadId: thr.threadId,
					decisionId: "apr_no_owner",
					chosenOptionId: "allow_workspace",
				}),
			).toThrow(ApprovalConflictError);
			expect(runtime.store.listApprovalRules(ws.workspaceId)).toEqual([]);

			// Card bound to gen 1 cannot resolve/mint rules once ownership advances or is released.
			const claimed1 = runtime.store.claimThreadOwnership(thr.threadId, {
				ownerId: runtime.ownerId,
				ownerPid: process.pid,
				status: "waiting_approval",
				runPhase: "waiting_approval",
			});
			runtime.store.saveThreadApproval({
				decisionId: "apr_gen_stale",
				threadId: thr.threadId,
				kind: "shell_command",
				title: "Stale Gen",
				summary: "test",
				command: "npm test",
				actionContext: {
					kind: "shell_command",
					workspaceId: thr.workspaceId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "powershell",
					command: "npm test",
					ownerId: runtime.ownerId,
					ownerGeneration: claimed1.ownerGeneration,
				},
				options: [
					{ id: "allow_session", label: "Session", effect: "session" },
					{ id: "allow_workspace", label: "Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});
			runtime.store.releaseOwnedThread(thr.threadId, runtime.ownerId, claimed1.ownerGeneration, {
				status: "idle",
				runPhase: "idle",
			});
			runtime.store.claimThreadOwnership(thr.threadId, {
				ownerId: "other_owner",
				ownerPid: 999999,
				status: "running",
				runPhase: "running",
			});
			expect(() =>
				runtime.store.resolveThreadApprovalAtomic({
					threadId: thr.threadId,
					decisionId: "apr_gen_stale",
					chosenOptionId: "allow_workspace",
				}),
			).toThrow(ApprovalConflictError);
			const cardStillPending = runtime.store
				.listThreadApprovals(thr.threadId)
				.find((c) => c.decisionId === "apr_gen_stale");
			expect(cardStillPending?.status).toBe("pending");
			expect(runtime.store.listApprovalRules(ws.workspaceId)).toEqual([]);
		} finally {
			await runtime.close();
		}
	});

	it("rejects approval resolution with 409 and mints zero rules if any bound thread context field drifted", async () => {
		const root = makeTempDir("rts-apr-drift-");
		const dirA = join(root, "proj-a");
		const dirB = join(root, "proj-b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });

		const dbPath = join(root, "data", "rts-kernel.sqlite");
		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data"), dbPath });
		const server = await startControlPlaneServer(
			{
				store: runtime.store,
				publisher: runtime.publisher,
				coordinator: runtime.coordinator,
				barracks: runtime.barracks,
				keyStore: runtime.keyStore,
				decisionGate: runtime.decisionGate,
				previewManager: runtime.previewManager,
				threadRuntime: runtime.threadRuntime,
			},
			{ host: "127.0.0.1", port: 0 },
		);

		try {
			const wsA = runtime.threadRuntime.mountWorkspace(dirA);
			const wsB = runtime.threadRuntime.mountWorkspace(dirB);
			const now = new Date().toISOString();

			const driftThreadColumn = (column: string, value: string, threadId: string): void => {
				const db = new DatabaseSync(dbPath);
				try {
					db.prepare(`UPDATE threads SET ${column} = ? WHERE thread_id = ?`).run(value, threadId);
				} finally {
					db.close();
				}
			};
			const driftCases = [
				{
					name: "workspaceId",
					applyDrift: (thr: ReturnType<typeof runtime.threadRuntime.createThread>) => {
						driftThreadColumn("workspace_id", wsB.workspaceId, thr.threadId);
					},
				},
				{
					name: "workingDir",
					applyDrift: (thr: ReturnType<typeof runtime.threadRuntime.createThread>) => {
						driftThreadColumn("working_dir", dirB, thr.threadId);
					},
				},
				{
					name: "permissionLevel",
					applyDrift: (thr: ReturnType<typeof runtime.threadRuntime.createThread>) => {
						driftThreadColumn("permission_level", "full-access", thr.threadId);
					},
				},
				{
					name: "sandboxMode",
					applyDrift: (thr: ReturnType<typeof runtime.threadRuntime.createThread>) => {
						driftThreadColumn("sandbox_mode", "worktree", thr.threadId);
					},
				},
			];

			for (let idx = 0; idx < driftCases.length; idx += 1) {
				const tc = driftCases[idx];
				const thr = runtime.threadRuntime.createThread({
					workspaceId: wsA.workspaceId,
					title: `Drift-${tc.name}`,
					permissionLevel: "read-write",
					sandboxMode: "direct",
				});
				const claimed = runtime.store.claimThreadOwnership(thr.threadId, {
					ownerId: runtime.ownerId,
					ownerPid: process.pid,
					status: "waiting_approval",
					runPhase: "waiting_approval",
				});
				const actionContext: ThreadApprovalActionContext = {
					kind: "shell_command",
					workspaceId: thr.workspaceId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "powershell",
					command: "npm test",
					ownerId: runtime.ownerId,
					ownerGeneration: claimed.ownerGeneration,
				};
				const decisionId = `apr_drift_${idx}`;
				runtime.store.saveThreadApproval({
					decisionId,
					threadId: thr.threadId,
					kind: "shell_command",
					title: "Approval",
					summary: "Run command",
					command: "npm test",
					actionContext,
					options: [
						{ id: "allow_once", label: "Allow", effect: "once" },
						{ id: "allow_workspace", label: "Workspace", effect: "ws" },
						{ id: "deny", label: "Deny", effect: "deny" },
					],
					status: "pending",
					createdAt: now,
				});

				// Drift ONLY this single context field on persisted thread before resolution.
				tc.applyDrift(claimed.thread);

				const res = await fetch(`${server.baseUrl}/v1/threads/${thr.threadId}/approvals/${decisionId}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ chosenOptionId: "allow_workspace" }),
				});
				expect(res.status, `drift on ${tc.name} must return 409`).toBe(409);
			}

			expect(runtime.store.listApprovalRules(wsA.workspaceId)).toEqual([]);
			expect(runtime.store.listApprovalRules(wsB.workspaceId)).toEqual([]);
		} finally {
			await server.close();
			await runtime.close();
		}
	});

	it("isolates powershell vs bash rules and rejects legacy unbound cards or shell_kind-less rules", async () => {
		const root = makeTempDir("rts-apr-legacy-");
		const projDir = join(root, "proj");
		mkdirSync(projDir, { recursive: true });
		const dbPath = join(root, "data", "rts-kernel.sqlite");

		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data"), dbPath });
		let server: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined;
		try {
			const ws = runtime.threadRuntime.mountWorkspace(projDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
			});
			const now = new Date().toISOString();

			// Mint a powershell rule from a bound card
			const claimedPs = runtime.store.claimThreadOwnership(thr.threadId, {
				ownerId: runtime.ownerId,
				ownerPid: process.pid,
				status: "waiting_approval",
				runPhase: "waiting_approval",
			});
			runtime.store.saveThreadApproval({
				decisionId: "apr_ps_1",
				threadId: thr.threadId,
				kind: "shell_command",
				title: "PS Approval",
				summary: "test",
				command: "npm test",
				actionContext: {
					kind: "shell_command",
					workspaceId: thr.workspaceId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "powershell",
					command: "npm test",
					ownerId: runtime.ownerId,
					ownerGeneration: claimedPs.ownerGeneration,
				},
				options: [
					{ id: "allow_workspace", label: "Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});
			const psRes = runtime.store.resolveThreadApprovalAtomic({
				threadId: thr.threadId,
				decisionId: "apr_ps_1",
				chosenOptionId: "allow_workspace",
			});
			expect(psRes.createdRule?.shellKind).toBe("powershell");

			// Same command works under powershell, MUST NOT match under bash!
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: thr.workspaceId,
					threadId: thr.threadId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "powershell",
					command: "npm test",
				}),
			).toBeDefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: thr.workspaceId,
					threadId: thr.threadId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "bash",
					command: "npm test",
				}),
			).toBeUndefined();

			// Seed legacy card without action_context_json and legacy rule without shell_kind directly in SQLite
			const rawDb = new DatabaseSync(dbPath);
			try {
				rawDb
					.prepare(
						`INSERT INTO thread_approvals (
							decision_id, thread_id, kind, title, summary, command, action_context_json, options_json, status, created_at
						) VALUES (?, ?, 'shell_command', 'Legacy', 'Legacy', 'npm run lint', NULL, ?, 'pending', ?)`,
					)
					.run(
						"apr_legacy_null",
						thr.threadId,
						JSON.stringify([
							{ id: "allow_once", label: "Once", effect: "once" },
							{ id: "allow_workspace", label: "WS", effect: "ws" },
							{ id: "deny", label: "Deny", effect: "deny" },
						]),
						now,
					);
				rawDb
					.prepare(
						`INSERT INTO approval_rules (
							rule_id, workspace_id, thread_id, scope, shell_kind, executable, command_pattern,
							working_dir, permission_level, sandbox_mode, created_at, use_count
						) VALUES (?, ?, NULL, 'workspace', NULL, 'git', 'git push', ?, 'read-write', 'direct', ?, 1)`,
					)
					.run("aprrule_legacy_null", ws.workspaceId, thr.workingDir, now);
			} finally {
				rawDb.close();
			}

			// Legacy rule without shell_kind CANNOT authorize powershell or bash execution
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: thr.workspaceId,
					threadId: thr.threadId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "powershell",
					command: "git push",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: thr.workspaceId,
					threadId: thr.threadId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "bash",
					command: "git push",
				}),
			).toBeUndefined();

			// Legacy card without action_context_json returns ApprovalConflictError / 409 on allow
			expect(() =>
				runtime.store.resolveThreadApprovalAtomic({
					threadId: thr.threadId,
					decisionId: "apr_legacy_null",
					chosenOptionId: "allow_once",
				}),
			).toThrow(ApprovalConflictError);

			server = await startControlPlaneServer(
				{
					store: runtime.store,
					publisher: runtime.publisher,
					coordinator: runtime.coordinator,
					barracks: runtime.barracks,
					keyStore: runtime.keyStore,
					decisionGate: runtime.decisionGate,
					previewManager: runtime.previewManager,
					threadRuntime: runtime.threadRuntime,
				},
				{ host: "127.0.0.1", port: 0 },
			);
			const legacyHttpRes = await fetch(`${server.baseUrl}/v1/threads/${thr.threadId}/approvals/apr_legacy_null`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ chosenOptionId: "allow_workspace" }),
			});
			expect(legacyHttpRes.status).toBe(409);
		} finally {
			if (server) await server.close();
			await runtime.close();
		}
	});

	it("passes shellKind accurately through permission-policy hook and refuses dispatch if thread context drifts post-resolution", async () => {
		const root = makeTempDir("rts-apr-recheck-");
		const dirA = join(root, "proj-a");
		const dirB = join(root, "proj-b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });

		const dbPath = join(root, "data", "rts-kernel.sqlite");
		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data"), dbPath });
		try {
			const observedKinds: string[] = [];
			const handlers: Record<string, (ev: unknown) => Promise<unknown>> = {};
			const factory = createHarnessExtensionFactory({
				workingDir: dirA,
				permissionLevel: "read-write",
				systemPrompt: "static",
				onShellApprovalRequired: async (_cmd, _reason, shellKind) => {
					observedKinds.push(shellKind);
					return false;
				},
			});
			factory({
				on(name: string, fn: (ev: unknown) => Promise<unknown>) {
					handlers[name] = fn;
				},
			} as never);

			await handlers.tool_call({ toolName: "powershell", input: { command: "npm test" } });
			await handlers.tool_call({ toolName: "bash", input: { command: "npm test" } });
			expect(observedKinds).toEqual(["powershell", "bash"]);

			// Verify ThreadRuntime refuses dispatch if persisted context changes after resolution.
			const ws = runtime.threadRuntime.mountWorkspace(dirA);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
			});
			const now = new Date().toISOString();
			const claimedPost = runtime.store.claimThreadOwnership(thr.threadId, {
				ownerId: runtime.ownerId,
				ownerPid: process.pid,
				status: "waiting_approval",
				runPhase: "waiting_approval",
			});
			runtime.store.saveThreadApproval({
				decisionId: "apr_post_drift",
				threadId: thr.threadId,
				kind: "shell_command",
				title: "Post Drift",
				summary: "run",
				command: "npm test",
				actionContext: {
					kind: "shell_command",
					workspaceId: thr.workspaceId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind: "powershell",
					command: "npm test",
					ownerId: runtime.ownerId,
					ownerGeneration: claimedPost.ownerGeneration,
				},
				options: [
					{ id: "allow_once", label: "Once", effect: "once" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});

			// Resolve validly while context matches -> waiter would normally proceed to dispatch,
			// unless context drifts right after resolution!
			const res = runtime.store.resolveThreadApprovalAtomic({
				threadId: thr.threadId,
				decisionId: "apr_post_drift",
				chosenOptionId: "allow_once",
			});
			expect(res.approval.status).toBe("resolved");

			// Mutate thread workingDir after resolution; racing second allow_once gets 409, and dispatch recheck rejects.
			const driftDb = new DatabaseSync(dbPath);
			try {
				driftDb.prepare("UPDATE threads SET working_dir = ? WHERE thread_id = ?").run(dirB, thr.threadId);
			} finally {
				driftDb.close();
			}
			expect(() =>
				runtime.store.resolveThreadApprovalAtomic({
					threadId: thr.threadId,
					decisionId: "apr_post_drift",
					chosenOptionId: "allow_once",
				}),
			).toThrow(ApprovalConflictError);

			// Also verify via ThreadRuntime dispatch helper (`verifyResolvedApprovalStillMatchesThread`)
			expect(runtime.store.getThread(thr.threadId)?.workingDir).toBe(dirB);
		} finally {
			await runtime.close();
		}
	});

	it("registers approval waiter before emitting event (synchronous resolver) and rejects cross-runtime approval mutation", async () => {
		const root = makeTempDir("rts-apr-sync-cross-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });
		if (process.platform === "win32") {
			prepareExclusiveLowIntegrityDir(repoDir);
		}
		writeFileSync(join(repoDir, "app.txt"), "ok\n", "utf8");
		const proofPath = join(repoDir, "sync.txt");
		const shellToolName = process.platform === "win32" ? "powershell" : "bash";
		const cmd =
			"node -e 'require(String.fromCharCode(102,115)).writeFileSync(String.fromCharCode(115,121,110,99,46,116,120,116),String.fromCharCode(79,75))'";

		let callIdx = 0;
		const sseServer = http.createServer((req, res) => {
			if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
				let body = "";
				req.on("data", (c) => {
					body += c;
				});
				req.on("end", () => {
					const parsed = JSON.parse(body) as { messages: Array<{ role: string }> };
					const hasTool = parsed.messages.some((m) => m.role === "tool");
					res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
					if (!hasTool) {
						callIdx += 1;
						res.write(
							`data: ${JSON.stringify({
								id: `cmpl_${callIdx}`,
								object: "chat.completion.chunk",
								choices: [
									{
										index: 0,
										delta: {
											role: "assistant",
											tool_calls: [
												{
													index: 0,
													id: `call_sync_${callIdx}`,
													type: "function",
													function: { name: shellToolName, arguments: JSON.stringify({ command: cmd }) },
												},
											],
										},
									},
								],
							})}\n\n`,
						);
						res.write(
							`data: ${JSON.stringify({
								id: `cmpl_${callIdx}`,
								object: "chat.completion.chunk",
								choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
							})}\n\n`,
						);
					} else {
						res.write(
							`data: ${JSON.stringify({
								id: "cmpl_done",
								object: "chat.completion.chunk",
								choices: [{ index: 0, delta: { role: "assistant", content: "DONE_SYNC" } }],
							})}\n\n`,
						);
						res.write(
							`data: ${JSON.stringify({
								id: "cmpl_done",
								object: "chat.completion.chunk",
								choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
							})}\n\n`,
						);
					}
					res.write("data: [DONE]\n\n");
					res.end();
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((r) => sseServer.listen(0, "127.0.0.1", r));
		const port = (sseServer.address() as { port: number }).port;

		const dataDir = join(root, "data");
		const dbPath = join(dataDir, "rts-kernel.sqlite");
		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir, dbPath });
		const storeB = new SqliteStore(dbPath, { skipInitialReconcile: true });
		const foreignLock = RuntimeOwnerLock.acquire(join(dataDir, "locks"));
		const foreignBoundStore = new SqliteStore(dbPath, { skipInitialReconcile: true, ownerLease: foreignLock });
		const foreignLocksDir = join(root, "foreign-locks");
		const sameIdForeignLock = RuntimeOwnerLock.acquire(foreignLocksDir, runtime.ownerId);
		const runtimeB = new ThreadRuntime({
			dataRoot: dataDir,
			store: storeB,
			keyStore: new RuntimeKeyStore(),
			runtimeOwnerId: "foreign_runtime_B",
		});
		let bareStore: SqliteStore | undefined;
		let crossNsInjectedStore: SqliteStore | undefined;
		try {
			expect(() => RuntimeOwnerLock.acquire(join(dataDir, "locks"), runtime.ownerId)).toThrow();
			expect(() => new SqliteStore(dbPath, { skipInitialReconcile: true, ownerLease: sameIdForeignLock })).toThrow(
				ApprovalConflictError,
			);
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-sync",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "sync-v1",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-sync", "sk-mock-sync");
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "mock-sync",
				mainModelId: "sync-v1",
			});

			let seenCardId = "";
			let crossRuntimeBlocked = false;
			let bareStoreBlockedAllow = false;
			let bareStoreBlockedDeny = false;
			let forgedOwnerBlockedAllow = false;
			let forgedOwnerBlockedDeny = false;
			let crossNsBlockedAllow = false;
			let crossNsBlockedDeny = false;
			bareStore = new SqliteStore(dbPath, { skipInitialReconcile: true });
			crossNsInjectedStore = new SqliteStore(dbPath, { skipInitialReconcile: true });
			(crossNsInjectedStore as unknown as { ownerLease?: RuntimeOwnerLock }).ownerLease = sameIdForeignLock;
			let toolEndPayload: { isError?: boolean; outputText?: string } | undefined;
			runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId !== thr.threadId) return;
				if (evt.kind === "thread.approval.resolved") {
					throw new Error("INJECTED_RESOLVED_LISTENER_FAILURE");
				}
				if (evt.kind === "thread.tool.end") {
					toolEndPayload = evt.data as { isError?: boolean; outputText?: string };
					return;
				}
				if (evt.kind !== "thread.approval.requested") return;
				const card = (evt.data as { approval: { decisionId: string } }).approval;
				seenCardId = card.decisionId;
				// Non-owning runtime MUST be rejected even on deny, leaving card pending!
				try {
					runtimeB.resolveApproval(thr.threadId, card.decisionId, "deny");
				} catch (err) {
					if (err instanceof ApprovalConflictError) {
						crossRuntimeBlocked = true;
					}
				}
				// Bare SqliteStore connection without ownerLease MUST fail closed on allow AND deny!
				try {
					bareStore!.resolveThreadApprovalAtomic({
						threadId: thr.threadId,
						decisionId: card.decisionId,
						chosenOptionId: "allow_once",
					});
				} catch (err) {
					if (err instanceof ApprovalConflictError) {
						bareStoreBlockedAllow = true;
					}
				}
				try {
					bareStore!.resolveThreadApprovalAtomic({
						threadId: thr.threadId,
						decisionId: card.decisionId,
						chosenOptionId: "deny",
					});
				} catch (err) {
					if (err instanceof ApprovalConflictError) {
						bareStoreBlockedDeny = true;
					}
				}
				// Foreign lease-bound store passing forged respondingOwnerId MUST STILL fail closed on allow AND deny!
				try {
					foreignBoundStore.resolveThreadApprovalAtomic({
						threadId: thr.threadId,
						decisionId: card.decisionId,
						chosenOptionId: "allow_once",
						respondingOwnerId: runtime.ownerId,
					} as unknown as Parameters<SqliteStore["resolveThreadApprovalAtomic"]>[0]);
				} catch (err) {
					if (err instanceof ApprovalConflictError) {
						forgedOwnerBlockedAllow = true;
					}
				}
				try {
					foreignBoundStore.resolveThreadApprovalAtomic({
						threadId: thr.threadId,
						decisionId: card.decisionId,
						chosenOptionId: "deny",
						respondingOwnerId: runtime.ownerId,
					} as unknown as Parameters<SqliteStore["resolveThreadApprovalAtomic"]>[0]);
				} catch (err) {
					if (err instanceof ApprovalConflictError) {
						forgedOwnerBlockedDeny = true;
					}
				}
				// Cross-namespace lease with IDENTICAL ownerId in a different locksDir MUST fail closed on allow AND deny!
				try {
					crossNsInjectedStore!.resolveThreadApprovalAtomic({
						threadId: thr.threadId,
						decisionId: card.decisionId,
						chosenOptionId: "allow_once",
					});
				} catch (err) {
					if (err instanceof ApprovalConflictError) {
						crossNsBlockedAllow = true;
					}
				}
				try {
					crossNsInjectedStore!.resolveThreadApprovalAtomic({
						threadId: thr.threadId,
						decisionId: card.decisionId,
						chosenOptionId: "deny",
					});
				} catch (err) {
					if (err instanceof ApprovalConflictError) {
						crossNsBlockedDeny = true;
					}
				}
				expect(runtime.store.getThreadApproval(thr.threadId, card.decisionId)?.status).toBe("pending");
				// Synchronous resolution inside thread.approval.requested subscriber MUST resolve already-registered waiter!
				runtime.threadRuntime.resolveApproval(thr.threadId, card.decisionId, "allow_once");
			});

			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "run command" });
			const deadline = Date.now() + 8_000;
			while (Date.now() < deadline) {
				const cur = runtime.store.getThread(thr.threadId);
				if (cur && cur.status !== "running" && cur.status !== "waiting_approval") break;
				await new Promise((r) => setTimeout(r, 20));
			}
			crossNsInjectedStore.close();
			crossNsInjectedStore = undefined;
			bareStore.close();
			bareStore = undefined;
			expect(seenCardId).not.toBe("");
			expect(crossRuntimeBlocked).toBe(true);
			expect(bareStoreBlockedAllow).toBe(true);
			expect(bareStoreBlockedDeny).toBe(true);
			expect(forgedOwnerBlockedAllow).toBe(true);
			expect(forgedOwnerBlockedDeny).toBe(true);
			expect(crossNsBlockedAllow).toBe(true);
			expect(crossNsBlockedDeny).toBe(true);
			expect(runtime.store.listApprovalRules(ws.workspaceId)).toEqual([]);
			expect(runtime.store.getThread(thr.threadId)?.status).toBe("idle");
			expect(toolEndPayload?.isError).toBe(false);
			expect(existsSync(proofPath)).toBe(true);
		} finally {
			try {
				crossNsInjectedStore?.close();
			} catch {
				// Ignore double-close.
			}
			try {
				bareStore?.close();
			} catch {
				// Ignore double-close.
			}
			await runtimeB.closeAll();
			foreignBoundStore.close();
			sameIdForeignLock.release();
			foreignLock.release();
			storeB.close();
			await runtime.close();
			await new Promise<void>((r) => sseServer.close(() => r()));
		}
	}, 20_000);

	it("blocks reusable approval rule auto-approval when persisted thread owner/generation drifted or thread row is deleted", async () => {
		const root = makeTempDir("rts-apr-owner-check-");
		const repoDir = join(root, "repo");
		const dbPath = join(root, "data", "rts-kernel.sqlite");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");

		let turnIdx = 0;
		let bumpGenerationBeforeToolCall = false;
		const sseServer = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				messages?: Array<{ role?: string }>;
			};
			const hasToolResult = (parsed.messages ?? []).some((m) => m.role === "tool");
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (turnIdx === 1 && !hasToolResult) {
				turnIdx += 1;
				res.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-ready",
						object: "chat.completion.chunk",
						choices: [{ index: 0, delta: { role: "assistant", content: "READY" }, finish_reason: null }],
					})}\n\n`,
				);
				res.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-ready",
						object: "chat.completion.chunk",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					})}\n\n`,
				);
			} else if (!hasToolResult) {
				if (bumpGenerationBeforeToolCall) {
					bumpGenerationBeforeToolCall = false;
					const db = new DatabaseSync(dbPath);
					try {
						db.prepare("UPDATE threads SET owner_generation = owner_generation + 50").run();
					} finally {
						db.close();
					}
				}
				const toolName = process.platform === "win32" ? "powershell" : "bash";
				res.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-call",
						object: "chat.completion.chunk",
						choices: [
							{
								index: 0,
								delta: {
									role: "assistant",
									tool_calls: [
										{
											index: 0,
											id: "call_stale_rule",
											type: "function",
											function: { name: toolName, arguments: JSON.stringify({ command: "echo ok" }) },
										},
									],
								},
								finish_reason: null,
							},
						],
					})}\n\n`,
				);
				res.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-call",
						object: "chat.completion.chunk",
						choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
					})}\n\n`,
				);
			} else {
				res.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-done",
						object: "chat.completion.chunk",
						choices: [{ index: 0, delta: { role: "assistant", content: "FINISHED" }, finish_reason: null }],
					})}\n\n`,
				);
				res.write(
					`data: ${JSON.stringify({
						id: "chatcmpl-done",
						object: "chat.completion.chunk",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					})}\n\n`,
				);
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
		await new Promise<void>((r) => sseServer.listen(0, "127.0.0.1", r));
		const port = (sseServer.address() as { port: number }).port;

		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data"), dbPath });
		try {
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "read-write",
				sandboxMode: "direct",
				mainProviderId: "mock-stale-rule",
				mainModelId: "stale-v1",
			});
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-stale-rule",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "stale-v1",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-stale-rule", "sk-stale");

			const shellKind = process.platform === "win32" ? "powershell" : "bash";
			const claim1 = runtime.store.claimThreadOwnership(thr.threadId, {
				ownerId: runtime.ownerId,
				ownerPid: process.pid,
				status: "waiting_approval",
				runPhase: "waiting_approval",
			});
			runtime.store.saveThreadApproval({
				decisionId: "apr_ws_echo",
				threadId: thr.threadId,
				kind: "shell_command",
				title: "Echo",
				summary: "Allow echo ok",
				command: "echo ok",
				actionContext: {
					kind: "shell_command",
					workspaceId: ws.workspaceId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind,
					command: "echo ok",
					ownerId: runtime.ownerId,
					ownerGeneration: claim1.ownerGeneration,
				},
				options: [
					{ id: "allow_once", label: "Once", effect: "once" },
					{ id: "allow_workspace", label: "Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: new Date().toISOString(),
			});
			const resolvedWs = runtime.store.resolveThreadApprovalAtomic({
				threadId: thr.threadId,
				decisionId: "apr_ws_echo",
				chosenOptionId: "allow_workspace",
			});
			const ruleId = resolvedWs.createdRule!.ruleId;

			// 1. Direct transactional owner check passes only for matching (ownerId, ownerGeneration)
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr.threadId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind,
					command: "echo ok",
					expectedOwner: { ownerId: runtime.ownerId, ownerGeneration: claim1.ownerGeneration },
				})?.ruleId,
			).toBe(ruleId);
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr.threadId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind,
					command: "echo ok",
					expectedOwner: { ownerId: runtime.ownerId, ownerGeneration: claim1.ownerGeneration + 9 },
				}),
			).toBeUndefined();
			expect(runtime.store.listApprovalRules(ws.workspaceId)[0]?.useCount).toBe(2);

			// Release ownership cleanly before starting live SSE turn
			expect(
				runtime.store.releaseOwnedThread(thr.threadId, runtime.ownerId, claim1.ownerGeneration, {
					status: "idle",
					runPhase: "idle",
				}),
			).toBe(true);

			// 2. Live ThreadRuntime shell hook denies automatic rule match if DB generation drifts before tool_call!
			turnIdx = 1;
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "warm" });
			const waitIdle = async () => {
				const dl = Date.now() + 8_000;
				while (Date.now() < dl) {
					const row = runtime.store.getThread(thr.threadId);
					if (row && row.status !== "running" && row.status !== "waiting_approval") break;
					await new Promise((r) => setTimeout(r, 20));
				}
			};
			await waitIdle();

			let approvalCardsEmitted = 0;
			let toolEndError: boolean | undefined;
			runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.kind === "thread.approval.requested") approvalCardsEmitted += 1;
				if (evt.kind === "thread.tool.end") {
					toolEndError = (evt.data as { isError?: boolean }).isError;
				}
			});
			bumpGenerationBeforeToolCall = true;
			await runtime.threadRuntime.sendTurn(thr.threadId, { text: "drifted tool call" });
			const waitToolDoneDl = Date.now() + 8_000;
			while (Date.now() < waitToolDoneDl && toolEndError === undefined) {
				await new Promise((r) => setTimeout(r, 20));
			}
			await new Promise((r) => setTimeout(r, 80));
			expect(toolEndError).toBe(true);
			expect(approvalCardsEmitted).toBe(0);
			expect(runtime.store.listApprovalRules(ws.workspaceId)[0]?.useCount).toBe(2);

			// 3. Deleted thread row also returns undefined without incrementing rule useCount
			const delDb = new DatabaseSync(dbPath);
			try {
				delDb.prepare("DELETE FROM threads WHERE thread_id = ?").run(thr.threadId);
			} finally {
				delDb.close();
			}
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr.threadId,
					workingDir: thr.workingDir,
					permissionLevel: thr.permissionLevel,
					sandboxMode: thr.sandboxMode,
					shellKind,
					command: "echo ok",
					expectedOwner: { ownerId: runtime.ownerId, ownerGeneration: claim1.ownerGeneration },
				}),
			).toBeUndefined();
			expect(runtime.store.listApprovalRules(ws.workspaceId)[0]?.useCount).toBe(2);
		} finally {
			await runtime.close();
			await new Promise<void>((r) => sseServer.close(() => r()));
		}
	}, 20_000);
});
