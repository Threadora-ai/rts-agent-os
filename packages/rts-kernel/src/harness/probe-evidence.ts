import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { MAX_IMAGE_BYTES } from "../threads/thread-attachments.ts";

interface Evidence {
	threadId: string;
	probeRunId: string;
	viewport: string;
	filePath: string;
	contentHash: string;
	expiresAt: number;
}
export function probeImageHash(path: string) {
	try {
		const st = lstatSync(path);
		if (st.isFile() && st.size <= MAX_IMAGE_BYTES)
			return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {}
	return undefined;
}
export class ProbeEvidence {
	private readonly entries = new Map<string, Evidence>();
	register(
		threadId: string,
		probeRunId: string,
		viewport: string,
		filePath?: string,
		now = Date.now(),
		expectedHash?: string,
	) {
		if (!filePath) return undefined;
		try {
			const contentHash = probeImageHash(filePath);
			if (!contentHash || (expectedHash && expectedHash !== contentHash)) return undefined;
			let count = 0,
				oldest: string | undefined;
			for (const [id, e] of this.entries) {
				if (e.expiresAt <= now) {
					this.entries.delete(id);
					continue;
				}
				if (e.threadId !== threadId) continue;
				if (
					e.probeRunId === probeRunId &&
					e.viewport === viewport &&
					e.filePath === filePath &&
					e.contentHash === contentHash
				)
					return id;
				oldest ??= id;
				count++;
			}
			if (count >= 256 && oldest) this.entries.delete(oldest);
			while (this.entries.size >= 4096) this.entries.delete(this.entries.keys().next().value!);
			const id = randomUUID();
			this.entries.set(id, { threadId, probeRunId, viewport, filePath, contentHash, expiresAt: now + 1800000 });
			return id;
		} catch {
			return undefined;
		}
	}
	read(threadId: string, id: string, now = Date.now()) {
		const e = this.entries.get(id);
		if (!e || e.threadId !== threadId || e.expiresAt <= now) throw new Error("evidence_not_available");
		const st = lstatSync(e.filePath);
		if (!st.isFile() || st.size > MAX_IMAGE_BYTES) throw new Error("evidence_changed");
		const bytes = readFileSync(e.filePath);
		if (createHash("sha256").update(bytes).digest("hex") !== e.contentHash) throw new Error("evidence_changed");
		return bytes;
	}
	clear(threadId?: string) {
		for (const [id, e] of this.entries) if (!threadId || e.threadId === threadId) this.entries.delete(id);
	}
}
