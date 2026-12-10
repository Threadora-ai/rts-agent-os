import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createScopedMcpExtensions,
	ExternalCliWorkerAdapter,
	MineLeaseStore,
	ScopeViolationError,
	SqliteStore,
	sanitizeMcpServerConfigForWorker,
	verifyCliAdapterCapability,
	WorkspacePublisher,
} from "@rts/kernel";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		try {
			rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// Best-effort Windows temp cleanup
		}
	}
});

describe("ExternalCliWorkerAdapter & MCP Specialist Governance", () => {
	it("checks executable capability on PATH", () => {
		const nodeCheck = verifyCliAdapterCapability("node -v");
		expect(nodeCheck.ok).toBe(true);
		expect(nodeCheck.executable.toLowerCase()).toContain("node");

		const missingCheck = verifyCliAdapterCapability("nonexistent-binary-rts-xyz-999 --help");
		expect(missingCheck.ok).toBe(false);
		expect(missingCheck.reason).toContain("not found");
	});

	it("runs external CLI inside isolated stagingDir, scrubs host keys, enforces publish fence, and kills hung trees", async () => {
		const root = makeTempDir("rts-ext-cli-");
		const workspaceDir = join(root, "ws");
		const store = new SqliteStore(join(root, "kernel.sqlite"));
		const leaseStore = new MineLeaseStore(store);
		const publisher = new WorkspacePublisher(store, leaseStore);

		const prevDeepseekKey = process.env.DEEPSEEK_API_KEY;
		process.env.DEEPSEEK_API_KEY = "sk-host-secret-must-not-leak-to-cli";

		try {
			publisher.initWorkspace(workspaceDir, { campaignId: "cmp_cli", goal: "cli test" });
			store.createCampaign(
				{
					v: 1,
					id: "cmp_cli",
					goal: "cli test",
					presetId: "p",
					maxTokens: 100_000,
					maxCostUsd: 1,
					maxConcurrency: 2,
					defaultProviderId: "deepseek",
					defaultModelId: "deepseek-chat",
					createdAt: new Date().toISOString(),
				},
				workspaceDir,
			);

			const scriptPath = join(root, "cli-worker.mjs");
			writeFileSync(
				scriptPath,
				[
					"import { mkdirSync, writeFileSync } from 'node:fs';",
					"import { join } from 'node:path';",
					"const mode = process.argv[2];",
					"console.log('HOST_KEY_PRESENT=' + Boolean(process.env.DEEPSEEK_API_KEY));",
					"if (mode === 'in_scope') {",
					"  mkdirSync(join(process.cwd(), 'src/mod'), { recursive: true });",
					"  writeFileSync(join(process.cwd(), 'src/mod/out.js'), 'export const v = 1;\\n', 'utf8');",
					"  process.exit(0);",
					"} else if (mode === 'escape') {",
					"  mkdirSync(join(process.cwd(), 'src/other'), { recursive: true });",
					"  writeFileSync(join(process.cwd(), 'src/other/pwn.js'), 'oops', 'utf8');",
					"  process.exit(0);",
					"} else if (mode === 'hang') {",
					"  setInterval(() => {}, 1000);",
					"}",
				].join("\n"),
				"utf8",
			);

			const adapter = new ExternalCliWorkerAdapter({
				store,
				idleTimeoutMs: 5_000,
				maxRuntimeMs: 5_000,
			});

			// 1. In-scope execution succeeds with external billing provenance and scrubbed env
			const lease1 = leaseStore.claim("cmp_cli", "run-1", "sec-cli", ["src/mod"]);
			const stage1 = join(root, "stage1");
			const view1 = publisher.createStagingView(workspaceDir, stage1, 0);
			const res1 = await adapter.run(
				{
					campaignId: "cmp_cli",
					runId: "run-1",
					attemptId: "att-1",
					phase: "build",
					sector: {
						sectorId: "sec-cli",
						name: "CLI Sector",
						role: "builder",
						objective: "Run CLI",
						dependsOn: [],
						readRoots: ["src/mod"],
						writeRoots: ["src/mod"],
						contracts: [],
						acceptanceChecks: [],
					},
					goal: "cli test",
					member: {
						id: "ext-cli-1",
						name: "External Node Worker",
						adapterType: "external-cli",
						faction: "blue",
						role: "builder",
						providerId: "deepseek",
						modelId: "deepseek-chat",
						cliCommand: `"${process.execPath}" "${scriptPath}" in_scope`,
						systemPrompt: "cli",
						allowedTools: [],
						budgetSharePct: 50,
					},
					workspaceDir,
					stagingDir: view1.stagingDir,
					baseRevision: view1.baseRevision,
					neighborContracts: [],
					lease: lease1,
					sessionDir: join(root, "sess1"),
					agentDir: join(root, "agent"),
				},
				new AbortController().signal,
			);

			expect(res1.status).toBe("completed");
			expect(res1.billingProvenance).toBe("external_cli_unmetered");
			expect(res1.assistantText).toContain("HOST_KEY_PRESENT=false");
			const published = await publisher.publish({
				campaignId: "cmp_cli",
				workspaceDir,
				stagingDir: view1.stagingDir,
				baseRevision: view1.baseRevision,
				baseManifest: view1.baseManifest,
				leaseId: lease1.leaseId,
				fenceToken: lease1.fenceToken,
			});
			expect(published.changedFiles).toEqual(["src/mod/out.js"]);
			expect(readFileSync(join(workspaceDir, "src/mod/out.js"), "utf8")).toContain("v = 1");
			expect(store.readTerminalLogs("cmp_cli", "sec-cli:att-1").text).toContain("HOST_KEY_PRESENT=false");
			leaseStore.revoke(lease1.leaseId);

			// 2. Out-of-scope file written by external CLI is rejected cleanly at publish gate
			const lease2 = leaseStore.claim("cmp_cli", "run-2", "sec-cli", ["src/mod"]);
			const stage2 = join(root, "stage2");
			const view2 = publisher.createStagingView(workspaceDir, stage2, published.revision);
			const res2 = await adapter.run(
				{
					campaignId: "cmp_cli",
					runId: "run-2",
					attemptId: "att-2",
					phase: "build",
					sector: {
						sectorId: "sec-cli",
						name: "CLI Sector",
						role: "builder",
						objective: "Escape test",
						dependsOn: [],
						readRoots: ["src/mod"],
						writeRoots: ["src/mod"],
						contracts: [],
						acceptanceChecks: [],
					},
					goal: "cli test",
					member: {
						id: "ext-cli-1",
						name: "External Node Worker",
						adapterType: "external-cli",
						faction: "blue",
						role: "builder",
						providerId: "deepseek",
						modelId: "deepseek-chat",
						cliCommand: `"${process.execPath}" "${scriptPath}" escape`,
						systemPrompt: "cli",
						allowedTools: [],
						budgetSharePct: 50,
					},
					workspaceDir,
					stagingDir: view2.stagingDir,
					baseRevision: view2.baseRevision,
					neighborContracts: [],
					lease: lease2,
					sessionDir: join(root, "sess2"),
					agentDir: join(root, "agent"),
				},
				new AbortController().signal,
			);
			expect(res2.status).toBe("completed");
			await expect(
				publisher.publish({
					campaignId: "cmp_cli",
					workspaceDir,
					stagingDir: view2.stagingDir,
					baseRevision: view2.baseRevision,
					baseManifest: view2.baseManifest,
					leaseId: lease2.leaseId,
					fenceToken: lease2.fenceToken,
				}),
			).rejects.toThrow(ScopeViolationError);
			leaseStore.revoke(lease2.leaseId);

			// 3. AbortSignal kills hanging process tree cleanly
			const stage3 = join(root, "stage3");
			const view3 = publisher.createStagingView(workspaceDir, stage3, published.revision);
			const abortController = new AbortController();
			setTimeout(() => abortController.abort(), 150);
			const res3 = await adapter.run(
				{
					campaignId: "cmp_cli",
					runId: "run-3",
					attemptId: "att-3",
					phase: "build",
					sector: {
						sectorId: "sec-cli",
						name: "CLI Sector",
						role: "builder",
						objective: "Hang test",
						dependsOn: [],
						readRoots: ["src/mod"],
						writeRoots: ["src/mod"],
						contracts: [],
						acceptanceChecks: [],
					},
					goal: "cli test",
					member: {
						id: "ext-cli-1",
						name: "External Node Worker",
						adapterType: "external-cli",
						faction: "blue",
						role: "builder",
						providerId: "deepseek",
						modelId: "deepseek-chat",
						cliCommand: `"${process.execPath}" "${scriptPath}" hang`,
						systemPrompt: "cli",
						allowedTools: [],
						budgetSharePct: 50,
					},
					workspaceDir,
					stagingDir: view3.stagingDir,
					baseRevision: view3.baseRevision,
					neighborContracts: [],
					sessionDir: join(root, "sess3"),
					agentDir: join(root, "agent"),
				},
				abortController.signal,
			);
			expect(res3.status).toBe("cancelled");
		} finally {
			if (prevDeepseekKey === undefined) {
				delete process.env.DEEPSEEK_API_KEY;
			} else {
				process.env.DEEPSEEK_API_KEY = prevDeepseekKey;
			}
			store.close();
		}
	});

	it("scrubs host provider keys from MCP stdio configs and registers direct exposure", async () => {
		const sanitized = sanitizeMcpServerConfigForWorker({
			command: "node",
			args: ["mcp-server.js"],
			env: { CUSTOM_FLAG: "1" },
		}) as { exposure?: string; env?: Record<string, string> };

		expect(sanitized.exposure).toBe("direct");
		expect(sanitized.env?.CUSTOM_FLAG).toBe("1");
		expect(sanitized.env?.DEEPSEEK_API_KEY).toBe("");
		expect(sanitized.env?.ARK_API_KEY).toBe("");

		const extensions = createScopedMcpExtensions(
			{
				id: "mcp-spec-1",
				name: "MCP Specialist",
				adapterType: "mcp-specialist",
				faction: "blue",
				role: "builder",
				providerId: "deepseek",
				modelId: "deepseek-chat",
				systemPrompt: "Use MCP tools cleanly.",
				allowedTools: ["read", "write"],
				budgetSharePct: 40,
				mcpServers: {
					docs: { command: "node", args: ["server.js"] },
				},
			},
			tmpdir(),
		);
		expect(extensions.length).toBe(2);

		const registered: Array<{ name: string; config: unknown }> = [];
		await (extensions[0] as (pi: any) => void)({
			registerMcpServer(name: string, config: unknown) {
				registered.push({ name, config });
			},
		});
		expect(registered.length).toBe(1);
		expect(registered[0].name).toBe("docs");
		expect((registered[0].config as { exposure?: string }).exposure).toBe("direct");
	});
});
