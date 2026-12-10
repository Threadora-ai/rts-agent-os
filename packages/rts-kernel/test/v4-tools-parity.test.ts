import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { verifyBrowser } from "../src/harness/browser-verify.ts";
import { codeOutline, findSymbol } from "../src/harness/code-intelligence.ts";
import { getPermissionTools, resolveProtectedDirKeys } from "../src/harness/permission-policy.ts";
import { webClient } from "../src/harness/web-tools.ts";
import { ThreadTerminal } from "../src/sandbox/thread-terminal.ts";
import { startDesktopReviewProbe } from "./helpers/desktop-review-probe.ts";
import { fixture } from "./helpers/thread-review-fixture.ts";

function scratch() {
	const root = mkdtempSync(join(tmpdir(), "rts-v4-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
	return root;
}
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
describe("public documentation transport", () => {
	it.each([
		"http://localhost",
		"http://x.localhost",
		"http://127.0.0.1",
		"http://169.254.169.254",
		"http://10.0.0.1",
		"http://172.16.0.1",
		"http://192.168.1.1",
		"http://100.64.0.1",
		"http://0.0.0.0",
		"http://[::1]",
		"http://[::ffff:127.0.0.1]",
		"http://[fc00::1]",
		"http://[fe80::1]",
		"http://[ff00::1]",
		"file:///a",
		"data:,a",
		"javascript:void(0)",
		"ftp://abc",
		"http://u:p@example.com",
		"https://metadata.google.internal",
	])("rejects %s before dialing", async (url) => {
		const fetchImpl = vi.fn();
		await expect(webClient({ fetchImpl, dnsLookup: publicDns }).fetch(url)).rejects.toThrow();
		expect(fetchImpl).not.toHaveBeenCalled();
	});
	it("rechecks mixed DNS and each redirect, passes a vetted address, stops at three redirects", async () => {
		const fetchImpl = vi.fn(
			async () => new Response(null, { status: 302, headers: { location: "http://10.0.0.1" } }),
		);
		await expect(
			webClient({ dnsLookup: async () => [...(await publicDns()), { address: "::1", family: 6 }], fetchImpl }).fetch(
				"https://docs.example",
			),
		).rejects.toThrow();
		expect(fetchImpl).not.toHaveBeenCalled();
		await expect(webClient({ dnsLookup: publicDns, fetchImpl }).fetch("https://docs.example")).rejects.toThrow();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fetchImpl).toHaveBeenCalledWith(
			new URL("https://docs.example"),
			expect.objectContaining({ address: (await publicDns())[0], redirect: "manual" }),
		);
		const redirects = vi.fn(async () => new Response(null, { status: 301, headers: { location: "/more" } }));
		await expect(
			webClient({ dnsLookup: publicDns, fetchImpl: redirects }).fetch("https://docs.example"),
		).rejects.toThrow(/limit/);
		expect(redirects).toHaveBeenCalledTimes(4);
	});
	it("cleans and bounds HTML, filters search results, cancels hanging DNS", async () => {
		const client = webClient({
			dnsLookup: publicDns,
			fetchImpl: async () =>
				new Response(
					"<html><head><title>API</title></head><h1>Docs</h1><script>SECRET</script><style>SECRET</style><!--SECRET--><noscript>SECRET</noscript><a href='/api'>API</a>" +
						"z".repeat(25000),
				),
			searchTransport: async () => [
				{ url: "http://localhost", snippet: "x", title: "skip" },
				...Array.from({ length: 10 }, (_, i) => ({
					url: "https://docs.example/" + i,
					snippet: "Info",
					title: "Docs",
				})),
			],
		});
		const result = await client.fetch("https://docs.example");
		expect(result).toMatchObject({ status: 200, title: "API", truncated: true });
		expect(result.content).toHaveLength(20000);
		expect(result.content).toContain("[API](https://docs.example/api)");
		expect(result.content).not.toContain("SECRET");
		expect(await client.search("docs", 20)).toHaveLength(8);
		await expect(
			webClient({ dnsLookup: () => new Promise(() => {}) }).fetch("https://docs.example", 100, 10),
		).rejects.toThrow();
	});
});
describe("workspace inspection", () => {
	it.each([
		["a.ts", "export class Box {\n get() { return 1; }\n}", "Box", 1, 3],
		["a.tsx", "\nexport const Widget = () => {\n return <b/>;\n};", "Widget", 2, 4],
		["a.js", "// function fake() {}\nfunction real() {\n}", "real", 2, 3],
		["a.py", "class Box:\n  async def run(self):\n    return 1\n\nx = 2", "run", 2, 3],
		["a.css", "@media screen {\n.box {\n color:red;\n}\n}", "@media screen", 1, 5],
		["a.html", "<section id='news'>\n<p>x</p>\n</section>", "news", 1, 3],
		["a.go", "func Run() {\n}", "Run", 1, 2],
		["a.rs", "pub fn run() {\n}", "run", 1, 2],
	] as const)("locates %s declarations", (path, source, symbol, line, endLine) => {
		const root = scratch();
		writeFileSync(join(root, path), source);
		expect(codeOutline(root, path)).toContainEqual(expect.objectContaining({ symbol, line, endLine }));
	});
	it("filters definitions and references by glob and fence", () => {
		const root = scratch(),
			outside = scratch();
		writeFileSync(join(root, "ok.ts"), "function ping() {}\nping();\n// ping()\n");
		for (const dir of ["dist", "secret"]) {
			mkdirSync(join(root, dir));
			writeFileSync(join(root, dir, "x.ts"), "ping()");
		}
		symlinkSync(outside, join(root, "escape"), "junction");
		writeFileSync(join(outside, "x.ts"), "ping()");
		writeFileSync(join(root, "z.tsx"), "ping()");
		const keys = resolveProtectedDirKeys([join(root, "secret")]);
		expect(findSymbol(root, "ping", "**/*.ts", 10, keys).matches.map((m) => [m.role, m.path, m.line])).toEqual([
			["definition", "ok.ts", 1],
			["reference", "ok.ts", 2],
		]);
		expect(findSymbol(root, "ping", undefined, 1, keys).truncated).toBe(true);
		for (const p of ["escape/x.ts", "../x.ts", "secret/x.ts"]) expect(() => codeOutline(root, p, keys)).toThrow();
	});
	it("preserves the non-interactive investigator allowlist", () => {
		expect(getPermissionTools("read-only", false)).toEqual(["find", "grep", "ls", "read"]);
		expect(getPermissionTools("read-only", true)).toEqual(
			expect.arrayContaining(["find_symbol", "code_outline", "web_fetch", "web_search"]),
		);
		expect(getPermissionTools("read-only", true)).not.toContain("bg_start");
	});
});
describe("thread tools", () => {
	it("refuses stale edits, provides current hash, and accepts the refreshed hash", async () => {
		const base = "export const value = 1;\n",
			hash = createHash("sha256").update(base).digest("hex");
		let step = 0;
		const f = await fixture(() =>
			step++ < 2
				? {
						name: "edit",
						args: {
							path: "app.js",
							edits: [{ oldText: "value = 1", newText: "value = 2" }],
							expectedHash: step === 1 ? "old" : hash,
						},
					}
				: "完成",
		);
		const t = f.create({ strategy: "only", permissionLevel: "read-write" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "edit app.js" });
		await f.wait(t.threadId);
		expect(JSON.stringify(f.requests[1].messages)).toContain("STALE_EDIT contentHash=" + hash);
		expect(readFileSync(join(t.workingDir, "app.js"), "utf8")).toContain("value = 2");
	});
	it.each(["maxRequests", "timeout"])("bounds child %s and returns parent evidence", async (reason) => {
		let parent = 0,
			child = 0;
		const f = await fixture(async (req) => {
			if (req.model === "child") {
				child++;
				if (reason === "timeout") await new Promise((r) => setTimeout(r, 900));
				return { name: "read", args: { path: "app.js" } };
			}
			return parent++ === 0
				? {
						name: "delegate_subagent",
						args: {
							role: "reader",
							objective: "inspect app",
							parentEvidence: ["app.js hashed by parent"],
							maxRequests: 1,
							timeoutMs: reason === "timeout" ? 400 : 15000,
						},
					}
				: "完成";
		});
		f.provider("child", "child");
		const t = f.create({
			strategy: "ultra",
			permissionLevel: "read-write",
			subProviderId: "child",
			subModelId: "child",
		});
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "调查两个模块并行对照" });
		await f.wait(t.threadId);
		expect(child).toBe(1);
		expect(JSON.stringify(f.requests.find((r) => r.model === "child")?.messages)).toContain(
			"app.js hashed by parent",
		);
		const result = f.requests.at(-1)!.messages.filter((m) => m.role === "tool")[0];
		expect(JSON.parse(String(result.content))).toMatchObject({ partial: true, stopReason: reason, requests: 1 });
	});
	it("returns merged candidate diagnostics before writing a broken sector to the mount", async () => {
		let main = 0;
		const f = await fixture(() => {
			return main++ === 0
				? {
						name: "run_parallel_sectors",
						args: {
							goal: "implement two modules",
							sectors: ["bad", "ok"].map((n) => ({
								sectorId: n,
								name: n,
								objective: "write " + n + ".js",
								writeRoots: [n + ".js"],
							})),
						},
					}
				: "done";
		});
		const candidate = scratch();
		writeFileSync(join(candidate, "bad.js"), "const x=;");
		vi.spyOn(f.rt.coordinator, "executeParallelSectorsOnWorkingCopy").mockResolvedValue({
			status: "completed",
			campaignId: "merge-test",
			revision: 1,
			campaignWorkspaceDir: candidate,
			baselineManifest: {},
			skippedPaths: [],
			sectors: [],
			diff: [{ path: "bad.js", status: "added", additions: 1, deletions: 0, patch: "" }],
			usage: {
				steps: 0,
				inputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				outputTokens: 0,
				totalTokens: 0,
				cacheHitPct: 0,
				totalCostUsd: 0,
				totalDurationMs: 0,
				totalGenerationMs: 0,
				timedOutputTokens: 0,
				avgTokensPerSec: 0,
			},
		});
		f.provider("child", "child");
		const t = f.create({
			strategy: "ultra",
			sandboxMode: "direct",
			permissionLevel: "read-write",
			subProviderId: "child",
			subModelId: "child",
		});
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "并行修改两个模块 bad.js / ok.js" });
		await f.wait(t.threadId);
		const tool = f.requests
			.filter((r) => r.model === "main")
			.at(-1)!
			.messages.find((m) => m.role === "tool");
		expect(JSON.parse(String(tool?.content))).toMatchObject({
			status: "failed",
			changedFiles: [],
			conflictPaths: ["bad.js"],
			mergeDiagnostics: { passed: false },
		});
	}, 30000);
});
describe("browser evidence", () => {
	it("delivers manual JSON, reuses content receipts during zero-LLM preflight and degrades honestly", async () => {
		let step = 0;
		const { probe, close } = await startDesktopReviewProbe();
		onTestFinished(close);
		const calls = vi.spyOn(probe, "probe");
		const f = await fixture(
			() =>
				step++ === 0
					? { name: "write", args: { path: "index.html", content: "<main>V4</main>" } }
					: step === 2
						? { name: "browser_verify", args: {} }
						: "交付完成",
			probe,
		);
		const t = f.create({ permissionLevel: "read-write", strategy: "only" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "创建页面并验证" });
		await f.wait(t.threadId);
		const snap = f.rt.threadRuntime.getThreadSnapshot(t.threadId)!;
		const record = snap.messages.flatMap((m) => m.toolCalls ?? []).find((c) => c.toolName === "browser_verify");
		expect(JSON.parse(record!.outputText!)).toMatchObject({
			entryPath: "index.html",
			loadStatus: "loaded",
			reused: false,
			viewports: [{ name: "desktop", occludedTargetCount: 0 }, { name: "mobile" }],
		});
		expect(snap.messages.at(-1)?.delivery?.browserVerify).toMatchObject({ reused: true });
		expect(calls).toHaveBeenCalledTimes(1);
		const evidence = JSON.parse(record!.outputText!);
		for (const path of [
			...evidence.viewports.map((v: { screenshotPath: string }) => v.screenshotPath),
			evidence.motion.frame0Path,
			evidence.motion.frame1Path,
		].filter(Boolean)) {
			expect(readFileSync(path).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
		}
		expect(f.requests).toHaveLength(3);
		const ctx = { root: t.workingDir, threadId: t.threadId, store: f.rt.store, keys: [], changed: [] };
		expect(await verifyBrowser(ctx, {}, new AbortController().signal)).toMatchObject({
			unavailable: true,
			issues: [],
		});
		expect(
			await verifyBrowser({ ...ctx, probe }, { entryPath: "missing.html" }, new AbortController().signal),
		).toMatchObject({ unavailable: true, issues: [] });
	}, 30000);
});
describe("background lifecycle", () => {
	it("blocks a forbidden background command at the same thread approval boundary as the shell", async () => {
		let step = 0;
		const f = await fixture(() =>
			step++ === 0 ? { name: "bg_start", args: { command: "node --check ../outside.js" } } : "done",
		);
		const t = f.create({ permissionLevel: "read-write", strategy: "only" });
		await f.rt.threadRuntime.sendTurn(t.threadId, { text: "test command policy" });
		await f.wait(t.threadId);
		const call = f.rt.threadRuntime
			.getThreadSnapshot(t.threadId)!
			.messages.flatMap((m) => m.toolCalls ?? [])
			.find((c) => c.toolName === "bg_start");
		expect(call?.isError).toBe(true);
		expect(call?.outputText).toMatch(/traversal|blocked|forbidden|boundary/i);
		expect(call?.outputText).not.toContain("jobId");
	});
	it("reaps a spawned grandchild that inherits no output handles", async () => {
		const root = scratch();
		writeFileSync(
			join(root, "tree.cjs"),
			"const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'});console.log(child.pid);setInterval(()=>{},10000)",
		);
		const term = new ThreadTerminal(root);
		onTestFinished(() => term.dispose());
		const job = await term.start("node tree.cjs", undefined, (workingDir) => ({
			workingDir,
			mode: "host-unsandboxed",
			networkGuard: "allow",
		}));
		await vi.waitFor(() => expect(term.output(job.jobId).output.trim()).toMatch(/^\d+$/), { timeout: 12000 });
		const pid = Number(term.output(job.jobId).output.trim());
		expect(() => process.kill(pid, 0)).not.toThrow();
		await term.stop(job.jobId);
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
	});
	it("persists safe shell context and kills all job trees on stop, abort or disposal", async () => {
		const root = scratch();
		mkdirSync(join(root, "sub"));
		const term = new ThreadTerminal(root);
		onTestFinished(() => term.dispose());
		expect(term.context("cd sub")).toBe(join(root, "sub"));
		expect(() => term.context("cd ../..")).toThrow();
		expect(term.context("pwd")).toBe(join(root, "sub"));
		term.context("export LANG=C");
		expect(term.environment()).toEqual({ LANG: "C" });
		const policy = (workingDir: string) => ({
			workingDir,
			mode: "host-unsandboxed" as const,
			networkGuard: "allow" as const,
		});
		const command =
			process.platform === "win32"
				? "[Console]::Write(('x' * 74000)); Start-Sleep -Seconds 90"
				: "head -c 74000 /dev/zero | tr '\\0' x; sleep 90";
		const abort = new AbortController();
		const jobs = await Promise.all(
			[undefined, abort.signal, undefined].map((sig) => term.start(command, undefined, policy, sig)),
		);
		await expect(term.start(command, undefined, policy)).rejects.toThrow(/bg_stop/);
		await vi.waitFor(() => expect(term.output(jobs[0].jobId, 0, 65536).droppedBytes).toBe(74000 - 65536), {
			timeout: 15000,
		});
		expect(term.output(jobs[0].jobId, 73990)).toMatchObject({ output: "xxxxxxxxxx", nextOffset: 74000 });
		await term.stop(jobs[0].jobId);
		abort.abort();
		await vi.waitFor(() => expect(term.output(jobs[1].jobId).status).toBe("stopped"));
		await term.dispose();
		for (const job of jobs) expect(() => process.kill(job.pid, 0)).toThrow();
	}, 30000);
});
