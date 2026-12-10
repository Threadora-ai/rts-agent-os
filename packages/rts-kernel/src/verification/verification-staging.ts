import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { assertNoSymlinkEscape, normalizeRelativeScope } from "../workspace/path-guard.ts";

export interface VerificationStaging {
	mode: "scoped" | "full";
	copiedFiles: number;
	copiedBytes: number;
	inventoryFiles: number;
}

export function verificationFiles(
	root: string,
	all: string[],
	changes?: readonly string[],
	purpose: "verify" | "preview" = "verify",
): { mode: VerificationStaging["mode"]; files: string[] } {
	const full = { mode: "full" as const, files: all };
	if (!changes || (purpose === "verify" && all.some((f) => /\.(?:spec|test)\.[cm]?js$/i.test(f)))) return full;
	const byName = new Map(all.map((f) => [f.toLowerCase(), f]));
	if (purpose === "verify" && byName.has("package.json")) {
		try {
			const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
			if (pkg.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) return full;
		} catch {
			return full;
		}
	}
	const selected = new Set<string>();
	for (const name of [...changes, "package.json", "tsconfig.json", "jsconfig.json"]) {
		const path = byName.get(normalizeRelativeScope(name).toLowerCase());
		if (path) selected.add(path);
	}
	for (const path of selected) {
		let parent = posix.dirname(path);
		while (parent !== ".") {
			for (const config of ["package.json", "tsconfig.json"]) {
				const nested = posix.join(parent, config);
				if (byName.has(nested.toLowerCase())) selected.add(byName.get(nested.toLowerCase())!);
			}
			parent = posix.dirname(parent);
		}
		if (!/\.(?:html?|svg|css|[cm]?[jt]sx?|json)$/i.test(path)) continue;
		const source = readFileSync(assertNoSymlinkEscape(root, path), "utf8");
		// A dynamic URL, import map or base URL can change which disk files the browser reads.
		if (
			/\b(?:import|require|fetch)\(\s*[^\s'"]|\b(?:srcset\s*=|readFileSync\s*\(|readdirSync\s*\()|<base\b|type\s*=\s*["']importmap|(?:\.src|\.href)\s*=|(?:src|href)\s*=\s*[^\s"']|["']\s*\+\s*[\w$]/i.test(
				source,
			)
		)
			return full;
		const references =
			/(?:\b(?:src|href|poster|data)\s*=\s*|\bfrom\s*|\bimport\s*|\b(?:require|import|fetch|url|new\s+URL|new\s+Worker)\(\s*|@import\s*|["']extends["']\s*:\s*)["']([^"'\n]+)["']|url\(\s*([^\s)'"]+)\s*\)/gi;
		for (const match of source.matchAll(references)) {
			const ref = (match[1] ?? match[2]).split(/[?#]/)[0];
			if (!ref || /^(?:[\w+.-]+:|\/\/)/.test(ref)) continue;
			let decoded: string;
			try {
				decoded = decodeURIComponent(ref);
			} catch {
				continue;
			}
			const candidate = posix.normalize(
				decoded.startsWith("/") ? decoded.slice(1) : posix.join(posix.dirname(path), decoded),
			);
			if (candidate.startsWith("../")) continue;
			const names = [
				candidate,
				...[".js", ".mjs", ".ts", ".tsx", ".json", "/index.js", "/index.ts", "/index.html"].map(
					(s) => candidate + s,
				),
			];
			for (const name of names) {
				const file = byName.get(name.toLowerCase());
				if (file) {
					selected.add(file);
					break;
				}
			}
		}
	}
	return { mode: "scoped", files: [...selected].sort((a, b) => a.localeCompare(b)) };
}

export function stageVerificationFiles(
	root: string,
	dest: string,
	files: readonly string[],
	stats: VerificationStaging,
	signal: AbortSignal,
) {
	mkdirSync(dest, { recursive: true });
	for (const path of files) {
		signal.throwIfAborted();
		const source = assertNoSymlinkEscape(root, path);
		const target = join(dest, path);
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(source, target);
		stats.copiedFiles++;
		stats.copiedBytes += statSync(target).size;
	}
}
