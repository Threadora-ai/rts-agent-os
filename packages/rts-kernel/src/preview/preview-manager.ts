import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import type { PreviewState } from "../contracts/types.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import type { EventEmitterFn } from "../workspace/mine-leases.ts";
import { assertNoSymlinkEscape, resolveCandidateToRelativeScope } from "../workspace/path-guard.ts";

const EXCLUDED_DIRS = new Set([".git", "node_modules"]);
const BLOCKED_FILES = new Set([".rts-campaign.json"]);

const MIME_TYPES: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".svg": "image/svg+xml; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
};

interface ActivePreview {
	server: Server;
	state: PreviewState;
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
	if (!hostHeader) return true;
	const hostname = hostHeader.replace(/:\d+$/, "").toLowerCase();
	return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

function listPreviewableFiles(rootDir: string): string[] {
	if (!existsSync(rootDir)) return [];
	const files: string[] = [];
	const walk = (relPrefix: string): void => {
		const dir = relPrefix ? join(rootDir, relPrefix) : rootDir;
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (EXCLUDED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
			const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (BLOCKED_FILES.has(relPath)) continue;
			if (entry.isDirectory()) {
				walk(relPath);
			} else if (entry.isFile()) {
				files.push(relPath);
			}
		}
	};
	walk("");
	return files;
}

function resolveDefaultEntry(workspaceDir: string, requestedEntry?: string): string | undefined {
	if (requestedEntry?.trim()) {
		const normalized = resolveCandidateToRelativeScope(workspaceDir, requestedEntry);
		if (
			normalized !== "." &&
			!normalized.startsWith(".git") &&
			!BLOCKED_FILES.has(normalized) &&
			existsSync(join(workspaceDir, normalized))
		) {
			return normalized;
		}
	}
	const candidates = ["index.html", "public/index.html", "src/ui/index.html", "dist/index.html"];
	for (const candidate of candidates) {
		if (existsSync(join(workspaceDir, candidate))) {
			return candidate;
		}
	}
	const files = listPreviewableFiles(workspaceDir);
	return files.find((f) => f.toLowerCase().endsWith(".html") || f.toLowerCase().endsWith(".htm"));
}

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function renderDirectoryHtml(campaignId: string, files: readonly string[]): string {
	const items =
		files.length > 0
			? files.map((f) => `<li><a href="/${encodeURI(f)}">${escapeHtml(f)}</a></li>`).join("\n")
			: "<li>No deliverable files yet.</li>";
	return [
		"<!doctype html>",
		'<html lang="en"><head><meta charset="utf-8">',
		`<title>RTS Preview - ${escapeHtml(campaignId)}</title>`,
		"<style>body{font-family:system-ui,sans-serif;background:#0b1120;color:#e2e8f0;padding:24px}a{color:#38bdf8}</style>",
		"</head><body>",
		`<h1>Workspace Preview (${escapeHtml(campaignId)})</h1>`,
		`<ul>${items}</ul>`,
		"</body></html>",
	].join("\n");
}

export class PreviewManager {
	private readonly store: SqliteStore;
	private readonly onEvent?: EventEmitterFn;
	private readonly previews = new Map<string, ActivePreview>();

	constructor(store: SqliteStore, onEvent?: EventEmitterFn) {
		this.store = store;
		this.onEvent = onEvent;
	}

	private emitPreviewState(state: PreviewState): void {
		if (!this.store.getCampaign(state.campaignId)) return;
		const env = this.store.appendEvent(state.campaignId, "preview.changed", { preview: state });
		this.onEvent?.(env);
	}

	getPreviewState(campaignId: string): PreviewState {
		return this.previews.get(campaignId)?.state ?? { campaignId, running: false };
	}

	async startPreview(campaignId: string, entryPath?: string): Promise<PreviewState> {
		const campaign = this.store.getCampaign(campaignId);
		if (!campaign) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		return this.startDirectoryPreview(campaignId, campaign.workspaceDir, entryPath, true);
	}

	async startDirectoryPreview(
		ownerId: string,
		workspaceDir: string,
		entryPath?: string,
		emitCampaignEvent = false,
		allowLocalFetch = false,
	): Promise<PreviewState> {
		if (this.previews.has(ownerId)) {
			await this.stopPreview(ownerId, false);
		}

		const resolvedEntry = resolveDefaultEntry(workspaceDir, entryPath);
		const server = createServer((req, res) => {
			if (!isLoopbackHost(req.headers.host)) {
				res.statusCode = 403;
				res.end("Forbidden host");
				return;
			}
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Cache-Control", "no-store");
			res.setHeader(
				"Content-Security-Policy",
				`default-src 'self' 'unsafe-inline' data: blob:; connect-src ${allowLocalFetch ? "'self'" : "'none'"}; form-action 'none'; base-uri 'self'`,
			);

			const method = req.method ?? "GET";
			if (method !== "GET" && method !== "HEAD") {
				res.statusCode = 405;
				res.end("Method not allowed");
				return;
			}

			try {
				const url = new URL(req.url ?? "/", "http://127.0.0.1");
				const decodedPath = decodeURIComponent(url.pathname);
				let targetRel = decodedPath === "/" || decodedPath === "" ? (resolvedEntry ?? "") : decodedPath.slice(1);

				if (!targetRel) {
					const files = listPreviewableFiles(workspaceDir);
					res.statusCode = 200;
					res.setHeader("Content-Type", "text/html; charset=utf-8");
					res.end(method === "HEAD" ? undefined : renderDirectoryHtml(ownerId, files));
					return;
				}

				targetRel = resolveCandidateToRelativeScope(workspaceDir, targetRel);
				if (targetRel === ".") {
					const files = listPreviewableFiles(workspaceDir);
					res.statusCode = 200;
					res.setHeader("Content-Type", "text/html; charset=utf-8");
					res.end(method === "HEAD" ? undefined : renderDirectoryHtml(ownerId, files));
					return;
				}
				if (
					targetRel === ".git" ||
					targetRel.startsWith(".git/") ||
					targetRel === "node_modules" ||
					targetRel.startsWith("node_modules/") ||
					BLOCKED_FILES.has(targetRel)
				) {
					res.statusCode = 403;
					res.end("Forbidden path");
					return;
				}

				const safeFullPath = assertNoSymlinkEscape(workspaceDir, targetRel);
				if (!existsSync(safeFullPath)) {
					res.statusCode = 404;
					res.end("Not found");
					return;
				}

				let filePathToServe = safeFullPath;
				let relToServe = targetRel;
				const st = statSync(filePathToServe);
				if (st.isDirectory()) {
					const nestedIndex = resolveDefaultEntry(filePathToServe);
					if (!nestedIndex) {
						res.statusCode = 404;
						res.end("Directory index not found");
						return;
					}
					relToServe = `${targetRel}/${nestedIndex}`;
					filePathToServe = assertNoSymlinkEscape(workspaceDir, relToServe);
				}

				const ext = extname(relToServe).toLowerCase();
				const mime = MIME_TYPES[ext] ?? "application/octet-stream";
				const body = readFileSync(filePathToServe);
				res.statusCode = 200;
				res.setHeader("Content-Type", mime);
				res.end(method === "HEAD" ? undefined : body);
			} catch {
				res.statusCode = 400;
				res.end("Invalid request path");
			}
		});

		await new Promise<void>((resolveReady, rejectReady) => {
			server.once("error", rejectReady);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", rejectReady);
				resolveReady();
			});
		});

		const addr = server.address() as AddressInfo;
		const state: PreviewState = {
			campaignId: ownerId,
			running: true,
			port: addr.port,
			url: `http://127.0.0.1:${addr.port}/`,
			...(resolvedEntry ? { entryPath: resolvedEntry } : {}),
			startedAt: new Date().toISOString(),
		};

		this.previews.set(ownerId, { server, state });
		if (emitCampaignEvent) {
			this.emitPreviewState(state);
		}
		return state;
	}

	async stopPreview(campaignId: string, emitEvent = true): Promise<PreviewState> {
		const active = this.previews.get(campaignId);
		if (active) {
			this.previews.delete(campaignId);
			await new Promise<void>((resolveClose) => {
				active.server.closeAllConnections?.();
				active.server.close(() => resolveClose());
			});
		}
		const state: PreviewState = { campaignId, running: false };
		if (emitEvent) {
			this.emitPreviewState(state);
		}
		return state;
	}

	async closeAll(): Promise<void> {
		const ids = [...this.previews.keys()];
		for (const id of ids) {
			await this.stopPreview(id, false);
		}
	}
}
