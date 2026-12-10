import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createRtsKernelRuntime,
	createSandboxedShellOperations,
	prepareExclusiveLowIntegrityDir,
	runSandboxedProcess,
	type ThreadEventEnvelope,
	type ThreadToolDeltaPayload,
	truncateToolOutputText,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

function createOpenAiToolCallMockServer(toolName: string, command: string) {
	return http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			messages?: Array<{ role?: string }>;
		};
		const hasToolResult = Boolean(body.messages?.some((m) => m.role === "tool"));

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});

		const sendEvent = (obj: unknown) => {
			res.write(`data: ${JSON.stringify(obj)}\n\n`);
		};

		if (!hasToolResult) {
			sendEvent({
				id: "chatcmpl-1",
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_stream_1",
									type: "function",
									function: {
										name: toolName,
										arguments: JSON.stringify({ command }),
									},
								},
							],
						},
						finish_reason: null,
					},
				],
			});
			sendEvent({
				id: "chatcmpl-1",
				object: "chat.completion.chunk",
				created: 1700000000,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
			});
		} else {
			sendEvent({
				id: "chatcmpl-2",
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [{ index: 0, delta: { role: "assistant", content: "STREAM_COMPLETE" }, finish_reason: null }],
			});
			sendEvent({
				id: "chatcmpl-2",
				object: "chat.completion.chunk",
				created: 1700000001,
				model: "mock-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 140, completion_tokens: 8, total_tokens: 148 },
			});
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
}

describe("T1-B-04: Streaming Shell Preview, Closed Stdin, Process-Tree Abort & Diagnostic Truncation", () => {
	it("streams barrier-controlled pre-exit thread.tool.delta previews without duplicates or post-end deltas", async () => {
		const root = makeTempDir("rts-stream-rt-");
		const repoDir = join(root, "repo");
		const barrierFile = join(root, "release.flag");
		mkdirSync(repoDir, { recursive: true });

		writeFileSync(
			join(repoDir, "emitter.js"),
			[
				"const fs = require('node:fs');",
				`const flag = ${JSON.stringify(barrierFile)};`,
				"process.stdout.write('CHUNK_ALPHA_1\\n');",
				"setTimeout(() => { process.stdout.write('CHUNK_BETA_2\\n'); }, 140);",
				"const timer = setInterval(() => { if (fs.existsSync(flag)) { clearInterval(timer); process.stdout.write('CHUNK_FINAL_3\\n'); process.exit(0); } }, 25);",
			].join("\n"),
			"utf8",
		);

		const server = createOpenAiToolCallMockServer(
			process.platform === "win32" ? "powershell" : "bash",
			"node emitter.js",
		);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;

		const runtime = createRtsKernelRuntime({ campaignsRoot: join(root, "data") });
		try {
			runtime.keyStore.registerCustomProvider({
				providerId: "mock-stream",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				modelId: "mock-model",
				reasoning: false,
			});
			runtime.keyStore.setApiKey("mock-stream", "sk-mock-stream");

			const ws = runtime.threadRuntime.mountWorkspace(repoDir);
			const thr = runtime.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-stream",
				mainModelId: "mock-model",
				subProviderId: "mock-stream",
				subModelId: "mock-model",
			});

			const events: ThreadEventEnvelope[] = [];
			const unsub = runtime.threadRuntime.subscribeEvents((evt) => {
				if (evt.threadId === thr.threadId) {
					events.push(evt);
				}
			});

			try {
				await runtime.threadRuntime.sendTurn(thr.threadId, { text: "Run streaming command" });

				// Wait while child is STILL running to observe multiple pre-exit deltas!
				const deadline = Date.now() + 8_000;
				while (Date.now() < deadline) {
					const deltas = events
						.filter((e) => e.kind === "thread.tool.delta")
						.map((e) => e.data as ThreadToolDeltaPayload);
					const latest = deltas[deltas.length - 1];
					if (latest?.text.includes("CHUNK_ALPHA_1") && latest.text.includes("CHUNK_BETA_2")) {
						break;
					}
					await new Promise((r) => setTimeout(r, 30));
				}

				// Child has NOT exited yet! Verify we already received pre-exit preview without CHUNK_FINAL_3.
				expect(events.some((e) => e.kind === "thread.tool.end")).toBe(false);
				const preExitDeltas = events
					.filter((e) => e.kind === "thread.tool.delta")
					.map((e) => e.data as ThreadToolDeltaPayload);
				expect(preExitDeltas.length).toBeGreaterThanOrEqual(1);
				const preLast = preExitDeltas[preExitDeltas.length - 1];
				expect(preLast.mode).toBe("replace");
				expect(preLast.text).toContain("CHUNK_ALPHA_1");
				expect(preLast.text).toContain("CHUNK_BETA_2");
				expect(preLast.text).not.toContain("CHUNK_FINAL_3");
				// Monotonic seq numbers starting >= 1 and zero duplicates within replace text
				for (let i = 1; i < preExitDeltas.length; i += 1) {
					expect(preExitDeltas[i].seq).toBeGreaterThan(preExitDeltas[i - 1].seq);
				}
				expect(preLast.text.match(/CHUNK_ALPHA_1/g)?.length).toBe(1);

				// Release barrier so child exits cleanly and finishes turn.
				writeFileSync(barrierFile, "go", "utf8");
				const idleDeadline = Date.now() + 10_000;
				while (Date.now() < idleDeadline) {
					const t = runtime.store.getThread(thr.threadId);
					if (t && t.status !== "running" && t.status !== "waiting_approval") break;
					await new Promise((r) => setTimeout(r, 30));
				}
				expect(runtime.store.getThread(thr.threadId)?.status).toBe("idle");

				const endIdx = events.findIndex((e) => e.kind === "thread.tool.end");
				expect(endIdx).toBeGreaterThan(-1);
				// ZERO deltas after terminal tool_execution_end!
				const deltasAfterEnd = events.slice(endIdx + 1).filter((e) => e.kind === "thread.tool.delta");
				expect(deltasAfterEnd).toEqual([]);

				const endPayload = events[endIdx].data as { outputText?: string };
				expect(endPayload.outputText).toContain("CHUNK_FINAL_3");
				expect(endPayload.outputText?.match(/CHUNK_ALPHA_1/g)?.length).toBe(1);
				// T1-C.5: 100 ms coalesced thread.tool.delta events are durably sequenced and replayable in thread_events!
				const storedEvents = runtime.store.listThreadEventsAfter(thr.threadId, 0);
				const storedDeltas = storedEvents.filter((e) => e.kind === "thread.tool.delta");
				expect(storedDeltas.length).toBe(events.filter((e) => e.kind === "thread.tool.delta").length);
				for (let i = 0; i < storedEvents.length; i += 1) {
					expect(storedEvents[i]!.seq).toBe(i + 1);
				}
			} finally {
				unsub();
			}
		} finally {
			await runtime.close();
			server.close();
		}
	}, 25_000);

	it("delivers closed stdin EOF and kills child + grandchild trees on abort in both sandboxed and unsandboxed modes", async () => {
		const root = makeTempDir("rts-stream-abort-");
		const workDir = join(root, "work");
		const cacheDir = join(root, "cache");
		mkdirSync(workDir, { recursive: true });
		prepareExclusiveLowIntegrityDir(workDir);

		// 1. Stdin reader receives immediate EOF instead of hanging
		const eofRes = await runSandboxedProcess(
			process.execPath,
			[
				"-e",
				"let n=0; process.stdin.on('data', d => { n += d.length; }); process.stdin.on('end', () => { console.log('STDIN_EOF:' + n); process.exit(0); });",
			],
			{
				mode: "low-integrity",
				workingDir: workDir,
				networkGuard: "node-and-proxy-deny",
				sandboxCacheDir: cacheDir,
				timeoutMs: 8_000,
			},
		);
		expect(eofRes.exitCode).toBe(0);
		expect(eofRes.stdout.trim()).toBe("STDIN_EOF:0");

		const ops = createSandboxedShellOperations("powershell", (cwd) => ({
			mode: "low-integrity",
			workingDir: cwd,
			networkGuard: "node-and-proxy-deny",
			sandboxCacheDir: cacheDir,
		}));
		let shellOut = "";
		const shellRes = await ops.exec(
			`& ${JSON.stringify(process.execPath)} -e "process.stdin.resume(); process.stdin.on('end', () => console.log('PS_STDIN_EOF'))"`,
			workDir,
			{
				onData: (b) => {
					shellOut += b.toString("utf8");
				},
				timeout: 8,
			},
		);
		expect(shellRes.exitCode).toBe(0);
		expect(shellOut).toContain("PS_STDIN_EOF");

		// 2. Host-unsandboxed child + grandchild tree kill on AbortController.abort()
		const pidFile = join(root, "grandchild.pid");
		const ac = new AbortController();
		const grandchildCmd = [
			"-e",
			[
				"const fs = require('node:fs');",
				"const { spawn } = require('node:child_process');",
				"const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });",
				`fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
				"console.log('GC_SPAWNED:' + gc.pid);",
				"setInterval(() => {}, 1000);",
			].join(" "),
		];
		let spawnedGcPid = 0;
		const runProm = runSandboxedProcess(
			process.execPath,
			grandchildCmd,
			{
				mode: "host-unsandboxed",
				workingDir: workDir,
				networkGuard: "allow",
				signal: ac.signal,
			},
			{
				onData: (buf) => {
					const m = buf.toString("utf8").match(/GC_SPAWNED:(\d+)/);
					if (m && spawnedGcPid === 0) {
						spawnedGcPid = Number(m[1]);
						setTimeout(() => ac.abort(), 80);
					}
				},
			},
		);

		const abortRes = await runProm;
		expect(abortRes.aborted).toBe(true);
		const gcPidFromFile = Number(readFileSync(pidFile, "utf8").trim());
		expect(gcPidFromFile).toBeGreaterThan(0);
		await new Promise((r) => setTimeout(r, 200));
		expect(isPidAlive(gcPidFromFile)).toBe(false);
	}, 25_000);

	it("enforces diagnostic-anchored truncation under line limit, char limit, single oversized line, and CRLF", () => {
		// Within both limits -> verbatim unchanged
		const small = "line 1\r\nerror line 2\r\nline 3";
		expect(truncateToolOutputText(small)).toBe(small);

		// Many short lines (> 400 lines) with error ONLY in omitted middle -> keeps +/-15 context and total <= 400
		const manyLines: string[] = [];
		for (let i = 0; i < 900; i += 1) {
			if (i === 450) {
				manyLines.push("line_450: TypeError: MIDDLE_DIAGNOSTIC_BOOM at worker.ts:42");
			} else {
				manyLines.push(`log line #${i}: routine status ok`);
			}
		}
		const crlfText = manyLines.join("\r\n");
		const truncMany = truncateToolOutputText(crlfText);
		expect(truncMany.split(/\r?\n/).length).toBeLessThanOrEqual(400);
		expect(truncMany.length).toBeLessThanOrEqual(24_000);
		expect(truncMany).toContain("line_450: TypeError: MIDDLE_DIAGNOSTIC_BOOM");
		expect(truncMany).toContain("log line #435:");
		expect(truncMany).toContain("log line #465:");
		expect(truncMany).toContain("truncated by harness");

		// Few very long lines (> 24,000 chars within <= 400 lines) with error in middle
		const charLines: string[] = [];
		for (let i = 0; i < 60; i += 1) {
			if (i === 30) {
				charLines.push("middle line 30: AssertionError: CHAR_LIMIT_MIDDLE_FAIL");
			} else {
				charLines.push(`row_${i}_${"x".repeat(700)}`);
			}
		}
		const truncChars = truncateToolOutputText(charLines.join("\r\n"));
		expect(truncChars.split(/\r?\n/).length).toBeLessThanOrEqual(400);
		expect(truncChars.length).toBeLessThanOrEqual(24_000);
		expect(truncChars).toContain("AssertionError: CHAR_LIMIT_MIDDLE_FAIL");

		// Single oversized 45,000-char line containing a diagnostic token in the middle
		const hugeLine = `${"A".repeat(22_000)} TS2345: SINGLE_LINE_DIAGNOSTIC_TOKEN ${"B".repeat(22_000)}`;
		const truncSingle = truncateToolOutputText(hugeLine);
		expect(truncSingle.split(/\r?\n/).length).toBeLessThanOrEqual(400);
		expect(truncSingle.length).toBeLessThanOrEqual(24_000);
		expect(truncSingle).toContain("TS2345");
		expect(truncSingle).toContain("SINGLE_LINE_DIAGNOSTIC_TOKEN");
	});
});
