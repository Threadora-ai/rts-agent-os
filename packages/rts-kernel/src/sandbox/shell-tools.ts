import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
	createBashToolDefinition,
	createPowerShellToolDefinition,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { acquireWorkspaceWriterLockAsync } from "../harness/patch-transaction.ts";
import { applyCampaignChangesToMount, streamCopyAndHash } from "../workspace/campaign-baseline.ts";
import { assertNoSymlinkEscape, normalizeRelativeScope } from "../workspace/path-guard.ts";
import { createSandboxedShellOperations, type SandboxedBashOperations, type SandboxPolicy } from "./sandbox-runner.ts";
import type { ThreadTerminal } from "./thread-terminal.ts";

interface IsolatedShellWrite {
	stagingRoot: string;
	locksDir: string;
	prepare: (path: string) => void;
	before: (path: string) => void;
	committed: (path: string) => void;
}

// Only literal writes with a statically known target and optional syntax check can establish authorship.
export function literalShellWrite(command: string) {
	const target = "([a-zA-Z0-9_./-]+)";
	const suffix = "(?:\\s*(?:;|&&)\\s*node\\s+--check\\s+" + target + ")?\\s*$";
	const powershell = new RegExp(
		"^\\s*'[^'\\r\\n]*'\\s*\\|\\s*Out-File\\s+-FilePath\\s+" + target + "(?:\\s+-Encoding\\s+utf8)?" + suffix,
		"i",
	);
	const bash = new RegExp("^\\s*(?:printf|echo)\\s+'[^']*'\\s*>\\s*" + target + suffix);
	const match = powershell.exec(command) ?? bash.exec(command);
	if (!match) return undefined;
	return { target: normalizeRelativeScope(match[1]), check: match[2] && normalizeRelativeScope(match[2]) };
}

export function createSandboxedShellCustomTools(
	workingDir: string,
	toolNames: readonly string[],
	policyFactory: (cwd: string) => SandboxPolicy,
	isolation?: IsolatedShellWrite,
	terminal?: ThreadTerminal,
): ToolDefinition[] {
	const operations = (kind: "powershell" | "bash"): SandboxedBashOperations => {
		const base = createSandboxedShellOperations(kind, policyFactory);
		if (!isolation && !terminal) return base;
		return {
			async exec(command, cwd, options) {
				if (terminal) {
					cwd = terminal.cwd();
					options = { ...options, env: terminal.environment() };
					const result = terminal.context(command);
					if (result !== undefined) {
						options.onData(Buffer.from(result));
						return { exitCode: 0 };
					}
				}
				const write = literalShellWrite(command);
				if (!write || !isolation) return base.exec(command, cwd, options);
				const release = await acquireWorkspaceWriterLockAsync(isolation.locksDir, options.signal);
				try {
					const stage = mkdtempSync(join(isolation.stagingRoot, "shell-"));
					try {
						const baseline: Record<string, { hash: string; size: number }> = Object.create(null);
						for (const path of new Set([write.target, ...(write.check ? [write.check] : [])])) {
							const source = assertNoSymlinkEscape(cwd, path);
							const dest = join(stage, path);
							mkdirSync(dirname(dest), { recursive: true });
							if (existsSync(source)) baseline[path] = streamCopyAndHash(source, dest);
						}
						isolation.prepare(stage);
						const result = await base.exec(command, stage, options);
						if (result.exitCode !== 0 || options.signal?.aborted) return result;
						const target = relative(workingDir, join(cwd, write.target)).replaceAll("\\", "/");
						isolation.before(target);
						const applied = applyCampaignChangesToMount({
							campaignWorkspaceDir: stage,
							mountRoot: cwd,
							baselineManifest: baseline,
							skippedPaths: [],
							selectedPaths: [write.target],
						});
						if (applied.appliedPaths.length) isolation.committed(target);
						return result;
					} finally {
						rmSync(stage, { recursive: true, force: true });
					}
				} finally {
					release();
				}
			},
		};
	};
	const nameSet = new Set(toolNames);
	const customTools: ToolDefinition[] = [];
	if (nameSet.has("powershell")) {
		customTools.push(
			createPowerShellToolDefinition(workingDir, {
				operations: operations("powershell"),
			}) as unknown as ToolDefinition,
		);
	}
	if (nameSet.has("bash")) {
		customTools.push(
			createBashToolDefinition(workingDir, {
				operations: operations("bash"),
			}) as unknown as ToolDefinition,
		);
	}
	for (const tool of customTools)
		tool.description +=
			" Model-visible output is limited to 24,000 characters or 400 lines. Select ranges for larger read-only queries.";
	return customTools;
}
