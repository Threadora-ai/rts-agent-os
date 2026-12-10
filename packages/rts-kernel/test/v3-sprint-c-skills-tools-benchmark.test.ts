import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { buildEcosystemSessionBundle } from "../src/ecosystem/session-resources.ts";
import { buildStaticSystemPrompt, extractAssistantCacheStats } from "../src/harness/cache-prompt-builder.ts";
import { getPermissionTools } from "../src/harness/permission-policy.ts";
import { runDiagnostics } from "../src/harness/workspace-diagnostics.ts";
import { readBatch } from "../src/harness/workspace-inspection.ts";
import { BUILTIN_PROVIDER_PRESETS, createIsolatedModelRuntime, RuntimeKeyStore } from "../src/providers/presets.ts";
import { pairedWorkload } from "./helpers/sprint-c-paired-workload.ts";
import { fixture } from "./helpers/thread-review-fixture.ts";

function scratch() {
	const root = mkdtempSync(join(tmpdir(), "rts-inspection-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
	return root;
}
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

describe("Sprint C tools and receipts", () => {
	it("returns numbered slices and original-byte hashes within a shared UTF-8 budget", async () => {
		const root = scratch();
		const requests = ["a.txt", "b.txt", "c.txt", "d.txt"].map((path, i) => {
			writeFileSync(join(root, path), "一\r\n第二行" + i + "\r\n三");
			return { path, offset: 2, limit: 1 };
		});
		const slices = await readBatch(root, requests);
		expect(slices).toHaveLength(4);
		for (const [i, s] of slices.entries())
			expect(s).toEqual({
				path: requests[i].path,
				startLine: 2,
				endLine: 2,
				totalLines: 3,
				truncated: true,
				contentHash: sha(readFileSync(join(root, s.path))),
				numberedText: "L2: 第二行" + i,
			});
		writeFileSync(join(root, "long.txt"), "甲".repeat(25_000));
		const long = await readBatch(root, [{ path: "long.txt" }, requests[0]]);
		expect(long.every((s) => s.truncated)).toBe(true);
		expect(long.reduce((n, s) => n + Buffer.byteLength(s.numberedText), 0)).toBeLessThanOrEqual(24_000);
		expect(long[0].numberedText).not.toContain("\uFFFD");
		await expect(readBatch(root, Array(9).fill(requests[0]))).rejects.toThrow(/8/);
		const outside = scratch();
		writeFileSync(join(outside, "secret"), "outside");
		symlinkSync(outside, join(root, "other"), "junction");
		for (const path of ["../secret", join(outside, "secret"), "other/secret"])
			await expect(readBatch(root, [{ path }])).rejects.toThrow();
		expect(getPermissionTools("read-only", true)).toContain("read_batch");
		expect(getPermissionTools("read-only", true)).not.toContain("run_diagnostics");
		for (const perm of ["read-write", "full-access"] as const) {
			const tools = getPermissionTools(perm, true);
			expect(tools).toEqual([...tools].sort());
			expect(tools).toEqual(expect.arrayContaining(["read_batch", "run_diagnostics"]));
		}
	});

	it("quick-checks JS, HTML, SVG, JSON and reports real failing locations", async () => {
		const root = scratch();
		const files = {
			"bad.js": "const ok=0;\nconst x=;",
			"bad.html": "<main>ok</main>\n<script>let x=;</script>",
			"bad.svg": "\n<svg viewBox='0 0 5 5'><circle/>",
			"bad.json": '{\n"x": }',
		};
		for (const [file, src] of Object.entries(files)) writeFileSync(join(root, file), src);
		const policy = { mode: "low-integrity", workingDir: root, networkGuard: "node-and-proxy-deny" } as const;
		const run = await runDiagnostics(root, "web_syntax", Object.keys(files), policy);
		expect(run.passed).toBe(false);
		for (const file of Object.keys(files))
			expect(run.topDiagnostics).toContainEqual(expect.objectContaining({ file, line: 2 }));
		writeFileSync(join(root, "ok.svg"), "<svg viewBox='0 0 5 5'><circle r='2'/></svg>");
		expect(await runDiagnostics(root, "web_syntax", ["ok.svg"], policy)).toMatchObject({
			passed: true,
			exitCode: 0,
			errorCount: 0,
		});
		expect(await runDiagnostics(root, "test", [], policy)).toMatchObject({ passed: false });
		writeFileSync(join(root, "ok.test.cjs"), "require('node:test')('works',()=>{});");
		expect(await runDiagnostics(root, "test", ["ok.test.cjs"], policy)).toMatchObject({ passed: true, exitCode: 0 });
		writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: 'node -e "console.log(0)"' } }));
		expect(await runDiagnostics(root, "test", ["ok.test.cjs"], policy)).toMatchObject({
			command: "npm test",
			passed: false,
		});
		writeFileSync(
			join(root, "tsconfig.json"),
			'{"files":["main.ts"],"compilerOptions":{"types":[],"skipLibCheck":true}}',
		);
		writeFileSync(join(root, "main.ts"), "const n: number = 'wrong';");
		expect((await runDiagnostics(root, "typecheck", [], policy)).topDiagnostics).toContainEqual(
			expect.objectContaining({ file: "main.ts", line: 1 }),
		);
		writeFileSync(join(root, "main.ts"), "const n: number = 1;");
		expect(await runDiagnostics(root, "typecheck", [], policy)).toMatchObject({ passed: true, exitCode: 0 });
	}, 30_000);

	it("repairs a mismatched edit in the next tool call and locates every duplicate", async () => {
		const edits = ["let  value = 7;", "let value = 7;", "// duplicate"];
		let step = 0;
		const f = await fixture(() =>
			step < edits.length
				? { name: "edit", args: { path: "app.js", edits: [{ oldText: edits[step++], newText: "let value = 8;" }] } }
				: "交付完成",
		);
		const original = "// duplicate\n".repeat(2) + "\n".repeat(20) + "let value = 7;\n";
		writeFileSync(join(f.workspace, "app.js"), original);
		const { threadId, workingDir } = f.create({ permissionLevel: "read-write", strategy: "only" });
		await f.rt.threadRuntime.sendTurn(threadId, { text: "修复 value" });
		await f.wait(threadId);
		const results =
			f.requests
				.at(-1)
				?.messages.filter((m) => m.role === "tool")
				.map((m) => JSON.stringify(m.content)) ?? [];
		expect(results[0]).toContain("contentHash=" + sha(original));
		expect(results[0]).toContain("L23: let value = 7;");
		expect(results[2]).toContain("Matching starts: L1, L2");
		expect(readFileSync(join(workingDir, "app.js"), "utf8")).toBe(original.replace("value = 7", "value = 8"));
	});

	it("runs batch reads and diagnostics through the thread without acquiring file ownership", async () => {
		let step = 0;
		const f = await fixture(() =>
			step++ === 0
				? { name: "read_batch", args: { requests: [{ path: "app.js" }] } }
				: step === 2
					? { name: "run_diagnostics", args: { kind: "web_syntax", targetPaths: ["app.js"] } }
					: "核对完成",
		);
		const { threadId } = f.create({ permissionLevel: "read-write", strategy: "only" });
		await f.rt.threadRuntime.sendTurn(threadId, { text: "读取并检查 app.js" });
		await f.wait(threadId);
		const output = f.requests
			.at(-1)!
			.messages.filter((m) => m.role === "tool")
			.map((m) => m.content);
		expect(output[0]).toContain("L1: export const value = 1;");
		expect(output[1]).toContain('"passed":true');
		expect(f.rt.threadRuntime.getThreadSnapshot(threadId)?.sessionArtifacts).toEqual([]);
	});

	it("discovers six complete skills and verifies the exact DeepSeek-V3 encoding receipt", async () => {
		const f = await fixture();
		const manifest = f.rt.ecosystemRegistry.resolve({ workspaceId: f.workspaceId, workspaceRoot: f.workspace });
		const bundle = buildEcosystemSessionBundle({
			manifest,
			store: f.rt.ecosystemStore,
			permissionLevel: "read-write",
			sessionDir: f.root,
		});
		const skills = bundle.sdkSkills;
		expect(skills.map((s) => s.name)).toEqual([
			"claude-gentle-companion",
			"deep-thinking-harness",
			"deepseek-vision-bridge",
			"frontend-craft-aesthetic",
			"systematic-debugging",
			"verification-before-delivery",
		]);
		for (const skill of skills) {
			const body = readFileSync(skill.filePath, "utf8");
			for (const heading of [
				"触发条件",
				"不适用情形",
				"最小执行步骤与工具顺序",
				"国产模型高发反模式清单",
				"可执行检查",
				"交付收据模板",
			])
				expect(body).toContain("## " + heading);
			if (skill.name === "claude-gentle-companion") {
				for (const marker of ["温柔接住三步法", "list_threads", "rename_thread", "delete_thread"])
					expect(body).toContain(marker);
				continue;
			}
			for (const tool of [
				"read_batch",
				"run_diagnostics",
				"edit",
				"patch_files",
				"wave1:runtime-browser",
				"analyze_image",
			])
				expect(body).toContain(tool);
		}
		const prompt = buildStaticSystemPrompt({
			strategy: "auto",
			permissionLevel: "read-write",
			interactionStyle: "claude",
			skills,
		});
		// Keyed by exact UTF-8 bytes. A changed prompt requires a fresh official tokenizer measurement.
		const measured: Record<string, number> = {
			"25db294e879fadef7066608630dba944ea3446cad7bba85d16a0274c04bcb9bb": 783,
		};
		expect(measured[sha(prompt)]).toBeLessThanOrEqual(1200);
	});

	it("distinguishes an officially free endpoint from the same model name at a relay", async () => {
		const keys = new RuntimeKeyStore();
		keys.setApiKey("zhipu", "fixture-key");
		const { model } = await createIsolatedModelRuntime({
			keyStore: keys,
			providerId: "zhipu",
			modelId: "glm-4v-flash",
		});
		const msg = {
			role: "assistant",
			content: [],
			api: "openai-completions",
			provider: model.provider,
			model: model.id,
			usage: {
				input: 5,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 6,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		} as const;
		expect(extractAssistantCacheStats({ ...msg, content: [] }, undefined, model)).toMatchObject({
			costStatus: "priced",
			costUsd: 0,
			pricingUnknownTokens: 0,
		});
		expect(
			extractAssistantCacheStats({ ...msg, content: [] }, undefined, { ...model, baseUrl: "https://relay.invalid" }),
		).toMatchObject({ costStatus: "unknown", pricingUnknownTokens: 6 });
	});

	it("persists an unknown then partial bill across real provider switches", async () => {
		const rates = Object.fromEntries(
			["zhipu", "dashscope", "moonshot"].flatMap((k) =>
				BUILTIN_PROVIDER_PRESETS[k].models.map((m) => [m.id, m.cost]),
			),
		);
		for (const [id, rate] of Object.entries(rates)) {
			if (id === "glm-4v-flash" || id === "glm-4.6v-flash") expect(rate.input + rate.output).toBe(0);
			else {
				expect(rate.input).toBeGreaterThan(0);
				expect(rate.output).toBeGreaterThan(0);
			}
		}
		const f = await fixture();
		const { baseUrl } = f.rt.keyStore.getCustomProvider("main")!;
		f.rt.keyStore.registerCustomProvider({ providerId: "no-price", baseUrl, modelId: "glm-4v-flash" });
		f.rt.keyStore.setApiKey("no-price", "fixture-key");
		const { threadId } = f.create({ mainProviderId: "no-price", mainModelId: "glm-4v-flash" });
		await f.rt.threadRuntime.sendTurn(threadId, { text: "hello" });
		await f.wait(threadId);
		expect(f.rt.store.getThread(threadId)?.usage).toMatchObject({
			costStatus: "unknown",
			pricingUnknownTokens: 15,
			totalTokens: 15,
			totalCostUsd: 0,
		});
		f.rt.threadRuntime.updateThreadConfig(threadId, { mainProviderId: "main", mainModelId: "main" });
		await f.rt.threadRuntime.sendTurn(threadId, { text: "hello again" });
		await f.wait(threadId);
		expect(f.rt.store.getThread(threadId)?.usage).toMatchObject({
			costStatus: "partial",
			pricingUnknownTokens: 15,
			totalTokens: 30,
			totalCostUsd: 18,
			usageBreakdown: { main: { costStatus: "partial", pricingUnknownTokens: 15 } },
		});
	});

	it("meters the same 30 tasks with the two local strategies", async () => {
		const rows = await pairedWorkload(scratch());
		expect(rows).toHaveLength(30);
		for (const [kind, n] of [
			["fix", 12],
			["web", 8],
			["modules", 6],
			["qa", 4],
		] as const)
			expect(rows.filter((r) => r.kind === kind)).toHaveLength(n);
		for (const row of rows) {
			expect(row.current.delivered, row.id).toBe(true);
			expect(row.baseline.delivered, row.id).toBe(true);
			expect(row.current.detected, row.id).toBeGreaterThanOrEqual(row.baseline.detected);
		}
		console.log("SPRINT_C_PAIRS " + JSON.stringify(rows));
		for (const key of ["calls", "tokens", "microUsd", "criticalMs", "copiedBytes"] as const) {
			const before = rows.reduce((n, r) => n + r.baseline[key], 0);
			const after = rows.reduce((n, r) => n + r.current[key], 0);
			expect(after, key).toBeLessThanOrEqual(before * 0.6);
		}
	}, 60_000);
});
