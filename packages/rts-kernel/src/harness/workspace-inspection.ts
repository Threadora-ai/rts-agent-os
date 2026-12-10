import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { assertNoSymlinkEscape, resolveCandidateToRelativeScope } from "../workspace/path-guard.ts";
import { overlapsProtectedKey } from "./permission-policy.ts";

export interface SliceRequest {
	path: string;
	offset?: number;
	limit?: number;
}

export function inspectionPath(root: string, path: string, protectedKeys: readonly string[]) {
	if (path.split(/[/\\]/).includes("..")) throw new Error("Parent directory traversal rejected");
	const relative = resolveCandidateToRelativeScope(root, path);
	const full = assertNoSymlinkEscape(root, relative, { checkHardLinks: true });
	if (relative === "." || /(?:^|\/)\.git(?:\/|$)/i.test(relative) || overlapsProtectedKey(full, protectedKeys))
		throw new Error("Protected inspection target: " + relative);
	return { relative, full };
}

export async function readBatch(
	root: string,
	requests: readonly SliceRequest[],
	protectedKeys: readonly string[] = [],
	signal?: AbortSignal,
) {
	if (requests.length < 1 || requests.length > 8) throw new Error("read_batch requires 1 to 8 slices");
	const targets = requests.map(({ path, offset = 1, limit = 120 }) => {
		if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1)
			throw new Error("offset and limit must be positive integers");
		return { ...inspectionPath(root, path, protectedKeys), offset, limit };
	});
	// Reserve the JSON headers, SHA-256 and maximum line number widths for every returned slice.
	let bytesLeft = Math.max(
		0,
		24_000 - targets.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t.relative)) + 235, 0),
	);
	const results = [];
	for (const { relative, offset, limit } of targets) {
		signal?.throwIfAborted();
		const hash = createHash("sha256");
		// Earlier slices can take time to hash; recheck the live path before opening this one.
		const input = createReadStream(inspectionPath(root, relative, protectedKeys).full, { signal });
		const reader = createInterface({ input, crlfDelay: Infinity });
		input.on("data", (chunk: Buffer | string) => hash.update(chunk));
		const lines: string[] = [];
		let totalLines = 0;
		let clipped = false;
		try {
			for await (const line of reader) {
				totalLines++;
				if (totalLines < offset || totalLines - offset >= limit || clipped) continue;
				const prefix = "L" + totalLines + ": ";
				const formatted = prefix + line;
				const size = Buffer.byteLength(formatted) + (lines.length ? 1 : 0);
				if (size <= bytesLeft) {
					lines.push(formatted);
					bytesLeft -= size;
				} else {
					const available = bytesLeft - (lines.length ? 1 : 0);
					if (available >= prefix.length) {
						const partial = Buffer.from(formatted.slice(0, available)).subarray(0, available);
						lines.push(new TextDecoder().decode(partial, { stream: true }));
					}
					bytesLeft = 0;
					clipped = true;
				}
			}
		} finally {
			reader.close();
			input.destroy();
		}
		results.push({
			path: relative,
			startLine: offset,
			endLine: offset + lines.length - 1,
			totalLines,
			truncated: clipped || totalLines >= offset + limit,
			contentHash: hash.digest("hex"),
			numberedText: lines.join("\n"),
		});
	}
	return results;
}

// Compact model-facing headers; the SDK details retain all seven named fields.
export function formatBatchSlice(slice: Awaited<ReturnType<typeof readBatch>>[number]): string {
	return `${slice.path} L${slice.startLine}-${slice.endLine}/${slice.totalLines}${slice.truncated ? " truncated" : ""} contentHash=${slice.contentHash}\n${slice.numberedText}`;
}

// Called under the same writer lock as the failed SDK edit.
export function explainEditMismatch(fullPath: string, oldText: string, message: string): string {
	const bytes = readFileSync(fullPath);
	const contentHash = createHash("sha256").update(bytes).digest("hex");
	const lines = bytes
		.toString("utf8")
		.replace(/^\uFEFF/, "")
		.split(/\r\n?|\n/);
	const normalize = (value: string) =>
		value
			.normalize("NFKC")
			.replace(/[\u2018-\u201B]/g, "'")
			.replace(/[\u201C-\u201F]/g, '"')
			.replace(/[\u2010-\u2015\u2212]/g, "-")
			.replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ")
			.trimEnd();
	const needle = oldText.split(/\r\n?|\n/);
	const hits: number[] = [];
	if (/occurrences/.test(message)) {
		const source = lines.map(normalize).join("\n");
		const query = needle.map(normalize).join("\n");
		let line = 1;
		let prev = 0;
		for (let pos = query ? source.indexOf(query) : -1; pos >= 0; pos = source.indexOf(query, pos + query.length)) {
			for (let i = prev; i < pos; i++) if (source[i] === "\n") line++;
			hits.push(line);
			prev = pos;
		}
	}
	const words = new Set(
		(needle.find((v) => v.trim()) ?? "")
			.trim()
			.split(/[^\p{L}\p{N}_$]+/u)
			.filter(Boolean),
	);
	let best = 0;
	let score = -1;
	for (let i = 0; i < lines.length && !hits.length; i++) {
		const tokens = new Set(
			lines[i]
				.trim()
				.split(/[^\p{L}\p{N}_$]+/u)
				.filter(Boolean),
		);
		const common = [...words].filter((w) => tokens.has(w)).length;
		const rank = common / Math.max(1, words.size + tokens.size - common);
		if (rank > score) {
			best = i;
			score = rank;
		}
	}
	if (hits.length) best = hits[0] - 1;
	const from = Math.max(0, best - 12);
	return [
		message,
		"contentHash=" + contentHash,
		...(hits.length ? ["Matching starts: " + hits.map((n) => "L" + n).join(", ")] : []),
		...lines.slice(from, best + 13).map((v, i) => "L" + (from + i + 1) + ": " + v.slice(0, 600)),
	].join("\n");
}
