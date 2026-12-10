import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
	createRtsKernelRuntime,
	type RtsKernelRuntime,
	startControlPlaneServer,
	type ThreadEventEnvelope,
	type ThreadSnapshot,
	type ThreadSnapshotRequiredFrame,
} from "../src/index.ts";

const require = createRequire(import.meta.url);
const { KernelHost } = require("../../../apps/rts-desktop/electron/kernel-host.cjs") as {
	KernelHost: new (opts: {
		appRoot: string;
		dataDir: string;
		vaultFile: string;
		onThreadEvent?: (evt: ThreadEventEnvelope | ThreadSnapshotRequiredFrame) => void;
		onThreadStreamStatus?: (status: {
			threadId: string;
			status: "live" | "reconnecting" | "resyncing";
			attempt?: number;
			reason?: string;
		}) => void;
	}) => {
		port: number | null;
		authToken: string;
		subscribeThread: (threadId: string, afterSeq?: number) => void;
		unsubscribeThread: () => void;
	};
};

const tempDirs: string[] = [];
const activeRuntimes: RtsKernelRuntime[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeRuntimes.length > 0) {
		const rt = activeRuntimes.pop()!;
		try {
			await rt.close();
		} catch {
			// Ignore already closed runtime.
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

async function waitForThreadIdle(rt: RtsKernelRuntime, threadId: string, timeoutMs = 12_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const t = rt.store.getThread(threadId);
		if (t && t.status !== "running" && t.status !== "waiting_approval" && !t.ownerId) {
			return;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for thread ${threadId}`);
}

function registerMockProvider(rt: RtsKernelRuntime, providerId: string, baseUrl: string): void {
	rt.keyStore.registerCustomProvider({
		providerId,
		name: providerId,
		baseUrl,
		modelId: "mock-model",
		modelName: "Mock Model",
		reasoning: false,
	});
	rt.keyStore.setApiKey(providerId, "sk-mock-test");
}

async function openWs(url: string): Promise<{
	ws: WebSocket;
	frames: Array<ThreadEventEnvelope | ThreadSnapshotRequiredFrame>;
	closedPromise: Promise<{ code: number; reason: string }>;
}> {
	const ws = new WebSocket(url);
	const frames: Array<ThreadEventEnvelope | ThreadSnapshotRequiredFrame> = [];
	const closedPromise = new Promise<{ code: number; reason: string }>((resolveClose) => {
		ws.on("close", (code, reasonBuf) => {
			resolveClose({ code, reason: reasonBuf.toString("utf8") });
		});
	});
	ws.on("message", (data) => {
		frames.push(JSON.parse(data.toString("utf8")) as ThreadEventEnvelope | ThreadSnapshotRequiredFrame);
	});
	await new Promise<void>((resolveOpen, rejectOpen) => {
		ws.once("open", () => resolveOpen());
		ws.once("error", rejectOpen);
	});
	return { ws, frames, closedPromise };
}

describe("T1-C.5: Durable Per-Thread Ordered Event Replay & Snapshot Resync", () => {
	it("maintains contiguous per-thread sequences across concurrent threads, rewinds, and owner changes", async () => {
		const root = makeTempDir("rts-evt-seq-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "a.txt"), "0\n", "utf8");

		const llmServer = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				messages?: Array<{ role?: string }>;
			};
			const hasTool = body.messages?.some((m) => m.role === "tool");
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (!hasTool) {
				res.write(
					`data: ${JSON.stringify({
						id: "1",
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
											id: "call_w",
											type: "function",
											function: {
												name: "write",
												arguments: JSON.stringify({ path: "a.txt", content: "1\n" }),
											},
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
						id: "1",
						object: "chat.completion.chunk",
						created: 1700000000,
						model: "mock-model",
						choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
						usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
					})}\n\n`,
				);
			} else {
				res.write(
					`data: ${JSON.stringify({
						id: "2",
						object: "chat.completion.chunk",
						created: 1700000001,
						model: "mock-model",
						choices: [{ index: 0, delta: { role: "assistant", content: "DONE" }, finish_reason: null }],
					})}\n\n`,
				);
				res.write(
					`data: ${JSON.stringify({
						id: "2",
						object: "chat.completion.chunk",
						created: 1700000001,
						model: "mock-model",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: { prompt_tokens: 70, completion_tokens: 5, total_tokens: 75 },
					})}\n\n`,
				);
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
		await new Promise<void>((r) => llmServer.listen(0, "127.0.0.1", () => r()));
		const llmPort = (llmServer.address() as { port: number }).port;
		const baseUrl = `http://127.0.0.1:${llmPort}/v1`;

		try {
			const rt1 = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt1);
			registerMockProvider(rt1, "mock-seq", baseUrl);
			const ws = rt1.threadRuntime.mountWorkspace(repoDir);
			const t1 = rt1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-seq",
				mainModelId: "mock-model",
				subProviderId: "mock-seq",
				subModelId: "mock-model",
			});
			const t2 = rt1.threadRuntime.createThread({
				workspaceId: ws.workspaceId,
				permissionLevel: "full-access",
				sandboxMode: "direct",
				mainProviderId: "mock-seq",
				mainModelId: "mock-model",
				subProviderId: "mock-seq",
				subModelId: "mock-model",
			});

			// Interleave events across two threads + rewind t1.
			await rt1.threadRuntime.sendTurn(t1.threadId, { text: "T1_TURN" });
			await waitForThreadIdle(rt1, t1.threadId);
			await rt1.threadRuntime.sendTurn(t2.threadId, { text: "T2_TURN" });
			await waitForThreadIdle(rt1, t2.threadId);
			const cp1 = rt1.threadRuntime.listTurnCheckpoints(t1.threadId).checkpoints[0]!;
			await rt1.threadRuntime.rewindThreadToTurn(t1.threadId, cp1.turnId);
			await rt1.close();
			activeRuntimes.pop();

			// Restart new owner runtime and append another turn to t1 -> sequence continues contiguously without reset or gap!
			const rt2 = createRtsKernelRuntime({ campaignsRoot: dataDir });
			activeRuntimes.push(rt2);
			registerMockProvider(rt2, "mock-seq", baseUrl);
			await rt2.threadRuntime.sendTurn(t1.threadId, { text: "T1_AFTER_OWNER_CHANGE" });
			await waitForThreadIdle(rt2, t1.threadId);

			const ev1 = rt2.store.listThreadEventsAfter(t1.threadId, 0);
			const ev2 = rt2.store.listThreadEventsAfter(t2.threadId, 0);
			expect(ev1.length).toBeGreaterThan(5);
			expect(ev2.length).toBeGreaterThan(3);
			expect(ev1.some((e) => e.kind === "thread.rewound")).toBe(true);
			for (let i = 0; i < ev1.length; i += 1) {
				expect(ev1[i]!.seq).toBe(i + 1);
			}
			for (let i = 0; i < ev2.length; i += 1) {
				expect(ev2[i]!.seq).toBe(i + 1);
			}
		} finally {
			llmServer.close();
		}
	}, 25_000);

	it("delivers bounded paged replay (afterSeq, H] + buffered live events without loss, duplication, or reordering", async () => {
		const root = makeTempDir("rts-evt-watermark-");
		const repoDir = join(root, "repo");
		mkdirSync(repoDir, { recursive: true });

		// Subscribe starting afterSeq = 0, injecting 3 live events right after page 1 (seq 2) yields!
		const receivedBatches: Array<{ replay: boolean; seqs: number[] }> = [];
		let liveInjected = false;
		const rtYield = createRtsKernelRuntime({
			campaignsRoot: join(root, "data"),
			eventReplayPageSize: 2,
			maxEventSubscriberBuffer: 64,
			eventLogTestHooks: {
				onReplayPageYield: (tid, pageLastSeq) => {
					if (!liveInjected && pageLastSeq === 2) {
						liveInjected = true;
						const log2 = (
							rtYield.threadRuntime as unknown as {
								eventLog: { publish: (id: string, k: string, d: unknown) => ThreadEventEnvelope };
							}
						).eventLog;
						log2.publish(tid, "thread.usage", { live: 6 });
						log2.publish(tid, "thread.usage", { live: 7 });
						log2.publish(tid, "thread.usage", { live: 8 });
					}
				},
			},
		});
		activeRuntimes.push(rtYield);
		const ws2 = rtYield.threadRuntime.mountWorkspace(repoDir);
		const thr2 = rtYield.threadRuntime.createThread({ workspaceId: ws2.workspaceId });
		const log2 = (
			rtYield.threadRuntime as unknown as {
				eventLog: { publish: (id: string, k: string, d: unknown) => ThreadEventEnvelope };
			}
		).eventLog;
		for (let i = 1; i <= 5; i += 1) {
			log2.publish(thr2.threadId, "thread.usage", { step: i });
		}

		const sub = rtYield.threadRuntime.subscribeThreadEvents(thr2.threadId, 0, {
			onBatch: (batch) => {
				receivedBatches.push({ replay: batch.replay, seqs: batch.events.map((e) => e.seq) });
			},
			onSnapshotRequired: (frame) => {
				throw new Error(`Unexpected SnapshotRequired: ${JSON.stringify(frame)}`);
			},
		});
		await sub.replayDone;
		// Emit 2 more live events after replay transitions to live state!
		log2.publish(thr2.threadId, "thread.usage", { live: 9 });
		log2.publish(thr2.threadId, "thread.usage", { live: 10 });
		sub.unsubscribe();

		const flatSeqs = receivedBatches.flatMap((b) => b.seqs);
		expect(flatSeqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(receivedBatches.some((b) => b.replay)).toBe(true);
		expect(receivedBatches.some((b) => !b.replay)).toBe(true);
	});

	it("returns SnapshotRequired on retention gaps, mid-replay prune, future/invalid cursors, and buffer overflow, plus consistent snapshot cursors", async () => {
		const root = makeTempDir("rts-evt-snapreq-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		mkdirSync(repoDir, { recursive: true });

		let pruneDuringYield = false;
		const rt = createRtsKernelRuntime({
			campaignsRoot: dataDir,
			eventRetentionCap: 20,
			eventReplayPageSize: 2,
			maxEventSubscriberBuffer: 2,
			eventLogTestHooks: {
				onReplayPageYield: (tid) => {
					if (pruneDuringYield) {
						pruneDuringYield = false;
						rt.threadRuntime.pruneThreadEventRetention(tid, 1);
					}
				},
			},
		});
		activeRuntimes.push(rt);
		const ws = rt.threadRuntime.mountWorkspace(repoDir);
		const thr = rt.threadRuntime.createThread({ workspaceId: ws.workspaceId });
		const log = (
			rt.threadRuntime as unknown as {
				eventLog: { publish: (id: string, k: string, d: unknown) => ThreadEventEnvelope };
			}
		).eventLog;

		for (let i = 1; i <= 6; i += 1) {
			log.publish(thr.threadId, "thread.usage", { step: i });
		}

		// 1. Future cursor (> latestSeq) -> SnapshotRequired(future_cursor)
		const futureFrames: ThreadSnapshotRequiredFrame[] = [];
		const sFuture = rt.threadRuntime.subscribeThreadEvents(thr.threadId, 99, {
			onBatch: () => {},
			onSnapshotRequired: (f) => futureFrames.push(f),
		});
		await sFuture.replayDone;
		expect(futureFrames[0]).toMatchObject({
			kind: "thread.snapshot.required",
			reason: "future_cursor",
			latestSeq: 6,
		});

		// 2. Invalid negative cursor -> SnapshotRequired(invalid_cursor)
		const invalidFrames: ThreadSnapshotRequiredFrame[] = [];
		const sInvalid = rt.threadRuntime.subscribeThreadEvents(thr.threadId, -3, {
			onBatch: () => {},
			onSnapshotRequired: (f) => invalidFrames.push(f),
		});
		await sInvalid.replayDone;
		expect(invalidFrames[0]).toMatchObject({ kind: "thread.snapshot.required", reason: "invalid_cursor" });

		// 3. Subscriber buffer overflow (maxEventSubscriberBuffer = 2) -> SnapshotRequired(buffer_overflow)
		const overflowFrames: ThreadSnapshotRequiredFrame[] = [];
		let overflowTriggered = false;
		const rtOverflow = createRtsKernelRuntime({
			campaignsRoot: makeTempDir("rts-evt-overflow-"),
			eventReplayPageSize: 2,
			maxEventSubscriberBuffer: 2,
			eventLogTestHooks: {
				onReplayPageYield: (tid) => {
					if (!overflowTriggered) {
						overflowTriggered = true;
						const l = (
							rtOverflow.threadRuntime as unknown as {
								eventLog: { publish: (id: string, k: string, d: unknown) => ThreadEventEnvelope };
							}
						).eventLog;
						l.publish(tid, "thread.usage", { ov: 1 });
						l.publish(tid, "thread.usage", { ov: 2 });
						l.publish(tid, "thread.usage", { ov: 3 });
					}
				},
			},
		});
		activeRuntimes.push(rtOverflow);
		const wsOv = rtOverflow.threadRuntime.mountWorkspace(repoDir);
		const thrOv = rtOverflow.threadRuntime.createThread({ workspaceId: wsOv.workspaceId });
		const logOv = (
			rtOverflow.threadRuntime as unknown as {
				eventLog: { publish: (id: string, k: string, d: unknown) => ThreadEventEnvelope };
			}
		).eventLog;
		for (let i = 1; i <= 5; i += 1) logOv.publish(thrOv.threadId, "thread.usage", { i });
		const subOv = rtOverflow.threadRuntime.subscribeThreadEvents(thrOv.threadId, 0, {
			onBatch: () => {},
			onSnapshotRequired: (f) => overflowFrames.push(f),
		});
		await subOv.replayDone;
		expect(overflowFrames[0]).toMatchObject({ kind: "thread.snapshot.required", reason: "buffer_overflow" });

		// 4. Mid-replay retention prune -> SnapshotRequired(retention_gap)
		const midPruneFrames: ThreadSnapshotRequiredFrame[] = [];
		pruneDuringYield = true;
		const subMid = rt.threadRuntime.subscribeThreadEvents(thr.threadId, 0, {
			onBatch: () => {},
			onSnapshotRequired: (f) => midPruneFrames.push(f),
		});
		await subMid.replayDone;
		expect(midPruneFrames[0]).toMatchObject({
			kind: "thread.snapshot.required",
			reason: "retention_gap",
			minAvailableSeq: 6,
			latestSeq: 6,
		});

		// 5. Initial retention gap over real HTTP/WS control plane + transactional snapshot consistency
		const snap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
		expect(snap.lastSeq).toBe(6);

		const serverHandle = await startControlPlaneServer(
			{
				store: rt.store,
				publisher: rt.publisher,
				barracks: rt.barracks,
				keyStore: rt.keyStore,
				coordinator: rt.coordinator,
				threadRuntime: rt.threadRuntime,
				decisionGate: rt.decisionGate,
				previewManager: rt.previewManager,
				ecosystemRegistry: rt.ecosystemRegistry,
				ecosystemStore: rt.ecosystemStore,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok" },
		);
		try {
			const wsConn = await openWs(
				`${serverHandle.wsBaseUrl}/v1/threads/${encodeURIComponent(thr.threadId)}/events?token=tok&after=2`,
			);
			const closed = await wsConn.closedPromise;
			expect(closed.reason).toBe("retention_gap");
			expect(wsConn.frames[0]).toMatchObject({
				kind: "thread.snapshot.required",
				reason: "retention_gap",
				minAvailableSeq: 6,
				latestSeq: 6,
			});

			// Non-numeric cursor ?after=bad -> SnapshotRequired(invalid_cursor)
			const wsBad = await openWs(
				`${serverHandle.wsBaseUrl}/v1/threads/${encodeURIComponent(thr.threadId)}/events?token=tok&after=abc`,
			);
			const closedBad = await wsBad.closedPromise;
			expect(closedBad.reason).toBe("invalid_cursor");
			expect(wsBad.frames[0]).toMatchObject({ kind: "thread.snapshot.required", reason: "invalid_cursor" });
		} finally {
			await serverHandle.close();
		}
	});

	it("recovers KernelHost WebSocket streams across disconnect during coalesced tool deltas, duplicates, sequence gaps, and retention expiry", async () => {
		const root = makeTempDir("rts-evt-khost-");
		const repoDir = join(root, "repo");
		const dataDir = join(root, "data");
		const barrierFile = join(root, "go.flag");
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(
			join(repoDir, "emitter.js"),
			[
				"const fs = require('node:fs');",
				`const flag = ${JSON.stringify(barrierFile)};`,
				"process.stdout.write('DELTA_1\\n');",
				"setTimeout(() => process.stdout.write('DELTA_2\\n'), 150);",
				"const t = setInterval(() => { if (fs.existsSync(flag)) { clearInterval(t); process.stdout.write('DELTA_END\\n'); process.exit(0); } }, 25);",
			].join("\n"),
			"utf8",
		);

		const llmServer = http.createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ role?: string }> };
			const hasTool = body.messages?.some((m) => m.role === "tool");
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (!hasTool) {
				res.write(
					`data: ${JSON.stringify({
						id: "1",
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
											id: "call_sh",
											type: "function",
											function: {
												name: process.platform === "win32" ? "powershell" : "bash",
												arguments: JSON.stringify({ command: "node emitter.js" }),
											},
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
						id: "1",
						object: "chat.completion.chunk",
						created: 1700000000,
						model: "mock-model",
						choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
						usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
					})}\n\n`,
				);
			} else {
				res.write(
					`data: ${JSON.stringify({
						id: "2",
						object: "chat.completion.chunk",
						created: 1700000001,
						model: "mock-model",
						choices: [{ index: 0, delta: { role: "assistant", content: "ALL_CAUGHT_UP" }, finish_reason: null }],
					})}\n\n`,
				);
				res.write(
					`data: ${JSON.stringify({
						id: "2",
						object: "chat.completion.chunk",
						created: 1700000001,
						model: "mock-model",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: { prompt_tokens: 70, completion_tokens: 5, total_tokens: 75 },
					})}\n\n`,
				);
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
		await new Promise<void>((r) => llmServer.listen(0, "127.0.0.1", () => r()));
		const llmPort = (llmServer.address() as { port: number }).port;

		const rt = createRtsKernelRuntime({ campaignsRoot: dataDir });
		activeRuntimes.push(rt);
		registerMockProvider(rt, "mock-kh", `http://127.0.0.1:${llmPort}/v1`);
		const wsMount = rt.threadRuntime.mountWorkspace(repoDir);
		const thr = rt.threadRuntime.createThread({
			workspaceId: wsMount.workspaceId,
			permissionLevel: "full-access",
			sandboxMode: "direct",
			mainProviderId: "mock-kh",
			mainModelId: "mock-model",
			subProviderId: "mock-kh",
			subModelId: "mock-model",
		});

		const controlServer = await startControlPlaneServer(
			{
				store: rt.store,
				publisher: rt.publisher,
				barracks: rt.barracks,
				keyStore: rt.keyStore,
				coordinator: rt.coordinator,
				threadRuntime: rt.threadRuntime,
				decisionGate: rt.decisionGate,
				previewManager: rt.previewManager,
				ecosystemRegistry: rt.ecosystemRegistry,
				ecosystemStore: rt.ecosystemStore,
			},
			{ host: "127.0.0.1", port: 0, authToken: "tok" },
		);

		// Create a fault-injecting WS proxy pointing at controlServer so KernelHost experiences real WS disconnects & duplicates!
		const proxyHttp = http.createServer();
		const proxyWss = new WebSocketServer({ noServer: true });
		let duplicateFirstDelta = true;
		let dropOnFirstDelta = true;
		let injectGapNext = false;

		proxyHttp.on("upgrade", (req, socket, head) => {
			proxyWss.handleUpgrade(req, socket, head, (clientWs) => {
				const upstream = new WebSocket(`ws://127.0.0.1:${controlServer.port}${req.url ?? "/"}`);
				upstream.on("message", (buf) => {
					const txt = buf.toString("utf8");
					const parsed = JSON.parse(txt) as { kind?: string; seq?: number };
					if (injectGapNext && typeof parsed.seq === "number") {
						injectGapNext = false;
						clientWs.send(JSON.stringify({ ...parsed, seq: parsed.seq + 5 }));
						return;
					}
					clientWs.send(txt);
					if (parsed.kind === "thread.tool.delta") {
						if (duplicateFirstDelta) {
							duplicateFirstDelta = false;
							// Inject duplicate right after first coalesced delta!
							clientWs.send(txt);
						}
						if (dropOnFirstDelta) {
							dropOnFirstDelta = false;
							setImmediate(() => {
								upstream.close();
								clientWs.close();
							});
						}
					}
				});
				clientWs.on("close", () => {
					if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
						upstream.close();
					}
				});
				upstream.on("close", (code, reason) => {
					if (clientWs.readyState === WebSocket.OPEN) {
						clientWs.close(code === 1005 ? 1000 : code, reason);
					}
				});
			});
		});

		await new Promise<void>((r) => proxyHttp.listen(0, "127.0.0.1", () => r()));
		const proxyPort = (proxyHttp.address() as { port: number }).port;

		const receivedEvents: ThreadEventEnvelope[] = [];
		const snapshotFrames: ThreadSnapshotRequiredFrame[] = [];
		const statuses: string[] = [];

		const host = new KernelHost({
			appRoot: resolve("apps/rts-desktop"),
			dataDir,
			vaultFile: join(root, "vault.json"),
			onThreadEvent: (frame) => {
				if (frame.kind === "thread.snapshot.required") {
					snapshotFrames.push(frame);
					const snap: ThreadSnapshot | undefined = rt.threadRuntime.getThreadSnapshot(thr.threadId);
					if (snap) {
						host.subscribeThread(thr.threadId, snap.lastSeq);
					}
					return;
				}
				receivedEvents.push(frame);
			},
			onThreadStreamStatus: (st) => {
				statuses.push(st.status);
			},
		});
		host.port = proxyPort;
		host.authToken = "tok";

		try {
			host.subscribeThread(thr.threadId, 0);
			await new Promise((r) => setTimeout(r, 80));

			await rt.threadRuntime.sendTurn(thr.threadId, { text: "RUN_EMITTER" });

			// Wait for disconnect + reconnect + second delta while emitter still running!
			const deltaDeadline = Date.now() + 8_000;
			while (Date.now() < deltaDeadline) {
				if (
					statuses.includes("reconnecting") &&
					receivedEvents.filter((e) => e.kind === "thread.tool.delta").length >= 2
				) {
					break;
				}
				await new Promise((r) => setTimeout(r, 30));
			}
			expect(statuses).toContain("reconnecting");
			expect(receivedEvents.filter((e) => e.kind === "thread.tool.delta").length).toBeGreaterThanOrEqual(2);

			// Release barrier and wait turn completion.
			writeFileSync(barrierFile, "go", "utf8");
			await waitForThreadIdle(rt, thr.threadId);
			await new Promise((r) => setTimeout(r, 150));

			const finalSnap = rt.threadRuntime.getThreadSnapshot(thr.threadId)!;
			const lastSeen = receivedEvents[receivedEvents.length - 1]!.seq;
			expect(lastSeen).toBe(finalSnap.lastSeq);
			// Strictly contiguous 1..lastSeen with ZERO duplicates!
			for (let i = 0; i < receivedEvents.length; i += 1) {
				expect(receivedEvents[i]!.seq).toBe(i + 1);
			}

			// Now force retention expiry + reconnect from old cursor 1 -> host receives SnapshotRequired and resyncs!
			rt.threadRuntime.pruneThreadEventRetention(thr.threadId, 1);
			host.subscribeThread(thr.threadId, 1);
			const snapDeadline = Date.now() + 4_000;
			while (Date.now() < snapDeadline && snapshotFrames.length === 0) {
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(snapshotFrames[0]).toMatchObject({
				kind: "thread.snapshot.required",
				reason: "retention_gap",
			});
			expect(statuses).toContain("resyncing");
		} finally {
			host.unsubscribeThread();
			proxyWss.close();
			proxyHttp.close();
			await controlServer.close();
			llmServer.close();
		}
	}, 25_000);
});
