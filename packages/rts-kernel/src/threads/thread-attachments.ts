import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { SupportedImageMimeType, ThreadAttachmentRecord } from "../contracts/types.ts";
import type { SqliteStore, StoredThreadAttachmentRecord } from "../state/sqlite-store.ts";
import { assertNoSymlinkEscape } from "../workspace/path-guard.ts";

export const MAX_IMAGES_PER_TURN = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TURN_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_MEGAPIXELS = 16_000_000;
export const MAX_IMAGE_DIMENSION = 32_768;
export const ABANDONED_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;
export const SUPPORTED_IMAGE_MIME_TYPES: readonly SupportedImageMimeType[] = [
	"image/png",
	"image/jpeg",
	"image/webp",
] as const;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class AttachmentValidationError extends Error {
	readonly statusCode: number;
	readonly code: string;

	constructor(message: string, statusCode = 400, code = "attachment_invalid") {
		super(message);
		this.name = "AttachmentValidationError";
		this.statusCode = statusCode;
		this.code = code;
	}
}

export class AttachmentNotFoundError extends Error {
	readonly statusCode = 404;
	readonly code = "attachment_not_found";

	constructor(message: string) {
		super(message);
		this.name = "AttachmentNotFoundError";
	}
}

export class ModelVisionUnsupportedError extends Error {
	readonly statusCode = 422;
	readonly code = "vision_unsupported";
	readonly providerId: string;
	readonly modelId: string;

	constructor(providerId: string, modelId: string, message?: string) {
		super(
			message ?? `当前主模型 ${providerId}/${modelId} 不支持图片视觉输入，请切换支持视觉的模型或移除附件后再发送。`,
		);
		this.name = "ModelVisionUnsupportedError";
		this.providerId = providerId;
		this.modelId = modelId;
	}
}

export interface AttachmentLimits {
	maxImagesPerTurn?: number;
	maxImageBytes?: number;
	maxTurnTotalBytes?: number;
	maxMegapixels?: number;
}

export interface InspectedImageInfo {
	mimeType: SupportedImageMimeType;
	width: number;
	height: number;
	byteLength: number;
	sha256: string;
}

function normalizeDeclaredMimeType(raw?: string): SupportedImageMimeType | undefined {
	if (!raw) return undefined;
	const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!base || base === "application/octet-stream") {
		return undefined;
	}
	if (base === "image/jpg") {
		return "image/jpeg";
	}
	if (base === "image/png" || base === "image/jpeg" || base === "image/webp") {
		return base;
	}
	throw new AttachmentValidationError(
		`不支持的图片 MIME 类型 "${base}"，仅支持 PNG、JPEG、WebP。`,
		400,
		"unsupported_image_mime",
	);
}

function parseAndValidatePng(bytes: Buffer): { width: number; height: number } {
	let offset = 8;
	let sawIhdr = false;
	let sawIdat = false;
	let sawIend = false;
	let width = 0;
	let height = 0;

	while (offset < bytes.length) {
		if (offset + 12 > bytes.length) {
			throw new AttachmentValidationError("PNG 文件结构不完整或已被截断。", 400, "malformed_image");
		}
		const chunkLen = bytes.readUInt32BE(offset);
		const chunkType = bytes.toString("ascii", offset + 4, offset + 8);
		if (chunkLen > 0x7fff_ffff || offset + 12 + chunkLen > bytes.length) {
			throw new AttachmentValidationError(`PNG 数据块 ${chunkType} 长度越界或已截断。`, 400, "malformed_image");
		}
		const dataStart = offset + 8;
		if (!sawIhdr) {
			if (chunkType !== "IHDR" || chunkLen !== 13) {
				throw new AttachmentValidationError("PNG 缺少合法的 IHDR 头块。", 400, "malformed_image");
			}
			width = bytes.readUInt32BE(dataStart);
			height = bytes.readUInt32BE(dataStart + 4);
			const bitDepth = bytes[dataStart + 8];
			const colorType = bytes[dataStart + 9];
			const compression = bytes[dataStart + 10];
			const filter = bytes[dataStart + 11];
			const interlace = bytes[dataStart + 12];
			if (
				!(bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16) ||
				!(colorType === 0 || colorType === 2 || colorType === 3 || colorType === 4 || colorType === 6) ||
				compression !== 0 ||
				filter !== 0 ||
				(interlace !== 0 && interlace !== 1)
			) {
				throw new AttachmentValidationError("PNG IHDR 参数无效。", 400, "malformed_image");
			}
			sawIhdr = true;
		} else if (chunkType === "IDAT") {
			sawIdat = true;
		} else if (chunkType === "IEND") {
			if (chunkLen !== 0) {
				throw new AttachmentValidationError("PNG IEND 块长度必须为 0。", 400, "malformed_image");
			}
			sawIend = true;
			break;
		}
		offset += 12 + chunkLen;
	}

	if (!sawIhdr || !sawIdat || !sawIend) {
		throw new AttachmentValidationError("PNG 图片缺少完整图像数据或结束标记。", 400, "malformed_image");
	}
	return { width, height };
}

function parseAndValidateJpeg(bytes: Buffer): { width: number; height: number } {
	let pos = 2;
	let width = 0;
	let height = 0;
	let sawSof = false;
	let sawEoi = false;

	while (pos < bytes.length) {
		if (bytes[pos] !== 0xff) {
			throw new AttachmentValidationError("JPEG 标记结构损坏。", 400, "malformed_image");
		}
		while (pos < bytes.length && bytes[pos] === 0xff) {
			pos += 1;
		}
		if (pos >= bytes.length) {
			throw new AttachmentValidationError("JPEG 文件在标记处截断。", 400, "malformed_image");
		}
		const marker = bytes[pos++];
		if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			continue;
		}
		if (marker === 0xd9) {
			sawEoi = true;
			break;
		}
		if (pos + 2 > bytes.length) {
			throw new AttachmentValidationError("JPEG 段长度字段截断。", 400, "malformed_image");
		}
		const segLen = bytes.readUInt16BE(pos);
		if (segLen < 2 || pos + segLen > bytes.length) {
			throw new AttachmentValidationError("JPEG 段长度超出文件边界。", 400, "malformed_image");
		}
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			if (segLen < 7) {
				throw new AttachmentValidationError("JPEG 帧头（SOF）长度非法。", 400, "malformed_image");
			}
			const samplePrecision = bytes[pos + 2];
			if (samplePrecision < 8 || samplePrecision > 16) {
				throw new AttachmentValidationError("JPEG 采样精度无效。", 400, "malformed_image");
			}
			const frameH = bytes.readUInt16BE(pos + 3);
			const frameW = bytes.readUInt16BE(pos + 5);
			if (!sawSof) {
				width = frameW;
				height = frameH;
				sawSof = true;
			}
		}
		if (marker === 0xda) {
			let scan = pos + segLen;
			let foundNextMarker = false;
			while (scan < bytes.length) {
				if (bytes[scan] !== 0xff) {
					scan += 1;
					continue;
				}
				while (scan + 1 < bytes.length && bytes[scan + 1] === 0xff) {
					scan += 1;
				}
				if (scan + 1 >= bytes.length) {
					throw new AttachmentValidationError("JPEG 扫描流被截断。", 400, "malformed_image");
				}
				const nextByte = bytes[scan + 1];
				if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
					scan += 2;
					continue;
				}
				pos = scan;
				foundNextMarker = true;
				break;
			}
			if (!foundNextMarker) {
				throw new AttachmentValidationError("JPEG 缺少结束标记 EOI（文件不完整）。", 400, "malformed_image");
			}
			continue;
		}
		pos += segLen;
	}

	if (!sawSof || !sawEoi) {
		throw new AttachmentValidationError("JPEG 图片缺少帧头或结束标记。", 400, "malformed_image");
	}
	return { width, height };
}

function parseAndValidateWebp(bytes: Buffer): { width: number; height: number } {
	if (bytes.length < 16) {
		throw new AttachmentValidationError("WebP 文件头不完整。", 400, "malformed_image");
	}
	const riffSize = bytes.readUInt32LE(4);
	if (riffSize < 4 || 8 + riffSize > bytes.length) {
		throw new AttachmentValidationError("WebP RIFF 长度越界或文件被截断。", 400, "malformed_image");
	}
	const riffEnd = 8 + riffSize;
	let offset = 12;
	let width = 0;
	let height = 0;
	let sawPayload = false;

	while (offset < riffEnd) {
		if (offset + 8 > riffEnd) {
			throw new AttachmentValidationError("WebP 数据块头截断。", 400, "malformed_image");
		}
		const fourCC = bytes.toString("ascii", offset, offset + 4);
		const chunkSize = bytes.readUInt32LE(offset + 4);
		const dataStart = offset + 8;
		const dataEnd = dataStart + chunkSize;
		if (chunkSize > riffEnd || dataEnd > riffEnd) {
			throw new AttachmentValidationError(`WebP 数据块 ${fourCC} 超出容器边界。`, 400, "malformed_image");
		}
		if (fourCC === "VP8 ") {
			if (chunkSize < 10) {
				throw new AttachmentValidationError("WebP VP8 块过短。", 400, "malformed_image");
			}
			if (
				(bytes[dataStart] & 1) === 0 &&
				bytes[dataStart + 3] === 0x9d &&
				bytes[dataStart + 4] === 0x01 &&
				bytes[dataStart + 5] === 0x2a
			) {
				if (width === 0 || height === 0) {
					width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
					height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
				}
				sawPayload = true;
			} else {
				throw new AttachmentValidationError("WebP VP8 关键帧标识无效。", 400, "malformed_image");
			}
		} else if (fourCC === "VP8L") {
			if (chunkSize < 5 || bytes[dataStart] !== 0x2f) {
				throw new AttachmentValidationError("WebP VP8L 头损坏。", 400, "malformed_image");
			}
			const bits = bytes.readUInt32LE(dataStart + 1);
			if (width === 0 || height === 0) {
				width = (bits & 0x3fff) + 1;
				height = ((bits >>> 14) & 0x3fff) + 1;
			}
			sawPayload = true;
		} else if (fourCC === "VP8X") {
			if (chunkSize < 10) {
				throw new AttachmentValidationError("WebP VP8X 扩展头过短。", 400, "malformed_image");
			}
			width = 1 + bytes.readUIntLE(dataStart + 4, 3);
			height = 1 + bytes.readUIntLE(dataStart + 7, 3);
		} else if (fourCC === "ANMF") {
			sawPayload = true;
		}
		offset = dataEnd + (chunkSize % 2);
	}

	if (!sawPayload || width <= 0 || height <= 0) {
		throw new AttachmentValidationError("WebP 缺少有效图像帧或宽高数据。", 400, "malformed_image");
	}
	return { width, height };
}

export function inspectAndValidateImageBuffer(
	bytes: Buffer,
	declaredMimeType?: string,
	limits?: AttachmentLimits,
): InspectedImageInfo {
	const maxImageBytes = Math.max(1, limits?.maxImageBytes ?? MAX_IMAGE_BYTES);
	const maxMegapixels = Math.max(1, limits?.maxMegapixels ?? MAX_IMAGE_MEGAPIXELS);
	if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
		throw new AttachmentValidationError("图片内容不能为空。", 400, "empty_image");
	}
	if (bytes.length > maxImageBytes) {
		throw new AttachmentValidationError(
			`单张图片大小（${bytes.length} 字节）超出上限（${maxImageBytes} 字节）。`,
			413,
			"image_too_large",
		);
	}

	const normalizedDeclared = normalizeDeclaredMimeType(declaredMimeType);

	let detectedMime: SupportedImageMimeType;
	let width: number;
	let height: number;
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
		detectedMime = "image/png";
		({ width, height } = parseAndValidatePng(bytes));
	} else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		detectedMime = "image/jpeg";
		({ width, height } = parseAndValidateJpeg(bytes));
	} else if (
		bytes.length >= 16 &&
		bytes.toString("ascii", 0, 4) === "RIFF" &&
		bytes.toString("ascii", 8, 12) === "WEBP"
	) {
		detectedMime = "image/webp";
		({ width, height } = parseAndValidateWebp(bytes));
	} else {
		throw new AttachmentValidationError(
			"仅支持 PNG、JPEG、WebP 真实位图文件，不支持的格式或文件头已损坏。",
			400,
			"unsupported_or_malformed_image",
		);
	}

	if (normalizedDeclared && normalizedDeclared !== detectedMime) {
		throw new AttachmentValidationError(
			`声明的文件类型（${normalizedDeclared}）与真实图片签名（${detectedMime}）不匹配。`,
			400,
			"mime_mismatch",
		);
	}

	if (
		!Number.isInteger(width) ||
		!Number.isInteger(height) ||
		width < 1 ||
		height < 1 ||
		width > MAX_IMAGE_DIMENSION ||
		height > MAX_IMAGE_DIMENSION ||
		width * height > maxMegapixels
	) {
		throw new AttachmentValidationError(
			`图片像素尺寸（${width}x${height}）超出上限（最大 ${maxMegapixels} 像素 / 单边 ${MAX_IMAGE_DIMENSION}）。`,
			400,
			"image_dimensions_exceeded",
		);
	}

	const sha256 = createHash("sha256").update(bytes).digest("hex");
	return {
		mimeType: detectedMime,
		width,
		height,
		byteLength: bytes.length,
		sha256,
	};
}

function extForMime(mimeType: SupportedImageMimeType): string {
	if (mimeType === "image/png") return ".png";
	if (mimeType === "image/jpeg") return ".jpg";
	return ".webp";
}

function sanitizeSafeThreadSegment(threadId: string): string {
	if (!/^[A-Za-z0-9._-]+$/u.test(threadId) || threadId === "." || threadId === "..") {
		throw new AttachmentValidationError(`非法的 threadId：${threadId}`, 400, "invalid_thread_id");
	}
	return threadId;
}

function sanitizeOriginalFileName(raw?: string): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = basename(raw.replace(/[\0\r\n]/g, "")).trim();
	if (!clean) return undefined;
	return clean.slice(0, 120);
}

export class ThreadAttachmentStore {
	private readonly attachmentsDir: string;
	private readonly store: SqliteStore;
	private readonly maxImagesPerTurn: number;
	private readonly maxImageBytes: number;
	private readonly maxTurnTotalBytes: number;
	private readonly maxMegapixels: number;

	constructor(attachmentsDir: string, store: SqliteStore, limits?: AttachmentLimits) {
		this.attachmentsDir = resolve(attachmentsDir);
		this.store = store;
		this.maxImagesPerTurn = Math.max(1, limits?.maxImagesPerTurn ?? MAX_IMAGES_PER_TURN);
		this.maxImageBytes = Math.max(1, limits?.maxImageBytes ?? MAX_IMAGE_BYTES);
		this.maxTurnTotalBytes = Math.max(this.maxImageBytes, limits?.maxTurnTotalBytes ?? MAX_TURN_IMAGE_TOTAL_BYTES);
		this.maxMegapixels = Math.max(1, limits?.maxMegapixels ?? MAX_IMAGE_MEGAPIXELS);
		mkdirSync(this.attachmentsDir, { recursive: true });
	}

	private resolveStoredPath(storageRelPath: string): string {
		const normRel = storageRelPath.replaceAll("\\", "/").replace(/^\/+/, "");
		const parts = normRel.split("/").filter(Boolean);
		if (parts.length !== 2 || parts.some((seg) => seg === "." || seg === ".." || !/^[A-Za-z0-9._-]+$/u.test(seg))) {
			throw new AttachmentValidationError("附件存储路径格式非法。", 400, "invalid_storage_path");
		}
		return assertNoSymlinkEscape(this.attachmentsDir, normRel);
	}

	saveUpload(input: {
		threadId: string;
		bytes: Buffer;
		declaredMimeType?: string;
		originalName?: string;
	}): ThreadAttachmentRecord {
		const threadSeg = sanitizeSafeThreadSegment(input.threadId);
		const inspected = inspectAndValidateImageBuffer(input.bytes, input.declaredMimeType, {
			maxImageBytes: this.maxImageBytes,
			maxMegapixels: this.maxMegapixels,
		});
		const attachmentId = `att_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
		const relPath = `${threadSeg}/${attachmentId}${extForMime(inspected.mimeType)}`;
		const threadDir = resolve(this.attachmentsDir, threadSeg);
		mkdirSync(threadDir, { recursive: true });
		assertNoSymlinkEscape(this.attachmentsDir, threadSeg);
		const absPath = this.resolveStoredPath(relPath);
		const tmpPath = `${absPath}.${process.pid}.tmp`;
		writeFileSync(tmpPath, input.bytes);
		renameSync(tmpPath, absPath);

		const now = new Date().toISOString();
		const originalName = sanitizeOriginalFileName(input.originalName);
		try {
			return this.store.saveThreadAttachment({
				attachmentId,
				threadId: input.threadId,
				mimeType: inspected.mimeType,
				width: inspected.width,
				height: inspected.height,
				byteLength: inspected.byteLength,
				sha256: inspected.sha256,
				...(originalName ? { originalName } : {}),
				storageRelPath: relPath,
				createdAt: now,
			});
		} catch (err) {
			try {
				if (existsSync(absPath)) unlinkSync(absPath);
			} catch {
				// Best-effort cleanup after DB error
			}
			throw err;
		}
	}

	readBlob(threadId: string, attachmentId: string): { record: ThreadAttachmentRecord; bytes: Buffer } {
		const row = this.store.getThreadAttachment(threadId, attachmentId);
		if (!row) {
			throw new AttachmentNotFoundError(`Attachment not found in thread ${threadId}: ${attachmentId}`);
		}
		const absPath = this.resolveStoredPath(row.storageRelPath);
		if (!existsSync(absPath)) {
			throw new AttachmentNotFoundError(`Attachment blob missing on disk: ${attachmentId}`);
		}
		const bytes = readFileSync(absPath);
		const { storageRelPath: _ignored, ...record } = row;
		return { record, bytes };
	}

	deleteDraft(threadId: string, attachmentId: string): boolean {
		const existing = this.store.getThreadAttachment(threadId, attachmentId);
		if (!existing) {
			return false;
		}
		if (existing.messageId) {
			throw new AttachmentValidationError("已绑定到消息的图片附件不可删除。", 409, "attachment_in_use");
		}
		const deletedRow = this.store.deleteUnattachedThreadAttachment(threadId, attachmentId);
		if (!deletedRow) {
			const recheck = this.store.getThreadAttachment(threadId, attachmentId);
			if (recheck?.messageId) {
				throw new AttachmentValidationError("已绑定到消息的图片附件不可删除。", 409, "attachment_in_use");
			}
			return false;
		}
		try {
			const absPath = this.resolveStoredPath(deletedRow.storageRelPath);
			if (existsSync(absPath)) {
				unlinkSync(absPath);
			}
		} catch {
			// Best-effort file unlink
		}
		return true;
	}

	prepareForTurn(
		threadId: string,
		attachmentIds: readonly string[],
	): {
		records: ThreadAttachmentRecord[];
		materializeImages: () => ImageContent[];
	} {
		if (!Array.isArray(attachmentIds)) {
			throw new AttachmentValidationError("attachmentIds 必须是数组。", 400, "invalid_attachment_ids");
		}
		if (attachmentIds.length > this.maxImagesPerTurn) {
			throw new AttachmentValidationError(
				`单轮最多附带 ${this.maxImagesPerTurn} 张图片（当前 ${attachmentIds.length} 张）。`,
				400,
				"too_many_images",
			);
		}

		const seen = new Set<string>();
		const storedRows: StoredThreadAttachmentRecord[] = [];
		const absPaths: string[] = [];
		let totalBytes = 0;

		for (const rawId of attachmentIds) {
			if (typeof rawId !== "string" || !rawId.trim()) {
				throw new AttachmentValidationError("附件 ID 不能为空。", 400, "invalid_attachment_ids");
			}
			const id = rawId.trim();
			if (seen.has(id)) {
				throw new AttachmentValidationError(`本轮消息中存在重复的附件 ID：${id}`, 400, "duplicate_attachment");
			}
			seen.add(id);

			const row = this.store.getThreadAttachmentById(id);
			if (!row) {
				throw new AttachmentValidationError(`图片附件不存在：${id}`, 400, "attachment_not_found");
			}
			if (row.threadId !== threadId) {
				throw new AttachmentValidationError(
					`图片附件 ${id} 不属于当前线程 ${threadId}，禁止跨线程引用。`,
					400,
					"attachment_cross_thread",
				);
			}
			if (row.messageId) {
				throw new AttachmentValidationError(
					`图片附件 ${id} 已绑定至历史消息，请重新上传。`,
					400,
					"attachment_already_used",
				);
			}

			const absPath = this.resolveStoredPath(row.storageRelPath);
			if (!existsSync(absPath)) {
				throw new AttachmentValidationError(`图片附件磁盘数据丢失：${id}`, 400, "attachment_missing");
			}
			const st = statSync(absPath);
			if (!st.isFile() || st.size > this.maxImageBytes || st.size !== row.byteLength) {
				throw new AttachmentValidationError(`图片附件 ${id} 大小校验失败或超出单张限制。`, 413, "image_too_large");
			}
			totalBytes += st.size;
			if (totalBytes > this.maxTurnTotalBytes) {
				throw new AttachmentValidationError(
					`单轮附带图片总大小超出 ${this.maxTurnTotalBytes} 字节上限。`,
					413,
					"turn_attachments_too_large",
				);
			}
			storedRows.push(row);
			absPaths.push(absPath);
		}

		const records: ThreadAttachmentRecord[] = storedRows.map(({ storageRelPath: _ignored, ...meta }) => meta);
		return {
			records,
			materializeImages: (): ImageContent[] =>
				storedRows.map((row, idx) => ({
					type: "image",
					mimeType: row.mimeType,
					data: readFileSync(absPaths[idx]!).toString("base64"),
				})),
		};
	}

	cleanupThreadBlobs(threadId: string): void {
		const threadSeg = sanitizeSafeThreadSegment(threadId);
		const threadDir = assertNoSymlinkEscape(this.attachmentsDir, threadSeg);
		if (existsSync(threadDir)) {
			rmSync(threadDir, { recursive: true, force: true });
		}
	}

	pruneAbandonedUploads(maxAgeMs = ABANDONED_ATTACHMENT_TTL_MS): number {
		const cutoffIso = new Date(Date.now() - Math.max(0, maxAgeMs)).toISOString();
		const abandoned = this.store.listAbandonedThreadAttachments(cutoffIso);
		let removed = 0;
		for (const row of abandoned) {
			if (this.store.deleteThreadAttachmentRow(row.attachmentId)) {
				removed += 1;
				try {
					const absPath = this.resolveStoredPath(row.storageRelPath);
					if (existsSync(absPath)) {
						unlinkSync(absPath);
					}
				} catch {
					// Best-effort file cleanup
				}
			}
		}
		return removed;
	}
}
