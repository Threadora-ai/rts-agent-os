import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	AttachmentNotFoundError,
	AttachmentValidationError,
	BUILTIN_PROVIDER_PRESETS,
	createIsolatedModelRuntime,
	createRtsKernelRuntime,
	inspectAndValidateImageBuffer,
	MAX_IMAGE_BYTES,
	ModelVisionUnsupportedError,
	type RtsKernelRuntime,
	RuntimeKeyStore,
	resolveModelInputCapabilities,
	startControlPlaneServer,
	ThreadAttachmentStore,
	type ThreadEventEnvelope,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let i = 0; i < 256; i += 1) {
		let c = i;
		for (let k = 0; k < 8; k += 1) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		t[i] = c >>> 0;
	}
	return t;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const typeBuf = Buffer.from(type, "ascii");
	const crcInput = Buffer.concat([typeBuf, data]);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(crcInput), 0);
	return Buffer.concat([len, crcInput, crcBuf]);
}

function makeTestPng(width: number, height: number, extraPayloadBytes = 0): Buffer {
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	const rawScanlines = width * height <= 64_000 ? Buffer.alloc(height * (1 + width * 3)) : Buffer.alloc(16);
	const idatData = deflateSync(rawScanlines);
	const parts: Buffer[] = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idatData)];
	if (extraPayloadBytes > 0) {
		parts.push(pngChunk("tEXt", Buffer.alloc(extraPayloadBytes, 0x41)));
	}
	parts.push(pngChunk("IEND", Buffer.alloc(0)));
	return Buffer.concat(parts);
}

const REAL_JPEG_2X2_BASE64 =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

const REAL_WEBP_1X1_BASE64 = "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=";

function makeTestJpeg(width: number, height: number): Buffer {
	const sof0 = Buffer.alloc(15);
	sof0[0] = 0xff;
	sof0[1] = 0xc0;
	sof0.writeUInt16BE(11, 2);
	sof0[4] = 8;
	sof0.writeUInt16BE(height, 5);
	sof0.writeUInt16BE(width, 7);
	sof0[9] = 1;
	sof0[10] = 1;
	sof0[11] = 0x11;
	sof0[12] = 0;

	return Buffer.concat([
		Buffer.from([0xff, 0xd8]), // SOI
		Buffer.from([
			0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
		]),
		sof0.subarray(0, 13),
		// SOS + byte-stuffed 0xFF 0x00 + RST0 + EOI
		Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
		Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0x78]),
		Buffer.from([0xff, 0xd9]),
	]);
}

function makeTestWebpVp8L(width: number, height: number): Buffer {
	const payload = Buffer.alloc(8);
	payload[0] = 0x2f;
	const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
	payload.writeUInt32LE(packed >>> 0, 1);

	const chunkHeader = Buffer.alloc(8);
	chunkHeader.write("VP8L", 0, "ascii");
	chunkHeader.writeUInt32LE(payload.length, 4);

	const riffHeader = Buffer.alloc(12);
	riffHeader.write("RIFF", 0, "ascii");
	riffHeader.writeUInt32LE(4 + chunkHeader.length + payload.length, 4);
	riffHeader.write("WEBP", 8, "ascii");
	return Buffer.concat([riffHeader, chunkHeader, payload]);
}

function makeTestWebpVp8Lossy(width: number, height: number): Buffer {
	const vp8Data = Buffer.alloc(10);
	vp8Data[0] = 0x10; // keyframe (bit 0 = 0)
	vp8Data[3] = 0x9d;
	vp8Data[4] = 0x01;
	vp8Data[5] = 0x2a;
	vp8Data.writeUInt16LE(width & 0x3fff, 6);
	vp8Data.writeUInt16LE(height & 0x3fff, 8);
	const chunkHeader = Buffer.alloc(8);
	chunkHeader.write("VP8 ", 0, "ascii");
	chunkHeader.writeUInt32LE(vp8Data.length, 4);
	const riffHeader = Buffer.alloc(12);
	riffHeader.write("RIFF", 0, "ascii");
	riffHeader.writeUInt32LE(4 + chunkHeader.length + vp8Data.length, 4);
	riffHeader.write("WEBP", 8, "ascii");
	return Buffer.concat([riffHeader, chunkHeader, vp8Data]);
}

function makeTestWebpVp8X(width: number, height: number, includePayloadChunk = true): Buffer {
	const vp8x = Buffer.alloc(10);
	vp8x.writeUIntLE(width - 1, 4, 3);
	vp8x.writeUIntLE(height - 1, 7, 3);
	const vp8xHdr = Buffer.alloc(8);
	vp8xHdr.write("VP8X", 0, "ascii");
	vp8xHdr.writeUInt32LE(vp8x.length, 4);

	const chunks: Buffer[] = [vp8xHdr, vp8x];
	if (includePayloadChunk) {
		const inner = Buffer.alloc(6);
		inner[0] = 0x2f;
		const innerHdr = Buffer.alloc(8);
		innerHdr.write("VP8L", 0, "ascii");
		innerHdr.writeUInt32LE(inner.length, 4);
		chunks.push(innerHdr, inner);
	}
	const body = Buffer.concat(chunks);
	const riffHdr = Buffer.alloc(12);
	riffHdr.write("RIFF", 0, "ascii");
	riffHdr.writeUInt32LE(4 + body.length, 4);
	riffHdr.write("WEBP", 8, "ascii");
	return Buffer.concat([riffHdr, body]);
}

interface RecordedVisionCall {
	userTextParts: string[];
	userImageUrls: string[];
}

function startVisionMockServer(
	handler: (
		call: RecordedVisionCall,
		index: number,
	) => Promise<{ text: string; delayMs?: number }> | { text: string; delayMs?: number },
) {
	const recorded: RecordedVisionCall[] = [];
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			model?: string;
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		const userTextParts: string[] = [];
		const userImageUrls: string[] = [];
		for (const msg of body.messages ?? []) {
			if (msg.role !== "user") continue;
			if (typeof msg.content === "string") {
				userTextParts.push(msg.content);
			} else if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (!part || typeof part !== "object") continue;
					const p = part as { type?: unknown; text?: unknown; image_url?: { url?: unknown } };
					if (p.type === "text" && typeof p.text === "string") {
						userTextParts.push(p.text);
					} else if (p.type === "image_url" && typeof p.image_url?.url === "string") {
						userImageUrls.push(p.image_url.url);
					}
				}
			}
		}

		const idx = recorded.length;
		const call: RecordedVisionCall = { userTextParts, userImageUrls };
		recorded.push(call);
		const reply = await handler(call, idx);
		if (reply.delayMs && reply.delayMs > 0) {
			await new Promise((r) => setTimeout(r, reply.delayMs));
		}

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const chunk1 = {
			id: `cmpl-${idx}`,
			object: "chat.completion.chunk",
			created: 1700000000,
			model: body.model ?? "vision-mock",
			choices: [{ index: 0, delta: { role: "assistant", content: reply.text }, finish_reason: null }],
		};
		const chunk2 = {
			id: `cmpl-${idx}`,
			object: "chat.completion.chunk",
			created: 1700000000,
			model: body.model ?? "vision-mock",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 120, completion_tokens: 16, total_tokens: 136 },
		};
		res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
		res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
		res.write("data: [DONE]\n\n");
		res.end();
	});
	return { server, recorded };
}

async function waitForThreadIdle(runtime: RtsKernelRuntime, threadId: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const thr = runtime.store.getThread(threadId);
		if (thr && thr.status !== "running" && thr.status !== "waiting_approval") {
			return;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for thread ${threadId} to settle`);
}

describe("T1-C.4 Multimodal Image Attachments & Model Vision Capabilities", () => {
	const closeables: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (closeables.length > 0) {
			const fn = closeables.pop();
			if (fn) {
				try {
					await fn();
				} catch {
					// ignore cleanup errors
				}
			}
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("validates PNG, JPEG, and WebP containers while rejecting malformed, spoofed, oversized, and >16MP images", () => {
		const png = makeTestPng(8, 6);
		const pngInfo = inspectAndValidateImageBuffer(png, "image/png");
		expect(pngInfo.mimeType).toBe("image/png");
		expect(pngInfo.width).toBe(8);
		expect(pngInfo.height).toBe(6);
		expect(pngInfo.byteLength).toBe(png.length);
		expect(pngInfo.sha256).toHaveLength(64);

		const jpg = makeTestJpeg(16, 12);
		const jpgInfo = inspectAndValidateImageBuffer(jpg, "image/jpg");
		expect(jpgInfo.mimeType).toBe("image/jpeg");
		expect(jpgInfo.width).toBe(16);
		expect(jpgInfo.height).toBe(12);

		const webpL = makeTestWebpVp8L(14, 9);
		const webpLInfo = inspectAndValidateImageBuffer(webpL, "application/octet-stream");
		expect(webpLInfo.mimeType).toBe("image/webp");
		expect(webpLInfo.width).toBe(14);
		expect(webpLInfo.height).toBe(9);

		const webpLossy = makeTestWebpVp8Lossy(10, 7);
		expect(inspectAndValidateImageBuffer(webpLossy)).toMatchObject({
			mimeType: "image/webp",
			width: 10,
			height: 7,
		});

		const webpVp8X = makeTestWebpVp8X(20, 15, true);
		expect(inspectAndValidateImageBuffer(webpVp8X)).toMatchObject({
			mimeType: "image/webp",
			width: 20,
			height: 15,
		});

		const webpReal = Buffer.from(REAL_WEBP_1X1_BASE64, "base64");
		expect(inspectAndValidateImageBuffer(webpReal, "image/webp")).toMatchObject({
			mimeType: "image/webp",
			width: 1,
			height: 1,
		});

		const jpegReal = Buffer.from(REAL_JPEG_2X2_BASE64, "base64");
		expect(inspectAndValidateImageBuffer(jpegReal, "image/jpeg")).toMatchObject({
			mimeType: "image/jpeg",
			width: 2,
			height: 2,
		});

		// Rejections
		expect(() => inspectAndValidateImageBuffer(Buffer.alloc(0))).toThrow(AttachmentValidationError);
		expect(() => inspectAndValidateImageBuffer(Buffer.from("<svg><rect/></svg>", "utf8"), "image/svg+xml")).toThrow(
			AttachmentValidationError,
		);
		expect(() => inspectAndValidateImageBuffer(png, "image/jpeg")).toThrow(AttachmentValidationError);
		expect(() => inspectAndValidateImageBuffer(png.subarray(0, png.length - 4), "image/png")).toThrow(
			AttachmentValidationError,
		);
		expect(() => inspectAndValidateImageBuffer(jpg.subarray(0, jpg.length - 2), "image/jpeg")).toThrow(
			AttachmentValidationError,
		);
		expect(() => inspectAndValidateImageBuffer(makeTestWebpVp8X(20, 15, false), "image/webp")).toThrow(
			AttachmentValidationError,
		);

		try {
			inspectAndValidateImageBuffer(Buffer.alloc(MAX_IMAGE_BYTES + 1, 0), "image/png");
			expect.unreachable("expected size rejection");
		} catch (err) {
			expect(err).toBeInstanceOf(AttachmentValidationError);
			expect((err as AttachmentValidationError).statusCode).toBe(413);
		}

		// > 16 MP (5000 x 4000 = 20,000,000 px)
		expect(() => inspectAndValidateImageBuffer(makeTestPng(5000, 4000), "image/png")).toThrow(
			AttachmentValidationError,
		);
	});

	it("declares image input accurately on presets & custom providers in RuntimeKeyStore and ModelRuntime", async () => {
		expect(BUILTIN_PROVIDER_PRESETS.deepseek?.models.every((m) => !m.input.includes("image"))).toBe(true);
		expect(BUILTIN_PROVIDER_PRESETS.openai?.models.every((m) => m.input.includes("image"))).toBe(true);
		expect(BUILTIN_PROVIDER_PRESETS.anthropic?.models.every((m) => m.input.includes("image"))).toBe(true);
		expect(BUILTIN_PROVIDER_PRESETS.google?.models.every((m) => m.input.includes("image"))).toBe(true);
		expect(
			BUILTIN_PROVIDER_PRESETS["volcano-ark"]?.models.find((m) => m.id === "doubao-seed-1-6-250615")?.input,
		).toEqual(["text", "image"]);
		expect(BUILTIN_PROVIDER_PRESETS["volcano-ark"]?.models.find((m) => m.id === "deepseek-v3-250324")?.input).toEqual(
			["text"],
		);

		const keyStore = new RuntimeKeyStore();
		keyStore.setApiKey("deepseek", "ds-test");
		keyStore.setApiKey("openai", "oa-test");
		keyStore.registerCustomProvider({
			providerId: "custom-default",
			baseUrl: "http://127.0.0.1:9999/v1",
			modelId: "text-model",
		});
		keyStore.setApiKey("custom-default", "k1");
		keyStore.registerCustomProvider({
			providerId: "custom-vision",
			baseUrl: "http://127.0.0.1:9999/v1",
			modelId: "vl-model",
			supportsImages: true,
		});
		keyStore.setApiKey("custom-vision", "k2");

		expect(resolveModelInputCapabilities(keyStore, "deepseek", "deepseek-chat").supportsImages).toBe(false);
		expect(resolveModelInputCapabilities(keyStore, "openai", "gpt-5.4").supportsImages).toBe(true);
		expect(resolveModelInputCapabilities(keyStore, "custom-default", "text-model").supportsImages).toBe(false);
		expect(resolveModelInputCapabilities(keyStore, "custom-vision", "vl-model").supportsImages).toBe(true);

		const dsRt = await createIsolatedModelRuntime({
			keyStore,
			providerId: "deepseek",
			modelId: "deepseek-chat",
		});
		expect(dsRt.model.input).toEqual(["text"]);

		const oaRt = await createIsolatedModelRuntime({
			keyStore,
			providerId: "openai",
			modelId: "gpt-5.4",
		});
		expect(oaRt.model.input).toContain("image");

		const customTextRt = await createIsolatedModelRuntime({
			keyStore,
			providerId: "custom-default",
			modelId: "text-model",
		});
		expect(customTextRt.model.input).toEqual(["text"]);

		const customVlRt = await createIsolatedModelRuntime({
			keyStore,
			providerId: "custom-vision",
			modelId: "vl-model",
		});
		expect(customVlRt.model.input).toEqual(["text", "image"]);
	});

	it("enforces count/byte limits, cross-thread isolation, draft lifecycle, thread cleanup, and TTL pruning", () => {
		const dataDir = makeTempDir("rts-att-store-");
		const wsDir = makeTempDir("rts-att-ws-");
		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir });
		closeables.push(() => runtime.close());

		const mount = runtime.threadRuntime.mountWorkspace(wsDir);
		const t1 = runtime.threadRuntime.createThread({ workspaceId: mount.workspaceId });
		const t2 = runtime.threadRuntime.createThread({ workspaceId: mount.workspaceId });

		const png = makeTestPng(8, 6, 128);
		const a1 = runtime.threadRuntime.uploadThreadAttachment(t1.threadId, {
			bytes: png,
			declaredMimeType: "image/png",
			originalName: "1.png",
		});
		const a2 = runtime.threadRuntime.uploadThreadAttachment(t1.threadId, {
			bytes: makeTestPng(8, 6, 128),
			declaredMimeType: "image/png",
		});
		const a3 = runtime.threadRuntime.uploadThreadAttachment(t1.threadId, {
			bytes: makeTestPng(8, 6, 128),
			declaredMimeType: "image/png",
		});
		const a4 = runtime.threadRuntime.uploadThreadAttachment(t1.threadId, {
			bytes: makeTestWebpVp8L(4, 4),
			declaredMimeType: "image/webp",
		});
		const a5 = runtime.threadRuntime.uploadThreadAttachment(t1.threadId, {
			bytes: makeTestPng(4, 4),
			declaredMimeType: "image/png",
		});

		const boundedStore = new ThreadAttachmentStore(join(dataDir, "attachments"), runtime.store, {
			maxImagesPerTurn: 4,
			maxImageBytes: png.length + 32,
			maxTurnTotalBytes: png.length * 2 + 10,
		});
		expect(() => boundedStore.prepareForTurn(t1.threadId, [a1.attachmentId, a2.attachmentId])).not.toThrow();
		expect(() =>
			boundedStore.prepareForTurn(t1.threadId, [a1.attachmentId, a2.attachmentId, a3.attachmentId]),
		).toThrow(AttachmentValidationError);
		expect(() =>
			boundedStore.prepareForTurn(t1.threadId, [
				a1.attachmentId,
				a2.attachmentId,
				a3.attachmentId,
				a4.attachmentId,
				a5.attachmentId,
			]),
		).toThrow(AttachmentValidationError);

		// Cross-thread read & binding isolation
		expect(() => runtime.threadRuntime.readThreadAttachment(t2.threadId, a1.attachmentId)).toThrow(
			AttachmentNotFoundError,
		);
		expect(() => boundedStore.prepareForTurn(t2.threadId, [a1.attachmentId])).toThrow(AttachmentValidationError);

		// Draft deletion
		expect(runtime.threadRuntime.deleteThreadAttachment(t1.threadId, a5.attachmentId)).toBe(true);
		expect(() => runtime.threadRuntime.readThreadAttachment(t1.threadId, a5.attachmentId)).toThrow(
			AttachmentNotFoundError,
		);

		// Prune abandoned drafts with ttlMs = 0 (backdate nothing? use negative ttl so cutoff is in future)
		const prunedCount = boundedStore.pruneAbandonedUploads(-1000);
		expect(prunedCount).toBe(4);
		expect(runtime.store.listThreadAttachments(t1.threadId)).toHaveLength(0);

		// Thread deletion cleans attachment blobs directory
		const t1Keep = runtime.threadRuntime.uploadThreadAttachment(t1.threadId, { bytes: png });
		expect(existsSync(join(dataDir, "attachments", t1.threadId))).toBe(true);
		return runtime.threadRuntime.deleteThread(t1.threadId).then((deleted) => {
			expect(deleted).toBe(true);
			expect(existsSync(join(dataDir, "attachments", t1.threadId))).toBe(false);
			expect(runtime.store.getThreadAttachmentById(t1Keep.attachmentId)).toBeUndefined();
		});
	});

	it("delivers images cleanly across send/steer/queue, rejects text-only models, invalidates stale capabilities, and stores metadata only", async () => {
		const dataDir = makeTempDir("rts-vis-rt-");
		const wsDir = makeTempDir("rts-vis-ws-");
		writeFileSync(join(wsDir, "README.md"), "# Multimodal Test\n", "utf8");

		let holdFirstTask = false;
		let notifyHeldEntered!: () => void;
		const heldEntered = new Promise<void>((res) => {
			notifyHeldEntered = res;
		});
		let releaseHeldTask!: () => void;
		const heldGate = new Promise<void>((res) => {
			releaseHeldTask = res;
		});
		const { server, recorded } = startVisionMockServer(async (call) => {
			const lastText = call.userTextParts[call.userTextParts.length - 1] ?? "";
			if (holdFirstTask && lastText.includes("First long visual task")) {
				holdFirstTask = false;
				notifyHeldEntered();
				await heldGate;
				return { text: "STEP1_OK" };
			}
			return { text: `VISION_OK_IMAGES_${call.userImageUrls.length}` };
		});
		await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
		closeables.push(
			() =>
				new Promise<void>((res) => {
					server.close(() => res());
				}),
		);
		const port = (server.address() as { port: number }).port;
		const mockBaseUrl = `http://127.0.0.1:${port}/v1`;

		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir });
		closeables.push(() => runtime.close());
		const emittedEvents: ThreadEventEnvelope[] = [];
		const unsub = runtime.threadRuntime.subscribeEvents((evt) => {
			emittedEvents.push(evt);
		});
		closeables.push(unsub);

		runtime.keyStore.setApiKey("deepseek", "ds-dummy-key");
		runtime.keyStore.registerCustomProvider({
			providerId: "vision-mock",
			name: "Mock Custom Endpoint",
			baseUrl: mockBaseUrl,
			modelId: "mock-model-v1",
			reasoning: false,
			supportsImages: false,
		});
		runtime.keyStore.setApiKey("vision-mock", "mock-key");

		const mount = runtime.threadRuntime.mountWorkspace(wsDir);
		const dsThread = runtime.threadRuntime.createThread({
			workspaceId: mount.workspaceId,
			mainProviderId: "deepseek",
			mainModelId: "deepseek-chat",
			sandboxMode: "direct",
		});

		const pngBytes = makeTestPng(8, 6);
		const pngBase64 = pngBytes.toString("base64");
		const jpgBytes = Buffer.from(REAL_JPEG_2X2_BASE64, "base64");
		const webpBytes = Buffer.from(REAL_WEBP_1X1_BASE64, "base64");

		const dsAtt = runtime.threadRuntime.uploadThreadAttachment(dsThread.threadId, {
			bytes: pngBytes,
			declaredMimeType: "image/png",
			originalName: "ui.png",
		});

		// Built-in text-only preset must reject cleanly before creating any message
		await expect(
			runtime.threadRuntime.sendTurn(dsThread.threadId, {
				text: "Analyze this screenshot",
				attachmentIds: [dsAtt.attachmentId],
			}),
		).rejects.toThrow(ModelVisionUnsupportedError);
		expect(runtime.store.listThreadMessages(dsThread.threadId)).toHaveLength(0);
		expect(runtime.store.getThreadAttachment(dsThread.threadId, dsAtt.attachmentId)?.messageId).toBeUndefined();

		// Warm up a custom provider session BEFORE enabling supportsImages (stale capability test)
		const customThread = runtime.threadRuntime.createThread({
			workspaceId: mount.workspaceId,
			mainProviderId: "vision-mock",
			mainModelId: "mock-model-v1",
			sandboxMode: "direct",
		});
		expect(runtime.threadRuntime.getThreadSnapshot(customThread.threadId)?.modelCapabilities?.supportsImages).toBe(
			false,
		);

		await runtime.threadRuntime.sendTurn(customThread.threadId, { text: "Warmup text turn" });
		await waitForThreadIdle(runtime, customThread.threadId);
		expect(runtime.threadRuntime.getSessionConstructionCount(customThread.threadId)).toBe(1);

		const attSend = runtime.threadRuntime.uploadThreadAttachment(customThread.threadId, {
			bytes: pngBytes,
			declaredMimeType: "image/png",
			originalName: "screen.png",
		});
		await expect(
			runtime.threadRuntime.sendTurn(customThread.threadId, {
				text: "Why is it rejected?",
				attachmentIds: [attSend.attachmentId],
			}),
		).rejects.toThrow(ModelVisionUnsupportedError);

		// Flip custom provider capability -> true
		runtime.keyStore.registerCustomProvider({
			providerId: "vision-mock",
			name: "Mock Custom Endpoint",
			baseUrl: mockBaseUrl,
			modelId: "mock-model-v1",
			reasoning: false,
			supportsImages: true,
		});
		runtime.threadRuntime.invalidateAllIdleSessions();
		expect(runtime.threadRuntime.getThreadSnapshot(customThread.threadId)?.modelCapabilities?.supportsImages).toBe(
			true,
		);

		// Send valid image turn (empty text + image only!) -> succeeds cleanly and rebuilds session
		const sendRes = await runtime.threadRuntime.sendTurn(customThread.threadId, {
			text: "",
			attachmentIds: [attSend.attachmentId],
		});
		expect(sendRes.status).toBe("started");
		await waitForThreadIdle(runtime, customThread.threadId);
		expect(runtime.threadRuntime.getSessionConstructionCount(customThread.threadId)).toBe(2);

		const lastSendCall = recorded[recorded.length - 1]!;
		expect(lastSendCall.userImageUrls).toEqual([`data:image/png;base64,${pngBase64}`]);

		// Verify SQLite & emitted events contain metadata ONLY, ZERO base64 image data
		const serializedEvents = JSON.stringify(emittedEvents);
		expect(serializedEvents).not.toContain(pngBase64);
		const snap = runtime.threadRuntime.getThreadSnapshot(customThread.threadId)!;
		const serializedSnap = JSON.stringify(snap);
		expect(serializedSnap).not.toContain(pngBase64);
		const imgUserMsg = snap.messages.find((m) => m.attachments && m.attachments.length > 0)!;
		expect(imgUserMsg.attachments?.[0]).toMatchObject({
			attachmentId: attSend.attachmentId,
			threadId: customThread.threadId,
			messageId: imgUserMsg.messageId,
			mimeType: "image/png",
			width: 8,
			height: 6,
			byteLength: pngBytes.length,
			originalName: "screen.png",
		});
		expect((imgUserMsg.attachments?.[0] as unknown as Record<string, unknown>).storageRelPath).toBeUndefined();

		// Already-bound attachment cannot be deleted or reused
		expect(() => runtime.threadRuntime.deleteThreadAttachment(customThread.threadId, attSend.attachmentId)).toThrow(
			AttachmentValidationError,
		);
		await expect(
			runtime.threadRuntime.sendTurn(customThread.threadId, {
				text: "Reuse?",
				attachmentIds: [attSend.attachmentId],
			}),
		).rejects.toThrow(AttachmentValidationError);

		// Hold streaming turn open to verify steer + queue (followUp) carry image payloads
		const attBase = runtime.threadRuntime.uploadThreadAttachment(customThread.threadId, {
			bytes: pngBytes,
			declaredMimeType: "image/png",
		});
		const attSteer = runtime.threadRuntime.uploadThreadAttachment(customThread.threadId, {
			bytes: jpgBytes,
			declaredMimeType: "image/jpeg",
			originalName: "steer.jpg",
		});
		const attQueue = runtime.threadRuntime.uploadThreadAttachment(customThread.threadId, {
			bytes: webpBytes,
			declaredMimeType: "image/webp",
			originalName: "followup.webp",
		});
		holdFirstTask = true;
		const startActive = await runtime.threadRuntime.sendTurn(customThread.threadId, {
			text: "First long visual task",
			attachmentIds: [attBase.attachmentId],
		});
		expect(startActive.status).toBe("started");
		await heldEntered;
		const steerRes = await runtime.threadRuntime.sendTurn(customThread.threadId, {
			text: "Steer with JPEG",
			mode: "steer",
			attachmentIds: [attSteer.attachmentId],
		});
		expect(steerRes.status).toBe("queued");
		const queueRes = await runtime.threadRuntime.sendTurn(customThread.threadId, {
			text: "FollowUp with WebP",
			mode: "queue",
			attachmentIds: [attQueue.attachmentId],
		});
		expect(queueRes.status).toBe("queued");
		releaseHeldTask();
		await waitForThreadIdle(runtime, customThread.threadId);

		const allUrlsSeen = recorded.flatMap((r) => r.userImageUrls);
		expect(allUrlsSeen).toContain(`data:image/jpeg;base64,${jpgBytes.toString("base64")}`);
		expect(allUrlsSeen).toContain(`data:image/webp;base64,${webpBytes.toString("base64")}`);

		// Flip custom provider capability BACK to false -> immediate rejection without stale cache leak
		runtime.keyStore.registerCustomProvider({
			providerId: "vision-mock",
			name: "Mock Custom Endpoint",
			baseUrl: mockBaseUrl,
			modelId: "mock-model-v1",
			reasoning: false,
			supportsImages: false,
		});
		runtime.threadRuntime.invalidateAllIdleSessions();
		const attPostFlip = runtime.threadRuntime.uploadThreadAttachment(customThread.threadId, {
			bytes: pngBytes,
			declaredMimeType: "image/png",
		});
		await expect(
			runtime.threadRuntime.sendTurn(customThread.threadId, {
				text: "After vision disabled",
				attachmentIds: [attPostFlip.attachmentId],
			}),
		).rejects.toThrow(ModelVisionUnsupportedError);
	});

	it("serves Control Plane HTTP binary upload (with 413 cap), preview, delete, and 422 vision error", async () => {
		const dataDir = makeTempDir("rts-http-att-data-");
		const wsDir = makeTempDir("rts-http-att-ws-");
		mkdirSync(wsDir, { recursive: true });
		const runtime = createRtsKernelRuntime({ campaignsRoot: dataDir });
		closeables.push(() => runtime.close());
		const authToken = "test-http-token";
		const server = await startControlPlaneServer(
			{
				store: runtime.store,
				publisher: runtime.publisher,
				barracks: runtime.barracks,
				keyStore: runtime.keyStore,
				coordinator: runtime.coordinator,
				threadRuntime: runtime.threadRuntime,
			},
			{ authToken },
		);
		closeables.push(() => server.close());

		const mount = runtime.threadRuntime.mountWorkspace(wsDir);
		const thrA = runtime.threadRuntime.createThread({
			workspaceId: mount.workspaceId,
			mainProviderId: "deepseek",
			mainModelId: "deepseek-chat",
		});
		const thrB = runtime.threadRuntime.createThread({ workspaceId: mount.workspaceId });

		const headers = { Authorization: `Bearer ${authToken}` };
		const png = makeTestPng(12, 9);
		const upRes = await fetch(`${server.baseUrl}/v1/threads/${thrA.threadId}/attachments`, {
			method: "POST",
			headers: {
				...headers,
				"Content-Type": "image/png",
				"X-RTS-Attachment-Name": encodeURIComponent("截图测试.png"),
			},
			body: new Uint8Array(png),
		});
		expect(upRes.status).toBe(201);
		const upJson = (await upRes.json()) as { attachment: { attachmentId: string; originalName?: string } };
		expect(upJson.attachment.originalName).toBe("截图测试.png");
		const attId = upJson.attachment.attachmentId;

		// Authorized preview
		const getRes = await fetch(`${server.baseUrl}/v1/threads/${thrA.threadId}/attachments/${attId}`, { headers });
		expect(getRes.status).toBe(200);
		expect(getRes.headers.get("content-type")).toBe("image/png");
		expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
		const fetchedBytes = Buffer.from(await getRes.arrayBuffer());
		expect(fetchedBytes.equals(png)).toBe(true);

		// Cross-thread GET rejected with 404
		const crossRes = await fetch(`${server.baseUrl}/v1/threads/${thrB.threadId}/attachments/${attId}`, { headers });
		expect(crossRes.status).toBe(404);

		// Oversized > 5 MiB binary streaming upload returns 413
		const tooBig = Buffer.alloc(MAX_IMAGE_BYTES + 1024, 0x22);
		const bigRes = await fetch(`${server.baseUrl}/v1/threads/${thrA.threadId}/attachments`, {
			method: "POST",
			headers: { ...headers, "Content-Type": "image/png" },
			body: new Uint8Array(tooBig),
		});
		expect(bigRes.status).toBe(413);
		const bigJson = (await bigRes.json()) as { code?: string };
		expect(bigJson.code).toBe("image_too_large");

		// Text-only turn returns 422 vision_unsupported
		const rejRes = await fetch(`${server.baseUrl}/v1/threads/${thrA.threadId}/turns`, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Look", attachmentIds: [attId] }),
		});
		expect(rejRes.status).toBe(422);
		const rejJson = (await rejRes.json()) as { code?: string };
		expect(rejJson.code).toBe("vision_unsupported");

		// Delete unattached draft
		const delRes = await fetch(`${server.baseUrl}/v1/threads/${thrA.threadId}/attachments/${attId}`, {
			method: "DELETE",
			headers,
		});
		expect(delRes.status).toBe(200);
		const goneRes = await fetch(`${server.baseUrl}/v1/threads/${thrA.threadId}/attachments/${attId}`, { headers });
		expect(goneRes.status).toBe(404);
	});
});
