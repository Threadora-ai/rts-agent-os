import type {
	ApprovalRuleRecord,
	BattlefieldEventEnvelope,
	CampaignApplyResult,
	CampaignClientFrame,
	CampaignMountRevisionRecord,
	CampaignRecord,
	CampaignRollbackPreview,
	CampaignRollbackReceipt,
	CampaignSnapshot,
	CampaignStreamStatus,
	CampaignTurnRecord,
	ConversationRecord,
	ConversationSnapshot,
	ConversationStreamFrame,
	ConversationStreamStatus,
	DecisionCard,
	DesktopAppInfo,
	DesktopPreferences,
	EcosystemManifest,
	EcosystemPluginBundleRecord,
	EcosystemResourceOverride,
	EcosystemTrustGrantRecord,
	ExecutionStrategy,
	FetchProviderModelsResponse,
	KernelHealthInfo,
	NormalVsRtsComparison,
	PendingCampaignMountConflictRecord,
	PendingRewindConflictRecord,
	PermissionLevel,
	PreferenceMutationOp,
	PreviewState,
	ProjectBuildingRecord,
	RegistryResponse,
	RuntimeSettingsSnapshot,
	SessionType,
	SquadMemberProfile,
	TerminalLogChunk,
	ThinkingLevel,
	ThreadApprovalCard,
	ThreadAttachmentRecord,
	ThreadDiffFile,
	ThreadRecord,
	ThreadRedBlueState,
	ThreadSnapshot,
	ThreadStreamFrame,
	ThreadStreamStatus,
	ThreadTrashRecord,
	ThreadAuditEntry,
	TurnCheckpoint,
	TurnDeliveryFileRecord,
	TurnRewindPreview,
	TurnRewindResult,
	VaultProviderSummary,
	WorkspaceMountRecord,
	WorkspaceSandboxMode,
	WorkspaceTempArtifactsCleanResult,
	WorkspaceTempArtifactsResult,
} from "./types.ts";

export class KernelApiError extends Error {
	status: number;
	payload?: unknown;

	constructor(message: string, status: number, payload?: unknown) {
		super(message);
		this.name = "KernelApiError";
		this.status = status;
		this.payload = payload;
	}
}

function bridge() {
	if (!window.rtsDesktop) {
		throw new Error("Electron preload bridge (window.rtsDesktop) is not available");
	}
	return window.rtsDesktop;
}

function unwrapIpcResult<T>(res: unknown): T {
	if (res && typeof res === "object" && "__rtsError" in res && (res as { __rtsError?: unknown }).__rtsError === true) {
		const errRes = res as { status?: unknown; message?: unknown; payload?: unknown };
		throw new KernelApiError(
			String(errRes.message ?? "Kernel request failed"),
			typeof errRes.status === "number" ? errRes.status : 500,
			errRes.payload,
		);
	}
	return res as T;
}

async function callKernel<T>(method: "GET" | "POST" | "DELETE", reqPath: string, body?: unknown): Promise<T> {
	const res = await bridge().api<
		T | { __rtsError?: boolean; status?: number; message?: string; payload?: unknown }
	>(method, reqPath, body);
	return unwrapIpcResult<T>(res);
}

export const desktopApi = {
	getAppInfo(): Promise<DesktopAppInfo> {
		return bridge().getAppInfo();
	},
	getHealth(): Promise<KernelHealthInfo> {
		return callKernel("GET", "/v1/health");
	},
	pickWorkspaceFolder(): Promise<{ canceled: boolean; path?: string }> {
		return bridge().pickWorkspaceFolder();
	},
	pickPluginBundle(mode: "zip" | "dir"): Promise<{ canceled: boolean; path?: string }> {
		return bridge().pickPluginBundle(mode);
	},
	setWindowTheme(theme: "dark" | "light"): Promise<{ theme: "dark" | "light" }> {
		return bridge().setWindowTheme(theme);
	},
	savePreferences(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences & { runtimeSyncWarning?: string }> {
		return bridge().savePreferences(patch);
	},
	mutatePreferences(operation: PreferenceMutationOp): Promise<DesktopPreferences> {
		return bridge().mutatePreferences(operation);
	},
	openExternal(url: string): Promise<void> {
		return bridge().openExternal(url);
	},
	openLocalFile(
		pathOrPayload: string | { path: string; threadId?: string; campaignId?: string },
	): Promise<{ ok: boolean; path: string }> {
		return bridge().openLocalFile(pathOrPayload);
	},
	revealInExplorer(
		pathOrPayload: string | { path: string; threadId?: string; campaignId?: string },
	): Promise<{ ok: boolean; path: string }> {
		return bridge().revealInExplorer(pathOrPayload);
	},
	openFolder(target: { kind: "dataDir" } | { kind: "workspace"; workspaceId: string }): Promise<{
		ok: boolean;
		path: string;
	}> {
		return bridge().openFolder(target);
	},
	readEvidenceImage(imagePath: string): Promise<{
		ok: boolean;
		mimeType?: string;
		dataUrl?: string;
		error?: string;
	}> {
		return bridge().readEvidenceImage(imagePath);
	},
	getRegistry(): Promise<RegistryResponse> {
		return callKernel("GET", "/v1/registry");
	},
	saveProviderKey(payload: {
		providerId: string;
		apiKey?: string;
		name?: string;
		baseUrl?: string;
		modelId?: string;
		reasoning?: boolean;
		supportsImages?: boolean;
		isCustom?: boolean;
		discoverModels?: boolean;
	}): Promise<{
		vaultSummary: VaultProviderSummary[];
		registry: RegistryResponse;
		discoveredCount?: number;
		discoveryError?: string;
	}> {
		return bridge().saveProviderKey(payload);
	},
	fetchProviderModels(payload: {
		providerId?: string;
		apiKey?: string;
		baseUrl?: string;
		allConfigured?: boolean;
		persist?: boolean;
	}): Promise<FetchProviderModelsResponse> {
		return bridge().fetchProviderModels(payload);
	},
	deleteProviderKey(providerId: string): Promise<{ vaultSummary: VaultProviderSummary[]; registry: RegistryResponse }> {
		return bridge().deleteProviderKey(providerId);
	},
	resyncVaultKeys(): Promise<{
		vaultSummary: VaultProviderSummary[];
		registry: RegistryResponse;
		syncWarnings: Array<{ providerId: string; message: string }>;
	}> {
		return bridge().resyncVaultKeys();
	},
	listWorkspaces(): Promise<{ workspaces: WorkspaceMountRecord[] }> {
		return callKernel("GET", "/v1/workspaces");
	},
	mountWorkspace(rootPath: string): Promise<{ workspace: WorkspaceMountRecord }> {
		return callKernel("POST", "/v1/workspaces", { rootPath });
	},
	listWorkspaceBuildings(
		workspaceId: string,
	): Promise<{ workspaceId: string; buildings: ProjectBuildingRecord[] }> {
		return callKernel("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/buildings`);
	},
	listApprovalRules(
		workspaceId: string,
	): Promise<{ workspaceId: string; rules: ApprovalRuleRecord[] }> {
		return callKernel("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/approval-rules`);
	},
	deleteApprovalRule(ruleId: string): Promise<{ deleted: boolean; ruleId: string }> {
		return callKernel("DELETE", `/v1/approval-rules/${encodeURIComponent(ruleId)}`);
	},
	deleteWorkspace(workspaceId: string): Promise<{ deleted: boolean }> {
		return callKernel("DELETE", `/v1/workspaces/${encodeURIComponent(workspaceId)}`);
	},
	listWorkspaceTempArtifacts(workspaceId: string): Promise<WorkspaceTempArtifactsResult> {
		return callKernel("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/temp-artifacts`);
	},
	cleanWorkspaceTempArtifacts(
		workspaceId: string,
		payload: { paths?: string[]; dryRun?: boolean } = {},
	): Promise<WorkspaceTempArtifactsCleanResult> {
		return callKernel("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/temp-artifacts/clean`, payload);
	},
	getWorkspaceEcosystem(
		workspaceId: string,
	): Promise<{ workspaceId: string; manifest: EcosystemManifest; trustGrants: EcosystemTrustGrantRecord[] }> {
		return callKernel("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/ecosystem`);
	},
	importEcosystemBundle(
		workspaceId: string,
		payload: { sourcePath: string; sourceType?: "local_dir" | "local_git" | "zip_import"; name?: string },
	): Promise<{
		bundle: EcosystemPluginBundleRecord;
		manifest: EcosystemManifest;
		trustGrants: EcosystemTrustGrantRecord[];
	}> {
		return callKernel("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/ecosystem/import`, payload);
	},
	deleteEcosystemBundle(
		workspaceId: string,
		bundleId: string,
	): Promise<{ deleted: boolean; bundleId: string; manifest: EcosystemManifest; trustGrants: EcosystemTrustGrantRecord[] }> {
		return callKernel(
			"DELETE",
			`/v1/workspaces/${encodeURIComponent(workspaceId)}/ecosystem/bundles/${encodeURIComponent(bundleId)}`,
		);
	},
	confirmEcosystemTrust(
		workspaceId: string,
		payload: {
			confirmed: true;
			resourceKind: "mcp_server" | "hook" | "command";
			resourceId: string;
			launchSpecDigest: string;
			bundleRevision?: string;
			allowedEnvKeys?: string[];
			confirmedSummary: string;
		},
	): Promise<{
		grant: EcosystemTrustGrantRecord;
		manifest: EcosystemManifest;
		trustGrants: EcosystemTrustGrantRecord[];
	}> {
		return callKernel("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/ecosystem/trust`, payload);
	},
	revokeEcosystemTrust(
		workspaceId: string,
		resourceKind: "mcp_server" | "hook" | "command",
		resourceId: string,
	): Promise<{ revoked: boolean; manifest: EcosystemManifest; trustGrants: EcosystemTrustGrantRecord[] }> {
		return callKernel(
			"DELETE",
			`/v1/workspaces/${encodeURIComponent(workspaceId)}/ecosystem/trust?resourceKind=${encodeURIComponent(resourceKind)}&resourceId=${encodeURIComponent(resourceId)}`,
		);
	},
	setEcosystemOverride(
		workspaceId: string,
		payload: { resourceId: string; enabled?: boolean; exposure?: "deferred" | "direct" | "hidden" },
	): Promise<{
		override: EcosystemResourceOverride;
		manifest: EcosystemManifest;
		trustGrants: EcosystemTrustGrantRecord[];
	}> {
		return callKernel("POST", `/v1/workspaces/${encodeURIComponent(workspaceId)}/ecosystem/override`, payload);
	},
	listThreads(workspaceId?: string, options?: { includeArchived?: boolean }): Promise<{ threads: ThreadRecord[] }> {
		const params = new URLSearchParams();
		if (workspaceId) params.set("workspaceId", workspaceId);
		if (options?.includeArchived) params.set("includeArchived", "1");
		const qs = params.toString();
		return callKernel("GET", `/v1/threads${qs ? `?${qs}` : ""}`);
	},
	archiveThread(threadId: string, reason?: string): Promise<{ thread: ThreadRecord }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/archive`, reason ? { reason } : {});
	},
	unarchiveThread(threadId: string, reason?: string): Promise<{ thread: ThreadRecord }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/unarchive`, reason ? { reason } : {});
	},
	listThreadTrash(workspaceId?: string): Promise<{ threads: ThreadTrashRecord[] }> {
		const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
		return callKernel("GET", `/v1/threads/trash${qs}`);
	},
	restoreThreadFromTrash(threadId: string, reason?: string): Promise<{ thread: ThreadRecord; restored: boolean }> {
		return callKernel("POST", `/v1/threads/trash/${encodeURIComponent(threadId)}/restore`, reason ? { reason } : {});
	},
	batchDeleteThreads(payload: {
		threadIds: string[];
		dryRun?: boolean;
		reason?: string;
	}): Promise<{
		dryRun?: boolean;
		threads?: Array<{ threadId: string; title: string; updatedAt: string; messageCount: number }>;
		deletedThreadIds?: string[];
		recoverableUntil?: string;
	}> {
		return callKernel("POST", "/v1/threads/batch-delete", payload);
	},
	listThreadAudit(options?: { workspaceId?: string; limit?: number }): Promise<{ entries: ThreadAuditEntry[] }> {
		const params = new URLSearchParams();
		if (options?.workspaceId) params.set("workspaceId", options.workspaceId);
		if (options?.limit !== undefined) params.set("limit", String(options.limit));
		const qs = params.toString();
		return callKernel("GET", `/v1/threads/audit${qs ? `?${qs}` : ""}`);
	},
	createThread(input: {
		workspaceId?: string;
		title?: string;
		sessionType?: SessionType;
		strategy?: ExecutionStrategy;
		permissionLevel?: PermissionLevel;
		sandboxMode?: WorkspaceSandboxMode;
		mainProviderId?: string;
		mainModelId?: string;
		subProviderId?: string;
		subModelId?: string;
		thinkingLevel?: ThinkingLevel;
		redProviderId?: string | null;
		redModelId?: string | null;
		redThinkingLevel?: ThinkingLevel | null;
	}): Promise<{ thread: ThreadRecord; snapshot: ThreadSnapshot }> {
		return callKernel("POST", "/v1/threads", input);
	},
	bindThreadWorkspace(
		threadId: string,
		input: {
			workspaceId: string;
			sandboxMode?: WorkspaceSandboxMode;
			permissionLevel?: PermissionLevel;
		},
	): Promise<{ thread: ThreadRecord; snapshot: ThreadSnapshot }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/bind-workspace`, input);
	},
	getThreadSnapshot(threadId: string): Promise<ThreadSnapshot> {
		return callKernel("GET", `/v1/threads/${encodeURIComponent(threadId)}`);
	},
	deleteThread(threadId: string): Promise<{ deleted: boolean }> {
		return callKernel("DELETE", `/v1/threads/${encodeURIComponent(threadId)}`);
	},
	updateThreadConfig(
		threadId: string,
		patch: Partial<
			Pick<
				ThreadRecord,
				| "title"
				| "strategy"
				| "permissionLevel"
				| "mainProviderId"
				| "mainModelId"
				| "subProviderId"
				| "subModelId"
				| "thinkingLevel"
				| "subThinkingLevel"
				| "redProviderId"
				| "redModelId"
				| "redThinkingLevel"
			>
		>,
	): Promise<{ thread: ThreadRecord }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/config`, patch);
	},
	getRuntimeSettings(): Promise<RuntimeSettingsSnapshot> {
		return callKernel("GET", "/v1/runtime/settings");
	},
	sendTurn(
		threadId: string,
		input: {
			text: string;
			clientTurnId: string;
			mode?: "send" | "queue" | "steer";
			thinkingLevel?: ThinkingLevel;
			attachmentIds?: string[];
			replyToFindingId?: string;
			redBlueEnabled?: boolean;
			autoConverge?: boolean;
			reviewChainId?: string;
		},
	): Promise<{ status: "started" | "queued" | "duplicate" | "compacted"; thread: ThreadRecord; snapshot?: ThreadSnapshot }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/turns`, input);
	},
	async uploadThreadAttachment(
		threadId: string,
		payload: { bytes: Uint8Array; mimeType?: string; originalName?: string },
	): Promise<{ attachment: ThreadAttachmentRecord }> {
		const res = await bridge().uploadThreadAttachment({
			threadId,
			bytes: payload.bytes,
			mimeType: payload.mimeType,
			originalName: payload.originalName,
		});
		return unwrapIpcResult<{ attachment: ThreadAttachmentRecord }>(res);
	},
	async pickAndUploadThreadImages(
		threadId: string,
		maxCount = 4,
	): Promise<{ canceled: boolean; attachments: ThreadAttachmentRecord[]; errors: string[] }> {
		const res = await bridge().pickAndUploadThreadImages({ threadId, maxCount });
		return unwrapIpcResult<{ canceled: boolean; attachments: ThreadAttachmentRecord[]; errors: string[] }>(res);
	},
	async getThreadAttachment(
		threadId: string,
		attachmentId: string,
	): Promise<{ bytes: Uint8Array; mimeType: string }> {
		const res = await bridge().getThreadAttachment({ threadId, attachmentId });
		return unwrapIpcResult<{ bytes: Uint8Array; mimeType: string }>(res);
	},
	async deleteThreadAttachment(
		threadId: string,
		attachmentId: string,
	): Promise<{ deleted: boolean; attachmentId: string }> {
		const res = await bridge().deleteThreadAttachment({ threadId, attachmentId });
		return unwrapIpcResult<{ deleted: boolean; attachmentId: string }>(res);
	},
	compactThread(
		threadId: string,
		customInstructions?: string,
	): Promise<{ snapshot: ThreadSnapshot; thread: ThreadRecord; preview?: string }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/compact`, {
			...(customInstructions ? { customInstructions } : {}),
		});
	},
	abortThread(threadId: string): Promise<{ thread: ThreadRecord }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/abort`, {});
	},
	listThreadFiles(
		threadId: string,
	): Promise<{ threadId: string; files: Array<{ path: string; size: number }>; truncated?: boolean }> {
		return callKernel("GET", `/v1/threads/${encodeURIComponent(threadId)}/files`);
	},
	listThreadArtifacts(
		threadId: string,
		scope: "turn" | "session" = "session",
		turnId?: string,
	): Promise<{
		threadId: string;
		scope: "turn" | "session";
		baselineId?: string;
		artifacts: TurnDeliveryFileRecord[];
	}> {
		const qs = turnId ? `scope=${encodeURIComponent(scope)}&turnId=${encodeURIComponent(turnId)}` : `scope=${encodeURIComponent(scope)}`;
		return callKernel("GET", `/v1/threads/${encodeURIComponent(threadId)}/artifacts?${qs}`);
	},
	readThreadFile(
		threadId: string,
		filePath: string,
	): Promise<{ path: string; size: number; content: string }> {
		return callKernel(
			"GET",
			`/v1/threads/${encodeURIComponent(threadId)}/files/content?path=${encodeURIComponent(filePath)}`,
		);
	},
	getThreadDiff(threadId: string): Promise<{ threadId: string; diff: ThreadDiffFile[] }> {
		return callKernel("GET", `/v1/threads/${encodeURIComponent(threadId)}/diff`);
	},
	applyThreadDiff(
		threadId: string,
		selectedPaths?: string[],
		operationId?: string,
	): Promise<{ appliedPaths: string[]; diff: ThreadDiffFile[]; idempotentReplay?: boolean }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/apply`, {
			selectedPaths,
			...(operationId ? { operationId } : {}),
		});
	},
	discardThreadDiff(threadId: string): Promise<{ diff: ThreadDiffFile[] }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/discard`, {});
	},
	listThreadCheckpoints(threadId: string): Promise<{
		threadId: string;
		checkpoints: TurnCheckpoint[];
		pendingRewindConflict: PendingRewindConflictRecord | null;
	}> {
		return callKernel("GET", `/v1/threads/${encodeURIComponent(threadId)}/checkpoints`);
	},
	previewThreadRewind(threadId: string, turnId: string): Promise<TurnRewindPreview> {
		return callKernel(
			"GET",
			`/v1/threads/${encodeURIComponent(threadId)}/checkpoints/${encodeURIComponent(turnId)}/rewind-preview`,
		);
	},
	rewindThreadToTurn(threadId: string, turnId: string): Promise<TurnRewindResult> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/rewind`, { turnId });
	},
	resolvePendingRewindConflict(
		threadId: string,
		opId: string,
	): Promise<{ resolved: boolean; opId: string; snapshot?: ThreadSnapshot }> {
		return callKernel(
			"POST",
			`/v1/threads/${encodeURIComponent(threadId)}/rewind-conflicts/${encodeURIComponent(opId)}/resolve`,
			{},
		);
	},
	resolveApproval(
		threadId: string,
		decisionId: string,
		chosenOptionId: string,
	): Promise<{ approval: ThreadApprovalCard }> {
		return callKernel(
			"POST",
			`/v1/threads/${encodeURIComponent(threadId)}/approvals/${encodeURIComponent(decisionId)}`,
			{ chosenOptionId },
		);
	},
	answerThreadQuestion(
		threadId: string,
		questionId: string,
		payload: import("./types.ts").ThreadQuestionAnswerInput,
	): Promise<{ question: import("./types.ts").ThreadQuestionCard }> {
		return callKernel(
			"POST",
			`/v1/threads/${encodeURIComponent(threadId)}/questions/${encodeURIComponent(questionId)}`,
			payload,
		);
	},
	startPreview(threadId: string, entryPath?: string): Promise<{ preview: PreviewState }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/preview/start`, { entryPath });
	},
	stopPreview(threadId: string): Promise<{ preview: PreviewState }> {
		return callKernel("POST", `/v1/threads/${encodeURIComponent(threadId)}/preview/stop`, {});
	},
	subscribeThread(threadId: string, afterSeq?: number): Promise<{ ok: boolean }> {
		return bridge().subscribeThread(threadId, afterSeq);
	},
	unsubscribeThread(): Promise<{ ok: boolean }> {
		return bridge().unsubscribeThread();
	},
	onThreadEvent(callback: (evt: ThreadStreamFrame) => void): () => void {
		return bridge().onThreadEvent(callback);
	},
	onThreadStreamStatus(callback: (status: ThreadStreamStatus) => void): () => void {
		return bridge().onThreadStreamStatus(callback);
	},
	// Milestone 2: RTS Campaigns & Barracks
	listCampaigns(workspaceId?: string): Promise<{ campaigns: CampaignRecord[] }> {
		const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
		return callKernel("GET", `/v1/campaigns${qs}`);
	},
	createCampaign(input: {
		goal: string;
		workspaceId?: string;
		maxTokens?: number;
		maxCostUsd?: number;
		maxConcurrency?: number;
		defaultProviderId?: string;
		defaultModelId?: string;
		requireBlueprintApproval?: boolean;
		enableLlmRedCritic?: boolean;
		autoStart?: boolean;
	}): Promise<{ campaign: CampaignRecord; snapshot: CampaignSnapshot }> {
		return callKernel("POST", "/v1/campaigns", input);
	},
	getCampaignSnapshot(campaignId: string): Promise<CampaignSnapshot> {
		return callKernel("GET", `/v1/campaigns/${encodeURIComponent(campaignId)}`);
	},
	startCampaign(campaignId: string): Promise<{ started: boolean; campaignId: string }> {
		return callKernel("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/start`, {});
	},
	cancelCampaign(campaignId: string): Promise<{ campaign: CampaignRecord }> {
		return callKernel("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/actions`, { action: "cancel" });
	},
	continueCampaign(
		campaignId: string,
		payload: { text: string; clientTurnId?: string; expectedBaseRevision?: number },
	): Promise<{ turn: CampaignTurnRecord; idempotentReplay: boolean }> {
		return callKernel("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/turns`, payload);
	},
	resolveCampaignTurn(
		campaignId: string,
		turnId: string,
		action: "confirm_write" | "switch_to_question" | "cancel",
	): Promise<{ turn: CampaignTurnRecord }> {
		return callKernel(
			"POST",
			`/v1/campaigns/${encodeURIComponent(campaignId)}/turns/${encodeURIComponent(turnId)}/confirm`,
			{ action },
		);
	},
	deleteCampaign(campaignId: string): Promise<{ deleted: boolean }> {
		return callKernel("DELETE", `/v1/campaigns/${encodeURIComponent(campaignId)}`);
	},
	verifyCampaign(campaignId: string): Promise<{ result: unknown }> {
		return callKernel("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/verify`, {});
	},
	resolveCampaignDecision(
		campaignId: string,
		decisionId: string,
		payload: { expectedRevision: number; chosenOptionId: string; idempotencyKey?: string },
	): Promise<{ decision: DecisionCard; idempotentReplay: boolean }> {
		return callKernel(
			"POST",
			`/v1/campaigns/${encodeURIComponent(campaignId)}/decisions/${encodeURIComponent(decisionId)}`,
			payload,
		);
	},
	listCampaignFiles(campaignId: string): Promise<{ campaignId: string; files: Array<{ path: string; size: number }> }> {
		return callKernel("GET", `/v1/campaigns/${encodeURIComponent(campaignId)}/files`);
	},
	readCampaignFile(
		campaignId: string,
		filePath: string,
	): Promise<{ path: string; size: number; content: string }> {
		return callKernel(
			"GET",
			`/v1/campaigns/${encodeURIComponent(campaignId)}/files/content?path=${encodeURIComponent(filePath)}`,
		);
	},
	getCampaignDiff(campaignId: string): Promise<{ campaignId: string; revision: number; diff: ThreadDiffFile[] }> {
		return callKernel("GET", `/v1/campaigns/${encodeURIComponent(campaignId)}/diff?view=structured`);
	},
	applyCampaign(
		campaignId: string,
		options?: { selectedPaths?: string[]; force?: boolean },
	): Promise<CampaignApplyResult> {
		return callKernel("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/apply`, options ?? {});
	},
	listCampaignMountRevisions(campaignId: string): Promise<{
		campaignId: string;
		revisions: CampaignMountRevisionRecord[];
		pendingConflicts: PendingCampaignMountConflictRecord[];
	}> {
		return callKernel("GET", `/v1/campaigns/${encodeURIComponent(campaignId)}/mount-revisions`);
	},
	resolveCampaignMountConflict(campaignId: string, opId: string): Promise<{ resolved: boolean; opId: string }> {
		return callKernel(
			"POST",
			`/v1/campaigns/${encodeURIComponent(campaignId)}/mount-conflicts/${encodeURIComponent(opId)}/resolve`,
			{},
		);
	},
	readCampaignLogs(campaignId: string, streamId: string, offset = 0, limit = 65536): Promise<TerminalLogChunk> {
		return callKernel(
			"GET",
			`/v1/campaigns/${encodeURIComponent(campaignId)}/logs?stream=${encodeURIComponent(streamId)}&offset=${offset}&limit=${limit}`,
		);
	},
	startCampaignPreview(campaignId: string, entryPath?: string): Promise<{ preview: PreviewState }> {
		return callKernel("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/preview/start`, { entryPath });
	},
	stopCampaignPreview(campaignId: string): Promise<{ preview: PreviewState }> {
		return callKernel("POST", `/v1/campaigns/${encodeURIComponent(campaignId)}/preview/stop`, {});
	},
	compareCampaignWithThread(campaignId: string, threadId: string): Promise<NormalVsRtsComparison> {
		return callKernel(
			"GET",
			`/v1/campaigns/${encodeURIComponent(campaignId)}/comparison?threadId=${encodeURIComponent(threadId)}`,
		);
	},
	getRosterRegistry(): Promise<{
		members: SquadMemberProfile[];
		providerPresets: RegistryResponse["providerPresets"];
		providerAuthStatus: RegistryResponse["providerAuthStatus"];
	}> {
		return callKernel("GET", "/v1/registry");
	},
	upsertRosterMember(member: SquadMemberProfile): Promise<{ member: SquadMemberProfile }> {
		return callKernel("POST", "/v1/registry/members", member);
	},
	removeRosterMember(memberId: string): Promise<{ removed: boolean }> {
		return callKernel("DELETE", `/v1/registry/members/${encodeURIComponent(memberId)}`);
	},
	resetRosterDefaults(
		defaultProviderId?: string,
		defaultModelId?: string,
	): Promise<{ members: SquadMemberProfile[] }> {
		return callKernel("POST", "/v1/registry/reset", { defaultProviderId, defaultModelId });
	},
	exportRosterPreset(format: "json" | "yaml"): Promise<{ format: string; content: string }> {
		return callKernel("GET", `/v1/registry/presets/export?format=${format}`);
	},
	importRosterPreset(format: "json" | "yaml", content: string): Promise<{ preset: unknown }> {
		return callKernel("POST", "/v1/registry/presets/import", { format, content });
	},
	subscribeCampaign(campaignId: string, afterSeq?: number): Promise<{ ok: boolean }> {
		return bridge().subscribeCampaign(campaignId, afterSeq);
	},
	unsubscribeCampaign(): Promise<{ ok: boolean }> {
		return bridge().unsubscribeCampaign();
	},
	onCampaignEvent(callback: (evt: CampaignClientFrame) => void): () => void {
		return bridge().onCampaignEvent(callback);
	},
	onCampaignStreamStatus(callback: (status: CampaignStreamStatus) => void): () => void {
		return bridge().onCampaignStreamStatus(callback);
	},
	previewCampaignRollback(campaignId: string, firstRevisionId: string | number): Promise<CampaignRollbackPreview> {
		return bridge().previewCampaignRollback(campaignId, firstRevisionId);
	},
	rollbackCampaign(campaignId: string, previewId: string, operationId?: string): Promise<CampaignRollbackReceipt> {
		return bridge().rollbackCampaign(campaignId, previewId, operationId);
	},
	listConversations(workspaceId?: string): Promise<{ conversations: ConversationRecord[] }> {
		const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
		return callKernel("GET", `/v1/conversations${qs}`);
	},
	createConversation(input: {
		workspaceId?: string;
		title?: string;
		sessionType?: SessionType;
		strategy?: ExecutionStrategy;
		permissionLevel?: PermissionLevel;
		sandboxMode?: WorkspaceSandboxMode;
		mainProviderId?: string;
		mainModelId?: string;
		subProviderId?: string;
		subModelId?: string;
		thinkingLevel?: ThinkingLevel;
		redProviderId?: string | null;
		redModelId?: string | null;
		redThinkingLevel?: ThinkingLevel | null;
	}): Promise<{ conversation: ConversationRecord; thread: ThreadRecord; snapshot: ConversationSnapshot }> {
		return callKernel("POST", "/v1/conversations", input);
	},
	getConversationSnapshot(conversationId: string): Promise<ConversationSnapshot> {
		return callKernel("GET", `/v1/conversations/${encodeURIComponent(conversationId)}`);
	},
	sendConversationTurn(
		conversationId: string,
		input: {
			text: string;
			clientTurnId?: string;
			mode?: "send" | "queue" | "steer";
			thinkingLevel?: ThinkingLevel;
			attachmentIds?: string[];
			expectedBaseRevision?: number;
			replyToFindingId?: string;
			redBlueEnabled?: boolean;
		},
	): Promise<{
		status?: "started" | "queued" | "duplicate" | "compacted";
		thread?: ThreadRecord;
		snapshot?: ConversationSnapshot;
		turn?: CampaignTurnRecord;
		idempotentReplay?: boolean;
	}> {
		return callKernel("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/turns`, input);
	},
	getConversationRedBlue(conversationId: string): Promise<{ redBlue: ThreadRedBlueState }> {
		return callKernel("GET", `/v1/conversations/${encodeURIComponent(conversationId)}/red-blue`);
	},
	toggleConversationRedBlue(
		conversationId: string,
		enabled: boolean,
	): Promise<{ redBlue: ThreadRedBlueState; thread?: ThreadRecord }> {
		return callKernel("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/red-blue/toggle`, {
			enabled,
		});
	},
	startConversationRedBlue(
		conversationId: string,
		opts?: {
			changedPaths?: string[];
			goal?: string;
			auditFocusAreas?: string[];
			includeOptimizations?: boolean;
			enableLlmRedCritic?: boolean;
			wait?: boolean;
		},
	): Promise<{ started: boolean; redBlue: ThreadRedBlueState }> {
		return callKernel("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/red-blue/start`, opts ?? {});
	},
	recheckConversationRedBlue(
		conversationId: string,
		opts?: {
			changedPaths?: string[];
			goal?: string;
			customAuditPrompt?: string;
			auditFocusAreas?: string[];
			includeOptimizations?: boolean;
			enableLlmRedCritic?: boolean;
			wait?: boolean;
		},
	): Promise<{ started: boolean; redBlue: ThreadRedBlueState }> {
		return callKernel(
			"POST",
			`/v1/conversations/${encodeURIComponent(conversationId)}/red-blue/recheck`,
			opts ?? {},
		);
	},
	cancelConversationRedBlue(conversationId: string): Promise<{ redBlue: ThreadRedBlueState }> {
		return callKernel("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/red-blue/cancel`, {});
	},
	acceptConversationRedBlue(
		conversationId: string,
		opts?: { findingIds?: string[]; reason?: string },
	): Promise<{ redBlue: ThreadRedBlueState }> {
		return callKernel("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/red-blue/accept`, opts ?? {});
	},
	bindConversationWorkspace(
		conversationId: string,
		input: {
			workspaceId: string;
			sandboxMode?: WorkspaceSandboxMode;
			permissionLevel?: PermissionLevel;
		},
	): Promise<{ conversation: ConversationRecord; thread: ThreadRecord; snapshot: ConversationSnapshot }> {
		return callKernel("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/bind-workspace`, input);
	},
	applyConversationDiff(
		conversationId: string,
		payload: {
			selectedPaths?: string[];
			operationId?: string;
			force?: boolean;
			expectedMountBase?: string;
		},
	): Promise<{ appliedPaths: string[]; diff?: ThreadDiffFile[]; idempotentReplay?: boolean } & Partial<CampaignApplyResult>> {
		return callKernel("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/apply`, payload);
	},
	subscribeConversation(conversationId: string, afterSeq?: number): Promise<{ ok: boolean }> {
		return bridge().subscribeConversation(conversationId, afterSeq);
	},
	unsubscribeConversation(): Promise<{ ok: boolean }> {
		return bridge().unsubscribeConversation();
	},
	onConversationEvent(callback: (evt: ConversationStreamFrame) => void): () => void {
		return bridge().onConversationEvent(callback);
	},
	onConversationStreamStatus(callback: (status: ConversationStreamStatus) => void): () => void {
		return bridge().onConversationStreamStatus(callback);
	},
};
