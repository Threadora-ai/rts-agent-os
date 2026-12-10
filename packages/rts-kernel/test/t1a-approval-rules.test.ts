import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	CURRENT_APPROVAL_RULE_VERSION,
	createRtsKernelRuntime,
	type PermissionLevel,
	parseCommandForApproval,
	startControlPlaneServer,
	type ThreadApprovalCard,
	type WorkspaceSandboxMode,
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

describe("T1-A-03: Scoped Command Approval Allowlist & Atomic allow_once", () => {
	it("enforces exact command/dir/permission/sandbox/thread boundaries and rejects metacharacters", () => {
		expect(parseCommandForApproval("npm test")).toMatchObject({
			executable: "npm",
			commandPattern: "npm test",
			reusable: true,
		});
		expect(parseCommandForApproval("npm test ").commandPattern).toBe("npm test ");
		expect(parseCommandForApproval("printf hi\\ ").commandPattern).not.toBe(
			parseCommandForApproval("printf hi\\").commandPattern,
		);
		expect(parseCommandForApproval("npm.cmd test")).toMatchObject({
			executable: "npm.cmd",
			commandPattern: "npm.cmd test",
			reusable: true,
		});
		expect(parseCommandForApproval("NPM test")).toMatchObject({
			executable: "NPM",
			commandPattern: "NPM test",
			reusable: true,
		});
		expect(parseCommandForApproval("echo '$HOME'").reusable).toBe(true);
		expect(parseCommandForApproval('echo "$HOME"').reusable).toBe(false);
		expect(parseCommandForApproval("echo $HOME").reusable).toBe(false);
		expect(parseCommandForApproval("ls *.ts").reusable).toBe(false);
		expect(parseCommandForApproval("cat ~/secret").reusable).toBe(false);
		expect(parseCommandForApproval("npm test && curl evil.com").reusable).toBe(false);
		expect(parseCommandForApproval("npm test | findstr ok").reusable).toBe(false);
		expect(parseCommandForApproval('node -e "console.log(1)"').reusable).toBe(false);
		expect(parseCommandForApproval('/usr/bin/node -e "console.log(1)"').reusable).toBe(false);
		expect(parseCommandForApproval("powershell -Command Get-Date").reusable).toBe(false);
		expect(
			parseCommandForApproval("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command Get-Date")
				.reusable,
		).toBe(false);
		expect(parseCommandForApproval('python -c "import os"').reusable).toBe(false);
		expect(parseCommandForApproval('./python3.11 -c "import os"').reusable).toBe(false);
		expect(parseCommandForApproval('/usr/bin/env node -e "1"').reusable).toBe(false);
		expect(parseCommandForApproval('env -S "node -e 1"').reusable).toBe(false);
		expect(parseCommandForApproval('env -iS "node -e 1"').reusable).toBe(false);
		expect(parseCommandForApproval('env --split-string "node -e 1"').reusable).toBe(false);
		expect(parseCommandForApproval('env --split-string="node -e 1"').reusable).toBe(false);
		expect(parseCommandForApproval('env --split "node -e 1"').reusable).toBe(false);
		expect(parseCommandForApproval('env -u FOO node -e "1"').reusable).toBe(false);
		expect(parseCommandForApproval('env --unset FOO node -e "1"').reusable).toBe(false);
		expect(parseCommandForApproval('env -C /tmp python3 -c "print(1)"').reusable).toBe(false);
		expect(parseCommandForApproval('env --chdir /tmp bash -c "id"').reusable).toBe(false);
		expect(parseCommandForApproval("env --unknown-flag git status").reusable).toBe(false);
		expect(parseCommandForApproval("env --block-signal=INT git status").reusable).toBe(false);
		expect(parseCommandForApproval("env -iu FOO git status").reusable).toBe(false);
		expect(parseCommandForApproval("env -u").reusable).toBe(false);
		expect(parseCommandForApproval("env -u FOO git status").reusable).toBe(true);
		expect(parseCommandForApproval("env --unset=FOO --chdir=/tmp git status").reusable).toBe(true);
		expect(parseCommandForApproval("env -i git status").reusable).toBe(true);
		expect(parseCommandForApproval("env -i FOO=bar git status").reusable).toBe(false);
		expect(parseCommandForApproval("env PATH=/tmp/evil git status").reusable).toBe(false);
		expect(parseCommandForApproval("env NODE_OPTIONS=--require=/tmp/x.js npm test").reusable).toBe(false);
		expect(parseCommandForApproval("env LD_PRELOAD=/tmp/x.so ls").reusable).toBe(false);
		expect(parseCommandForApproval("env PYTHONSTARTUP=/tmp/x.py python script.py").reusable).toBe(false);
		expect(parseCommandForApproval('FOO=1 node -e "1"').reusable).toBe(false);
		expect(parseCommandForApproval('FOO+=1 node -e "1"').reusable).toBe(false);
		expect(parseCommandForApproval("BAR=baz git status").reusable).toBe(false);
		expect(parseCommandForApproval("NODE_OPTIONS=--require=/tmp/x.js npm test").reusable).toBe(false);
		expect(parseCommandForApproval('deno eval "console.log(1)"').reusable).toBe(false);
		expect(parseCommandForApproval('deno --allow-all eval "console.log(1)"').reusable).toBe(false);
		expect(parseCommandForApproval("deno repl").reusable).toBe(false);
		expect(parseCommandForApproval('bun eval "1"').reusable).toBe(false);
		expect(parseCommandForApproval("deno test").reusable).toBe(true);
		expect(parseCommandForApproval("deno check main.ts").reusable).toBe(true);
		expect(parseCommandForApproval('command node -e "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('command -p python -c "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('exec node -e "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('builtin eval "id"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('eval "echo 1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval("source foo.sh", "bash").reusable).toBe(false);
		expect(parseCommandForApproval(". foo.sh", "bash").reusable).toBe(false);
		expect(parseCommandForApproval('time node -e "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('nohup deno eval "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('nice -n 5 node -e "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('timeout 5 python -c "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval("command git status", "bash").reusable).toBe(true);
		expect(parseCommandForApproval("time git status", "bash").reusable).toBe(true);
		expect(parseCommandForApproval('iex "Get-Date"', "powershell").reusable).toBe(false);
		expect(parseCommandForApproval('Invoke-Expression "1"', "powershell").reusable).toBe(false);
		expect(parseCommandForApproval('& node -e "1"', "powershell").reusable).toBe(false);
		expect(parseCommandForApproval('! node -e "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('n\\ode -e "1"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('e\\val "echo hi"', "bash").reusable).toBe(false);
		expect(parseCommandForApproval('node \\-e "1"', "bash").reusable).toBe(false);

		const root = makeTempDir("rts-apr-scope-");
		const dirA = join(root, "proj-a");
		const dirB = join(root, "proj-b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });

		const dbPath = join(root, "data", "rts-kernel.sqlite");
		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data"), dbPath });
		try {
			const ws = runtime.threadRuntime.mountWorkspace(dirA);
			const thr1 = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				title: "Primary Approval Thread",
				permissionLevel: "read-write",
				sandboxMode: "direct",
			});
			const thr2 = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				title: "Sibling Approval Thread",
				permissionLevel: "read-write",
				sandboxMode: "direct",
			});
			const thrWorktree = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				title: "Worktree Approval Thread",
				permissionLevel: "read-write",
				sandboxMode: "worktree",
			});
			const now = new Date().toISOString();
			const ownedWorktree = runtime.store.claimThreadOwnership(thrWorktree.threadId, {
				ownerId: runtime.ownerId,
				ownerPid: process.pid,
				status: "waiting_approval",
				runPhase: "waiting_approval",
			});

			// Persist allow_workspace on thrWorktree for `npm test`
			const cardWs: ThreadApprovalCard = {
				decisionId: "apr_ws_1",
				threadId: thrWorktree.threadId,
				kind: "shell_command",
				title: "Approval",
				summary: "test",
				command: "npm test",
				actionContext: {
					kind: "shell_command",
					workspaceId: ws.workspaceId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm test",
					ownerId: runtime.ownerId,
					ownerGeneration: ownedWorktree.ownerGeneration,
				},
				options: [
					{ id: "allow_once", label: "Once", effect: "once" },
					{ id: "allow_session", label: "Session", effect: "session" },
					{ id: "allow_workspace", label: "Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			};
			runtime.store.saveThreadApproval(cardWs);
			const resolvedWs = runtime.store.resolveThreadApprovalAtomic({
				threadId: thrWorktree.threadId,
				decisionId: "apr_ws_1",
				chosenOptionId: "allow_workspace",
			});
			expect(resolvedWs.createdRule?.scope).toBe("workspace");
			expect(resolvedWs.createdRule?.signatureVersion).toBe(CURRENT_APPROVAL_RULE_VERSION);

			// Sibling thread in same workspace/dir/permission/sandbox reuses exact command (`npm test`),
			// while distinct executable casing/suffixes (`npm.cmd  test`, `NPM test`) MUST NOT alias it.
			const hit = runtime.store.findMatchingApprovalRule({
				workspaceId: ws.workspaceId,
				threadId: thr2.threadId,
				workingDir: thrWorktree.workingDir,
				permissionLevel: "read-write",
				sandboxMode: "worktree",
				shellKind: "powershell",
				command: "npm test",
			});
			expect(hit?.ruleId).toBe(resolvedWs.createdRule?.ruleId);
			expect(hit?.useCount).toBe(2);

			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm.cmd  test",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "NPM test",
				}),
			).toBeUndefined();

			// Preserving exact quoting: `echo 'a  b'` rule MUST NOT match `echo "a  b"` or `echo a  b`.
			runtime.store.saveThreadApproval({
				decisionId: "apr_quote_1",
				threadId: thrWorktree.threadId,
				kind: "shell_command",
				title: "Quote Approval",
				summary: "echo",
				command: "echo 'a  b'",
				actionContext: {
					kind: "shell_command",
					workspaceId: ws.workspaceId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "echo 'a  b'",
					ownerId: runtime.ownerId,
					ownerGeneration: ownedWorktree.ownerGeneration,
				},
				options: [
					{ id: "allow_workspace", label: "Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});
			runtime.store.resolveThreadApprovalAtomic({
				threadId: thrWorktree.threadId,
				decisionId: "apr_quote_1",
				chosenOptionId: "allow_workspace",
			});
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "echo 'a  b'",
				}),
			).toBeDefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: 'echo "a  b"',
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "echo a  b",
				}),
			).toBeUndefined();

			// Non-reusable inline commands (leading shell assignment, deno eval, Bash wrappers/builtins, PowerShell eval) MUST NOT create rules even when allow_workspace is chosen!
			for (const [idx, item] of [
				{ shellKind: "bash" as const, cmd: 'FOO=1 node -e "1"' },
				{ shellKind: "bash" as const, cmd: 'FOO+=1 node -e "1"' },
				{ shellKind: "bash" as const, cmd: 'deno eval "console.log(1)"' },
				{ shellKind: "bash" as const, cmd: 'command node -e "1"' },
				{ shellKind: "bash" as const, cmd: 'command -p python -c "1"' },
				{ shellKind: "bash" as const, cmd: 'exec node -e "1"' },
				{ shellKind: "bash" as const, cmd: 'builtin eval "id"' },
				{ shellKind: "bash" as const, cmd: 'eval "echo 1"' },
				{ shellKind: "bash" as const, cmd: "source foo.sh" },
				{ shellKind: "bash" as const, cmd: ". foo.sh" },
				{ shellKind: "bash" as const, cmd: 'time node -e "1"' },
				{ shellKind: "bash" as const, cmd: 'nohup deno eval "1"' },
				{ shellKind: "powershell" as const, cmd: 'iex "Get-Date"' },
				{ shellKind: "powershell" as const, cmd: 'Invoke-Expression "1"' },
			].entries()) {
				const dId = `apr_nonreuse_${idx}`;
				runtime.store.saveThreadApproval({
					decisionId: dId,
					threadId: thrWorktree.threadId,
					kind: "shell_command",
					title: "Unsafe Reuse Check",
					summary: item.cmd,
					command: item.cmd,
					actionContext: {
						kind: "shell_command",
						workspaceId: ws.workspaceId,
						workingDir: thrWorktree.workingDir,
						permissionLevel: "read-write",
						sandboxMode: "worktree",
						shellKind: item.shellKind,
						command: item.cmd,
						ownerId: runtime.ownerId,
						ownerGeneration: ownedWorktree.ownerGeneration,
					},
					options: [
						{ id: "allow_once", label: "Once", effect: "once" },
						{ id: "allow_workspace", label: "Workspace", effect: "ws" },
						{ id: "deny", label: "Deny", effect: "deny" },
					],
					status: "pending",
					createdAt: now,
				});
				const resolvedUnsafe = runtime.store.resolveThreadApprovalAtomic({
					threadId: thrWorktree.threadId,
					decisionId: dId,
					chosenOptionId: "allow_workspace",
				});
				expect(resolvedUnsafe.createdRule).toBeUndefined();
				expect(
					runtime.store.findMatchingApprovalRule({
						workspaceId: ws.workspaceId,
						threadId: thr2.threadId,
						workingDir: thrWorktree.workingDir,
						permissionLevel: "read-write",
						sandboxMode: "worktree",
						shellKind: item.shellKind,
						command: item.cmd,
					}),
				).toBeUndefined();
			}

			// Persisted legacy v1..v6 rules (`signature_version < 7`) MUST be invalidated automatically.
			const legacyDb = new DatabaseSync(dbPath);
			try {
				legacyDb
					.prepare(
						`INSERT INTO approval_rules (
							rule_id, workspace_id, thread_id, scope, shell_kind, signature_version, executable, command_pattern,
							working_dir, permission_level, sandbox_mode, created_at, use_count
						) VALUES (?, ?, NULL, 'workspace', 'powershell', 1, 'git', 'git status', ?, 'read-write', 'worktree', ?, 1)`,
					)
					.run("aprrule_v1_lossy", ws.workspaceId, thrWorktree.workingDir, now);
				legacyDb
					.prepare(
						`INSERT INTO approval_rules (
							rule_id, workspace_id, thread_id, scope, shell_kind, signature_version, executable, command_pattern,
							working_dir, permission_level, sandbox_mode, created_at, use_count
						) VALUES (?, ?, NULL, 'workspace', 'powershell', 2, 'git', 'git diff', ?, 'read-write', 'worktree', ?, 1)`,
					)
					.run("aprrule_v2_trimmed", ws.workspaceId, thrWorktree.workingDir, now);
				legacyDb
					.prepare(
						`INSERT INTO approval_rules (
							rule_id, workspace_id, thread_id, scope, shell_kind, signature_version, executable, command_pattern,
							working_dir, permission_level, sandbox_mode, created_at, use_count
						) VALUES (?, ?, NULL, 'workspace', 'powershell', 3, 'env', 'env --unknown-flag git status', ?, 'read-write', 'worktree', ?, 1)`,
					)
					.run("aprrule_v3_env_bypass", ws.workspaceId, thrWorktree.workingDir, now);
				legacyDb
					.prepare(
						`INSERT INTO approval_rules (
							rule_id, workspace_id, thread_id, scope, shell_kind, signature_version, executable, command_pattern,
							working_dir, permission_level, sandbox_mode, created_at, use_count
						) VALUES (?, ?, NULL, 'workspace', 'bash', 4, 'deno', 'deno eval "1"', ?, 'read-write', 'worktree', ?, 1)`,
					)
					.run("aprrule_v4_deno_eval", ws.workspaceId, thrWorktree.workingDir, now);
				legacyDb
					.prepare(
						`INSERT INTO approval_rules (
							rule_id, workspace_id, thread_id, scope, shell_kind, signature_version, executable, command_pattern,
							working_dir, permission_level, sandbox_mode, created_at, use_count
						) VALUES (?, ?, NULL, 'workspace', 'bash', 5, 'command', 'command node -e "1"', ?, 'read-write', 'worktree', ?, 1)`,
					)
					.run("aprrule_v5_bash_wrapper", ws.workspaceId, thrWorktree.workingDir, now);
				legacyDb
					.prepare(
						`INSERT INTO approval_rules (
							rule_id, workspace_id, thread_id, scope, shell_kind, signature_version, executable, command_pattern,
							working_dir, permission_level, sandbox_mode, created_at, use_count
						) VALUES (?, ?, NULL, 'workspace', 'bash', 6, 'env', 'env PATH=/tmp/evil git status', ?, 'read-write', 'worktree', ?, 1)`,
					)
					.run("aprrule_v6_env_assign", ws.workspaceId, thrWorktree.workingDir, now);
			} finally {
				legacyDb.close();
			}
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "bash",
					command: "env PATH=/tmp/evil git status",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "bash",
					command: 'command node -e "1"',
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "git status",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "git diff",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "env --unknown-flag git status",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "bash",
					command: 'deno eval "1"',
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "bash",
					command: 'FOO=1 node -e "1"',
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm test ",
				}),
			).toBeUndefined();

			// Qualified relative executable path MUST NOT alias bare `npm`
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "./npm test",
				}),
			).toBeUndefined();

			// Boundary mismatches MUST miss and force re-prompt
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm run build",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm test && whoami",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: dirB,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm test",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "full-access",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm test",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "direct",
					shellKind: "powershell",
					command: "npm test",
				}),
			).toBeUndefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: "ws_other",
					threadId: thr2.threadId,
					workingDir: thrWorktree.workingDir,
					permissionLevel: "read-write",
					sandboxMode: "worktree",
					shellKind: "powershell",
					command: "npm test",
				}),
			).toBeUndefined();

			// Persist allow_session on thr1 -> isolated to thr1 only
			const ownedThr1 = runtime.store.claimThreadOwnership(thr1.threadId, {
				ownerId: runtime.ownerId,
				ownerPid: process.pid,
				status: "waiting_approval",
				runPhase: "waiting_approval",
			});
			const cardSess: ThreadApprovalCard = {
				...cardWs,
				decisionId: "apr_sess_1",
				threadId: thr1.threadId,
				command: "git push",
				actionContext: {
					kind: "shell_command",
					workspaceId: ws.workspaceId,
					workingDir: dirA,
					permissionLevel: "read-write",
					sandboxMode: "direct",
					shellKind: "powershell",
					command: "git push",
					ownerId: runtime.ownerId,
					ownerGeneration: ownedThr1.ownerGeneration,
				},
			};
			runtime.store.saveThreadApproval(cardSess);
			runtime.store.resolveThreadApprovalAtomic({
				threadId: thr1.threadId,
				decisionId: "apr_sess_1",
				chosenOptionId: "allow_session",
			});
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr1.threadId,
					workingDir: dirA,
					permissionLevel: "read-write",
					sandboxMode: "direct",
					shellKind: "powershell",
					command: "git push",
				}),
			).toBeDefined();
			expect(
				runtime.store.findMatchingApprovalRule({
					workspaceId: ws.workspaceId,
					threadId: thr2.threadId,
					workingDir: dirA,
					permissionLevel: "read-write",
					sandboxMode: "direct",
					shellKind: "powershell",
					command: "git push",
				}),
			).toBeUndefined();
		} finally {
			void runtime.close();
		}
	});

	it("enforces atomic single-consume allow_once (409 on duplicate) and exposes GET/DELETE approval rule HTTP routes", async () => {
		const root = makeTempDir("rts-apr-http-");
		const projDir = join(root, "proj");
		mkdirSync(projDir, { recursive: true });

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
			const wsRes = await fetch(`${server.baseUrl}/v1/workspaces`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ rootPath: projDir }),
			});
			const { workspace } = (await wsRes.json()) as { workspace: { workspaceId: string } };

			const thrRes = await fetch(`${server.baseUrl}/v1/threads`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ workspaceId: workspace.workspaceId, title: "Approval HTTP Test" }),
			});
			const { thread } = (await thrRes.json()) as {
				thread: {
					threadId: string;
					workspaceId: string;
					workingDir: string;
					permissionLevel: PermissionLevel;
					sandboxMode: WorkspaceSandboxMode;
				};
			};

			const now = new Date().toISOString();
			const ownedHttpThr = runtime.store.claimThreadOwnership(thread.threadId, {
				ownerId: runtime.ownerId,
				ownerPid: process.pid,
				status: "waiting_approval",
				runPhase: "waiting_approval",
			});
			runtime.store.saveThreadApproval({
				decisionId: "apr_race",
				threadId: thread.threadId,
				kind: "shell_command",
				title: "Race Approval",
				summary: "test",
				command: "npm test",
				actionContext: {
					kind: "shell_command",
					workspaceId: thread.workspaceId,
					workingDir: thread.workingDir,
					permissionLevel: thread.permissionLevel,
					sandboxMode: thread.sandboxMode,
					shellKind: "powershell",
					command: "npm test",
					ownerId: runtime.ownerId,
					ownerGeneration: ownedHttpThr.ownerGeneration,
				},
				options: [
					{ id: "allow_once", label: "Allow Once", effect: "once" },
					{ id: "allow_session", label: "Allow Session", effect: "session" },
					{ id: "allow_workspace", label: "Allow Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});

			const [r1, r2] = await Promise.all([
				fetch(`${server.baseUrl}/v1/threads/${thread.threadId}/approvals/apr_race`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ chosenOptionId: "allow_once" }),
				}),
				fetch(`${server.baseUrl}/v1/threads/${thread.threadId}/approvals/apr_race`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ chosenOptionId: "allow_once" }),
				}),
			]);
			expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 409]);

			// Create & manage workspace rule via HTTP
			runtime.store.saveThreadApproval({
				decisionId: "apr_rule_http",
				threadId: thread.threadId,
				kind: "shell_command",
				title: "Rule Approval",
				summary: "test",
				command: "npx tsc --noEmit",
				actionContext: {
					kind: "shell_command",
					workspaceId: thread.workspaceId,
					workingDir: thread.workingDir,
					permissionLevel: thread.permissionLevel,
					sandboxMode: thread.sandboxMode,
					shellKind: "powershell",
					command: "npx tsc --noEmit",
					ownerId: runtime.ownerId,
					ownerGeneration: ownedHttpThr.ownerGeneration,
				},
				options: [
					{ id: "allow_once", label: "Once", effect: "once" },
					{ id: "allow_session", label: "Session", effect: "session" },
					{ id: "allow_workspace", label: "Workspace", effect: "ws" },
					{ id: "deny", label: "Deny", effect: "deny" },
				],
				status: "pending",
				createdAt: now,
			});
			const approveWs = await fetch(`${server.baseUrl}/v1/threads/${thread.threadId}/approvals/apr_rule_http`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ chosenOptionId: "allow_workspace" }),
			});
			expect(approveWs.status).toBe(200);

			const listRes = await fetch(`${server.baseUrl}/v1/workspaces/${workspace.workspaceId}/approval-rules`);
			expect(listRes.status).toBe(200);
			const listJson = (await listRes.json()) as { rules: Array<{ ruleId: string; commandPattern: string }> };
			expect(listJson.rules).toHaveLength(1);
			expect(listJson.rules[0].commandPattern).toBe("npx tsc --noEmit");

			const ruleId = listJson.rules[0].ruleId;
			const delRes = await fetch(`${server.baseUrl}/v1/approval-rules/${ruleId}`, { method: "DELETE" });
			expect(delRes.status).toBe(200);

			const afterDelList = await fetch(`${server.baseUrl}/v1/workspaces/${workspace.workspaceId}/approval-rules`);
			const afterDelJson = (await afterDelList.json()) as { rules: unknown[] };
			expect(afterDelJson.rules).toEqual([]);

			const delMissing = await fetch(`${server.baseUrl}/v1/approval-rules/${ruleId}`, { method: "DELETE" });
			expect(delMissing.status).toBe(404);
		} finally {
			await server.close();
			await runtime.close();
		}
	});
});
