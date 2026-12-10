import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildStaticSystemPrompt,
	classifyShellCommand,
	computeCacheHitPct,
	computeTokensPerSec,
	createHarnessExtensionFactory,
	createRtsKernelRuntime,
	extractAssistantCacheStats,
	formatTurnEnvelope,
	getPermissionTools,
	inspectLocalWorkspace,
	startControlPlaneServer,
	truncateToolOutputText,
	WorkspaceApplyConflictError,
} from "@rts/kernel";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function initGitRepo(dir: string): void {
	execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.email", "test@rts-agent.local"], { cwd: dir, windowsHide: true });
	execFileSync("git", ["config", "user.name", "RTS Tester"], { cwd: dir, windowsHide: true });
	writeFileSync(join(dir, "README.md"), "# Demo Repo\nLine 2\n", "utf8");
	writeFileSync(join(dir, "app.ts"), "export const version = 1;\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });
}

afterEach(() => {
	while (tempDirs.length > 0) {
		try {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		} catch {
			// Best-effort temp cleanup on Windows
		}
	}
});

describe("Milestone 1 Harness: Permissions, Cache Prefix, Worktree Mounts & Control Plane Auth", () => {
	it("enforces deterministic 5-tier permissions, path escape blocks, and tool-result truncation", async () => {
		expect(getPermissionTools("none", true)).toEqual([]);
		expect(getPermissionTools("read-only", false)).toEqual(["find", "grep", "ls", "read"]);
		expect(getPermissionTools("write-only", true)).toEqual(["write"]);
		expect(getPermissionTools("read-write", true)).toContain("delegate_subagent");
		expect(getPermissionTools("full-access", true)).toEqual(getPermissionTools("read-write", true));

		const dir = makeTempDir("rts-perm-");
		writeFileSync(join(dir, "hello.txt"), "world", "utf8");

		const handlers: Record<string, (evt: any) => Promise<any>> = {};
		const fakePi = {
			on(name: string, fn: (evt: any) => Promise<any>) {
				handlers[name] = fn;
			},
		};

		// Test write-only blocks read & edit
		createHarnessExtensionFactory({
			workingDir: dir,
			permissionLevel: "write-only",
			systemPrompt: "STATIC",
		})(fakePi as any);

		expect((await handlers.tool_call({ toolName: "read", input: { path: "hello.txt" } }))?.block).toBe(true);
		expect((await handlers.tool_call({ toolName: "edit", input: { path: "hello.txt" } }))?.block).toBe(true);
		expect(await handlers.tool_call({ toolName: "write", input: { path: "out.txt" } })).toBeUndefined();
		// write-only MUST block overwriting an existing file
		expect((await handlers.tool_call({ toolName: "write", input: { path: "hello.txt" } }))?.block).toBe(true);
		expect((await handlers.tool_call({ toolName: "write", input: { path: "../escape.txt" } }))?.block).toBe(true);

		// Test full-access still blocks catastrophic system wipe and unapproved external data paths, while allowing known toolchain .exe
		createHarnessExtensionFactory({
			workingDir: dir,
			permissionLevel: "full-access",
			systemPrompt: "STATIC",
		})(fakePi as any);
		expect((await handlers.tool_call({ toolName: "bash", input: { command: "rm -rf /" } }))?.block).toBe(true);
		// Format-Table / Format-Hex PowerShell cmdlets MUST NOT trigger host-system format block, while format C: MUST block
		expect(
			await handlers.tool_call({
				toolName: "powershell",
				input: { command: "Get-ChildItem | Format-Table -AutoSize" },
			}),
		).toBeUndefined();
		expect(
			await handlers.tool_call({
				toolName: "powershell",
				input: { command: "Get-Content a.txt | Format-Hex" },
			}),
		).toBeUndefined();
		expect((await handlers.tool_call({ toolName: "powershell", input: { command: "format C: /q" } }))?.block).toBe(
			true,
		);
		expect(await handlers.tool_call({ toolName: "powershell", input: { command: "npm test" } })).toBeUndefined();
		expect(
			await handlers.tool_call({
				toolName: "powershell",
				input: { command: '"C:\\Program Files\\nodejs\\node.exe" --version' },
			}),
		).toBeUndefined();
		expect(
			(
				await handlers.tool_call({
					toolName: "powershell",
					input: { command: "Get-Content C:\\Users\\other\\secret.txt" },
				})
			)?.block,
		).toBe(true);
		expect(
			(
				await handlers.tool_call({
					toolName: "powershell",
					input: { command: '"C:\\Program Files\\nodejs\\node.exe" E:\\other-secret\\leak.js' },
				})
			)?.block,
		).toBe(true);
		expect(classifyShellCommand("Get-Content E:\\test-secret\\data.txt", "E:\\test").decision).toBe("hard_block");

		// Test read-write allows strict readonly inspection (git status), while repo npm scripts & chained commands require approval
		const promptedCmds: string[] = [];
		createHarnessExtensionFactory({
			workingDir: dir,
			permissionLevel: "read-write",
			systemPrompt: "STATIC",
			onShellApprovalRequired: async (command) => {
				promptedCmds.push(command);
				return false;
			},
		})(fakePi as any);
		expect(await handlers.tool_call({ toolName: "powershell", input: { command: "git status" } })).toBeUndefined();
		const deniedNpmTest = await handlers.tool_call({
			toolName: "powershell",
			input: { command: "npm test" },
		});
		expect(deniedNpmTest?.block).toBe(true);
		const deniedChain = await handlers.tool_call({
			toolName: "powershell",
			input: { command: "git status; whoami" },
		});
		expect(deniedChain?.block).toBe(true);
		expect(promptedCmds).toEqual(["npm test", "git status; whoami"]);

		// Test oversized tool output truncation
		const huge = `${"A".repeat(30_000)}\nTAIL_LINE`;
		const truncatedText = truncateToolOutputText(huge);
		expect(truncatedText.length).toBeLessThan(26_000);
		expect(truncatedText).toContain("truncated by harness");
		const resHook = await handlers.tool_result({ content: [{ type: "text", text: huge }] });
		expect(resHook.content[0].text).toContain("truncated by harness");
	});

	it("keeps static system prompt prefix identical across turns & sibling subagents and measures cache hit %", () => {
		const sub1 = buildStaticSystemPrompt({ strategy: "only", permissionLevel: "read-only", isSubagent: true });
		const sub2 = buildStaticSystemPrompt({ strategy: "only", permissionLevel: "read-only", isSubagent: true });
		expect(sub1).toBe(sub2);

		const mainSys = buildStaticSystemPrompt({ strategy: "auto", permissionLevel: "read-write" });
		expect(mainSys).not.toContain("2026-");
		expect(mainSys).not.toContain("E:\\");

		const turn1 = formatTurnEnvelope({
			userText: "Fix bug",
			workspaceName: "demo",
			rootPath: "E:\\demo",
			workingDir: "E:\\wt\\thr_1",
			workspaceKind: "git",
			currentBranch: "main",
			sandboxMode: "worktree",
			changedFilesCount: 0,
			isFirstTurn: true,
		});
		expect(turn1).toContain("<workspace_context>");
		expect(turn1).toContain("project_root: E:\\demo");
		expect(turn1).toContain("file_link_base: file:///E:/wt/thr_1");
		expect(turn1).toContain("branch: main");

		const turn2 = formatTurnEnvelope({
			userText: "Now add tests",
			workspaceName: "demo",
			rootPath: "E:\\demo",
			workingDir: "E:\\wt\\thr_1",
			workspaceKind: "git",
			currentBranch: "main",
			sandboxMode: "worktree",
			changedFilesCount: 1,
			isFirstTurn: false,
		});
		expect(turn2).toBe("Now add tests");

		const stats = extractAssistantCacheStats(
			{
				role: "assistant",
				content: [],
				api: "openai-completions",
				provider: "deepseek",
				model: "deepseek-chat",
				usage: {
					input: 2_000,
					cacheRead: 8_000,
					cacheWrite: 0,
					output: 300,
					totalTokens: 10_300,
					cost: { input: 0.00054, output: 0.00033, cacheRead: 0.00056, cacheWrite: 0, total: 0.00143 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
			9_000,
		);
		expect(stats.cacheHitPct).toBe(80);
		expect(stats.missedTokens).toBe(0);
	});

	it("mounts Git repo in isolated worktree preserving dirty files, computes diffs, detects 409 conflicts, and enforces auth token", async () => {
		const root = makeTempDir("rts-m1-e2e-");
		const repoDir = join(root, "user-repo");
		const dataDir = join(root, "data");
		execFileSync("git", ["init", repoDir], { windowsHide: true });
		initGitRepo(repoDir);
		// User has an uncommitted dirty file in main checkout that MUST remain untouched
		writeFileSync(join(repoDir, "app.ts"), "export const version = 1;\n// user dirty edit\n", "utf8");
		writeFileSync(join(repoDir, "dirty-note.txt"), "keep me intact", "utf8");

		const inspected = inspectLocalWorkspace(repoDir);
		expect(inspected.kind).toBe("git");
		expect(inspected.isDirty).toBe(true);

		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir });
		const authToken = "secret-desktop-bearer-token-test";
		const server = await startControlPlaneServer(
			{
				store: runtime.store,
				publisher: runtime.publisher,
				barracks: runtime.barracks,
				keyStore: runtime.keyStore,
				coordinator: runtime.coordinator,
				threadRuntime: runtime.threadRuntime,
				decisionGate: runtime.decisionGate,
				previewManager: runtime.previewManager,
			},
			{ host: "127.0.0.1", port: 0, authToken },
		);

		try {
			// Unauthorized request MUST get 401
			const unauthRes = await fetch(`${server.baseUrl}/v1/workspaces`);
			expect(unauthRes.status).toBe(401);

			// Health stays public and tells caller auth is required
			const health = (await (await fetch(`${server.baseUrl}/v1/health`)).json()) as {
				ok: boolean;
				requiresAuth: boolean;
			};
			expect(health.ok).toBe(true);
			expect(health.requiresAuth).toBe(true);

			const headers = { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` };
			const mountRes = await fetch(`${server.baseUrl}/v1/workspaces`, {
				method: "POST",
				headers,
				body: JSON.stringify({ rootPath: repoDir }),
			});
			expect(mountRes.status).toBe(201);
			const { workspace } = (await mountRes.json()) as { workspace: { workspaceId: string } };

			const threadRes = await fetch(`${server.baseUrl}/v1/threads`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					workspaceId: workspace.workspaceId,
					title: "Worktree isolation test",
					strategy: "auto",
					permissionLevel: "read-write",
					sandboxMode: "worktree",
				}),
			});
			expect(threadRes.status).toBe(201);
			const { thread } = (await threadRes.json()) as { thread: { threadId: string; workingDir: string } };

			// Edit README.md inside isolated worktree; dirty-note.txt is NOT affected in user checkout
			writeFileSync(join(thread.workingDir, "README.md"), "# Demo Repo\nLine 2\nAdded by RTS\n", "utf8");
			writeFileSync(join(thread.workingDir, "new-helper.ts"), "export const ok = true;\n", "utf8");

			const diffRes = await fetch(`${server.baseUrl}/v1/threads/${thread.threadId}/diff`, { headers });
			const diffBody = (await diffRes.json()) as {
				diff: Array<{ path: string; status: string; additions: number }>;
			};
			expect(diffBody.diff.map((d) => d.path)).toEqual(["README.md", "new-helper.ts"]);
			expect(readFileSync(join(repoDir, "dirty-note.txt"), "utf8")).toBe("keep me intact");

			// Apply changes into user repo cleanly (README.md & new-helper.ts are unmodified in user checkout!)
			const applyRes = await fetch(`${server.baseUrl}/v1/threads/${thread.threadId}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({}),
			});
			expect(applyRes.status).toBe(200);
			expect(readFileSync(join(repoDir, "README.md"), "utf8")).toContain("Added by RTS");
			expect(readFileSync(join(repoDir, "new-helper.ts"), "utf8")).toContain("ok = true");

			// Modify README.md externally in user checkout -> re-applying from thread MUST return 409 conflict!
			writeFileSync(join(repoDir, "README.md"), "# External User Edit\n", "utf8");
			writeFileSync(join(thread.workingDir, "README.md"), "# Demo Repo\nThread v2\n", "utf8");
			const conflictRes = await fetch(`${server.baseUrl}/v1/threads/${thread.threadId}/apply`, {
				method: "POST",
				headers,
				body: JSON.stringify({ selectedPaths: ["README.md"] }),
			});
			expect(conflictRes.status).toBe(409);
			expect(() => runtime.threadRuntime.applyThreadDiff(thread.threadId, ["README.md"])).toThrow(
				WorkspaceApplyConflictError,
			);
			expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# External User Edit\n");

			// Explicit empty selection MUST be a no-op (not apply-all)
			const noopApply = runtime.threadRuntime.applyThreadDiff(thread.threadId, []);
			expect(noopApply.appliedPaths).toEqual([]);
			expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# External User Edit\n");

			// Committed edits on worktree branch relative to baseCommit MUST appear in computeThreadDiff
			execFileSync("git", ["add", "README.md"], { cwd: thread.workingDir, windowsHide: true });
			execFileSync("git", ["commit", "-m", "commit in worktree"], {
				cwd: thread.workingDir,
				windowsHide: true,
			});
			const committedDiffRes = await fetch(`${server.baseUrl}/v1/threads/${thread.threadId}/diff`, { headers });
			const committedDiffBody = (await committedDiffRes.json()) as {
				diff: Array<{ path: string; status: string }>;
			};
			expect(committedDiffBody.diff.some((d) => d.path === "README.md")).toBe(true);

			// Direct-mode discard MUST fail immediately and NEVER touch staged/unstaged/untracked user files
			const directRes = await fetch(`${server.baseUrl}/v1/threads`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					workspaceId: workspace.workspaceId,
					title: "Direct safety test",
					sandboxMode: "direct",
				}),
			});
			const { thread: directThread } = (await directRes.json()) as { thread: { threadId: string } };
			const discardDirectRes = await fetch(`${server.baseUrl}/v1/threads/${directThread.threadId}/discard`, {
				method: "POST",
				headers,
				body: JSON.stringify({}),
			});
			expect(discardDirectRes.status).toBe(400);
			expect(readFileSync(join(repoDir, "dirty-note.txt"), "utf8")).toBe("keep me intact");
			expect(readFileSync(join(repoDir, "app.ts"), "utf8")).toContain("user dirty edit");

			// Plain non-Git folder mounted WITHOUT explicit sandboxMode MUST default to "direct"
			const plainDir = makeTempDir("rts-plain-");
			writeFileSync(join(plainDir, "hello.txt"), "hi", "utf8");
			const plainMountRes = await fetch(`${server.baseUrl}/v1/workspaces`, {
				method: "POST",
				headers,
				body: JSON.stringify({ rootPath: plainDir }),
			});
			expect(plainMountRes.status).toBe(201);
			const { workspace: plainWs } = (await plainMountRes.json()) as { workspace: { workspaceId: string } };
			const plainThrRes = await fetch(`${server.baseUrl}/v1/threads`, {
				method: "POST",
				headers,
				body: JSON.stringify({ workspaceId: plainWs.workspaceId, title: "Plain folder default" }),
			});
			expect(plainThrRes.status).toBe(201);
			const { thread: plainThr } = (await plainThrRes.json()) as {
				thread: { sandboxMode: string; workingDir: string };
			};
			expect(plainThr.sandboxMode).toBe("direct");
		} finally {
			await server.close();
			await runtime.close();
		}
	});

	it("clamps dynamic maxConcurrentSubagents via HTTP and handles legacy usage rows cleanly", async () => {
		const dataRoot = makeTempDir("rts-m16-data-");
		const runtime = createRtsKernelRuntime({ campaignsRoot: dataRoot });
		const server = await startControlPlaneServer(
			{
				store: runtime.store,
				publisher: runtime.publisher,
				barracks: runtime.barracks,
				keyStore: runtime.keyStore,
				coordinator: runtime.coordinator,
				threadRuntime: runtime.threadRuntime,
				decisionGate: runtime.decisionGate,
				previewManager: runtime.previewManager,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok-m16" },
		);
		const headers = { "Content-Type": "application/json", Authorization: "Bearer tok-m16" };

		try {
			expect(runtime.threadRuntime.getMaxConcurrentSubagents()).toBe(3);
			expect(runtime.threadRuntime.setMaxConcurrentSubagents(0)).toBe(1);
			expect(runtime.threadRuntime.setMaxConcurrentSubagents(99)).toBe(6);

			const setRes = await fetch(`${server.baseUrl}/v1/runtime/settings`, {
				method: "POST",
				headers,
				body: JSON.stringify({ maxConcurrentSubagents: 5 }),
			});
			expect(setRes.status).toBe(200);
			const setBody = (await setRes.json()) as { maxConcurrentSubagents: number };
			expect(setBody.maxConcurrentSubagents).toBe(5);

			const getRes = await fetch(`${server.baseUrl}/v1/runtime/settings`, { headers });
			expect(getRes.status).toBe(200);
			expect(((await getRes.json()) as { maxConcurrentSubagents: number }).maxConcurrentSubagents).toBe(5);

			// Legacy thread rows saved without M1.6 timing fields must deserialize without NaN or errors
			const repoDir = makeTempDir("rts-m16-legacy-");
			writeFileSync(join(repoDir, "note.txt"), "legacy\n", "utf8");
			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const legacyThread = runtime.threadRuntime.createThread({ workspaceId: ws.workspaceId, title: "Legacy" });
			runtime.store.saveThread({
				...legacyThread,
				usage: {
					turns: 2,
					inputTokens: 120,
					cacheReadTokens: 800,
					cacheWriteTokens: 0,
					outputTokens: 200,
					totalTokens: 1120,
					cacheHitPct: 87,
					cacheMissedTokens: 0,
					cacheMissedCostUsd: 0,
					totalCostUsd: 0.002,
				},
			});
			const loaded = runtime.store.getThread(legacyThread.threadId);
			expect(loaded?.usage.turns).toBe(2);
			expect(loaded?.usage.totalDurationMs).toBeUndefined();
			expect(loaded?.usage.avgTokensPerSec).toBeUndefined();

			// Verify timedOutputTokens prevents legacy untimed outputTokens (200) from inflating new timed throughput
			const accFn = (
				runtime.threadRuntime as unknown as {
					accumulateThreadUsage: (
						cur: NonNullable<typeof loaded>["usage"],
						delta: {
							inputTokens: number;
							cacheReadTokens: number;
							cacheWriteTokens: number;
							outputTokens: number;
							totalTokens: number;
							cacheHitPct: number;
							costUsd: number;
							missedTokens: number;
							missedCostUsd: number;
							durationMs?: number;
							generationMs?: number;
						},
						inc: boolean,
					) => NonNullable<typeof loaded>["usage"];
				}
			).accumulateThreadUsage.bind(runtime.threadRuntime);

			const afterTimed = accFn(
				loaded!.usage,
				{
					inputTokens: 10,
					cacheReadTokens: 90,
					cacheWriteTokens: 0,
					outputTokens: 100,
					totalTokens: 200,
					cacheHitPct: 90,
					costUsd: 0.001,
					missedTokens: 0,
					missedCostUsd: 0,
					durationMs: 1500,
					generationMs: 1000,
				},
				true,
			);
			expect(afterTimed.outputTokens).toBe(300);
			expect(afterTimed.timedOutputTokens).toBe(100);
			expect(afterTimed.totalGenerationMs).toBe(1000);
			expect(afterTimed.avgTokensPerSec).toBe(100);

			// Untimed follow-up sample (no generationMs) must not distort timed throughput
			const afterUntimed = accFn(
				afterTimed,
				{
					inputTokens: 10,
					cacheReadTokens: 90,
					cacheWriteTokens: 0,
					outputTokens: 50,
					totalTokens: 150,
					cacheHitPct: 90,
					costUsd: 0.0005,
					missedTokens: 0,
					missedCostUsd: 0,
					durationMs: 600,
				},
				true,
			);
			expect(afterUntimed.timedOutputTokens).toBe(100);
			expect(afterUntimed.totalGenerationMs).toBe(1000);
			expect(afterUntimed.avgTokensPerSec).toBe(100);

			// Shared telemetry math checks (cacheWriteTokens included in cache-hit denominator)
			expect(computeCacheHitPct(100, 800, 100)).toBe(80);
			expect(computeTokensPerSec(100, 1000)).toBe(100);
			expect(computeTokensPerSec(100, 50)).toBe(0);

			// Verify acquireSubagentSlot admission, AbortController cancellation, and dynamic cap changes
			const slotRuntime = runtime.threadRuntime as unknown as {
				acquireSubagentSlot: (signal?: AbortSignal) => Promise<() => void>;
				subagentInFlight: number;
			};
			runtime.threadRuntime.setMaxConcurrentSubagents(2);
			const rel1 = await slotRuntime.acquireSubagentSlot();
			const rel2 = await slotRuntime.acquireSubagentSlot();
			expect(slotRuntime.subagentInFlight).toBe(2);

			const ac = new AbortController();
			const canceledPromise = slotRuntime.acquireSubagentSlot(ac.signal).catch((e) => String(e));
			const queuedStarted: number[] = [];
			const queued3 = slotRuntime.acquireSubagentSlot().then((rel) => {
				queuedStarted.push(3);
				return rel;
			});
			const queued4 = slotRuntime.acquireSubagentSlot().then((rel) => {
				queuedStarted.push(4);
				return rel;
			});
			ac.abort();
			expect(await canceledPromise).toContain("Aborted");

			// Lower cap to 1 while 2 are active: releasing 1 must NOT admit waiter 3 while active is still >= 1
			runtime.threadRuntime.setMaxConcurrentSubagents(1);
			rel1();
			await new Promise((r) => setTimeout(r, 15));
			expect(queuedStarted).toEqual([]);
			expect(slotRuntime.subagentInFlight).toBe(1);

			// Raising cap to 3 must admit waiters up to the cap and eventually release cleanly
			runtime.threadRuntime.setMaxConcurrentSubagents(3);
			const rel3 = await queued3;
			const rel4 = await queued4;
			expect(queuedStarted).toEqual([3, 4]);
			expect(slotRuntime.subagentInFlight).toBe(3);
			rel2();
			rel3();
			rel4();
			expect(slotRuntime.subagentInFlight).toBe(0);
		} finally {
			await server.close();
			await runtime.close();
		}
	});
});
