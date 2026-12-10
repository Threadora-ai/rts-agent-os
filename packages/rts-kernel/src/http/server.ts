import { timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { BarracksRegistry } from "../barracks/registry.ts";
import type { CampaignEventLog } from "../campaign-event-log.ts";
import type {
	CampaignRecord,
	CampaignSnapshot,
	ConversationRecord,
	ConversationSnapshot,
	PermissionLevel,
	RuntimeModelSettings,
	ThinkingLevel,
	ThreadRecord,
	ThreadRedBlueState,
	ThreadRedBlueStatus,
	ThreadTurnInput,
} from "../contracts/types.ts";
import { parseRedFocusAreas } from "../contracts/types.ts";
import type { ConversationEventLog } from "../conversation-event-log.ts";
import type { EcosystemRegistry } from "../ecosystem/ecosystem-registry.ts";
import type { EcosystemStore } from "../ecosystem/ecosystem-store.ts";
import { BundleImportError, importEcosystemBundle } from "../ecosystem/import-bundle.ts";
import { type CommanderDecisionGate, DecisionConflictError, DecisionNotFoundError } from "../gate/decision-gate.ts";
import {
	type CreateThreadInput,
	ThreadBusyError,
	ThreadCompactionError,
	ThreadNotFoundError,
	type ThreadRuntime,
	type UpdateThreadConfigInput,
} from "../harness/thread-runtime.ts";
import {
	CampaignBusyError,
	type CampaignCoordinator,
	type CreateCampaignInput,
} from "../orchestrator/campaign-coordinator.ts";
import type { PreviewManager } from "../preview/preview-manager.ts";
import { BUILTIN_PROVIDER_PRESETS, type RuntimeKeyStore, resolveCustomThinkingMetadata } from "../providers/presets.ts";
import { ApprovalConflictError, type SqliteStore } from "../state/sqlite-store.ts";
import {
	AttachmentNotFoundError,
	AttachmentValidationError,
	MAX_IMAGE_BYTES,
	ModelVisionUnsupportedError,
} from "../threads/thread-attachments.ts";
import { TurnRewindConflictError, TurnRewindError } from "../threads/turn-checkpoints.ts";
import { verifyCliAdapterCapability } from "../workers/mcp-cli-adapters.ts";
import { CampaignApplyConflictError } from "../workspace/campaign-baseline.ts";
import { CampaignMountTransactionError } from "../workspace/campaign-mount-transaction.ts";
import {
	assertNoSymlinkEscape,
	canonicalComparePath,
	resolveCandidateToRelativeScope,
} from "../workspace/path-guard.ts";
import type { WorkspacePublisher } from "../workspace/publisher.ts";
import { WorkspaceApplyConflictError } from "../workspace/workspace-mounts.ts";

export interface ControlPlaneDependencies {
	store: SqliteStore;
	publisher: WorkspacePublisher;
	barracks: BarracksRegistry;
	keyStore: RuntimeKeyStore;
	coordinator: CampaignCoordinator;
	campaignEventLog?: CampaignEventLog;
	conversationEventLog?: ConversationEventLog;
	threadRuntime?: ThreadRuntime;
	decisionGate?: CommanderDecisionGate;
	previewManager?: PreviewManager;
	ecosystemRegistry?: EcosystemRegistry;
	ecosystemStore?: EcosystemStore;
	bundlesRoot?: string;
}

export interface ControlPlaneServerHandle {
	server: Server;
	wss: WebSocketServer;
	port: number;
	baseUrl: string;
	wsBaseUrl: string;
	close(): Promise<void>;
}

function nullableSetting(value: unknown): string | null | undefined {
	return value === null ? null : typeof value === "string" ? value.trim() || null : undefined;
}

function thinkingSetting(value: unknown): ThinkingLevel | null | undefined {
	if (value === null || value === "") return null;
	if (typeof value !== "string") return undefined;
	switch (value) {
		case "off":
		case "minimal":
		case "low":
		case "medium":
		case "high":
		case "xhigh":
			return value;
		default:
			return undefined;
	}
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
	if (!hostHeader) return false;
	const hostname = hostHeader.replace(/:\d+$/, "").toLowerCase();
	return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

function isAllowedOrigin(originHeader: string | undefined, allowedOrigins?: readonly string[]): boolean {
	if (!originHeader) return true;
	if (allowedOrigins && allowedOrigins.length > 0) {
		return allowedOrigins.includes(originHeader);
	}
	try {
		const url = new URL(originHeader);
		return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
	} catch {
		return false;
	}
}

function tokensMatch(expected: string, actual: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(actual, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function isRequestAuthorized(req: IncomingMessage, authToken: string | undefined, queryToken?: string | null): boolean {
	if (!authToken) return true;
	const authHeader = req.headers.authorization;
	if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
		return tokensMatch(authToken, authHeader.slice("Bearer ".length).trim());
	}
	if (typeof queryToken === "string" && queryToken.length > 0) {
		return tokensMatch(authToken, queryToken);
	}
	return false;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
	const json = JSON.stringify(body);
	res.statusCode = statusCode;
	res.setHeader("Content-Type", "application/json; charset=utf-8");
	res.end(json);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buf.length;
		if (totalBytes > 2 * 1024 * 1024) {
			throw new Error("Request body exceeds 2 MiB limit");
		}
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) return {};
	const parsed = JSON.parse(raw) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("JSON body must be an object");
	}
	return parsed as Record<string, unknown>;
}

async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
	const rawContentLength = req.headers["content-length"];
	const hardDrainCap = Math.max(maxBytes * 4, maxBytes + 1024 * 1024);
	let exceededBytes: number | undefined;
	if (typeof rawContentLength === "string" && rawContentLength.trim()) {
		const declaredLen = Number(rawContentLength.trim());
		if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
			exceededBytes = declaredLen;
			if (declaredLen > hardDrainCap) {
				req.resume();
				throw new AttachmentValidationError(
					`单张图片大小（${declaredLen} 字节）超出上限（${maxBytes} 字节）。`,
					413,
					"image_too_large",
				);
			}
		}
	}
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buf.length;
		if (totalBytes > maxBytes || exceededBytes !== undefined) {
			chunks.length = 0;
			if (totalBytes > hardDrainCap) {
				req.destroy();
				throw new AttachmentValidationError(`单张图片大小超出上限（${maxBytes} 字节）。`, 413, "image_too_large");
			}
			continue;
		}
		chunks.push(buf);
	}
	if (exceededBytes !== undefined || totalBytes > maxBytes) {
		const reported = exceededBytes ?? totalBytes;
		throw new AttachmentValidationError(
			`单张图片大小（${reported} 字节）超出上限（${maxBytes} 字节）。`,
			413,
			"image_too_large",
		);
	}
	return Buffer.concat(chunks);
}

function decodeAttachmentNameHeader(
	rawHeader: string | string[] | undefined,
	queryParam: string | null,
): string | undefined {
	const candidate = Array.isArray(rawHeader) ? rawHeader[0] : (rawHeader ?? queryParam ?? "");
	const trimmed = candidate.trim();
	if (!trimmed) return undefined;
	try {
		return decodeURIComponent(trimmed);
	} catch {
		return trimmed;
	}
}

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
};

function tryServeStaticWeb(webStaticDir: string, pathname: string, method: string, res: ServerResponse): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	const decoded = decodeURIComponent(pathname);
	const rawRel = decoded === "/" || decoded === "" ? "index.html" : decoded.slice(1);

	let candidateRel: string;
	let fullPath: string;
	try {
		candidateRel = resolveCandidateToRelativeScope(webStaticDir, rawRel);
		if (candidateRel === ".") candidateRel = "index.html";
		fullPath = assertNoSymlinkEscape(webStaticDir, candidateRel);
	} catch {
		return false;
	}

	if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
		if (!extname(candidateRel)) {
			const fallbackPath = join(webStaticDir, "index.html");
			if (existsSync(fallbackPath) && statSync(fallbackPath).isFile()) {
				fullPath = fallbackPath;
				candidateRel = "index.html";
			} else {
				return false;
			}
		} else {
			return false;
		}
	}

	const ext = extname(candidateRel).toLowerCase();
	res.statusCode = 200;
	res.setHeader("Content-Type", STATIC_MIME_TYPES[ext] ?? "application/octet-stream");
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.end(method === "HEAD" ? undefined : readFileSync(fullPath));
	return true;
}

export interface KernelReleaseInfo {
	version?: string;
	commit?: string;
	electronMajor?: number;
	kernelNodeMajor?: number;
	packaged?: boolean;
	artifactDigest?: string;
}

export async function startControlPlaneServer(
	deps: ControlPlaneDependencies,
	options?: {
		host?: string;
		port?: number;
		webStaticDir?: string;
		authToken?: string;
		allowedOrigins?: string[];
		releaseInfo?: KernelReleaseInfo;
	},
): Promise<ControlPlaneServerHandle> {
	const host = options?.host ?? "127.0.0.1";
	const port = options?.port ?? 0;
	const webStaticDir = options?.webStaticDir ? resolve(options.webStaticDir) : undefined;
	const authToken = options?.authToken?.trim() || undefined;
	const allowedOrigins = options?.allowedOrigins;

	const campaignEventLog = deps.campaignEventLog ?? deps.coordinator.getEventLog();
	const activeThreadSubscriptions = new Set<() => void>();
	const activeCampaignSubscriptions = new Set<() => void>();
	const activeConversationSubscriptions = new Set<() => void>();

	const threadToConversationRecord = (thr: ThreadRecord): ConversationRecord => ({
		conversationId: thr.threadId,
		originKind: "thread",
		workspaceId: thr.workspaceId,
		title: thr.title,
		status: thr.status,
		sandboxMode: thr.sandboxMode,
		mainProviderId: thr.mainProviderId,
		mainModelId: thr.mainModelId,
		createdAt: thr.createdAt,
		updatedAt: thr.updatedAt,
	});

	const campaignToConversationRecord = (cmp: CampaignRecord): ConversationRecord => ({
		conversationId: cmp.id,
		originKind: "campaign",
		workspaceId: (cmp.source?.kind === "mount" ? cmp.source.workspaceId : cmp.workspaceId) ?? "",
		title: cmp.goal,
		status: cmp.status,
		mainProviderId: cmp.defaultProviderId,
		mainModelId: cmp.defaultModelId,
		createdAt: cmp.createdAt,
		updatedAt: cmp.updatedAt,
	});

	const buildCampaignRedBlueState = (campaignSnapshot: CampaignSnapshot): ThreadRedBlueState => {
		const cid = campaignSnapshot.campaignId;
		const checkRuns = deps.store.listRedBlueCheckRuns(cid);
		const findings = deps.store.listFindings(cid);
		const messages = deps.store.listRedBlueMessages(cid);
		const openBlocking = findings.filter((f) => f.status === "open" && (f.severity === "P0" || f.severity === "P1"));
		const running = campaignSnapshot.campaign.status === "verifying" || checkRuns.some((c) => c.status === "running");
		const status: ThreadRedBlueStatus = running
			? "running"
			: openBlocking.length > 0
				? "issues_found"
				: findings.length > 0 || checkRuns.length > 0
					? "passed"
					: "idle";
		return {
			conversationId: cid,
			enabled: campaignSnapshot.campaign.status === "verifying" || checkRuns.length > 0 || findings.length > 0,
			status,
			currentRevision: campaignSnapshot.campaign.revision,
			lastReviewedRevision: checkRuns[checkRuns.length - 1]?.revision ?? 0,
			round: checkRuns[checkRuns.length - 1]?.round ?? 0,
			hasReviewableChanges: campaignSnapshot.campaign.revision > 0 || findings.length > 0,
			checkRuns,
			findings,
			messages,
			updatedAt: campaignSnapshot.campaign.updatedAt,
		};
	};

	const buildConversationSnapshot = (conversationId: string): ConversationSnapshot | undefined => {
		if (deps.store.getThread(conversationId) && deps.threadRuntime) {
			const threadSnapshot = deps.threadRuntime.getThreadSnapshot(conversationId);
			if (!threadSnapshot) return undefined;
			const preview = deps.previewManager?.getPreviewState(conversationId);
			const convCursor = deps.store.getConversationEventCursor(conversationId);
			return {
				conversation: threadToConversationRecord(threadSnapshot.thread),
				workspace: threadSnapshot.workspace,
				thread: threadSnapshot.thread,
				messages: threadSnapshot.messages,
				diff: threadSnapshot.diff,
				approvals: threadSnapshot.approvals,
				pendingQuestions: threadSnapshot.pendingQuestions,
				checkpoints: threadSnapshot.checkpoints ?? [],
				pendingRewindConflict: threadSnapshot.pendingRewindConflict ?? null,
				...(preview ? { preview } : {}),
				...(threadSnapshot.redBlue ? { redBlue: threadSnapshot.redBlue } : {}),
				...(threadSnapshot.activePlan !== undefined ? { activePlan: threadSnapshot.activePlan } : {}),
				lastSeq: convCursor.latestSeq,
			};
		}
		if (deps.store.getCampaign(conversationId)) {
			const campaignSnapshot = deps.coordinator.getSnapshot(conversationId);
			if (!campaignSnapshot) return undefined;
			if (deps.previewManager) {
				campaignSnapshot.preview = deps.previewManager.getPreviewState(conversationId);
			}
			const workspaceId =
				campaignSnapshot.campaign.source?.kind === "mount"
					? campaignSnapshot.campaign.source.workspaceId
					: campaignSnapshot.campaign.workspaceId;
			const workspace = workspaceId ? deps.store.getWorkspace(workspaceId) : undefined;
			const convCursor = deps.store.getConversationEventCursor(conversationId);
			return {
				conversation: campaignToConversationRecord(campaignSnapshot.campaign),
				...(workspace ? { workspace } : {}),
				messages: [],
				diff: deps.coordinator.getStructuredDiff(conversationId),
				approvals: [],
				checkpoints: [],
				...(campaignSnapshot.preview ? { preview: campaignSnapshot.preview } : {}),
				redBlue: buildCampaignRedBlueState(campaignSnapshot),
				campaignSnapshot,
				lastSeq: convCursor.latestSeq,
			};
		}
		return undefined;
	};

	const serveCampaignSnapshot = (campaignId: string, res: ServerResponse): void => {
		const snapshot = deps.coordinator.getSnapshot(campaignId);
		if (!snapshot) {
			sendJson(res, 404, { error: "Campaign not found" });
			return;
		}
		if (deps.previewManager) {
			snapshot.preview = deps.previewManager.getPreviewState(campaignId);
		}
		sendJson(res, 200, snapshot);
	};

	const server = createServer(async (req, res) => {
		if (!isLoopbackHost(req.headers.host) || !isAllowedOrigin(req.headers.origin, allowedOrigins)) {
			sendJson(res, 403, { error: "Forbidden host or origin" });
			return;
		}
		if (req.headers.origin) {
			res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
			res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
			res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-RTS-Attachment-Name");
		}
		if (req.method === "OPTIONS") {
			res.statusCode = 204;
			res.end();
			return;
		}

		try {
			const url = new URL(req.url ?? "/", `http://${host}`);
			const pathname = url.pathname;
			const method = req.method ?? "GET";

			if (method === "GET" && pathname === "/v1/health") {
				const nodeVersion = process.versions.node;
				const kernelNodeMajor = Number.parseInt(nodeVersion.split(".")[0] ?? "0", 10) || 0;
				const electronVersion = (process.versions as Record<string, string | undefined>).electron;
				const runtimeElectronMajor = electronVersion
					? Number.parseInt(electronVersion.split(".")[0] ?? "0", 10) || undefined
					: undefined;
				const effectiveElectronMajor = runtimeElectronMajor ?? options?.releaseInfo?.electronMajor;
				sendJson(res, 200, {
					ok: true,
					service: "rts-kernel",
					version: options?.releaseInfo?.version ?? "0.1.0-beta.1",
					...(options?.releaseInfo?.commit ? { commit: options.releaseInfo.commit } : {}),
					nodeVersion,
					kernelNodeMajor,
					...(electronVersion ? { electronVersion } : {}),
					...(effectiveElectronMajor !== undefined ? { electronMajor: effectiveElectronMajor } : {}),
					packaged: Boolean(options?.releaseInfo?.packaged),
					...(options?.releaseInfo?.artifactDigest ? { artifactDigest: options.releaseInfo.artifactDigest } : {}),
					requiresAuth: Boolean(authToken),
				});
				return;
			}

			if (pathname.startsWith("/v1/") && !isRequestAuthorized(req, authToken)) {
				sendJson(res, 401, { error: "Unauthorized" });
				return;
			}

			if (method === "GET" && pathname === "/v1/registry") {
				sendJson(res, 200, {
					members: deps.barracks.listMembers(),
					providerPresets: Object.values(BUILTIN_PROVIDER_PRESETS),
					providerAuthStatus: deps.keyStore.listConfiguredStatus(),
					customProviders: deps.keyStore.listCustomProviders().map((cp) => ({
						providerId: cp.providerId,
						name: cp.name ?? cp.providerId,
						baseUrl: cp.baseUrl,
						modelId: cp.modelId,
						modelName: cp.modelName ?? cp.modelId,
						reasoning: resolveCustomThinkingMetadata(cp.providerId, cp.modelId, cp).reasoning,
						supportsXhigh: Boolean(resolveCustomThinkingMetadata(cp.providerId, cp.modelId, cp).thinkingLevelMap),
						supportsImages: Boolean(cp.supportsImages || cp.input?.includes("image")),
						input: cp.input ?? ["text"],
					})),
				});
				return;
			}

			if (method === "POST" && pathname === "/v1/registry/members") {
				const body = await readJsonBody(req);
				const member = deps.barracks.upsertMember(body);
				sendJson(res, 200, { member });
				return;
			}

			const deleteMemberMatch = pathname.match(/^\/v1\/registry\/members\/([^/]+)$/);
			if (method === "DELETE" && deleteMemberMatch) {
				const removed = deps.barracks.removeMember(decodeURIComponent(deleteMemberMatch[1]));
				sendJson(res, removed ? 200 : 404, { removed });
				return;
			}

			if (method === "GET" && pathname === "/v1/registry/presets/export") {
				const format = url.searchParams.get("format") === "yaml" ? "yaml" : "json";
				const content = deps.barracks.exportPreset(format);
				sendJson(res, 200, { format, content });
				return;
			}

			if (method === "POST" && pathname === "/v1/registry/presets/import") {
				const body = await readJsonBody(req);
				const format = body.format === "yaml" ? "yaml" : "json";
				const content = String(body.content ?? "");
				const preset = deps.barracks.importPreset(content, format);
				sendJson(res, 200, { preset });
				return;
			}

			if (method === "POST" && pathname === "/v1/registry/reset") {
				const body = await readJsonBody(req);
				const defaultProviderId =
					typeof body.defaultProviderId === "string" && body.defaultProviderId.trim()
						? body.defaultProviderId.trim()
						: "deepseek";
				const defaultModelId =
					typeof body.defaultModelId === "string" && body.defaultModelId.trim()
						? body.defaultModelId.trim()
						: "deepseek-chat";
				const members = deps.barracks.resetDefaults(defaultProviderId, defaultModelId);
				sendJson(res, 200, { members });
				return;
			}

			if (method === "POST" && pathname === "/v1/registry/cli-check") {
				const body = await readJsonBody(req);
				const cliCommand = String(body.cliCommand ?? "").trim();
				const result = verifyCliAdapterCapability(cliCommand);
				sendJson(res, 200, result);
				return;
			}

			if (method === "POST" && pathname === "/v1/providers/keys") {
				const body = await readJsonBody(req);
				const providerId = String(body.providerId ?? "").trim();
				if (!providerId) {
					sendJson(res, 400, { error: "providerId is required" });
					return;
				}
				if (
					typeof body.baseUrl === "string" &&
					body.baseUrl.trim() &&
					typeof body.modelId === "string" &&
					body.modelId.trim()
				) {
					const bodySupportsImages =
						typeof body.supportsImages === "boolean"
							? body.supportsImages
							: Array.isArray(body.input)
								? body.input.includes("image")
								: false;
					deps.keyStore.registerCustomProvider({
						providerId,
						name: typeof body.name === "string" ? body.name : providerId,
						baseUrl: body.baseUrl.trim(),
						modelId: body.modelId.trim(),
						reasoning: typeof body.reasoning === "boolean" ? body.reasoning : undefined,
						supportsXhigh: typeof body.supportsXhigh === "boolean" ? body.supportsXhigh : undefined,
						supportsImages: bodySupportsImages,
						input: bodySupportsImages ? ["text", "image"] : ["text"],
						apiKeyEnvVar: typeof body.apiKeyEnvVar === "string" ? body.apiKeyEnvVar : undefined,
					});
					deps.threadRuntime?.invalidateAllIdleSessions();
				}
				if (typeof body.apiKey === "string" && body.apiKey.trim()) {
					deps.keyStore.setApiKey(providerId, body.apiKey);
				}
				sendJson(res, 200, { ok: true, providers: deps.keyStore.listConfiguredStatus() });
				return;
			}

			const deleteKeyMatch = pathname.match(/^\/v1\/providers\/keys\/([^/]+)$/);
			if (method === "DELETE" && deleteKeyMatch) {
				const providerId = decodeURIComponent(deleteKeyMatch[1]);
				deps.keyStore.deleteApiKey(providerId);
				deps.keyStore.deleteCustomProvider(providerId);
				deps.threadRuntime?.invalidateAllIdleSessions();
				sendJson(res, 200, { ok: true, providers: deps.keyStore.listConfiguredStatus() });
				return;
			}

			// -----------------------------------------------------------------
			// Milestone 1: Workspaces & Persistent Multi-Turn Threads
			// -----------------------------------------------------------------
			if (method === "GET" && pathname === "/v1/workspaces") {
				sendJson(res, 200, { workspaces: deps.store.listWorkspaces() });
				return;
			}

			if (method === "POST" && pathname === "/v1/workspaces") {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const rootPath = String(body.rootPath ?? "").trim();
				if (!rootPath) {
					sendJson(res, 400, { error: "rootPath is required" });
					return;
				}
				const workspace = deps.threadRuntime.mountWorkspace(rootPath);
				sendJson(res, 201, { workspace });
				return;
			}

			const wsBuildingsMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/buildings$/);
			if (method === "GET" && wsBuildingsMatch) {
				const workspaceId = decodeURIComponent(wsBuildingsMatch[1]);
				if (!deps.store.getWorkspace(workspaceId)) {
					sendJson(res, 404, { error: "Workspace not found" });
					return;
				}
				sendJson(res, 200, {
					workspaceId,
					buildings: deps.store.listProjectBuildings(workspaceId),
				});
				return;
			}

			const wsRulesMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/approval-rules$/);
			if (method === "GET" && wsRulesMatch) {
				const workspaceId = decodeURIComponent(wsRulesMatch[1]);
				if (!deps.store.getWorkspace(workspaceId)) {
					sendJson(res, 404, { error: "Workspace not found" });
					return;
				}
				sendJson(res, 200, {
					workspaceId,
					rules: deps.store.listApprovalRules(workspaceId),
				});
				return;
			}

			const wsEcosystemMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/ecosystem$/);
			if (method === "GET" && wsEcosystemMatch) {
				const workspaceId = decodeURIComponent(wsEcosystemMatch[1]);
				const ws = deps.store.getWorkspace(workspaceId);
				if (!ws) {
					sendJson(res, 404, { error: "Workspace not found" });
					return;
				}
				if (!deps.ecosystemRegistry || !deps.ecosystemStore) {
					sendJson(res, 501, { error: "Ecosystem services are not configured on this runtime" });
					return;
				}
				const manifest = deps.ecosystemRegistry.resolve({
					workspaceId: ws.workspaceId,
					workspaceRoot: ws.rootPath,
				});
				sendJson(res, 200, {
					workspaceId,
					manifest,
					trustGrants: deps.ecosystemStore.listTrustGrants(ws.rootPath),
				});
				return;
			}

			const wsEcosystemImportMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/ecosystem\/import$/);
			if (method === "POST" && wsEcosystemImportMatch) {
				const workspaceId = decodeURIComponent(wsEcosystemImportMatch[1]);
				const ws = deps.store.getWorkspace(workspaceId);
				if (!ws) {
					sendJson(res, 404, { error: "Workspace not found" });
					return;
				}
				if (!deps.ecosystemRegistry || !deps.ecosystemStore || !deps.bundlesRoot) {
					sendJson(res, 501, { error: "Ecosystem import is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const sourcePath = typeof body.sourcePath === "string" ? body.sourcePath.trim() : "";
				if (!sourcePath) {
					sendJson(res, 400, { error: "sourcePath is required" });
					return;
				}
				const rawType = typeof body.sourceType === "string" ? body.sourceType.trim() : "";
				const sourceType: "local_dir" | "local_git" | "zip_import" =
					rawType === "local_dir" || rawType === "local_git" || rawType === "zip_import"
						? rawType
						: sourcePath.toLowerCase().endsWith(".zip")
							? "zip_import"
							: "local_dir";
				const bundleId =
					typeof body.bundleId === "string" && body.bundleId.trim() ? body.bundleId.trim() : undefined;
				const bundle = importEcosystemBundle({
					sourcePath,
					sourceType,
					bundlesRoot: deps.bundlesRoot,
					...(bundleId ? { bundleId } : {}),
				});
				deps.ecosystemStore.saveBundle(ws.rootPath, bundle);
				deps.threadRuntime?.invalidateIdleSessionsForWorkspace(workspaceId);
				const manifest = deps.ecosystemRegistry.resolve({
					workspaceId: ws.workspaceId,
					workspaceRoot: ws.rootPath,
				});
				sendJson(res, 201, {
					bundle,
					manifest,
					trustGrants: deps.ecosystemStore.listTrustGrants(ws.rootPath),
				});
				return;
			}

			const wsEcosystemBundleDeleteMatch = pathname.match(
				/^\/v1\/workspaces\/([^/]+)\/ecosystem\/bundles\/([^/]+)$/,
			);
			if (method === "DELETE" && wsEcosystemBundleDeleteMatch) {
				const workspaceId = decodeURIComponent(wsEcosystemBundleDeleteMatch[1]);
				const bundleId = decodeURIComponent(wsEcosystemBundleDeleteMatch[2]);
				const ws = deps.store.getWorkspace(workspaceId);
				if (!ws) {
					sendJson(res, 404, { error: "Workspace not found" });
					return;
				}
				if (!deps.ecosystemRegistry || !deps.ecosystemStore) {
					sendJson(res, 501, { error: "Ecosystem services are not configured on this runtime" });
					return;
				}
				const wsBundle = deps.ecosystemStore.listBundles(ws.rootPath).find((b) => b.bundleId === bundleId);
				if (!wsBundle) {
					sendJson(res, 404, { error: `Ecosystem bundle not found in workspace: ${bundleId}` });
					return;
				}
				const deleted = deps.ecosystemStore.deleteBundle(bundleId);
				if (deleted) {
					const activeGrants = deps.ecosystemStore.listTrustGrants(ws.rootPath);
					const mcpPrefix = `mcp:bundle:${bundleId}:`;
					const hookPrefix = `hook:bundle:${bundleId}:`;
					const cmdPrefix = `command:${bundleId}:`;
					for (const grant of activeGrants) {
						if (grant.revokedAt) continue;
						if (
							grant.resourceId.startsWith(mcpPrefix) ||
							grant.resourceId.startsWith(hookPrefix) ||
							grant.resourceId.startsWith(cmdPrefix)
						) {
							deps.ecosystemStore.revokeResourceTrust(ws.rootPath, grant.resourceKind, grant.resourceId);
						}
					}
					if (deps.bundlesRoot && wsBundle.stagedPath) {
						const absStaged = resolve(wsBundle.stagedPath);
						const cleanupTarget = basename(absStaged) === "active" ? dirname(absStaged) : absStaged;
						const cmpRoot = canonicalComparePath(resolve(deps.bundlesRoot));
						const cmpTarget = canonicalComparePath(cleanupTarget);
						const rootPrefix = cmpRoot.endsWith(sep) ? cmpRoot : `${cmpRoot}${sep}`;
						if (cmpTarget !== cmpRoot && cmpTarget.startsWith(rootPrefix) && existsSync(cleanupTarget)) {
							rmSync(cleanupTarget, { recursive: true, force: true });
						}
					}
				}
				deps.threadRuntime?.invalidateIdleSessionsForWorkspace(workspaceId);
				const manifest = deps.ecosystemRegistry.resolve({
					workspaceId: ws.workspaceId,
					workspaceRoot: ws.rootPath,
				});
				sendJson(res, 200, {
					deleted,
					bundleId,
					manifest,
					trustGrants: deps.ecosystemStore.listTrustGrants(ws.rootPath),
				});
				return;
			}

			const wsEcosystemTrustMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/ecosystem\/trust$/);
			if (wsEcosystemTrustMatch && (method === "POST" || method === "DELETE")) {
				const workspaceId = decodeURIComponent(wsEcosystemTrustMatch[1]);
				const ws = deps.store.getWorkspace(workspaceId);
				if (!ws) {
					sendJson(res, 404, { error: "Workspace not found" });
					return;
				}
				if (!deps.ecosystemRegistry || !deps.ecosystemStore) {
					sendJson(res, 501, { error: "Ecosystem services are not configured on this runtime" });
					return;
				}

				if (method === "DELETE") {
					let resourceKind = url.searchParams.get("resourceKind")?.trim() ?? "";
					let resourceId = url.searchParams.get("resourceId")?.trim() ?? "";
					if (!resourceKind || !resourceId) {
						const body = await readJsonBody(req);
						resourceKind = typeof body.resourceKind === "string" ? body.resourceKind.trim() : resourceKind;
						resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : resourceId;
					}
					if (resourceKind !== "mcp_server" && resourceKind !== "hook" && resourceKind !== "command") {
						sendJson(res, 400, { error: "resourceKind must be one of mcp_server | hook | command" });
						return;
					}
					if (!resourceId) {
						sendJson(res, 400, { error: "resourceId is required" });
						return;
					}
					const revoked = deps.ecosystemStore.revokeResourceTrust(ws.rootPath, resourceKind, resourceId);
					deps.threadRuntime?.invalidateIdleSessionsForWorkspace(workspaceId);
					const manifest = deps.ecosystemRegistry.resolve({
						workspaceId: ws.workspaceId,
						workspaceRoot: ws.rootPath,
					});
					sendJson(res, 200, {
						revoked,
						manifest,
						trustGrants: deps.ecosystemStore.listTrustGrants(ws.rootPath),
					});
					return;
				}

				const body = await readJsonBody(req);
				if (body.confirmed !== true) {
					sendJson(res, 400, {
						error: "Explicit secondary confirmation (confirmed: true) is required before enabling trusted resources",
					});
					return;
				}
				const resourceKind = typeof body.resourceKind === "string" ? body.resourceKind.trim() : "";
				const resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
				const launchSpecDigest = typeof body.launchSpecDigest === "string" ? body.launchSpecDigest.trim() : "";
				const confirmedSummary = typeof body.confirmedSummary === "string" ? body.confirmedSummary.trim() : "";
				const bundleRevision =
					typeof body.bundleRevision === "string" && body.bundleRevision.trim()
						? body.bundleRevision.trim()
						: undefined;

				if (resourceKind !== "mcp_server" && resourceKind !== "hook" && resourceKind !== "command") {
					sendJson(res, 400, { error: "resourceKind must be one of mcp_server | hook | command" });
					return;
				}
				if (!resourceId || !launchSpecDigest || !confirmedSummary) {
					sendJson(res, 400, { error: "resourceId, launchSpecDigest, and confirmedSummary are required" });
					return;
				}

				let allowedEnvKeys: string[] = [];
				if (body.allowedEnvKeys !== undefined) {
					if (
						!Array.isArray(body.allowedEnvKeys) ||
						body.allowedEnvKeys.some((k) => typeof k !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k))
					) {
						sendJson(res, 400, { error: "allowedEnvKeys must be an array of valid environment variable names" });
						return;
					}
					allowedEnvKeys = [...new Set(body.allowedEnvKeys)];
				}

				const currentManifest = deps.ecosystemRegistry.resolve({
					workspaceId: ws.workspaceId,
					workspaceRoot: ws.rootPath,
				});

				const target =
					resourceKind === "mcp_server"
						? currentManifest.mcpServers.find((m) => m.id === resourceId)
						: resourceKind === "hook"
							? currentManifest.hooks.find((h) => h.id === resourceId)
							: currentManifest.commands.find((c) => c.id === resourceId);

				if (!target) {
					sendJson(res, 404, { error: `Ecosystem ${resourceKind} not found: ${resourceId}` });
					return;
				}
				if (target.trustStatus === "invalid" || target.trustStatus === "unsupported") {
					sendJson(res, 400, {
						error: `Ecosystem ${resourceKind} "${resourceId}" is ${target.trustStatus} and cannot be trusted`,
					});
					return;
				}
				const expectedDigest = "launchSpecDigest" in target ? target.launchSpecDigest : target.contentDigest;
				const expectedBundleRev = "bundleRevision" in target ? (target.bundleRevision ?? "") : "";
				if (expectedDigest !== launchSpecDigest || expectedBundleRev !== (bundleRevision ?? "")) {
					sendJson(res, 409, {
						error: "Launch specification digest changed since inspection; refresh and confirm again",
					});
					return;
				}
				if (resourceKind === "mcp_server" && "envKeys" in target) {
					const declared = new Set(target.envKeys);
					const unknownKey = allowedEnvKeys.find((k) => !declared.has(k));
					if (unknownKey) {
						sendJson(res, 400, {
							error: `Environment key "${unknownKey}" is not declared by MCP server "${target.name}"`,
						});
						return;
					}
				}

				const grant = deps.ecosystemStore.confirmResourceTrust({
					workspaceRoot: ws.rootPath,
					resourceKind,
					resourceId,
					launchSpecDigest,
					bundleRevision: expectedBundleRev || undefined,
					allowedEnvKeys,
					confirmedSummary,
				});
				deps.threadRuntime?.invalidateIdleSessionsForWorkspace(workspaceId);
				const manifest = deps.ecosystemRegistry.resolve({
					workspaceId: ws.workspaceId,
					workspaceRoot: ws.rootPath,
				});
				sendJson(res, 200, {
					grant,
					manifest,
					trustGrants: deps.ecosystemStore.listTrustGrants(ws.rootPath),
				});
				return;
			}

			const wsEcosystemOverrideMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/ecosystem\/override$/);
			if (method === "POST" && wsEcosystemOverrideMatch) {
				const workspaceId = decodeURIComponent(wsEcosystemOverrideMatch[1]);
				const ws = deps.store.getWorkspace(workspaceId);
				if (!ws) {
					sendJson(res, 404, { error: "Workspace not found" });
					return;
				}
				if (!deps.ecosystemRegistry || !deps.ecosystemStore) {
					sendJson(res, 501, { error: "Ecosystem services are not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const resourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
				if (!resourceId) {
					sendJson(res, 400, { error: "resourceId is required" });
					return;
				}
				const hasEnabled = body.enabled !== undefined;
				const hasExposure = body.exposure !== undefined;
				if (!hasEnabled && !hasExposure) {
					sendJson(res, 400, { error: "At least one of enabled or exposure must be specified" });
					return;
				}
				if (hasEnabled && typeof body.enabled !== "boolean") {
					sendJson(res, 400, { error: "enabled must be a boolean" });
					return;
				}
				if (
					hasExposure &&
					body.exposure !== "deferred" &&
					body.exposure !== "direct" &&
					body.exposure !== "hidden"
				) {
					sendJson(res, 400, { error: "exposure must be one of deferred | direct | hidden" });
					return;
				}
				const override = deps.ecosystemStore.setOverride(ws.rootPath, resourceId, {
					...(hasEnabled ? { enabled: body.enabled as boolean } : {}),
					...(hasExposure ? { exposure: body.exposure as "deferred" | "direct" | "hidden" } : {}),
				});
				deps.threadRuntime?.invalidateIdleSessionsForWorkspace(workspaceId);
				const manifest = deps.ecosystemRegistry.resolve({
					workspaceId: ws.workspaceId,
					workspaceRoot: ws.rootPath,
				});
				sendJson(res, 200, {
					override,
					manifest,
					trustGrants: deps.ecosystemStore.listTrustGrants(ws.rootPath),
				});
				return;
			}

			const delRuleMatch = pathname.match(/^\/v1\/approval-rules\/([^/]+)$/);
			if (method === "DELETE" && delRuleMatch) {
				const ruleId = decodeURIComponent(delRuleMatch[1]);
				const deleted = deps.store.deleteApprovalRule(ruleId);
				sendJson(
					res,
					deleted ? 200 : 404,
					deleted ? { deleted: true, ruleId } : { error: "Approval rule not found" },
				);
				return;
			}

			const wsDeleteMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)$/);
			if (method === "DELETE" && wsDeleteMatch) {
				const workspaceId = decodeURIComponent(wsDeleteMatch[1]);
				const threads = deps.store.listThreads(workspaceId, -1, { includeArchived: true });
				if (deps.threadRuntime) {
					for (const thr of threads) {
						await deps.threadRuntime.deleteThread(thr.threadId);
					}
				}
				const deleted = deps.store.deleteWorkspace(workspaceId);
				sendJson(res, deleted ? 200 : 404, { deleted });
				return;
			}

			const restore = pathname.match(/^\/v1\/threads\/trash\/([^/]+)\/restore$/);
			const archive = pathname.match(/^\/v1\/threads\/([^/]+)\/(archive|unarchive)$/);
			const temps = pathname.match(/^\/v1\/workspaces\/([^/]+)\/temp-artifacts(\/clean)?$/);
			if (method === "GET" && pathname === "/v1/threads/trash") {
				sendJson(res, 200, { threads: deps.store.listTrash(url.searchParams.get("workspaceId") ?? undefined) });
				return;
			}
			if (method === "GET" && pathname === "/v1/threads/audit") {
				const limit = Number(url.searchParams.get("limit") ?? 100);
				if (!Number.isSafeInteger(limit) || limit < 1) {
					sendJson(res, 400, { errorCode: "invalid_limit" });
					return;
				}
				sendJson(res, 200, {
					entries: deps.store.listThreadAudit(url.searchParams.get("workspaceId") ?? undefined, limit),
				});
				return;
			}
			if (method === "POST" && (restore || archive)) {
				const id = decodeURIComponent((restore ?? archive)![1]);
				const body = await readJsonBody(req);
				const reason = typeof body.reason === "string" ? body.reason : undefined;
				const thread = restore
					? deps.threadRuntime?.restoreConversation(id, reason)
					: deps.threadRuntime?.archiveConversation(id, archive![2] === "archive", reason);
				sendJson(
					res,
					thread ? 200 : 404,
					thread
						? { thread, ...(restore ? { restored: true } : {}) }
						: { errorCode: "thread_not_found", threadId: id, suggestion: "调用 list_threads 确认现有会话 ID" },
				);
				return;
			}
			if (method === "POST" && pathname === "/v1/threads/batch-delete") {
				const body = await readJsonBody(req);
				if (
					!Array.isArray(body.threadIds) ||
					!body.threadIds.length ||
					body.threadIds.length > 100 ||
					!body.threadIds.every((v) => typeof v === "string") ||
					!deps.threadRuntime
				) {
					sendJson(res, 400, { errorCode: "invalid_arguments" });
					return;
				}
				const threads = deps.threadRuntime.previewDeletion(body.threadIds);
				if (body.dryRun !== false) {
					sendJson(res, 200, { dryRun: true, threads });
					return;
				}
				const deletedThreadIds: string[] = [];
				const until = new Date(Date.now() + 14 * 86400000).toISOString();
				for (const t of threads)
					if (
						await deps.threadRuntime.deleteThread(t.threadId, undefined, {
							batch: true,
							reason: typeof body.reason === "string" ? body.reason : undefined,
							recoverableUntil: until,
							chosenOptionId: "allow_once",
						})
					)
						deletedThreadIds.push(t.threadId);
				sendJson(res, 200, { deletedThreadIds, recoverableUntil: until });
				return;
			}
			if (temps && ((method === "GET" && !temps[2]) || (method === "POST" && temps[2])) && deps.threadRuntime) {
				const id = decodeURIComponent(temps[1]);
				if (!deps.store.getWorkspace(id)) {
					sendJson(res, 404, { errorCode: "workspace_not_found" });
					return;
				}
				if (method === "GET") {
					sendJson(res, 200, deps.threadRuntime.workspaceTemps(id));
					return;
				}
				const body = await readJsonBody(req);
				if (
					body.paths !== undefined &&
					(!Array.isArray(body.paths) || !body.paths.every((v) => typeof v === "string"))
				) {
					sendJson(res, 400, { errorCode: "invalid_arguments" });
					return;
				}
				sendJson(
					res,
					200,
					await deps.threadRuntime.cleanWorkspaceTemps(
						id,
						body.paths as string[] | undefined,
						body.dryRun !== false,
					),
				);
				return;
			}
			if (method === "GET" && pathname === "/v1/threads") {
				const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
				sendJson(res, 200, {
					threads: deps.store.listThreads(workspaceId, -1, {
						includeArchived: url.searchParams.get("includeArchived") === "1",
					}),
				});
				return;
			}

			if (method === "POST" && pathname === "/v1/threads") {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const thread = deps.threadRuntime.createThread(body as unknown as CreateThreadInput);
				sendJson(res, 201, { thread, snapshot: deps.threadRuntime.getThreadSnapshot(thread.threadId) });
				return;
			}

			const thrMatch = pathname.match(/^\/v1\/threads\/([^/]+)$/);
			if (thrMatch) {
				const threadId = decodeURIComponent(thrMatch[1]);
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured on this runtime" });
					return;
				}
				if (method === "GET") {
					const snapshot = deps.threadRuntime.getThreadSnapshot(threadId);
					if (!snapshot) {
						sendJson(res, 404, { error: "Thread not found" });
						return;
					}
					if (deps.previewManager) {
						snapshot.preview = deps.previewManager.getPreviewState(threadId);
					}
					sendJson(res, 200, snapshot);
					return;
				}
				if (method === "DELETE") {
					const deleted = await deps.threadRuntime.deleteThread(threadId);
					sendJson(res, deleted ? 200 : 404, { deleted });
					return;
				}
			}

			const thrConfigMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/config$/);
			if (method === "POST" && thrConfigMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrConfigMatch[1]);
				const body = await readJsonBody(req);
				const thread = deps.threadRuntime.updateThreadConfig(threadId, body as unknown as UpdateThreadConfigInput);
				sendJson(res, 200, { thread });
				return;
			}

			const thrBindWorkspaceMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/bind-workspace$/);
			if (method === "POST" && thrBindWorkspaceMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrBindWorkspaceMatch[1]);
				const body = await readJsonBody(req);
				const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
				if (!workspaceId) {
					sendJson(res, 400, { error: "workspaceId is required" });
					return;
				}
				const snapshot = await deps.threadRuntime.bindWorkspace(threadId, workspaceId, {
					...(body.sandboxMode === "direct" || body.sandboxMode === "worktree"
						? { sandboxMode: body.sandboxMode }
						: {}),
					...(typeof body.permissionLevel === "string"
						? { permissionLevel: body.permissionLevel as PermissionLevel }
						: {}),
				});
				if (deps.previewManager) {
					snapshot.preview = deps.previewManager.getPreviewState(threadId);
				}
				sendJson(res, 200, { thread: snapshot.thread, snapshot });
				return;
			}

			const thrTurnsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/turns$/);
			if (method === "POST" && thrTurnsMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrTurnsMatch[1]);
				const body = await readJsonBody(req);
				const result = await deps.threadRuntime.sendTurn(threadId, body as unknown as ThreadTurnInput);
				if (result.status === "compacted") {
					const snapshot = deps.threadRuntime.getThreadSnapshot(threadId);
					if (snapshot && deps.previewManager) {
						snapshot.preview = deps.previewManager.getPreviewState(threadId);
					}
					sendJson(res, 200, { ...result, ...(snapshot ? { snapshot } : {}) });
					return;
				}
				sendJson(res, result.status === "started" ? 202 : 200, result);
				return;
			}

			const thrAttachmentsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/attachments$/);
			if (method === "POST" && thrAttachmentsMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrAttachmentsMatch[1]);
				const bytes = await readBinaryBody(req, MAX_IMAGE_BYTES);
				const declaredMimeType =
					typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;
				const originalName = decodeAttachmentNameHeader(
					req.headers["x-rts-attachment-name"],
					url.searchParams.get("name"),
				);
				const attachment = deps.threadRuntime.uploadThreadAttachment(threadId, {
					bytes,
					declaredMimeType,
					originalName,
				});
				sendJson(res, 201, { attachment });
				return;
			}

			const thrAttachmentItemMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/attachments\/([^/]+)$/);
			if (thrAttachmentItemMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrAttachmentItemMatch[1]);
				const attachmentId = decodeURIComponent(thrAttachmentItemMatch[2]);
				if (method === "GET") {
					const { record, bytes } = deps.threadRuntime.readThreadAttachment(threadId, attachmentId);
					res.statusCode = 200;
					res.setHeader("Content-Type", record.mimeType);
					res.setHeader("Content-Length", String(bytes.length));
					res.setHeader("Cache-Control", "private, max-age=300");
					res.setHeader("X-Content-Type-Options", "nosniff");
					res.setHeader("Content-Disposition", "inline");
					res.end(bytes);
					return;
				}
				if (method === "DELETE") {
					const deleted = deps.threadRuntime.deleteThreadAttachment(threadId, attachmentId);
					sendJson(
						res,
						deleted ? 200 : 404,
						deleted ? { deleted: true, attachmentId } : { error: "Attachment not found" },
					);
					return;
				}
			}

			const thrCompactMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/compact$/);
			if (method === "POST" && thrCompactMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrCompactMatch[1]);
				const body = await readJsonBody(req);
				const instructions =
					typeof body.customInstructions === "string"
						? body.customInstructions
						: typeof body.instructions === "string"
							? body.instructions
							: undefined;
				const snapshot = await deps.threadRuntime.compactThread(threadId, instructions);
				if (deps.previewManager) {
					snapshot.preview = deps.previewManager.getPreviewState(threadId);
				}
				sendJson(res, 200, {
					snapshot,
					thread: snapshot.thread,
					...(snapshot.lastCompaction ? { preview: snapshot.lastCompaction.summary } : {}),
				});
				return;
			}

			const thrAbortMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/abort$/);
			if (method === "POST" && thrAbortMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrAbortMatch[1]);
				const thread = await deps.threadRuntime.abortThread(threadId);
				sendJson(res, 200, { thread });
				return;
			}

			const thrCheckpointsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/checkpoints$/);
			if (method === "GET" && thrCheckpointsMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrCheckpointsMatch[1]);
				const listRes = deps.threadRuntime.listTurnCheckpoints(threadId);
				sendJson(res, 200, { threadId, ...listRes });
				return;
			}

			const thrRewindPreviewMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/checkpoints\/([^/]+)\/rewind-preview$/);
			if (method === "GET" && thrRewindPreviewMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrRewindPreviewMatch[1]);
				const turnId = decodeURIComponent(thrRewindPreviewMatch[2]);
				const preview = deps.threadRuntime.previewThreadRewind(threadId, turnId);
				sendJson(res, 200, preview);
				return;
			}

			const thrRewindMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/rewind$/);
			if (method === "POST" && thrRewindMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrRewindMatch[1]);
				const body = await readJsonBody(req);
				const turnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
				if (!turnId) {
					sendJson(res, 400, { error: "turnId is required" });
					return;
				}
				const result = await deps.threadRuntime.rewindThreadToTurn(threadId, turnId);
				if (deps.previewManager) {
					result.snapshot.preview = deps.previewManager.getPreviewState(threadId);
				}
				sendJson(res, 200, result);
				return;
			}

			const thrResolveConflictMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/rewind-conflicts\/([^/]+)\/resolve$/);
			if (method === "POST" && thrResolveConflictMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrResolveConflictMatch[1]);
				const opId = decodeURIComponent(thrResolveConflictMatch[2]);
				const resolved = deps.threadRuntime.resolvePendingRewindConflict(threadId, opId);
				if (!resolved) {
					sendJson(res, 404, { error: `Pending rewind conflict not found: ${opId}` });
					return;
				}
				sendJson(res, 200, { resolved: true, opId, snapshot: deps.threadRuntime.getThreadSnapshot(threadId) });
				return;
			}

			const artifactMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/artifacts$/);
			if (method === "GET" && artifactMatch) {
				const scope = url.searchParams.get("scope") ?? "session";
				const turnId = url.searchParams.get("turnId")?.trim();
				if ((scope !== "turn" && scope !== "session") || (scope === "turn" && !turnId)) {
					sendJson(res, 400, { error: "Provide session scope, or turn scope with turnId" });
				} else if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
				} else {
					sendJson(
						res,
						200,
						deps.threadRuntime.getThreadArtifacts(decodeURIComponent(artifactMatch[1]), scope, turnId),
					);
				}
				return;
			}
			const thrFilesMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/files$/);
			if (method === "GET" && thrFilesMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrFilesMatch[1]);
				const inventory = deps.threadRuntime.listThreadFiles(threadId, 501);
				sendJson(res, 200, { threadId, files: inventory.slice(0, 500), truncated: inventory.length > 500 });
				return;
			}

			const thrFileContentMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/files\/content$/);
			if (method === "GET" && thrFileContentMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrFileContentMatch[1]);
				const rawRel = url.searchParams.get("path") ?? "";
				sendJson(res, 200, deps.threadRuntime.readThreadFile(threadId, rawRel));
				return;
			}

			const thrDiffMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/diff$/);
			if (method === "GET" && thrDiffMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrDiffMatch[1]);
				sendJson(res, 200, { threadId, diff: deps.threadRuntime.getThreadDiff(threadId) });
				return;
			}

			const thrApplyMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/apply$/);
			if (method === "POST" && thrApplyMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrApplyMatch[1]);
				const body = await readJsonBody(req);
				const selectedPaths = Array.isArray(body.selectedPaths)
					? body.selectedPaths.filter((p): p is string => typeof p === "string")
					: undefined;
				const operationId =
					typeof body.operationId === "string" && body.operationId.trim() ? body.operationId.trim() : undefined;
				try {
					const result = deps.threadRuntime.applyThreadDiff(threadId, selectedPaths, operationId);
					sendJson(res, 200, result);
				} catch (error) {
					if (error instanceof WorkspaceApplyConflictError) {
						sendJson(res, 409, { error: error.message, conflictingPaths: error.conflictingPaths });
					} else {
						throw error;
					}
				}
				return;
			}

			const thrDiscardMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/discard$/);
			if (method === "POST" && thrDiscardMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrDiscardMatch[1]);
				sendJson(res, 200, deps.threadRuntime.discardThreadDiff(threadId));
				return;
			}

			const questionMatch = pathname.match(/^\/v1\/(?:threads|conversations)\/([^/]+)\/questions\/([^/]+)$/);
			if (method === "POST" && questionMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(questionMatch[1]);
				const questionId = decodeURIComponent(questionMatch[2]);
				const { selectedOptionIds, customText, dismissed } = await readJsonBody(req);
				if (
					selectedOptionIds !== undefined &&
					(!Array.isArray(selectedOptionIds) || !selectedOptionIds.every((id) => typeof id === "string"))
				) {
					throw new Error("selectedOptionIds must be an array of strings");
				}
				if (customText !== undefined && typeof customText !== "string")
					throw new Error("customText must be a string");
				if (dismissed !== undefined && typeof dismissed !== "boolean")
					throw new Error("dismissed must be a boolean");
				const question = deps.threadRuntime.answerQuestion(threadId, questionId, {
					selectedOptionIds,
					customText,
					dismissed,
				});
				sendJson(res, 200, { question });
				return;
			}

			const thrApprovalMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/approvals\/([^/]+)$/);
			if (method === "POST" && thrApprovalMatch) {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured" });
					return;
				}
				const threadId = decodeURIComponent(thrApprovalMatch[1]);
				const decisionId = decodeURIComponent(thrApprovalMatch[2]);
				const body = await readJsonBody(req);
				const chosenOptionId = String(body.chosenOptionId ?? "").trim();
				if (!chosenOptionId) {
					sendJson(res, 400, { error: "chosenOptionId is required" });
					return;
				}
				sendJson(res, 200, { approval: deps.threadRuntime.resolveApproval(threadId, decisionId, chosenOptionId) });
				return;
			}

			const thrPreviewStartMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/preview\/start$/);
			if (method === "POST" && thrPreviewStartMatch) {
				const threadId = decodeURIComponent(thrPreviewStartMatch[1]);
				const thread = deps.store.getThread(threadId);
				if (!thread) {
					sendJson(res, 404, { error: "Thread not found" });
					return;
				}
				if (!deps.previewManager) {
					sendJson(res, 501, { error: "PreviewManager is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const entryPath = typeof body.entryPath === "string" ? body.entryPath : undefined;
				const preview = await deps.previewManager.startDirectoryPreview(
					threadId,
					thread.workingDir,
					entryPath,
					false,
				);
				sendJson(res, 200, { preview });
				return;
			}

			const thrPreviewStopMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/preview\/stop$/);
			if (method === "POST" && thrPreviewStopMatch) {
				const threadId = decodeURIComponent(thrPreviewStopMatch[1]);
				if (!deps.previewManager) {
					sendJson(res, 501, { error: "PreviewManager is not configured on this runtime" });
					return;
				}
				const preview = await deps.previewManager.stopPreview(threadId, false);
				sendJson(res, 200, { preview });
				return;
			}

			if (method === "GET" && pathname === "/v1/runtime/settings") {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured on this runtime" });
					return;
				}
				sendJson(res, 200, {
					...deps.threadRuntime.getModelSettings(),
					maxConcurrentSubagents: deps.threadRuntime.getMaxConcurrentSubagents(),
					interactionStyle: deps.threadRuntime.getInteractionStyle(),
				});
				return;
			}

			if (method === "POST" && pathname === "/v1/runtime/settings") {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const settings: Partial<RuntimeModelSettings> = {};
				const areas = parseRedFocusAreas(body.redBlueFocusAreas);
				if (areas) settings.redBlueFocusAreas = areas;
				for (const key of [
					"defaultRedProviderId",
					"defaultRedModelId",
					"visionProviderId",
					"visionModelId",
				] as const) {
					const value = nullableSetting(body[key]);
					if (value !== undefined) settings[key] = value;
				}
				const thinking = thinkingSetting(body.defaultRedThinkingLevel);
				if (thinking !== undefined) settings.defaultRedThinkingLevel = thinking;
				for (const key of ["visionBridgeEnabled", "includeUserLocalEcosystem", "redBlueAutoConverge"] as const) {
					if (typeof body[key] === "boolean") settings[key] = body[key];
				}
				deps.threadRuntime.updateModelSettings(settings);
				if (typeof body.maxConcurrentSubagents === "number" && Number.isFinite(body.maxConcurrentSubagents)) {
					deps.threadRuntime.setMaxConcurrentSubagents(body.maxConcurrentSubagents);
				}
				if (
					body.interactionStyle === "claude" ||
					body.interactionStyle === "warm" ||
					body.interactionStyle === "concise"
				) {
					deps.threadRuntime.setInteractionStyle(body.interactionStyle);
				}
				sendJson(res, 200, {
					...deps.threadRuntime.getModelSettings(),
					maxConcurrentSubagents: deps.threadRuntime.getMaxConcurrentSubagents(),
					interactionStyle: deps.threadRuntime.getInteractionStyle(),
				});
				return;
			}

			if (method === "GET" && pathname === "/v1/conversations") {
				const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
				const threadConvs = deps.store.listThreads(workspaceId).map(threadToConversationRecord);
				const campaignConvs = deps.store.listCampaigns(workspaceId).map(campaignToConversationRecord);
				const conversations = [...threadConvs, ...campaignConvs].sort(
					(a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.conversationId.localeCompare(b.conversationId),
				);
				sendJson(res, 200, { conversations });
				return;
			}

			if (method === "POST" && pathname === "/v1/conversations") {
				if (!deps.threadRuntime) {
					sendJson(res, 501, { error: "ThreadRuntime is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const thread = deps.threadRuntime.createThread(body as unknown as CreateThreadInput);
				sendJson(res, 201, {
					conversation: threadToConversationRecord(thread),
					thread,
					snapshot: buildConversationSnapshot(thread.threadId),
				});
				return;
			}

			const convMatch = pathname.match(/^\/v1\/conversations\/([^/]+)$/);
			if (method === "GET" && convMatch) {
				const conversationId = decodeURIComponent(convMatch[1]);
				const snapshot = buildConversationSnapshot(conversationId);
				if (!snapshot) {
					sendJson(res, 404, { error: "Conversation not found" });
					return;
				}
				sendJson(res, 200, snapshot);
				return;
			}

			const convTurnsMatch = pathname.match(/^\/v1\/conversations\/([^/]+)\/turns$/);
			if (method === "POST" && convTurnsMatch) {
				const conversationId = decodeURIComponent(convTurnsMatch[1]);
				if (deps.store.getThread(conversationId)) {
					if (!deps.threadRuntime) {
						sendJson(res, 501, { error: "ThreadRuntime is not configured" });
						return;
					}
					const body = await readJsonBody(req);
					const result = await deps.threadRuntime.sendTurn(conversationId, body as unknown as ThreadTurnInput);
					if (result.status === "compacted") {
						const snapshot = buildConversationSnapshot(conversationId);
						sendJson(res, 200, { ...result, ...(snapshot ? { snapshot } : {}) });
						return;
					}
					sendJson(res, result.status === "started" ? 202 : 200, result);
					return;
				}
				if (deps.store.getCampaign(conversationId)) {
					const body = await readJsonBody(req);
					try {
						const result = await deps.coordinator.continueCampaign({
							campaignId: conversationId,
							text: String(body.text ?? ""),
							...(typeof body.clientTurnId === "string" && body.clientTurnId.trim()
								? { clientTurnId: body.clientTurnId.trim() }
								: {}),
							...(typeof body.expectedBaseRevision === "number" && Number.isFinite(body.expectedBaseRevision)
								? { expectedBaseRevision: body.expectedBaseRevision }
								: {}),
						});
						sendJson(res, result.idempotentReplay ? 200 : 202, result);
					} catch (err) {
						if (err instanceof CampaignBusyError) {
							sendJson(res, 409, { error: err.message });
						} else {
							sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
						}
					}
					return;
				}
				sendJson(res, 404, { error: "Conversation not found" });
				return;
			}

			const convBindWorkspaceMatch = pathname.match(/^\/v1\/conversations\/([^/]+)\/bind-workspace$/);
			if (method === "POST" && convBindWorkspaceMatch) {
				const conversationId = decodeURIComponent(convBindWorkspaceMatch[1]);
				if (deps.store.getThread(conversationId)) {
					if (!deps.threadRuntime) {
						sendJson(res, 501, { error: "ThreadRuntime is not configured" });
						return;
					}
					const body = await readJsonBody(req);
					const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
					if (!workspaceId) {
						sendJson(res, 400, { error: "workspaceId is required" });
						return;
					}
					const thrSnapshot = await deps.threadRuntime.bindWorkspace(conversationId, workspaceId, {
						...(body.sandboxMode === "direct" || body.sandboxMode === "worktree"
							? { sandboxMode: body.sandboxMode }
							: {}),
						...(typeof body.permissionLevel === "string"
							? { permissionLevel: body.permissionLevel as PermissionLevel }
							: {}),
					});
					sendJson(res, 200, {
						conversation: threadToConversationRecord(thrSnapshot.thread),
						thread: thrSnapshot.thread,
						snapshot: buildConversationSnapshot(conversationId),
					});
					return;
				}
				if (deps.store.getCampaign(conversationId)) {
					sendJson(res, 400, { error: "Legacy campaign conversations cannot rebind workspace" });
					return;
				}
				sendJson(res, 404, { error: "Conversation not found" });
				return;
			}

			const redBlueActionMatch = pathname.match(
				/^\/v1\/(?:conversations|threads)\/([^/]+)\/red-blue(?:\/(toggle|start|recheck|cancel|accept))?$/,
			);
			if (redBlueActionMatch) {
				const targetId = decodeURIComponent(redBlueActionMatch[1]);
				const action = redBlueActionMatch[2];
				if (method === "GET" && !action) {
					if (deps.store.getThread(targetId)) {
						if (!deps.threadRuntime) {
							sendJson(res, 501, { error: "ThreadRuntime is not configured" });
							return;
						}
						const redBlue = deps.threadRuntime.getThreadRedBlueState(targetId);
						if (!redBlue) {
							sendJson(res, 404, { error: "Conversation not found" });
							return;
						}
						sendJson(res, 200, { redBlue });
						return;
					}
					if (deps.store.getCampaign(targetId)) {
						const campSnap = deps.coordinator.getSnapshot(targetId);
						if (!campSnap) {
							sendJson(res, 404, { error: "Conversation not found" });
							return;
						}
						sendJson(res, 200, { redBlue: buildCampaignRedBlueState(campSnap) });
						return;
					}
					sendJson(res, 404, { error: "Conversation not found" });
					return;
				}
				if (method === "POST" && action) {
					if (!deps.store.getThread(targetId)) {
						if (deps.store.getCampaign(targetId)) {
							sendJson(res, 400, { error: "Legacy campaign conversations use /v1/campaigns/:id/verify" });
							return;
						}
						sendJson(res, 404, { error: "Conversation not found" });
						return;
					}
					if (!deps.threadRuntime) {
						sendJson(res, 501, { error: "ThreadRuntime is not configured" });
						return;
					}
					const body = await readJsonBody(req);
					if (action === "toggle") {
						if (typeof body.enabled !== "boolean") {
							sendJson(res, 400, { error: "enabled must be a boolean" });
							return;
						}
						const redBlue = deps.threadRuntime.setThreadRedBlueEnabled(targetId, body.enabled);
						const thread = deps.store.getThread(targetId);
						sendJson(res, 200, { redBlue, ...(thread ? { thread } : {}) });
						return;
					}
					if (action === "start" || action === "recheck") {
						const changedPaths = Array.isArray(body.changedPaths)
							? body.changedPaths.filter((p): p is string => typeof p === "string")
							: undefined;
						const goal = typeof body.goal === "string" ? body.goal : undefined;
						const customAuditPrompt =
							typeof body.customAuditPrompt === "string"
								? body.customAuditPrompt.trim().slice(0, 600)
								: undefined;
						const enableLlmRedCritic =
							typeof body.enableLlmRedCritic === "boolean" ? body.enableLlmRedCritic : undefined;
						const triggerRes = deps.threadRuntime.triggerThreadRedBlueReview(targetId, {
							trigger: action === "recheck" ? "recheck" : "manual",
							...(changedPaths ? { changedPaths } : {}),
							...(goal ? { goal } : {}),
							redProviderId: nullableSetting(body.redProviderId),
							redModelId: nullableSetting(body.redModelId),
							redThinkingLevel: thinkingSetting(body.redThinkingLevel),
							auditFocusAreas: parseRedFocusAreas(body.auditFocusAreas),
							enableForbiddenIp: body.enableForbiddenIp === true,
							includeOptimizations:
								typeof body.includeOptimizations === "boolean" ? body.includeOptimizations : undefined,
							...(customAuditPrompt ? { customAuditPrompt } : {}),
							...(enableLlmRedCritic !== undefined ? { enableLlmRedCritic } : {}),
						});
						if (body.wait === true && triggerRes.done) {
							const finalState = await triggerRes.done;
							sendJson(res, 200, { started: triggerRes.started, redBlue: finalState });
							return;
						}
						sendJson(res, triggerRes.started ? 202 : 200, {
							started: triggerRes.started,
							redBlue: triggerRes.redBlue,
						});
						return;
					}
					if (action === "cancel") {
						const redBlue = await deps.threadRuntime.cancelThreadRedBlueReview(targetId);
						sendJson(res, 200, { redBlue });
						return;
					}
					if (action === "accept") {
						const findingIds = Array.isArray(body.findingIds)
							? body.findingIds.filter((id): id is string => typeof id === "string")
							: undefined;
						const reason = typeof body.reason === "string" ? body.reason : undefined;
						const redBlue = deps.threadRuntime.acceptThreadRedBlueFindings(targetId, {
							...(findingIds ? { findingIds } : {}),
							...(reason ? { reason } : {}),
						});
						sendJson(res, 200, { redBlue });
						return;
					}
				}
			}

			const convApplyMatch = pathname.match(/^\/v1\/conversations\/([^/]+)\/apply$/);
			if (method === "POST" && convApplyMatch) {
				const conversationId = decodeURIComponent(convApplyMatch[1]);
				const body = await readJsonBody(req);
				const selectedPaths = Array.isArray(body.selectedPaths)
					? body.selectedPaths.filter((p): p is string => typeof p === "string")
					: undefined;
				const operationId =
					typeof body.operationId === "string" && body.operationId.trim() ? body.operationId.trim() : undefined;
				if (deps.store.getThread(conversationId)) {
					if (!deps.threadRuntime) {
						sendJson(res, 501, { error: "ThreadRuntime is not configured" });
						return;
					}
					try {
						const result = deps.threadRuntime.applyThreadDiff(conversationId, selectedPaths, operationId);
						sendJson(res, 200, result);
					} catch (error) {
						if (error instanceof WorkspaceApplyConflictError) {
							sendJson(res, 409, { error: error.message, conflictingPaths: error.conflictingPaths });
						} else {
							throw error;
						}
					}
					return;
				}
				if (deps.store.getCampaign(conversationId)) {
					const force = Boolean(body.force);
					const expectedMountBase =
						typeof body.expectedMountBase === "string" ? body.expectedMountBase : undefined;
					try {
						const result = await deps.coordinator.applyCampaignToMount(conversationId, {
							selectedPaths,
							force,
							expectedMountBase,
							operationId,
						});
						sendJson(res, 200, result);
					} catch (err) {
						if (err instanceof CampaignApplyConflictError) {
							sendJson(res, 409, { error: err.message, conflicts: err.conflicts });
						} else if (err instanceof CampaignMountTransactionError) {
							sendJson(res, err.statusCode, {
								error: err.message,
								code: err.code,
								...(err.paths ? { paths: err.paths } : {}),
								...(err.opId ? { opId: err.opId } : {}),
							});
						} else if (err instanceof CampaignBusyError) {
							sendJson(res, 409, { error: err.message });
						} else {
							sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
						}
					}
					return;
				}
				sendJson(res, 404, { error: "Conversation not found" });
				return;
			}

			if (method === "GET" && pathname === "/v1/campaigns") {
				const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
				sendJson(res, 200, { campaigns: deps.store.listCampaigns(workspaceId) });
				return;
			}

			if (method === "POST" && pathname === "/v1/campaigns") {
				const body = await readJsonBody(req);
				const campaign = deps.coordinator.createCampaign(body as unknown as CreateCampaignInput);
				if (body.autoStart === true) {
					void deps.coordinator.startCampaign(campaign.id).catch(() => {});
				}
				sendJson(res, 201, { campaign, snapshot: deps.coordinator.getSnapshot(campaign.id) });
				return;
			}

			const campaignSnapshotMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/snapshot$/);
			if (method === "GET" && campaignSnapshotMatch) {
				serveCampaignSnapshot(decodeURIComponent(campaignSnapshotMatch[1]), res);
				return;
			}

			const campaignMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)$/);
			if (method === "GET" && campaignMatch) {
				serveCampaignSnapshot(decodeURIComponent(campaignMatch[1]), res);
				return;
			}

			if (method === "DELETE" && campaignMatch) {
				const campaignId = decodeURIComponent(campaignMatch[1]);
				try {
					const deleted = await deps.coordinator.deleteCampaign(campaignId, deps.previewManager);
					sendJson(res, deleted ? 200 : 404, { deleted });
				} catch (err) {
					if (err instanceof CampaignBusyError) {
						sendJson(res, 409, { error: err.message });
					} else {
						sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
					}
				}
				return;
			}

			const startMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/start$/);
			if (method === "POST" && startMatch) {
				const campaignId = decodeURIComponent(startMatch[1]);
				const campaign = deps.store.getCampaign(campaignId);
				if (!campaign) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				void deps.coordinator.startCampaign(campaignId).catch(() => {});
				sendJson(res, 202, { started: true, campaignId });
				return;
			}

			const actionMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/actions$/);
			if (method === "POST" && actionMatch) {
				const campaignId = decodeURIComponent(actionMatch[1]);
				const body = await readJsonBody(req);
				if (body.action === "cancel") {
					const updated = await deps.coordinator.cancelCampaign(campaignId);
					sendJson(res, 200, { campaign: updated });
					return;
				}
				sendJson(res, 400, { error: `Unsupported action: ${String(body.action)}` });
				return;
			}

			const campaignTurnsMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/turns$/);
			if (method === "POST" && campaignTurnsMatch) {
				const campaignId = decodeURIComponent(campaignTurnsMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				const body = await readJsonBody(req);
				try {
					const result = await deps.coordinator.continueCampaign({
						campaignId,
						text: String(body.text ?? ""),
						...(typeof body.clientTurnId === "string" && body.clientTurnId.trim()
							? { clientTurnId: body.clientTurnId.trim() }
							: {}),
						...(typeof body.expectedBaseRevision === "number" && Number.isFinite(body.expectedBaseRevision)
							? { expectedBaseRevision: body.expectedBaseRevision }
							: {}),
					});
					sendJson(res, result.idempotentReplay ? 200 : 202, result);
				} catch (err) {
					if (err instanceof CampaignBusyError) {
						sendJson(res, 409, { error: err.message });
					} else {
						sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
					}
				}
				return;
			}

			const campaignTurnConfirmMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/turns\/([^/]+)\/confirm$/);
			if (method === "POST" && campaignTurnConfirmMatch) {
				const campaignId = decodeURIComponent(campaignTurnConfirmMatch[1]);
				const turnId = decodeURIComponent(campaignTurnConfirmMatch[2]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				const body = await readJsonBody(req);
				const action = String(body.action ?? "") as "confirm_write" | "switch_to_question" | "cancel";
				try {
					const turn = await deps.coordinator.resolveFollowUpTurn(campaignId, turnId, action);
					sendJson(res, 200, { turn });
				} catch (err) {
					if (err instanceof CampaignBusyError) {
						sendJson(res, 409, { error: err.message });
					} else {
						sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
					}
				}
				return;
			}

			const diffMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/diff$/);
			if (method === "GET" && diffMatch) {
				const campaignId = decodeURIComponent(diffMatch[1]);
				const campaign = deps.store.getCampaign(campaignId);
				if (!campaign) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				const view = url.searchParams.get("view");
				if (view === "structured") {
					const diff = deps.coordinator.getStructuredDiff(campaignId);
					sendJson(res, 200, { campaignId, revision: campaign.revision, diff });
					return;
				}
				const fromRaw = url.searchParams.get("from");
				const toRaw = url.searchParams.get("to");
				const pathParam = url.searchParams.get("path") ?? undefined;
				const diff = deps.publisher.getDiff(
					campaign.workspaceDir,
					fromRaw !== null ? Number(fromRaw) : undefined,
					toRaw !== null ? Number(toRaw) : undefined,
					pathParam,
				);
				sendJson(res, 200, { campaignId, revision: campaign.revision, diff });
				return;
			}

			const campaignApplyMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/apply$/);
			if (method === "POST" && campaignApplyMatch) {
				const campaignId = decodeURIComponent(campaignApplyMatch[1]);
				const body = await readJsonBody(req);
				const selectedPaths = Array.isArray(body.selectedPaths) ? body.selectedPaths.map(String) : undefined;
				const force = Boolean(body.force);
				const expectedMountBase = typeof body.expectedMountBase === "string" ? body.expectedMountBase : undefined;
				const operationId = typeof body.operationId === "string" ? body.operationId : undefined;
				try {
					const result = await deps.coordinator.applyCampaignToMount(campaignId, {
						selectedPaths,
						force,
						expectedMountBase,
						operationId,
					});
					sendJson(res, 200, result);
				} catch (err) {
					if (err instanceof CampaignApplyConflictError) {
						sendJson(res, 409, { error: err.message, conflicts: err.conflicts });
					} else if (err instanceof CampaignMountTransactionError) {
						sendJson(res, err.statusCode, {
							error: err.message,
							code: err.code,
							...(err.paths ? { paths: err.paths } : {}),
							...(err.opId ? { opId: err.opId } : {}),
						});
					} else if (err instanceof CampaignBusyError) {
						sendJson(res, 409, { error: err.message });
					} else {
						sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
					}
				}
				return;
			}

			const mountRevsMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/mount-revisions$/);
			if (method === "GET" && mountRevsMatch) {
				const campaignId = decodeURIComponent(mountRevsMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: `Campaign not found: ${campaignId}` });
					return;
				}
				sendJson(res, 200, {
					campaignId,
					revisions: deps.coordinator.listCampaignMountRevisions(campaignId),
					pendingConflicts: deps.coordinator.listPendingMountConflicts(campaignId),
				});
				return;
			}

			const rbPreviewMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/rollback\/preview$/);
			if (method === "POST" && rbPreviewMatch) {
				const campaignId = decodeURIComponent(rbPreviewMatch[1]);
				const body = await readJsonBody(req);
				const firstRevisionId = body.firstRevisionId;
				if (typeof firstRevisionId !== "string" && typeof firstRevisionId !== "number") {
					sendJson(res, 400, { error: "firstRevisionId is required" });
					return;
				}
				const preview = deps.coordinator.previewCampaignRollback(campaignId, firstRevisionId);
				sendJson(res, 200, preview);
				return;
			}

			const rbMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/rollback$/);
			if (method === "POST" && rbMatch) {
				const campaignId = decodeURIComponent(rbMatch[1]);
				const body = await readJsonBody(req);
				const previewId = typeof body.previewId === "string" ? body.previewId : "";
				if (!previewId) {
					sendJson(res, 400, { error: "previewId is required" });
					return;
				}
				const operationId = typeof body.operationId === "string" ? body.operationId : undefined;
				try {
					const receipt = await deps.coordinator.rollbackCampaignApply(campaignId, previewId, operationId);
					sendJson(res, 200, receipt);
				} catch (err) {
					if (err instanceof CampaignMountTransactionError) {
						sendJson(res, err.statusCode, {
							error: err.message,
							code: err.code,
							...(err.paths ? { paths: err.paths } : {}),
							...(err.opId ? { opId: err.opId } : {}),
						});
					} else if (err instanceof CampaignBusyError) {
						sendJson(res, 409, { error: err.message });
					} else {
						sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
					}
				}
				return;
			}

			const mountConflictResolveMatch = pathname.match(
				/^\/v1\/campaigns\/([^/]+)\/mount-conflicts\/([^/]+)\/resolve$/,
			);
			if (method === "POST" && mountConflictResolveMatch) {
				const campaignId = decodeURIComponent(mountConflictResolveMatch[1]);
				const opId = decodeURIComponent(mountConflictResolveMatch[2]);
				const ok = deps.coordinator.resolveCampaignMountConflict(campaignId, opId);
				if (!ok) {
					sendJson(res, 404, { error: `Pending conflict not found: ${opId}` });
					return;
				}
				sendJson(res, 200, { ok: true, campaignId, opId });
				return;
			}

			const comparisonMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/comparison$/);
			if (method === "GET" && comparisonMatch) {
				const campaignId = decodeURIComponent(comparisonMatch[1]);
				const threadId = String(url.searchParams.get("threadId") ?? "").trim();
				if (!threadId) {
					sendJson(res, 400, { error: "threadId query parameter is required" });
					return;
				}
				const comparison = deps.coordinator.compareWithThread(campaignId, threadId);
				sendJson(res, 200, comparison);
				return;
			}

			const logsMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/logs$/);
			if (method === "GET" && logsMatch) {
				const campaignId = decodeURIComponent(logsMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				const streamId = url.searchParams.get("stream") ?? "";
				const offset = Number(url.searchParams.get("offset") ?? "0");
				const limit = Number(url.searchParams.get("limit") ?? "65536");
				if (!streamId) {
					sendJson(res, 400, { error: "stream query parameter is required" });
					return;
				}
				const chunk = deps.store.readTerminalLogs(campaignId, streamId, offset, limit);
				sendJson(res, 200, chunk);
				return;
			}

			const decisionsListMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/decisions$/);
			if (method === "GET" && decisionsListMatch) {
				const campaignId = decodeURIComponent(decisionsListMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				sendJson(res, 200, { campaignId, decisions: deps.store.listDecisions(campaignId) });
				return;
			}

			const decisionSubmitMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/decisions\/([^/]+)$/);
			if (method === "POST" && decisionSubmitMatch) {
				const campaignId = decodeURIComponent(decisionSubmitMatch[1]);
				const decisionId = decodeURIComponent(decisionSubmitMatch[2]);
				if (!deps.decisionGate) {
					sendJson(res, 501, { error: "DecisionGate is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				if (
					typeof body.expectedRevision !== "number" ||
					!Number.isInteger(body.expectedRevision) ||
					body.expectedRevision < 0
				) {
					sendJson(res, 400, { error: "expectedRevision must be a non-negative integer" });
					return;
				}
				const chosenOptionId = String(body.chosenOptionId ?? "").trim();
				if (!chosenOptionId) {
					sendJson(res, 400, { error: "chosenOptionId is required" });
					return;
				}
				const idempotencyKey =
					typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
						? body.idempotencyKey.trim()
						: undefined;
				try {
					const result = deps.decisionGate.submitDecision({
						campaignId,
						decisionId,
						expectedRevision: Number(body.expectedRevision),
						chosenOptionId,
						idempotencyKey,
					});
					sendJson(res, 200, result);
				} catch (err) {
					if (err instanceof DecisionNotFoundError) {
						sendJson(res, 404, { error: err.message });
					} else if (err instanceof DecisionConflictError) {
						sendJson(res, 409, { error: err.message });
					} else {
						sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
					}
				}
				return;
			}

			const findingsMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/findings$/);
			if (method === "GET" && findingsMatch) {
				const campaignId = decodeURIComponent(findingsMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				sendJson(res, 200, { campaignId, findings: deps.store.listFindings(campaignId) });
				return;
			}

			const filesMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/files$/);
			if (method === "GET" && filesMatch) {
				const campaignId = decodeURIComponent(filesMatch[1]);
				const campaign = deps.store.getCampaign(campaignId);
				if (!campaign) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				const files: Array<{ path: string; size: number }> = [];
				const walk = (relPrefix: string): void => {
					const dir = relPrefix ? join(campaign.workspaceDir, relPrefix) : campaign.workspaceDir;
					if (!existsSync(dir)) return;
					const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
					for (const entry of entries) {
						if (entry.name === ".git" || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
						const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
						if (entry.isDirectory()) {
							walk(rel);
						} else if (entry.isFile()) {
							const st = statSync(join(campaign.workspaceDir, rel));
							files.push({ path: rel, size: st.size });
						}
					}
				};
				walk("");
				sendJson(res, 200, { campaignId, files });
				return;
			}

			const fileContentMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/files\/content$/);
			if (method === "GET" && fileContentMatch) {
				const campaignId = decodeURIComponent(fileContentMatch[1]);
				const campaign = deps.store.getCampaign(campaignId);
				if (!campaign) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				const rawRelPath = url.searchParams.get("path") ?? "";
				if (!rawRelPath.trim()) {
					sendJson(res, 400, { error: "path query parameter is required" });
					return;
				}
				let normalized: string;
				let fullPath: string;
				try {
					normalized = resolveCandidateToRelativeScope(campaign.workspaceDir, rawRelPath);
					if (normalized === "." || normalized === ".git" || normalized.startsWith(".git/")) {
						sendJson(res, 403, { error: "Path not readable" });
						return;
					}
					fullPath = assertNoSymlinkEscape(campaign.workspaceDir, normalized);
				} catch (err) {
					sendJson(res, 403, { error: err instanceof Error ? err.message : String(err) });
					return;
				}
				if (!existsSync(fullPath)) {
					sendJson(res, 404, { error: `File not found: ${normalized}` });
					return;
				}
				const st = statSync(fullPath);
				if (!st.isFile()) {
					sendJson(res, 400, { error: "Target is not a file" });
					return;
				}
				if (st.size > 1024 * 1024) {
					sendJson(res, 413, { error: "File exceeds 1 MiB preview limit" });
					return;
				}
				sendJson(res, 200, { path: normalized, size: st.size, content: readFileSync(fullPath, "utf8") });
				return;
			}

			const previewStartMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/preview\/start$/);
			if (method === "POST" && previewStartMatch) {
				const campaignId = decodeURIComponent(previewStartMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				if (!deps.previewManager) {
					sendJson(res, 501, { error: "PreviewManager is not configured on this runtime" });
					return;
				}
				const body = await readJsonBody(req);
				const entryPath = typeof body.entryPath === "string" ? body.entryPath : undefined;
				const preview = await deps.previewManager.startPreview(campaignId, entryPath);
				sendJson(res, 200, { preview });
				return;
			}

			const previewStopMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/preview\/stop$/);
			if (method === "POST" && previewStopMatch) {
				const campaignId = decodeURIComponent(previewStopMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				if (!deps.previewManager) {
					sendJson(res, 501, { error: "PreviewManager is not configured on this runtime" });
					return;
				}
				const preview = await deps.previewManager.stopPreview(campaignId);
				sendJson(res, 200, { preview });
				return;
			}

			const verifyMatch = pathname.match(/^\/v1\/campaigns\/([^/]+)\/verify$/);
			if (method === "POST" && verifyMatch) {
				const campaignId = decodeURIComponent(verifyMatch[1]);
				if (!deps.store.getCampaign(campaignId)) {
					sendJson(res, 404, { error: "Campaign not found" });
					return;
				}
				const result = await deps.coordinator.runManualVerification(campaignId);
				sendJson(res, 200, { result });
				return;
			}

			if (webStaticDir && !pathname.startsWith("/v1/") && tryServeStaticWeb(webStaticDir, pathname, method, res)) {
				return;
			}

			sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (error instanceof ThreadNotFoundError || error instanceof AttachmentNotFoundError) {
				sendJson(res, 404, {
					error: msg,
					...(error instanceof AttachmentNotFoundError ? { code: error.code } : {}),
				});
				return;
			}
			if (error instanceof ApprovalConflictError || error instanceof ThreadBusyError) {
				sendJson(res, 409, { error: msg });
				return;
			}
			if (error instanceof TurnRewindConflictError) {
				sendJson(res, error.statusCode, {
					error: msg,
					code: error.code,
					conflicts: error.conflicts,
					pendingConflict: error.pendingConflict,
					...(error.opId ? { opId: error.opId } : {}),
				});
				return;
			}
			if (error instanceof TurnRewindError) {
				sendJson(res, error.statusCode, {
					error: msg,
					code: error.code,
					...(error.blockedTurnIds ? { blockedTurnIds: error.blockedTurnIds } : {}),
					...(error.blockedReasons ? { blockedReasons: error.blockedReasons } : {}),
				});
				return;
			}
			if (error instanceof ThreadCompactionError) {
				sendJson(res, 422, { error: msg, code: "compaction_failed", ...error.diagnostic });
				return;
			}
			if (error instanceof ModelVisionUnsupportedError) {
				sendJson(res, 422, {
					error: msg,
					code: error.code,
					providerId: error.providerId,
					modelId: error.modelId,
				});
				return;
			}
			if (error instanceof AttachmentValidationError) {
				if (error.statusCode === 413) {
					res.setHeader("Connection", "close");
				}
				sendJson(res, error.statusCode, { error: msg, code: error.code });
				return;
			}
			if (error instanceof BundleImportError) {
				sendJson(res, 400, { error: msg });
				return;
			}
			sendJson(res, 400, { error: msg });
		}
	});

	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (req, socket, head) => {
		if (!isLoopbackHost(req.headers.host) || !isAllowedOrigin(req.headers.origin, allowedOrigins)) {
			socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
			socket.destroy();
			return;
		}
		const url = new URL(req.url ?? "/", `http://${host}`);
		if (!isRequestAuthorized(req, authToken, url.searchParams.get("token"))) {
			socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
			socket.destroy();
			return;
		}
		const rawAfter = url.searchParams.get("after");
		const parsedAfterSeq =
			rawAfter === null || rawAfter.trim() === "" ? 0 : /^\d+$/.test(rawAfter.trim()) ? Number(rawAfter.trim()) : -1;
		const thrWsMatch = url.pathname.match(/^\/v1\/threads\/([^/]+)\/events$/);
		if (thrWsMatch) {
			const threadId = decodeURIComponent(thrWsMatch[1]);
			if (!deps.store.getThread(threadId)) {
				socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
				socket.destroy();
				return;
			}
			wss.handleUpgrade(req, socket, head, (ws) => {
				if (!deps.threadRuntime) {
					ws.close(1011, "thread_runtime_unavailable");
					return;
				}
				let snapshotSent = false;
				let unsub: (() => void) | undefined;
				unsub = deps.threadRuntime.subscribeThreadEvents(threadId, parsedAfterSeq, {
					isClosed: () => ws.readyState !== WebSocket.OPEN,
					isBackpressured: () => ws.bufferedAmount > 512 * 1024,
					onBatch: (batch) => {
						if (snapshotSent || ws.readyState !== WebSocket.OPEN) return;
						for (const evt of batch.events) {
							if (ws.readyState !== WebSocket.OPEN) break;
							ws.send(
								JSON.stringify(
									evt.kind === "thread.redblue.delta"
										? { ...evt, conversationId: threadId, seq: undefined }
										: evt,
								),
							);
						}
					},
					onSnapshotRequired: (frame) => {
						if (snapshotSent) return;
						snapshotSent = true;
						if (unsub) {
							activeThreadSubscriptions.delete(unsub);
							unsub();
						}
						if (ws.readyState === WebSocket.OPEN) {
							ws.send(JSON.stringify(frame));
							ws.close(1000, frame.reason);
						}
					},
				}).unsubscribe;
				if (!snapshotSent && unsub) {
					activeThreadSubscriptions.add(unsub);
				}
				ws.on("close", () => {
					if (unsub) {
						activeThreadSubscriptions.delete(unsub);
						unsub();
					}
				});
			});
			return;
		}

		const convWsMatch = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/events$/);
		if (convWsMatch) {
			const conversationId = decodeURIComponent(convWsMatch[1]);
			if (!deps.store.getThread(conversationId) && !deps.store.getCampaign(conversationId)) {
				socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
				socket.destroy();
				return;
			}
			wss.handleUpgrade(req, socket, head, (ws) => {
				if (!deps.conversationEventLog) {
					ws.close(1011, "conversation_event_log_unavailable");
					return;
				}
				let snapshotSent = false;
				let unsub: (() => void) | undefined;
				const subscription = deps.conversationEventLog.subscribeConversation(conversationId, parsedAfterSeq, {
					isClosed: () => ws.readyState !== WebSocket.OPEN,
					isBackpressured: () => ws.bufferedAmount > 512 * 1024,
					onBatch: (batch) => {
						if (snapshotSent || ws.readyState !== WebSocket.OPEN) return;
						for (const evt of batch.events) {
							if (ws.readyState !== WebSocket.OPEN) break;
							ws.send(JSON.stringify(evt));
						}
					},
					onSnapshotRequired: (frame) => {
						if (snapshotSent) return;
						snapshotSent = true;
						if (unsub) {
							activeConversationSubscriptions.delete(unsub);
							unsub();
						}
						if (ws.readyState === WebSocket.OPEN) {
							ws.send(JSON.stringify(frame));
							ws.close(1000, frame.reason);
						}
					},
				});
				let stopDeltas: (() => void) | undefined;
				void subscription.replayDone.then(() => {
					if (snapshotSent || ws.readyState !== WebSocket.OPEN) return;
					stopDeltas = deps.threadRuntime?.subscribeEvents((evt) => {
						if (
							evt.threadId === conversationId &&
							evt.kind === "thread.redblue.delta" &&
							ws.readyState === WebSocket.OPEN &&
							ws.bufferedAmount <= 512 * 1024
						) {
							ws.send(JSON.stringify({ ...evt, conversationId, seq: undefined }));
						}
					});
				});
				unsub = () => {
					stopDeltas?.();
					subscription.unsubscribe();
				};
				if (!snapshotSent && unsub) {
					activeConversationSubscriptions.add(unsub);
				}
				ws.on("close", () => {
					if (unsub) {
						activeConversationSubscriptions.delete(unsub);
						unsub();
					}
				});
			});
			return;
		}

		const wsMatch = url.pathname.match(/^\/v1\/campaigns\/([^/]+)\/events$/);
		if (!wsMatch) {
			socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
			socket.destroy();
			return;
		}
		const campaignId = decodeURIComponent(wsMatch[1]);
		if (!deps.store.getCampaign(campaignId)) {
			socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
			socket.destroy();
			return;
		}

		wss.handleUpgrade(req, socket, head, (ws) => {
			let snapshotSent = false;
			let unsub: (() => void) | undefined;
			unsub = campaignEventLog.subscribeCampaign(campaignId, parsedAfterSeq, {
				isClosed: () => ws.readyState !== WebSocket.OPEN,
				isBackpressured: () => ws.bufferedAmount > 512 * 1024,
				onBatch: (batch) => {
					if (snapshotSent || ws.readyState !== WebSocket.OPEN) return;
					for (const evt of batch.events) {
						if (ws.readyState !== WebSocket.OPEN) break;
						ws.send(JSON.stringify(evt));
					}
				},
				onSnapshotRequired: (frame) => {
					if (snapshotSent) return;
					snapshotSent = true;
					if (unsub) {
						activeCampaignSubscriptions.delete(unsub);
						unsub();
					}
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(JSON.stringify(frame));
						ws.close(1000, frame.reason);
					}
				},
			}).unsubscribe;
			if (!snapshotSent && unsub) {
				activeCampaignSubscriptions.add(unsub);
			}
			ws.on("close", () => {
				if (unsub) {
					activeCampaignSubscriptions.delete(unsub);
					unsub();
				}
			});
		});
	});

	await new Promise<void>((resolveReady, rejectReady) => {
		server.once("error", rejectReady);
		server.listen(port, host, () => {
			server.off("error", rejectReady);
			resolveReady();
		});
	});

	const addr = server.address() as AddressInfo;
	const actualPort = addr.port;
	return {
		server,
		wss,
		port: actualPort,
		baseUrl: `http://${host}:${actualPort}`,
		wsBaseUrl: `ws://${host}:${actualPort}`,
		async close() {
			for (const unsub of [...activeCampaignSubscriptions]) {
				activeCampaignSubscriptions.delete(unsub);
				unsub();
			}
			for (const unsub of [...activeThreadSubscriptions]) {
				activeThreadSubscriptions.delete(unsub);
				unsub();
			}
			for (const unsub of [...activeConversationSubscriptions]) {
				activeConversationSubscriptions.delete(unsub);
				unsub();
			}
			for (const client of wss.clients) {
				client.terminate();
			}
			await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}
