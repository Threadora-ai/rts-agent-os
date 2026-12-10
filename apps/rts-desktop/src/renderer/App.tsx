import { type CSSProperties, type MouseEvent as ReactMouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktopApi, KernelApiError } from "./api.ts";
import { BarracksModal } from "./components/rts/BarracksModal.tsx";
import { ComparisonModal } from "./components/rts/ComparisonModal.tsx";
import { RtsBattlefieldPane } from "./components/rts/RtsBattlefieldPane.tsx";
import { RtsWorkbench, type RtsWorkbenchTab } from "./components/rts/RtsWorkbench.tsx";
import { ConversationPane } from "./components/ConversationPane.tsx";
import { RedReviewPane } from "./components/RedReviewPane.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { TacticalDrawer } from "./components/TacticalDrawer.tsx";
import { TitleBar } from "./components/TitleBar.tsx";
import { ToastStack } from "./components/ToastStack.tsx";
import { Workbench, type WorkbenchTab } from "./components/Workbench.tsx";
import {
	type AppMode,
	type BattlefieldEventEnvelope,
	type BattlefieldUnitState,
	type BudgetState,
	type CampaignApplyConflict,
	type CampaignApplyResult,
	type CampaignMountRevisionRecord,
	type CampaignPhaseName,
	type CampaignRecord,
	type CampaignSnapshot,
	type CampaignStreamStatus,
	type CampaignTurnRecord,
	type CampaignUsageSummary,
	type DecisionCard,
	type DesktopInteractionStyle,
	type DesktopPreferences,
	type EvidenceFocusRequest,
	type FogTotals,
	type LiveTurnMetrics,
	type PendingCampaignMountConflictRecord,
	type PendingRewindConflictRecord,
	type PreferenceMutationOp,
	type PreviewState,
	type ProjectBuildingRecord,
	type ProviderAuthStatus,
	type ProviderPreset,
	type RedAuditCategory,
	type RedBlueArenaMessage,
	type RedBlueCheckRun,
	type RedBlueLiveStreamState,
	type RedBlueStreamDeltaPayload,
	type SectorBlueprint,
	type SessionType,
	type SettingsTabId,
	type StreamingDraft,
	type SubagentActivity,
	type ThinkingLevel,
	type ThreadApprovalCard,
	type ThreadContextUsage,
	type ThreadDiffFile,
	type ThreadLastCompaction,
	type ThreadMessageRecord,
	type ThreadModelCapabilities,
	type ThreadParallelPlanPayload,
	type ThreadParallelSectorPayload,
	type ThreadPlanState,
	type ThreadQuestionAnswerInput,
	type ThreadQuestionCard,
	type ThreadRecord,
	type ThreadRedBlueState,
	type ThreadSnapshot,
	type ThreadStreamFrame,
	type ThreadStreamStatus,
	type ThreadToolCallRecord,
	type ThreadToolDeltaPayload,
	type ThreadUsageSummary,
	type ToastItem,
	type TurnCheckpoint,
	type TurnDeliveryFileRecord,
	type TurnRewindPreview,
	type TurnRewindResult,
	UNBOUND_WORKSPACE_ID,
	type VaultProviderSummary,
	type VerificationFinding,
	type WorkspaceMountRecord,
} from "./types.ts";
import {
	resolveConfiguredRedModelSelection,
	resolveConfiguredSubModelSelection,
	resolveConfiguredVisionBridgeLabel,
	resolveDefaultModelSelection,
} from "./utils/model-resolver.ts";
import { createThreadFenceTracker } from "./utils/thread-fence.ts";

const CAMPAIGN_TURN_STATUS_RANK: Record<CampaignTurnRecord["status"], number> = {
	awaiting_confirmation: 0,
	running: 1,
	completed: 2,
	failed: 2,
	cancelled: 2,
};

function summarizeToolArgsForMetrics(toolName: string, args: Record<string, unknown>): string | undefined {
	if (toolName === "patch_files" && Array.isArray(args.operations)) {
		const paths = args.operations
			.map((op) => (op && typeof op === "object" ? (op as { path?: unknown }).path : undefined))
			.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
			.map((p) => p.trim());
		if (paths.length === 1) return paths[0];
		if (paths.length > 1) return `${paths[0]} 等 ${paths.length} 处`;
	}
	if (toolName === "read_batch" && Array.isArray(args.requests)) {
		const paths = args.requests
			.map((req) => (req && typeof req === "object" ? (req as { path?: unknown }).path : undefined))
			.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
			.map((p) => p.trim());
		if (paths.length === 1) return paths[0];
		if (paths.length > 1) return `${paths[0]} 等 ${paths.length} 处`;
	}
	if (
		typeof args.fromPath === "string" &&
		args.fromPath.trim() &&
		typeof args.toPath === "string" &&
		args.toPath.trim()
	) {
		const pair = `${args.fromPath.trim()} → ${args.toPath.trim()}`;
		return pair.length > 56 ? `${pair.slice(0, 53)}...` : pair;
	}
	const raw =
		args.entryPath ??
		args.path ??
		args.fromPath ??
		args.toPath ??
		args.threadId ??
		args.query ??
		args.url ??
		args.pattern ??
		args.label ??
		args.command ??
		args.jobId ??
		args.role ??
		args.goal ??
		args.title;
	if (typeof raw === "string" && raw.trim()) {
		const compact = raw.trim().replace(/\s+/g, " ");
		return compact.length > 56 ? `${compact.slice(0, 53)}...` : compact;
	}
	return undefined;
}

function extractNarrationSnippet(content: string): string | undefined {
	const lines = content
		.split(/\r?\n/)
		.map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
		.filter((l) => l.length > 0 && !l.startsWith("```"));
	if (lines.length === 0) return undefined;
	const first = lines[0]!;
	return first.length > 128 ? `${first.slice(0, 125)}...` : first;
}

function mergeCampaignTurnRecord(
	turns: readonly CampaignTurnRecord[] | undefined,
	incoming: CampaignTurnRecord,
): CampaignTurnRecord[] {
	const existing = turns ?? [];
	const idx = existing.findIndex((t) => t.turnId === incoming.turnId);
	if (idx < 0) {
		return [...existing, incoming].sort((a, b) => a.turnIndex - b.turnIndex);
	}
	const prevTurn = existing[idx]!;
	if (CAMPAIGN_TURN_STATUS_RANK[prevTurn.status] > CAMPAIGN_TURN_STATUS_RANK[incoming.status]) {
		return [...existing];
	}
	const next = [...existing];
	next[idx] = incoming;
	return next;
}

function computeDiffOperationId(threadId: string, items: readonly ThreadDiffFile[]): string {
	const sig = [...items]
		.sort((a, b) => a.path.localeCompare(b.path))
		.map((d) => `${d.path}:${d.status}:${d.additions}:${d.deletions}:${d.patch?.length ?? 0}`)
		.join("|");
	let h = 2166136261;
	for (let i = 0; i < sig.length; i += 1) {
		h ^= sig.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return `apply_${threadId}_${(h >>> 0).toString(16)}`;
}

const DEFAULT_PREFERENCES: DesktopPreferences = {
	theme: "dark",
	proseFontPreset: "modern",
	density: "comfortable",
	sendKeyMode: "enter",
	showTurnMetrics: true,
	showTokenSpeed: true,
	defaultWorkbenchOpen: false,
	defaultStrategy: "auto",
	defaultPermissionLevel: "full-access",
	defaultSandboxMode: "auto",
	defaultMainProviderId: "deepseek",
	defaultMainModelId: "deepseek-chat",
	defaultSubProviderId: "deepseek",
	defaultSubModelId: "deepseek-chat",
	defaultThinkingLevel: "medium",
	defaultRedProviderId: "",
	defaultRedModelId: "",
	defaultRedThinkingLevel: "low",
	redBlueAutoConverge: false,
	redBlueFocusAreas: ["bug", "motion_physics", "visual_craft", "interaction_ux"],
	visionBridgeEnabled: true,
	visionProviderId: "",
	visionModelId: "",
	includeUserLocalEcosystem: false,
	lastUsedProviderId: undefined,
	lastUsedModelId: undefined,
	redBlueEnabled: false,
	maxConcurrentSubagents: 3,
	interactionStyle: "claude",
	projectCategories: ["代码仓库", "本地目录", "实验项目"],
	workspaceMeta: {},
};

function buildThreadModelDefaults(params: {
	preferences: DesktopPreferences;
	mainModel: { providerId: string; modelId: string };
	presets: Parameters<typeof resolveDefaultModelSelection>[0]["presets"];
	authStatus: Parameters<typeof resolveDefaultModelSelection>[0]["authStatus"];
	vaultSummary: Parameters<typeof resolveDefaultModelSelection>[0]["vaultSummary"];
}) {
	const subModel = resolveConfiguredSubModelSelection({
		preferences: params.preferences,
		presets: params.presets,
		authStatus: params.authStatus,
		vaultSummary: params.vaultSummary,
		fallback: params.mainModel,
	});
	const redModel = resolveConfiguredRedModelSelection({
		preferences: params.preferences,
		presets: params.presets,
		authStatus: params.authStatus,
		vaultSummary: params.vaultSummary,
	});
	return {
		mainProviderId: params.mainModel.providerId,
		mainModelId: params.mainModel.modelId,
		subProviderId: subModel.providerId,
		subModelId: subModel.modelId,
		...(params.preferences.defaultThinkingLevel ? { thinkingLevel: params.preferences.defaultThinkingLevel } : {}),
		...(redModel
			? {
					redProviderId: redModel.providerId,
					redModelId: redModel.modelId,
				}
			: {}),
		...(params.preferences.defaultRedThinkingLevel
			? { redThinkingLevel: params.preferences.defaultRedThinkingLevel }
			: {}),
	};
}

export function App() {
	const [dataDir, setDataDir] = useState("");
	const [preferences, setPreferences] = useState<DesktopPreferences>(DEFAULT_PREFERENCES);
	const [theme, setTheme] = useState<"dark" | "light">("dark");
	const [presets, setPresets] = useState<ProviderPreset[]>([]);
	const [authStatus, setAuthStatus] = useState<ProviderAuthStatus[]>([]);
	const [vaultSummary, setVaultSummary] = useState<VaultProviderSummary[]>([]);
	const [syncWarnings, setSyncWarnings] = useState<Array<{ providerId: string; message: string }>>([]);
	const [resyncingKeys, setResyncingKeys] = useState(false);
	const [refreshingModels, setRefreshingModels] = useState(false);

	const [workspaces, setWorkspaces] = useState<WorkspaceMountRecord[]>([]);
	const [unboundWorkspace, setUnboundWorkspace] = useState<WorkspaceMountRecord | null>(null);
	const [threads, setThreads] = useState<ThreadRecord[]>([]);
	const [activeThreadId, setActiveThreadId] = useState<string | undefined>(undefined);
	const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | undefined>(undefined);
	const [draftsByThread, setDraftsByThread] = useState<Record<string, string>>({});

	const [messages, setMessages] = useState<ThreadMessageRecord[]>([]);
	const [diff, setDiff] = useState<ThreadDiffFile[]>([]);
	const [files, setFiles] = useState<Array<{ path: string; size: number }>>([]);
	const [filesTruncated, setFilesTruncated] = useState(false);
	const [sessionArtifacts, setSessionArtifacts] = useState<TurnDeliveryFileRecord[] | undefined>(undefined);
	const [approvals, setApprovals] = useState<ThreadApprovalCard[]>([]);
	const [pendingQuestions, setPendingQuestions] = useState<ThreadQuestionCard[]>([]);
	const [toasts, setToasts] = useState<ToastItem[]>([]);
	const [checkpoints, setCheckpoints] = useState<TurnCheckpoint[]>([]);
	const [pendingRewindConflict, setPendingRewindConflict] = useState<PendingRewindConflictRecord | null>(null);
	const [threadStreamStatus, setThreadStreamStatus] = useState<ThreadStreamStatus | null>(null);
	const [preview, setPreview] = useState<PreviewState | undefined>(undefined);
	const [streamingDraft, setStreamingDraft] = useState<StreamingDraft | undefined>(undefined);
	const [liveMetrics, setLiveMetrics] = useState<LiveTurnMetrics | null>(null);
	const [activePlan, setActivePlan] = useState<ThreadPlanState | null>(null);
	const [parallelPlan, setParallelPlan] = useState<ThreadParallelPlanPayload | null>(null);
	const [subagents, setSubagents] = useState<SubagentActivity[]>([]);
	const [threadContextMeta, setThreadContextMeta] = useState<{
		effectiveThinkingLevel?: ThinkingLevel;
		availableThinkingLevels?: ThinkingLevel[];
		modelCapabilities?: ThreadModelCapabilities;
		contextUsage?: ThreadContextUsage;
		lastCompaction?: ThreadLastCompaction;
	}>({});
	const [compactingThreadIds, setCompactingThreadIds] = useState<Record<string, boolean>>({});

	const [pendingSessionType, setPendingSessionType] = useState<SessionType>("normal");
	const [appMode, setAppMode] = useState<AppMode>("normal");
	const [tacticalOpen, setTacticalOpen] = useState(false);
	const [workbenchOpen, setWorkbenchOpen] = useState(false);
	const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("diff");
	const [focusArtifact, setFocusArtifact] = useState<{ path: string; mode: "preview" | "files"; nonce: number } | null>(
		null,
	);
	const [focusEvidence, setFocusEvidence] = useState<EvidenceFocusRequest | null>(null);
	const [redBlueState, setRedBlueState] = useState<ThreadRedBlueState | null>(null);
	const [redBlueLiveStream, setRedBlueLiveStream] = useState<RedBlueLiveStreamState | null>(null);
	const [redBlueBusy, setRedBlueBusy] = useState(false);
	const [activeCustomAudit, setActiveCustomAudit] = useState<string | null>(null);
	const [splitRatio, setSplitRatio] = useState<number | null>(null);
	const splitStageRef = useRef<HTMLDivElement | null>(null);
	const redBlueStatusByThreadRef = useRef<Map<string, ThreadRedBlueState["status"]>>(new Map());
	const autoConvergeRef = useRef<{ threadId: string; rounds: number; lastReviewRunId?: string }>({
		threadId: "",
		rounds: 0,
	});
	const [replyToFinding, setReplyToFinding] = useState<VerificationFinding | null>(null);
	const [focusComposerNonce, setFocusComposerNonce] = useState(0);
	const [sidebarCollapsedOverride, setSidebarCollapsedOverride] = useState<boolean | null>(null);

	// M2 RTS Campaign State
	const [campaigns, setCampaigns] = useState<CampaignRecord[]>([]);
	const [activeCampaignId, setActiveCampaignId] = useState<string | undefined>(undefined);
	const [campaignSnapshot, setCampaignSnapshot] = useState<CampaignSnapshot | null>(null);
	const [campaignDiff, setCampaignDiff] = useState<ThreadDiffFile[]>([]);
	const [campaignFiles, setCampaignFiles] = useState<Array<{ path: string; size: number }>>([]);
	const [campaignPreview, setCampaignPreview] = useState<PreviewState | undefined>(undefined);
	const [campaignBattleLogs, setCampaignBattleLogs] = useState<string[]>([]);
	const [campaignSectorComms, setCampaignSectorComms] = useState<Record<string, string>>({});
	const [campaignStreamStatus, setCampaignStreamStatus] = useState<CampaignStreamStatus | null>(null);
	const [campaignMountRevisions, setCampaignMountRevisions] = useState<CampaignMountRevisionRecord[]>([]);
	const [pendingMountConflicts, setPendingMountConflicts] = useState<PendingCampaignMountConflictRecord[]>([]);
	const [workspaceBuildings, setWorkspaceBuildings] = useState<ProjectBuildingRecord[]>([]);
	const [rtsDraftOpen, setRtsDraftOpen] = useState(false);
	const [rtsSelectedTileId, setRtsSelectedTileId] = useState<string | undefined>(undefined);
	const [rtsTimelineFocus, setRtsTimelineFocus] = useState<{ moduleId: string; nonce: number } | null>(null);
	const [rtsFocusedFileRequest, setRtsFocusedFileRequest] = useState<{ path: string; nonce: number } | null>(null);
	const [rtsWorkbenchTab, setRtsWorkbenchTab] = useState<RtsWorkbenchTab>("battlefield");
	const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(
		typeof window !== "undefined" ? window.innerWidth <= 1140 : false,
	);
	const [rtsApplyState, setRtsApplyState] = useState<{
		busy?: boolean;
		error?: string | null;
		conflicts?: CampaignApplyConflict[];
		appliedResult?: CampaignApplyResult | null;
	}>({});
	const [barracksModalOpen, setBarracksModalOpen] = useState(false);
	const [comparisonModalOpen, setComparisonModalOpen] = useState(false);

	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsTab, setSettingsTab] = useState<SettingsTabId>("general");
	const [appVersion, setAppVersion] = useState<string>("");
	const [appCommit, setAppCommit] = useState<string>("");
	const [electronMajor, setElectronMajor] = useState<number | undefined>(undefined);
	const [kernelNodeMajor, setKernelNodeMajor] = useState<number | undefined>(undefined);
	const [applyError, setApplyError] = useState<{ message: string; conflictingPaths?: string[] } | null>(null);
	const [bannerError, setBannerError] = useState<string | null>(null);

	const lastDrawerTriggerRef = useRef<HTMLElement | null>(null);
	const activeThreadIdRef = useRef<string | undefined>(undefined);
	const activeCampaignIdRef = useRef<string | undefined>(undefined);
	const activeWorkspaceIdRef = useRef<string | undefined>(undefined);
	const threadsRef = useRef<ThreadRecord[]>([]);
	const workspacesRef = useRef<WorkspaceMountRecord[]>([]);
	const createThreadFallbackRef = useRef<(workspaceId?: string) => Promise<void>>(async () => {});
	const threadFenceRef = useRef(createThreadFenceTracker());
	const workbenchOpenRef = useRef(workbenchOpen);
	const snapshotGenRef = useRef(0);
	const filesGenRef = useRef(0);
	const campaignSnapGenRef = useRef(0);
	const campaignFilesGenRef = useRef(0);
	const workspaceBuildingsGenRef = useRef(0);
	const prefQueueRef = useRef<Promise<void>>(Promise.resolve());
	const toolDeltaSeqRef = useRef<Map<string, number>>(new Map());
	const toolEndedRef = useRef<Set<string>>(new Set());
	const countedAssistantMsgIdsRef = useRef<Set<string>>(new Set());
	const lastAppliedSeqByThreadRef = useRef<Map<string, number>>(new Map());
	const resyncInFlightRef = useRef<Set<string>>(new Set());
	const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

	const dismissToast = useCallback((id: string) => {
		const timer = toastTimersRef.current.get(id);
		if (timer) {
			clearTimeout(timer);
			toastTimersRef.current.delete(id);
		}
		setToasts((prev) => prev.filter((t) => t.id !== id));
	}, []);

	const pushToast = useCallback(
		(message: string, kind: ToastItem["kind"] = "info") => {
			for (const t of toastTimersRef.current.values()) clearTimeout(t);
			toastTimersRef.current.clear();
			const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
			setToasts([{ id, message, kind }]);
			const timer = setTimeout(() => {
				toastTimersRef.current.delete(id);
				setToasts((prev) => prev.filter((t) => t.id !== id));
			}, 2600);
			toastTimersRef.current.set(id, timer);
		},
		[],
	);

	useEffect(() => {
		const timers = toastTimersRef.current;
		return () => {
			for (const t of timers.values()) clearTimeout(t);
			timers.clear();
		};
	}, []);

	useEffect(() => {
		activeThreadIdRef.current = activeThreadId;
	}, [activeThreadId]);

	useEffect(() => {
		activeCampaignIdRef.current = activeCampaignId;
	}, [activeCampaignId]);

	useEffect(() => {
		activeWorkspaceIdRef.current = activeWorkspaceId;
	}, [activeWorkspaceId]);

	useEffect(() => {
		threadsRef.current = threads;
	}, [threads]);

	useEffect(() => {
		workspacesRef.current = workspaces;
	}, [workspaces]);

	useEffect(() => {
		workbenchOpenRef.current = workbenchOpen;
	}, [workbenchOpen]);

	const refreshThreadFiles = useCallback(async (targetThreadId?: string) => {
		const tid = targetThreadId ?? activeThreadIdRef.current;
		if (!tid) return;
		const sub = threadFenceRef.current.beginSubOp("files", tid);
		if (!sub) return;
		const fGen = ++filesGenRef.current;
		try {
			const res = await desktopApi.listThreadFiles(tid);
			if (fGen === filesGenRef.current && threadFenceRef.current.isSubOpCurrent(sub)) {
				setFiles(res.files);
				setFilesTruncated(Boolean(res.truncated));
			}
		} catch {
			// Keep existing list on transient file listing failure
		}
	}, []);

	const loadWorkspaceBuildings = useCallback(async (wsId?: string) => {
		const gen = ++workspaceBuildingsGenRef.current;
		if (!wsId || wsId === UNBOUND_WORKSPACE_ID) {
			setWorkspaceBuildings([]);
			return;
		}
		try {
			const res = await desktopApi.listWorkspaceBuildings(wsId);
			if (gen === workspaceBuildingsGenRef.current && activeWorkspaceIdRef.current === wsId) {
				setWorkspaceBuildings(res.buildings);
			}
		} catch {
			if (gen === workspaceBuildingsGenRef.current && activeWorkspaceIdRef.current === wsId) {
				setWorkspaceBuildings([]);
			}
		}
	}, []);

	const resetNormalSessionState = useCallback(() => {
		snapshotGenRef.current += 1;
		filesGenRef.current += 1;
		threadFenceRef.current.reset();
		activeThreadIdRef.current = undefined;
		setActiveThreadId(undefined);
		setMessages([]);
		setDiff([]);
		setFiles([]);
		setFilesTruncated(false);
		setSessionArtifacts(undefined);
		setApprovals([]);
		setPendingQuestions([]);
		setCheckpoints([]);
		setPendingRewindConflict(null);
		setThreadStreamStatus(null);
		setPreview(undefined);
		setStreamingDraft(undefined);
		setLiveMetrics(null);
		setActivePlan(null);
		setParallelPlan(null);
		setSubagents([]);
		setThreadContextMeta({});
		toolDeltaSeqRef.current.clear();
		toolEndedRef.current.clear();
		countedAssistantMsgIdsRef.current.clear();
		setFocusArtifact(null);
		setFocusEvidence(null);
		setRedBlueState(null);
		setRedBlueBusy(false);
		setRedBlueLiveStream(null);
		setActiveCustomAudit(null);
		setReplyToFinding(null);
		setApplyError(null);
		setTacticalOpen(false);
		void desktopApi.unsubscribeThread().catch(() => {});
	}, []);

	const resetRtsSessionState = useCallback(() => {
		campaignSnapGenRef.current += 1;
		campaignFilesGenRef.current += 1;
		activeCampaignIdRef.current = undefined;
		setActiveCampaignId(undefined);
		setCampaignSnapshot(null);
		setCampaignDiff([]);
		setCampaignFiles([]);
		setCampaignPreview(undefined);
		setCampaignBattleLogs([]);
		setCampaignSectorComms({});
		setCampaignStreamStatus(null);
		setCampaignMountRevisions([]);
		setPendingMountConflicts([]);
		setRtsSelectedTileId(undefined);
		setRtsTimelineFocus(null);
		setRtsFocusedFileRequest(null);
		setRtsApplyState({});
		void desktopApi.unsubscribeCampaign().catch(() => {});
	}, []);

	const handleNewCampaignDraft = useCallback(
		(wsId?: string) => {
			const targetWs = wsId ?? activeWorkspaceIdRef.current;
			const switched = targetWs !== activeWorkspaceIdRef.current;
			if (!targetWs || switched) {
				setWorkspaceBuildings([]);
			}
			if (targetWs) {
				activeWorkspaceIdRef.current = targetWs;
				setActiveWorkspaceId(targetWs);
				void loadWorkspaceBuildings(targetWs);
			}
			resetRtsSessionState();
			setWorkbenchOpen(false);
			setAppMode("rts");
			setRtsDraftOpen(true);
		},
		[loadWorkspaceBuildings, resetRtsSessionState],
	);

	const handleSelectWorkspace = useCallback(
		(wsId: string) => {
			if (wsId === activeWorkspaceIdRef.current && !activeThreadIdRef.current && !activeCampaignIdRef.current) {
				return;
			}
			resetNormalSessionState();
			resetRtsSessionState();
			setWorkbenchOpen(false);
			setWorkspaceBuildings([]);
			activeWorkspaceIdRef.current = wsId;
			setActiveWorkspaceId(wsId);
			void loadWorkspaceBuildings(wsId);
			if (appMode === "rts") {
				setRtsDraftOpen(true);
			}
		},
		[appMode, loadWorkspaceBuildings, resetNormalSessionState, resetRtsSessionState],
	);

	const applyThemeLocally = useCallback((nextTheme: "dark" | "light") => {
		setTheme(nextTheme);
		document.documentElement.dataset.theme = nextTheme;
	}, []);

	useEffect(() => {
		document.documentElement.dataset.theme = theme;
	}, [theme]);

	useEffect(() => {
		document.documentElement.dataset.reducedMotion = preferences.reducedMotion ? "true" : "false";
	}, [preferences.reducedMotion]);

	useEffect(() => {
		window.__RTS_SET_THEME__ = (next) => {
			applyThemeLocally(next === "light" ? "light" : "dark");
			setPreferences((prev) => ({ ...prev, theme: next === "light" ? "light" : "dark" }));
		};
		window.__RTS_SET_SETTINGS__ = (open, tab) => {
			setSettingsOpen(Boolean(open));
			if (tab) setSettingsTab(tab);
		};
		window.__RTS_SET_MODE__ = (next) => {
			const mode = next === "rts" ? "rts" : "normal";
			setAppMode(mode);
			if (mode === "rts") {
				setRtsWorkbenchTab("battlefield");
				setWorkbenchOpen(false);
				if (activeCampaignIdRef.current) {
					setRtsDraftOpen(false);
				}
			}
		};
		window.__RTS_NEW_DRAFT__ = () => {
			handleNewCampaignDraft();
		};
		return () => {
			delete window.__RTS_SET_THEME__;
			delete window.__RTS_SET_SETTINGS__;
			delete window.__RTS_SET_MODE__;
			delete window.__RTS_NEW_DRAFT__;
		};
	}, [applyThemeLocally, handleNewCampaignDraft]);

	const closeWorkbenchDrawer = useCallback(() => {
		setWorkbenchOpen(false);
		const trigger = lastDrawerTriggerRef.current;
		lastDrawerTriggerRef.current = null;
		if (trigger && trigger.isConnected) {
			window.requestAnimationFrame(() => trigger.focus());
		}
	}, []);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key === ",") {
				e.preventDefault();
				setSettingsOpen((v) => !v);
				return;
			}
			if (e.key === "Escape") {
				if (settingsOpen) {
					const tag = (e.target as HTMLElement | null)?.tagName;
					if (tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") {
						e.preventDefault();
						setSettingsOpen(false);
					}
					return;
				}
				if (workbenchOpen) {
					e.preventDefault();
					closeWorkbenchDrawer();
					return;
				}
			}
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b" && !settingsOpen) {
				e.preventDefault();
				if (workbenchOpen) {
					closeWorkbenchDrawer();
				} else {
					lastDrawerTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
					setWorkbenchOpen(true);
				}
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [settingsOpen, workbenchOpen, closeWorkbenchDrawer]);

	const loadThreadSnapshot = useCallback(
		async (threadId: string) => {
			const isSwitch = activeThreadIdRef.current !== threadId;
			const gen = ++snapshotGenRef.current;
			const fGen = ++filesGenRef.current;
			if (isSwitch) {
				threadFenceRef.current.reset();
				activeThreadIdRef.current = undefined;
				setActiveThreadId(undefined);
				setMessages([]);
				setDiff([]);
				setFiles([]);
				setFilesTruncated(false);
				setSessionArtifacts(undefined);
				setApprovals([]);
				setPendingQuestions([]);
				setCheckpoints([]);
				setPendingRewindConflict(null);
				setThreadStreamStatus(null);
				setPreview(undefined);
				setStreamingDraft(undefined);
				setLiveMetrics(null);
				setParallelPlan(null);
				setSubagents([]);
				setThreadContextMeta({});
				toolDeltaSeqRef.current.clear();
				toolEndedRef.current.clear();
				countedAssistantMsgIdsRef.current.clear();
				setFocusArtifact(null);
				setFocusEvidence(null);
				setRedBlueState(null);
				setRedBlueBusy(false);
				setReplyToFinding(null);
				setApplyError(null);
			}
			resyncInFlightRef.current.add(threadId);
			try {
				const snap = await desktopApi.getThreadSnapshot(threadId);
				if (gen !== snapshotGenRef.current) return;
				const fenceToken = threadFenceRef.current.enter(snap.thread.threadId, snap.thread.workspaceId);
				if (snap.thread.status !== "running" && snap.thread.status !== "waiting_approval") {
					setParallelPlan(null);
				}
				const snapSeq = typeof snap.lastSeq === "number" ? snap.lastSeq : 0;
				lastAppliedSeqByThreadRef.current.set(snap.thread.threadId, snapSeq);
				activeThreadIdRef.current = snap.thread.threadId;
				setActiveThreadId(snap.thread.threadId);
				if (snap.workspace.kind === "unbound") {
					setUnboundWorkspace(snap.workspace);
				}
				const prevWs = activeWorkspaceIdRef.current;
				activeWorkspaceIdRef.current = snap.thread.workspaceId;
				setActiveWorkspaceId(snap.thread.workspaceId);
				if (prevWs !== snap.thread.workspaceId) {
					void loadWorkspaceBuildings(snap.thread.workspaceId);
				}
				setThreads((prev) => {
					const exists = prev.some((t) => t.threadId === snap.thread.threadId);
					return exists
						? prev.map((t) => (t.threadId === snap.thread.threadId ? snap.thread : t))
						: [snap.thread, ...prev];
				});
				setMessages(snap.messages);
				setDiff(snap.diff);
				setSessionArtifacts(snap.sessionArtifacts);
				setApprovals(snap.approvals);
				setPendingQuestions(snap.pendingQuestions ?? []);
				setCheckpoints(snap.checkpoints ?? []);
				setPendingRewindConflict(snap.pendingRewindConflict ?? null);
				setPreview(snap.preview);
				setRedBlueState(snap.redBlue ?? null);
				setActivePlan(snap.activePlan ?? null);
				if (workbenchOpenRef.current && snap.workspace.kind !== "unbound") {
					void refreshThreadFiles(snap.thread.threadId);
				} else if (fGen === filesGenRef.current) {
					setFiles([]);
					setFilesTruncated(false);
				}
				setStreamingDraft(undefined);
				setLiveMetrics(null);
				setSubagents([]);
				setThreadContextMeta({
					effectiveThinkingLevel: snap.effectiveThinkingLevel,
					availableThinkingLevels: snap.availableThinkingLevels,
					modelCapabilities: snap.modelCapabilities,
					contextUsage: snap.contextUsage,
					lastCompaction: snap.lastCompaction,
				});
				toolDeltaSeqRef.current.clear();
				toolEndedRef.current.clear();
				setApplyError(null);
				if (snap.workspace.kind === "unbound") {
					setWorkbenchOpen(false);
				} else if (snap.messages.length === 0 && snap.diff.length === 0) {
					setWorkbenchOpen(false);
				} else if (snap.diff.length > 0) {
					setWorkbenchTab("diff");
				}
				await desktopApi.subscribeThread(snap.thread.threadId, snapSeq);
				if (gen === snapshotGenRef.current && threadFenceRef.current.isCurrent(fenceToken)) {
					setThreadStreamStatus({ threadId: snap.thread.threadId, status: "live" });
				}
			} finally {
				resyncInFlightRef.current.delete(threadId);
			}
		},
		[loadWorkspaceBuildings, refreshThreadFiles],
	);

	const loadCampaignSnapshot = useCallback(async (campaignId: string) => {
		const isSwitch = activeCampaignIdRef.current !== campaignId;
		const gen = ++campaignSnapGenRef.current;
		const fGen = ++campaignFilesGenRef.current;
		if (isSwitch) {
			activeCampaignIdRef.current = undefined;
			setCampaignSnapshot(null);
			setCampaignPreview(undefined);
			setCampaignDiff([]);
			setCampaignFiles([]);
			setCampaignBattleLogs([]);
			setCampaignSectorComms({});
			setCampaignStreamStatus(null);
			setCampaignMountRevisions([]);
			setPendingMountConflicts([]);
			setRtsSelectedTileId(undefined);
			setRtsTimelineFocus(null);
			setRtsFocusedFileRequest(null);
		}
		const [snap, filesRes, diffRes, revRes] = await Promise.all([
			desktopApi.getCampaignSnapshot(campaignId),
			desktopApi.listCampaignFiles(campaignId).catch(() => ({ campaignId, files: [] })),
			desktopApi.getCampaignDiff(campaignId).catch(() => ({ campaignId, revision: 0, diff: [] })),
			desktopApi
				.listCampaignMountRevisions(campaignId)
				.catch(() => ({ campaignId, revisions: [], pendingConflicts: [] })),
		]);
		if (gen !== campaignSnapGenRef.current) return;
		activeCampaignIdRef.current = snap.campaign.id;
		setActiveCampaignId(snap.campaign.id);
		const targetWsId = snap.source?.kind === "mount" ? snap.source.workspaceId : snap.campaign.workspaceId;
		if (targetWsId) {
			activeWorkspaceIdRef.current = targetWsId;
			setActiveWorkspaceId(targetWsId);
			if (snap.projectBuildings) {
				setWorkspaceBuildings(snap.projectBuildings);
			} else {
				void loadWorkspaceBuildings(targetWsId);
			}
		} else if (isSwitch) {
			setWorkspaceBuildings([]);
		}
		setCampaignSnapshot(snap);
		setCampaignPreview(snap.preview);
		setCampaignDiff(diffRes.diff);
		if (fGen === campaignFilesGenRef.current) {
			setCampaignFiles(filesRes.files);
			setCampaignMountRevisions(revRes.revisions);
			setPendingMountConflicts(revRes.pendingConflicts);
		}
		setRtsDraftOpen(false);
		if (isSwitch) {
			setRtsApplyState({});
			setRtsSelectedTileId(snap.projectBuildings?.[0]?.buildingId ?? snap.sectors[0]?.sectorId);
			setWorkbenchOpen(false);
		}
		await desktopApi.subscribeCampaign(campaignId, snap.seq ?? snap.lastSeq);
	}, [loadWorkspaceBuildings]);

	useEffect(() => {
		let mounted = true;
		void (async () => {
			let initError: string | undefined;
			try {
				const info = await desktopApi.getAppInfo();
				if (!mounted) return;
				setAppVersion(info.version);
				setAppCommit(info.commit ?? "");
				setElectronMajor(info.electronMajor);
				setKernelNodeMajor(info.kernelNodeMajor);
				setDataDir(info.dataDir);
				setPreferences(info.preferences);
				setWorkbenchOpen(false);
				applyThemeLocally(info.preferences.theme === "light" ? "light" : "dark");
				setVaultSummary(info.vaultSummary);

				if (info.startupError) {
					initError = `本地内核启动异常：${info.startupError}`;
					setBannerError(initError);
					return;
				}
				setSyncWarnings(info.syncWarnings ?? []);

				const [reg, wsRes, thrRes, cmpRes] = await Promise.all([
					desktopApi.getRegistry(),
					desktopApi.listWorkspaces(),
					desktopApi.listThreads(),
					desktopApi.listCampaigns().catch(() => ({ campaigns: [] })),
				]);
				if (!mounted) return;
				setPresets(reg.providerPresets);
				setAuthStatus(reg.providerAuthStatus);
				setWorkspaces(wsRes.workspaces);
				setThreads(thrRes.threads);
				setCampaigns(cmpRes.campaigns);

				if (thrRes.threads.length > 0) {
					await loadThreadSnapshot(thrRes.threads[0].threadId);
				} else {
					const firstWsId = wsRes.workspaces[0]?.workspaceId;
					const resolvedModel = resolveDefaultModelSelection({
						preferences: info.preferences,
						presets: reg.providerPresets,
						authStatus: reg.providerAuthStatus,
						vaultSummary: info.vaultSummary,
					});
					const created = await desktopApi.createThread({
						...(firstWsId ? { workspaceId: firstWsId } : {}),
						sessionType: "normal",
						strategy: info.preferences.defaultStrategy,
						...(firstWsId ? { permissionLevel: info.preferences.defaultPermissionLevel } : {}),
						...(firstWsId && info.preferences.defaultSandboxMode === "worktree" ? { sandboxMode: "worktree" } : {}),
						...buildThreadModelDefaults({
							preferences: info.preferences,
							mainModel: resolvedModel,
							presets: reg.providerPresets,
							authStatus: reg.providerAuthStatus,
							vaultSummary: info.vaultSummary,
						}),
					});
					if (!mounted) return;
					setThreads([created.thread]);
					await loadThreadSnapshot(created.thread.threadId);
				}
				const activeWsForBoot = activeWorkspaceIdRef.current;
				const bootCampaigns = activeWsForBoot
					? cmpRes.campaigns.filter(
							(c) => (c.source?.kind === "mount" ? c.source.workspaceId : c.workspaceId) === activeWsForBoot,
						)
					: cmpRes.campaigns;
				if (bootCampaigns.length > 0) {
					const latestCmp = bootCampaigns[0];
					const cmpGen = ++campaignSnapGenRef.current;
					const cFilesGen = ++campaignFilesGenRef.current;
					void Promise.all([
						desktopApi.getCampaignSnapshot(latestCmp.id),
						desktopApi.listCampaignFiles(latestCmp.id).catch(() => ({ campaignId: latestCmp.id, files: [] })),
						desktopApi.getCampaignDiff(latestCmp.id).catch(() => ({ campaignId: latestCmp.id, revision: 0, diff: [] })),
						desktopApi
							.listCampaignMountRevisions(latestCmp.id)
							.catch(() => ({ campaignId: latestCmp.id, revisions: [], pendingConflicts: [] })),
					])
						.then(([snap, filesRes, diffRes, revRes]) => {
							if (!mounted || cmpGen !== campaignSnapGenRef.current) return;
							activeCampaignIdRef.current = snap.campaign.id;
							setActiveCampaignId(snap.campaign.id);
							const bootWs = snap.source?.kind === "mount" ? snap.source.workspaceId : snap.campaign.workspaceId;
							if (snap.projectBuildings && (!activeWorkspaceIdRef.current || activeWorkspaceIdRef.current === bootWs)) {
								setWorkspaceBuildings(snap.projectBuildings);
							}
							setCampaignSnapshot(snap);
							setCampaignPreview(snap.preview);
							setCampaignDiff(diffRes.diff);
							if (cFilesGen === campaignFilesGenRef.current) {
								setCampaignFiles(filesRes.files);
								setCampaignMountRevisions(revRes.revisions);
								setPendingMountConflicts(revRes.pendingConflicts);
							}
							setRtsSelectedTileId(snap.projectBuildings?.[0]?.buildingId ?? snap.sectors[0]?.sectorId);
						})
						.catch(() => {});
				}
			} catch (err) {
				initError = err instanceof Error ? err.message : String(err);
				if (mounted) {
					setBannerError(initError);
				}
			} finally {
				if (mounted) {
					window.__RTS_DESKTOP_STATUS__ = {
						ready: true,
						ok: !initError,
						...(initError ? { error: initError } : {}),
					};
				}
			}
		})();

		return () => {
			mounted = false;
			void desktopApi.unsubscribeThread().catch(() => {});
			void desktopApi.unsubscribeCampaign().catch(() => {});
		};
	}, [applyThemeLocally, loadThreadSnapshot, loadCampaignSnapshot]);

	// Subscribe to real-time thread & campaign stream status updates
	useEffect(() => {
		const unsubThread = desktopApi.onThreadStreamStatus((status) => {
			if (status.threadId !== activeThreadIdRef.current) return;
			setThreadStreamStatus(status);
		});
		const unsubCampaign = desktopApi.onCampaignStreamStatus((status) => {
			if (status.campaignId !== activeCampaignIdRef.current) return;
			setCampaignStreamStatus(status);
		});
		return () => {
			unsubThread();
			unsubCampaign();
		};
	}, []);

	const syncDeletedThreadLocally = useCallback(
		async (deletedThreadId: string) => {
			setDraftsByThread((prev) => {
				if (!(deletedThreadId in prev)) return prev;
				const next = { ...prev };
				delete next[deletedThreadId];
				return next;
			});
			const remaining = threadsRef.current.filter((t) => t.threadId !== deletedThreadId);
			threadsRef.current = remaining;
			setThreads(remaining);
			if (activeThreadIdRef.current === deletedThreadId) {
				resetNormalSessionState();
				await desktopApi.unsubscribeThread().catch(() => {});
				if (remaining.length > 0) {
					await loadThreadSnapshot(remaining[0].threadId);
				} else {
					const fallbackWs =
						activeWorkspaceIdRef.current && activeWorkspaceIdRef.current !== UNBOUND_WORKSPACE_ID
							? activeWorkspaceIdRef.current
							: workspacesRef.current[0]?.workspaceId;
					await createThreadFallbackRef.current(fallbackWs);
				}
			}
		},
		[loadThreadSnapshot, resetNormalSessionState],
	);

	// Subscribe to real-time kernel thread events
	useEffect(() => {
		const triggerResync = (tid: string, reason: string) => {
			setThreadStreamStatus({ threadId: tid, status: "resyncing", reason });
			if (resyncInFlightRef.current.has(tid)) return;
			void loadThreadSnapshot(tid).catch((err) => {
				setBannerError(err instanceof Error ? err.message : String(err));
			});
		};

		const applyMetaUpdated = (data: unknown, fallbackThreadId: string, eventAt: string) => {
			const meta = data as { threadId?: string; title?: string; updatedAt?: string; archivedAt?: string | null } | undefined;
			const targetId = meta?.threadId || fallbackThreadId;
			if (!targetId) return;
			if (typeof meta?.archivedAt === "string" && meta.archivedAt) {
				void syncDeletedThreadLocally(targetId);
				return;
			}
			if (meta?.archivedAt === null) {
				void desktopApi
					.listThreads()
					.then((res) => setThreads(res.threads))
					.catch(() => {});
				return;
			}
			setThreads((prev) =>
				prev.map((t) =>
					t.threadId === targetId
						? {
								...t,
								...(typeof meta?.title === "string" && meta.title.trim() ? { title: meta.title } : {}),
								updatedAt: typeof meta?.updatedAt === "string" ? meta.updatedAt : eventAt,
							}
						: t,
				),
			);
		};

		const unsub = desktopApi.onThreadEvent((frame: ThreadStreamFrame) => {
			if (frame.kind === "thread.snapshot.required") {
				if (frame.threadId === activeThreadIdRef.current) {
					triggerResync(frame.threadId, frame.reason);
				}
				return;
			}
			const evt = frame;
			if (evt.threadId !== activeThreadIdRef.current) {
				if (evt.kind === "thread.state") {
					const updated = (evt.data as { thread: ThreadRecord }).thread;
					setThreads((prev) => prev.map((t) => (t.threadId === updated.threadId ? updated : t)));
				} else if ((evt.kind as string) === "thread.meta.updated") {
					applyMetaUpdated(evt.data, evt.threadId, evt.at);
				} else if ((evt.kind as string) === "thread.deleted") {
					const del = evt.data as { threadId?: string } | undefined;
					void syncDeletedThreadLocally(del?.threadId || evt.threadId);
					pushToast("会话已移入回收站（14 天内可随时恢复）", "ok");
				}
				return;
			}
			if (resyncInFlightRef.current.has(evt.threadId)) {
				return;
			}
			if (typeof evt.seq === "number" && evt.seq > 0) {
				const lastApplied = lastAppliedSeqByThreadRef.current.get(evt.threadId);
				if (lastApplied === undefined) {
					triggerResync(evt.threadId, "missing_cursor");
					return;
				}
				if (evt.seq <= lastApplied) {
					return;
				}
				if (evt.seq > lastApplied + 1) {
					triggerResync(evt.threadId, "sequence_gap");
					return;
				}
				lastAppliedSeqByThreadRef.current.set(evt.threadId, evt.seq);
			}

			switch (evt.kind as string) {
				case "thread.state": {
					const updated = (evt.data as { thread: ThreadRecord }).thread;
					setThreads((prev) => {
						const exists = prev.some((t) => t.threadId === updated.threadId);
						return exists
							? prev.map((t) => (t.threadId === updated.threadId ? updated : t))
							: [updated, ...prev];
					});
					if (updated.status === "running" || updated.status === "waiting_approval") {
						setLiveMetrics((prev) =>
							prev && prev.threadId === evt.threadId
								? prev
								: {
										threadId: evt.threadId,
										startedAtMs: Date.now(),
										stepStartedAtMs: Date.now(),
										streamedChars: 0,
										completedSteps: 0,
										completedOutputTokens: 0,
										completedGenMs: 0,
									},
						);
					} else {
						setLiveMetrics((prev) => (prev?.threadId === evt.threadId ? null : prev));
						setParallelPlan((prev) => (evt.threadId === activeThreadIdRef.current ? null : prev));
					}
					break;
				}
				case "thread.plan.updated": {
					const payload = evt.data as { plan: ThreadPlanState | null };
					setActivePlan(payload.plan ?? null);
					break;
				}
				case "thread.parallel.plan": {
					const payload = evt.data as ThreadParallelPlanPayload;
					setParallelPlan(payload);
					break;
				}
				case "thread.parallel.sector": {
					const payload = evt.data as ThreadParallelSectorPayload;
					setParallelPlan((prev) => {
						if (!prev || prev.batchId !== payload.batchId) return prev;
						const exists = prev.sectors.some((s) => s.sectorId === payload.sector.sectorId);
						const sectors = exists
							? prev.sectors.map((s) => (s.sectorId === payload.sector.sectorId ? payload.sector : s))
							: [...prev.sectors, payload.sector];
						return { ...prev, sectors };
					});
					break;
				}
				case "thread.usage": {
					const usage = (evt.data as { usage: ThreadUsageSummary }).usage;
					setThreads((prev) =>
						prev.map((t) => (t.threadId === evt.threadId ? { ...t, usage } : t)),
					);
					break;
				}
				case "thread.diff.changed": {
					if (evt.threadId !== activeThreadIdRef.current) break;
					const nextDiff = (evt.data as { diff: ThreadDiffFile[] }).diff;
					setDiff(nextDiff);
					if (workbenchOpenRef.current) {
						void refreshThreadFiles(evt.threadId);
					}
					break;
				}
				case "thread.message.delta": {
					const payload = evt.data as {
						messageId: string;
						delta?: string;
						thinkingDelta?: string;
						stepStartedAtMs?: number;
						firstTokenAtMs?: number;
					};
					setStreamingDraft((prev) => {
						const base: StreamingDraft =
							prev && prev.messageId === payload.messageId
								? prev
								: { messageId: payload.messageId, content: "", thinking: "", toolCalls: prev?.toolCalls ?? [] };
						return {
							...base,
							content: base.content + (payload.delta ?? ""),
							thinking: base.thinking + (payload.thinkingDelta ?? ""),
						};
					});
					const deltaChars = (payload.delta?.length ?? 0) + (payload.thinkingDelta?.length ?? 0);
					setLiveMetrics((prev) => {
						const now = Date.now();
						const base: LiveTurnMetrics =
							prev && prev.threadId === evt.threadId
								? prev
								: {
										threadId: evt.threadId,
										startedAtMs: payload.stepStartedAtMs ?? now,
										stepStartedAtMs: payload.stepStartedAtMs ?? now,
										streamedChars: 0,
										completedSteps: 0,
										completedOutputTokens: 0,
										completedGenMs: 0,
									};
						return {
							...base,
							stepStartedAtMs: payload.stepStartedAtMs ?? base.stepStartedAtMs,
							firstTokenAtMs: base.firstTokenAtMs ?? payload.firstTokenAtMs ?? (deltaChars > 0 ? now : undefined),
							streamedChars: base.streamedChars + deltaChars,
							activeToolName: undefined,
							activeToolSummary: undefined,
						};
					});
					break;
				}
				case "thread.tool.start": {
					const payload = evt.data as { messageId: string; toolCall: ThreadToolCallRecord };
					const toolSummary = summarizeToolArgsForMetrics(payload.toolCall.toolName, payload.toolCall.args);
					setStreamingDraft((prev) => {
						const base: StreamingDraft =
							prev && prev.messageId === payload.messageId
								? prev
								: { messageId: payload.messageId, content: prev?.content ?? "", thinking: prev?.thinking ?? "", toolCalls: [] };
						const exists = base.toolCalls.some((tc) => tc.toolCallId === payload.toolCall.toolCallId);
						const toolCalls = exists
							? base.toolCalls
							: [...base.toolCalls, payload.toolCall];
						return { ...base, toolCalls };
					});
					setLiveMetrics((prev) =>
						prev && prev.threadId === evt.threadId
							? {
									...prev,
									activeToolName: payload.toolCall.toolName,
									...(toolSummary ? { activeToolSummary: toolSummary } : { activeToolSummary: undefined }),
								}
							: prev,
					);
					break;
				}
				case "thread.tool.delta": {
					const payload = evt.data as ThreadToolDeltaPayload;
					if (toolEndedRef.current.has(payload.toolCallId)) {
						break;
					}
					const lastSeq = toolDeltaSeqRef.current.get(payload.toolCallId) ?? 0;
					if (payload.seq <= lastSeq) {
						break;
					}
					toolDeltaSeqRef.current.set(payload.toolCallId, payload.seq);
					setStreamingDraft((prev) => {
						if (!prev) return prev;
						const toolCalls = prev.toolCalls.map((tc) =>
							tc.toolCallId === payload.toolCallId && tc.status === "running"
								? { ...tc, outputText: payload.text }
								: tc,
						);
						return { ...prev, toolCalls };
					});
					break;
				}
				case "thread.tool.end": {
					const payload = evt.data as {
						messageId: string;
						toolCallId: string;
						isError?: boolean;
						durationMs?: number;
						outputText?: string;
					};
					toolEndedRef.current.add(payload.toolCallId);
					setStreamingDraft((prev) => {
						if (!prev) return prev;
						const toolCalls = prev.toolCalls.map((tc) =>
							tc.toolCallId === payload.toolCallId
								? {
										...tc,
										isError: payload.isError,
										durationMs: payload.durationMs,
										outputText: payload.outputText,
										status: payload.isError ? ("error" as const) : ("completed" as const),
									}
								: tc,
						);
						return { ...prev, toolCalls };
					});
					setLiveMetrics((prev) =>
						prev && prev.threadId === evt.threadId
							? { ...prev, activeToolName: undefined, activeToolSummary: undefined }
							: prev,
					);
					break;
				}
				case "thread.context.changed": {
					const meta = evt.data as {
						effectiveThinkingLevel?: ThinkingLevel;
						availableThinkingLevels?: ThinkingLevel[];
						modelCapabilities?: ThreadModelCapabilities;
						contextUsage?: ThreadContextUsage;
						lastCompaction?: ThreadLastCompaction;
					};
					setThreadContextMeta(meta);
					break;
				}
				case "thread.message.end": {
					const message = (evt.data as { message: ThreadMessageRecord }).message;
					setMessages((prev) => {
						const exists = prev.some((m) => m.messageId === message.messageId);
						return exists ? prev.map((m) => (m.messageId === message.messageId ? message : m)) : [...prev, message];
					});
					if (message.role === "assistant" && message.delivery) {
						const turnItems = message.delivery.turnArtifacts ?? message.delivery.changedFiles;
						if (turnItems.length > 0) {
							setSessionArtifacts((prev) => {
								if (prev === undefined) return prev;
								const byKey = new Map<string, TurnDeliveryFileRecord>();
								for (const rec of prev) {
									byKey.set(rec.path.toLowerCase(), rec);
								}
								for (const rec of turnItems) {
									byKey.set(rec.path.toLowerCase(), rec);
								}
								return [...byKey.values()];
							});
						}
					}
					if (message.role === "assistant") {
						toolDeltaSeqRef.current.clear();
						toolEndedRef.current.clear();
						setStreamingDraft(undefined);
						const narration = extractNarrationSnippet(message.content);
						const alreadyCounted = countedAssistantMsgIdsRef.current.has(message.messageId);
						if (!alreadyCounted) {
							countedAssistantMsgIdsRef.current.add(message.messageId);
							setLiveMetrics((prev) => {
								if (!prev || prev.threadId !== evt.threadId) return prev;
								const u = message.usage;
								return {
									...prev,
									completedSteps: prev.completedSteps + 1,
									completedOutputTokens: prev.completedOutputTokens + (u?.outputTokens ?? 0),
									completedGenMs: prev.completedGenMs + (u?.generationMs ?? u?.durationMs ?? 0),
									lastStepTokPerSec: u?.tokensPerSec,
									firstTokenAtMs: undefined,
									streamedChars: 0,
									stepStartedAtMs: Date.now(),
									activeToolName: undefined,
									activeToolSummary: undefined,
									...(narration ? { latestNarration: narration } : {}),
								};
							});
						} else if (narration) {
							setLiveMetrics((prev) =>
								prev && prev.threadId === evt.threadId ? { ...prev, latestNarration: narration } : prev,
							);
						}
					}
					break;
				}
				case "thread.turn.narration": {
					const narrationText =
						typeof (evt.data as { text?: unknown })?.text === "string"
							? String((evt.data as { text?: string }).text).trim()
							: "";
					if (narrationText) {
						setLiveMetrics((prev) =>
							prev && prev.threadId === evt.threadId ? { ...prev, latestNarration: narrationText } : prev,
						);
					}
					break;
				}
				case "thread.approval.requested":
				case "thread.approval.resolved": {
					const approval = (evt.data as { approval: ThreadApprovalCard }).approval;
					setApprovals((prev) => {
						const exists = prev.some((a) => a.decisionId === approval.decisionId);
						return exists
							? prev.map((a) => (a.decisionId === approval.decisionId ? approval : a))
							: [...prev, approval];
					});
					break;
				}
				case "thread.question.requested":
				case "thread.question.resolved": {
					const question = (evt.data as { question: ThreadQuestionCard }).question;
					setPendingQuestions((prev) => {
						const exists = prev.some((q) => q.questionId === question.questionId);
						return exists
							? prev.map((q) => (q.questionId === question.questionId ? question : q))
							: [...prev, question];
					});
					break;
				}
				case "thread.subagent.state": {
					const sub = evt.data as Omit<SubagentActivity, "at">;
					setSubagents((prev) => {
						const next: SubagentActivity = { ...sub, at: evt.at };
						const exists = prev.some((s) => s.subagentId === sub.subagentId);
						return exists ? prev.map((s) => (s.subagentId === sub.subagentId ? next : s)) : [...prev, next];
					});
					break;
				}
				case "thread.preview.changed": {
					const nextPreview = (evt.data as { preview: PreviewState }).preview;
					setPreview(nextPreview);
					break;
				}
				case "thread.checkpoint.updated": {
					const checkpoint = (evt.data as { checkpoint: TurnCheckpoint }).checkpoint;
					setCheckpoints((prev) => {
						const idx = prev.findIndex((c) => c.turnId === checkpoint.turnId);
						if (idx === -1) {
							return [...prev, checkpoint].sort((a, b) => a.sequenceIndex - b.sequenceIndex);
						}
						const next = [...prev];
						next[idx] = checkpoint;
						return next;
					});
					break;
				}
				case "thread.rewound": {
					if (evt.threadId === activeThreadIdRef.current && !resyncInFlightRef.current.has(evt.threadId)) {
						void loadThreadSnapshot(evt.threadId).catch((err) => {
							setBannerError(err instanceof Error ? err.message : String(err));
						});
					}
					break;
				}
				case "thread.redblue.state": {
					const rb = (evt.data as { redBlue: ThreadRedBlueState }).redBlue;
					const prevStatus = redBlueStatusByThreadRef.current.get(evt.threadId);
					redBlueStatusByThreadRef.current.set(evt.threadId, rb.status);
					setRedBlueState(rb);
					if (rb.status !== "running") {
						setRedBlueLiveStream(null);
						setActiveCustomAudit(null);
					}
					if (prevStatus === "running" && rb.status === "issues_found") {
						const openCount = rb.findings.filter(
							(f) => (f.severity === "P0" || f.severity === "P1") && f.status === "open",
						).length;
						if (openCount > 0) {
							pushToast(`红方发现 ${openCount} 项待修问题，可一键交由蓝方修复`, "warn");
						}
					} else if (prevStatus === "running" && rb.status === "passed") {
						pushToast("红方复检全部通过，可放心交付", "ok");
					}
					break;
				}
				case "thread.redblue.delta": {
					const d = (evt.data as { delta: RedBlueStreamDeltaPayload }).delta;
					if (!d) break;
					if (d.done) {
						setRedBlueLiveStream((prev) => (prev && prev.checkRunId === d.checkRunId ? null : prev));
						break;
					}
					setRedBlueLiveStream((prev) => {
						const base: RedBlueLiveStreamState =
							prev && prev.checkRunId === d.checkRunId
								? prev
								: {
										checkRunId: d.checkRunId,
										round: d.round,
										revision: d.revision,
										thinking: "",
										text: "",
										updatedAt: Date.now(),
									};
						return {
							...base,
							thinking: d.kind === "thinking" && d.delta ? `${base.thinking}${d.delta}` : base.thinking,
							text: d.kind === "text" && d.delta ? `${base.text}${d.delta}` : base.text,
							activeTool:
								d.kind === "tool"
									? [d.toolName, d.toolSummary].filter(Boolean).join(" · ")
									: base.activeTool,
							updatedAt: Date.now(),
						};
					});
					break;
				}
				case "thread.redblue.check": {
					const run = (evt.data as { checkRun: RedBlueCheckRun }).checkRun;
					setRedBlueState((prev) => {
						const base: ThreadRedBlueState = prev ?? {
							conversationId: evt.threadId,
							enabled: true,
							status: run.status === "running" ? "running" : "idle",
							currentRevision: run.revision,
							lastReviewedRevision: 0,
							round: run.round,
							hasReviewableChanges: true,
							checkRuns: [],
							findings: [],
							messages: [],
							updatedAt: evt.at,
						};
						const exists = base.checkRuns.some((c) => c.checkRunId === run.checkRunId);
						const checkRuns = exists
							? base.checkRuns.map((c) => (c.checkRunId === run.checkRunId ? run : c))
							: [...base.checkRuns, run];
						return {
							...base,
							status: run.status === "running" ? "running" : base.status,
							round: Math.max(base.round, run.round),
							currentRevision: Math.max(base.currentRevision, run.revision),
							hasReviewableChanges: true,
							checkRuns,
							updatedAt: evt.at,
						};
					});
					break;
				}
				case "thread.redblue.finding": {
					const finding = (evt.data as { finding: VerificationFinding }).finding;
					setRedBlueState((prev) => {
						const base: ThreadRedBlueState = prev ?? {
							conversationId: evt.threadId,
							enabled: true,
							status: finding.status === "open" ? "issues_found" : "idle",
							currentRevision: finding.revision,
							lastReviewedRevision: 0,
							round: finding.round ?? 1,
							hasReviewableChanges: true,
							checkRuns: [],
							findings: [],
							messages: [],
							updatedAt: evt.at,
						};
						const exists = base.findings.some((f) => f.findingId === finding.findingId);
						const findings = exists
							? base.findings.map((f) => (f.findingId === finding.findingId ? finding : f))
							: [...base.findings, finding];
						return {
							...base,
							hasReviewableChanges: true,
							findings,
							updatedAt: evt.at,
						};
					});
					break;
				}
				case "thread.redblue.message": {
					const message = (evt.data as { message: RedBlueArenaMessage }).message;
					setRedBlueState((prev) => {
						const base: ThreadRedBlueState = prev ?? {
							conversationId: evt.threadId,
							enabled: true,
							status: "idle",
							currentRevision: message.revision ?? 0,
							lastReviewedRevision: 0,
							round: message.round ?? 0,
							hasReviewableChanges: (message.revision ?? 0) > 0,
							checkRuns: [],
							findings: [],
							messages: [],
							updatedAt: evt.at,
						};
						const exists = base.messages.some((m) => m.messageId === message.messageId);
						const messages = exists
							? base.messages.map((m) => (m.messageId === message.messageId ? message : m))
							: [...base.messages, message];
						return { ...base, messages, updatedAt: evt.at };
					});
					break;
				}
				case "thread.meta.updated": {
					applyMetaUpdated(evt.data, evt.threadId, evt.at);
					break;
				}
				case "thread.deleted": {
					const del = evt.data as { threadId?: string } | undefined;
					void syncDeletedThreadLocally(del?.threadId || evt.threadId);
					pushToast("会话已移入回收站（14 天内可随时恢复）", "ok");
					break;
				}
			}
		});
		return unsub;
	}, [loadThreadSnapshot, pushToast, refreshThreadFiles, syncDeletedThreadLocally]);

	// Subscribe to real-time RTS campaign battlefield events
	useEffect(() => {
		const refreshCampaignArtifacts = (cmpId: string) => {
			const fGen = ++campaignFilesGenRef.current;
			void Promise.all([
				desktopApi.listCampaignFiles(cmpId).catch(() => ({ campaignId: cmpId, files: [] })),
				desktopApi.getCampaignDiff(cmpId).catch(() => ({ campaignId: cmpId, revision: 0, diff: [] })),
				desktopApi
					.listCampaignMountRevisions(cmpId)
					.catch(() => ({ campaignId: cmpId, revisions: [], pendingConflicts: [] })),
			]).then(([filesRes, diffRes, revRes]) => {
				if (fGen !== campaignFilesGenRef.current || activeCampaignIdRef.current !== cmpId) return;
				setCampaignFiles(filesRes.files);
				setCampaignDiff(diffRes.diff);
				setCampaignMountRevisions(revRes.revisions);
				setPendingMountConflicts(revRes.pendingConflicts);
			});
		};

		const unsub = desktopApi.onCampaignEvent((frame) => {
			if (frame.kind === "campaign.snapshot.replace") {
				if (frame.campaignId !== activeCampaignIdRef.current) return;
				const nextSnap = frame.snapshot;
				setCampaignSnapshot(nextSnap);
				setCampaignPreview(nextSnap.preview);
				if (nextSnap.projectBuildings) {
					setWorkspaceBuildings(nextSnap.projectBuildings);
				}
				setCampaigns((prev) =>
					prev.some((c) => c.id === nextSnap.campaign.id)
						? prev.map((c) => (c.id === nextSnap.campaign.id ? nextSnap.campaign : c))
						: [nextSnap.campaign, ...prev],
				);
				refreshCampaignArtifacts(frame.campaignId);
				return;
			}
			if (frame.kind === "campaign.snapshot.required") {
				if (frame.campaignId === activeCampaignIdRef.current) {
					void loadCampaignSnapshot(frame.campaignId).catch(() => {});
				}
				return;
			}

			const evt = frame as BattlefieldEventEnvelope;
			if (evt.kind === "campaign.state") {
				const payload = evt.data as { status: string; campaign?: CampaignRecord };
				if (payload.campaign) {
					const updated = payload.campaign;
					setCampaigns((prev) => {
						const exists = prev.some((c) => c.id === updated.id);
						return exists ? prev.map((c) => (c.id === updated.id ? updated : c)) : [updated, ...prev];
					});
				}
			}

			if (evt.campaignId !== activeCampaignIdRef.current) return;
			setCampaignSnapshot((prev) =>
				prev && prev.campaign.id === evt.campaignId
					? {
							...prev,
							seq: Math.max(prev.seq ?? 0, evt.seq),
							lastSeq: Math.max(prev.lastSeq ?? 0, evt.seq),
						}
					: prev,
			);

			switch (evt.kind) {
				case "campaign.state": {
					const payload = evt.data as { status: string; campaign?: CampaignRecord };
					setCampaignSnapshot((prev) => {
						if (!prev || prev.campaign.id !== evt.campaignId || !payload.campaign) return prev;
						if (payload.status === "scouting") {
							return {
								...prev,
								campaign: payload.campaign,
								sectors: [],
								units: [],
								visibility: {},
							};
						}
						return { ...prev, campaign: payload.campaign };
					});
					if (payload.status === "scouting") {
						setCampaignSectorComms({});
					}
					setCampaignBattleLogs((prev) => {
						const next = [...prev.slice(-24), `[状态] 战役进入阶段：${payload.status}`];
						if (payload.status === "failed" && payload.campaign?.errorMessage) {
							return [...next.slice(-24), `[受挫] ${payload.campaign.errorMessage}`];
						}
						return next;
					});
					if (payload.status === "completed" || payload.status === "failed" || payload.status === "verifying") {
						refreshCampaignArtifacts(evt.campaignId);
					}
					if (payload.status === "completed" && activeWorkspaceIdRef.current) {
						void loadWorkspaceBuildings(activeWorkspaceIdRef.current);
					}
					if (payload.status === "completed" || payload.status === "failed" || payload.status === "cancelled") {
						const snapGen = ++campaignSnapGenRef.current;
						void desktopApi
							.getCampaignSnapshot(evt.campaignId)
							.then((freshSnap) => {
								if (snapGen === campaignSnapGenRef.current && activeCampaignIdRef.current === evt.campaignId) {
									setCampaignSnapshot(freshSnap);
									if (freshSnap.projectBuildings) {
										setWorkspaceBuildings(freshSnap.projectBuildings);
									}
								}
							})
							.catch(() => {});
					}
					break;
				}
				case "sector.state": {
					const sector = (evt.data as { sector: SectorBlueprint }).sector;
					setCampaignSnapshot((prev) => {
						if (!prev || prev.campaign.id !== evt.campaignId) return prev;
						const exists = prev.sectors.some((s) => s.sectorId === sector.sectorId);
						const nextSectors = exists
							? prev.sectors.map((s) => (s.sectorId === sector.sectorId ? sector : s))
							: [...prev.sectors, sector];
						const vis = sector.status === "pending" ? "shrouded" : sector.status === "ready" ? "scouted" : "visible";
						return {
							...prev,
							sectors: nextSectors,
							visibility: { ...(prev.visibility ?? {}), [sector.sectorId]: vis },
						};
					});
					if (activeCampaignIdRef.current === evt.campaignId) {
						setRtsSelectedTileId((cur) => (cur && cur !== "__hq__" && cur !== "__frontier__" ? cur : sector.sectorId));
						setCampaignBattleLogs((prev) => [
							...prev.slice(-24),
							`[战区 ${sector.sectorId}] ${sector.name} → ${sector.status} (HP ${sector.hp}/${sector.maxHp})`,
						]);
					}
					break;
				}
				case "fog.measured": {
					const totals = (evt.data as { totals: FogTotals }).totals;
					setCampaignSnapshot((prev) => (prev && prev.campaign.id === evt.campaignId ? { ...prev, fog: totals } : prev));
					break;
				}
				case "budget.changed": {
					const raw = evt.data as BudgetState | { budget?: BudgetState };
					const budget = raw && typeof raw === "object" && "budget" in raw && raw.budget ? raw.budget : (raw as BudgetState);
					if (budget && typeof budget.committedCostUsd === "number") {
						setCampaignSnapshot((prev) => (prev && prev.campaign.id === evt.campaignId ? { ...prev, budget } : prev));
					}
					break;
				}
				case "usage.changed": {
					const payload = evt.data as {
						usage: CampaignUsageSummary;
						sectorUsage: Record<string, CampaignUsageSummary>;
						phaseUsage?: Partial<Record<CampaignPhaseName, CampaignUsageSummary>>;
						turnUsage?: Record<string, CampaignUsageSummary>;
					};
					setCampaignSnapshot((prev) =>
						prev && prev.campaign.id === evt.campaignId
							? {
									...prev,
									usage: payload.usage,
									sectorUsage: payload.sectorUsage,
									...(payload.phaseUsage ? { phaseUsage: payload.phaseUsage } : {}),
									...(payload.turnUsage ? { turnUsage: payload.turnUsage } : {}),
								}
							: prev,
					);
					break;
				}
				case "turn.changed": {
					const turn = (evt.data as { turn: CampaignTurnRecord }).turn;
					setCampaignSnapshot((prev) => {
						if (!prev || prev.campaign.id !== turn.campaignId || prev.campaign.id !== evt.campaignId) return prev;
						return { ...prev, turns: mergeCampaignTurnRecord(prev.turns, turn) };
					});
					break;
				}
				case "unit.state": {
					const unit = (evt.data as { unit: BattlefieldUnitState }).unit;
					setCampaignSnapshot((prev) => {
						if (!prev || prev.campaign.id !== evt.campaignId) return prev;
						const curUnits = prev.units ?? [];
						const exists = curUnits.some((u) => u.unitId === unit.unitId);
						const nextUnits = exists
							? curUnits.map((u) => (u.unitId === unit.unitId ? unit : u))
							: [...curUnits, unit];
						return { ...prev, units: nextUnits };
					});
					break;
				}
				case "decision.changed": {
					const decision = (evt.data as { decision: DecisionCard }).decision;
					setCampaignSnapshot((prev) => {
						if (!prev || prev.campaign.id !== evt.campaignId) return prev;
						const exists = prev.decisions.some((d) => d.decisionId === decision.decisionId);
						const next = exists
							? prev.decisions.map((d) => (d.decisionId === decision.decisionId ? decision : d))
							: [...prev.decisions, decision];
						return { ...prev, decisions: next };
					});
					if (decision.status === "pending" && activeCampaignIdRef.current === evt.campaignId) {
						setCampaignBattleLogs((prev) => [...prev.slice(-24), `⚠️ [等待决策] ${decision.title}`]);
					}
					break;
				}
				case "finding.changed": {
					const finding = (evt.data as { finding: VerificationFinding }).finding;
					setCampaignSnapshot((prev) => {
						if (!prev || prev.campaign.id !== evt.campaignId) return prev;
						const exists = prev.findings.some((f) => f.findingId === finding.findingId);
						const next = exists
							? prev.findings.map((f) => (f.findingId === finding.findingId ? finding : f))
							: [...prev.findings, finding];
						return { ...prev, findings: next };
					});
					break;
				}
				case "terminal.available": {
					const streamId = (evt.data as { streamId?: string }).streamId;
					if (streamId) {
						setCampaignSnapshot((prev) => {
							if (!prev || prev.campaign.id !== evt.campaignId) return prev;
							const cur = prev.streamIds ?? [];
							return cur.includes(streamId) ? prev : { ...prev, streamIds: [...cur, streamId] };
						});
					}
					break;
				}
				case "worker.output": {
					const payload = evt.data as { sectorId: string; delta: string };
					if (payload.delta) {
						setCampaignSectorComms((prev) => {
							const merged = `${prev[payload.sectorId] ?? ""}${payload.delta}`;
							return {
								...prev,
								[payload.sectorId]: merged.length > 16_384 ? merged.slice(-16_384) : merged,
							};
						});
					}
					break;
				}
				case "revision.published": {
					const rev = (evt.data as { revision?: number }).revision;
					if (typeof rev === "number") {
						setCampaignSnapshot((prev) =>
							prev && prev.campaign.id === evt.campaignId
								? { ...prev, campaign: { ...prev.campaign, revision: rev } }
								: prev,
						);
						setCampaignBattleLogs((prev) => [...prev.slice(-24), `[发布] 隔离区提交新版本 rev-${rev}`]);
					}
					refreshCampaignArtifacts(evt.campaignId);
					break;
				}
				case "campaign.applied": {
					const applied = evt.data as CampaignApplyResult;
					setCampaignBattleLogs((prev) => [
						...prev.slice(-24),
						`✅ [应用完成] 已写入 ${applied.appliedPaths.length} 个文件到原项目`,
					]);
					refreshCampaignArtifacts(evt.campaignId);
					void loadWorkspaceBuildings(applied.workspaceId);
					break;
				}
				case "preview.changed": {
					if (evt.campaignId !== activeCampaignIdRef.current) break;
					const nextPreview = (evt.data as { preview: PreviewState }).preview;
					setCampaignPreview(nextPreview);
					break;
				}
				case "module.telemetry": {
					const mod = (evt.data as { module?: CampaignSnapshot["modules"][number] }).module;
					if (!mod?.moduleId) break;
					setCampaignSnapshot((prev) => {
						if (!prev || prev.campaign.id !== evt.campaignId) return prev;
						const curModules = prev.modules ?? [];
						const exists = curModules.some((m) => m.moduleId === mod.moduleId);
						return {
							...prev,
							modules: exists
								? curModules.map((m) => (m.moduleId === mod.moduleId ? mod : m))
								: [...curModules, mod],
						};
					});
					break;
				}
			}
		});
		return unsub;
	}, [loadWorkspaceBuildings, loadCampaignSnapshot]);

	const prevAppModeRef = useRef<AppMode>("normal");

	useEffect(() => {
		if (prevAppModeRef.current !== "rts" && appMode === "rts") {
			setRtsWorkbenchTab("battlefield");
			setWorkbenchOpen(false);
		}
		prevAppModeRef.current = appMode;
	}, [appMode]);

	useEffect(() => {
		const onResize = () => {
			setIsNarrowViewport(window.innerWidth <= 1140);
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const activeThread = useMemo(
		() => threads.find((t) => t.threadId === activeThreadId),
		[threads, activeThreadId],
	);
	const activeWorkspace = useMemo<WorkspaceMountRecord | undefined>(() => {
		const targetWsId = activeThread?.workspaceId ?? activeWorkspaceId;
		if (!targetWsId) return undefined;
		if (targetWsId === UNBOUND_WORKSPACE_ID) {
			return (
				unboundWorkspace ?? {
					workspaceId: UNBOUND_WORKSPACE_ID,
					name: "未绑定项目",
					rootPath: activeThread?.workingDir ?? "",
					kind: "unbound",
					createdAt: activeThread?.createdAt ?? "",
					updatedAt: activeThread?.updatedAt ?? "",
				}
			);
		}
		return workspaces.find((w) => w.workspaceId === targetWsId);
	}, [workspaces, unboundWorkspace, activeThread, activeWorkspaceId]);

	useEffect(() => {
		if (appMode !== "normal" || !workbenchOpen) return;
		if (workbenchTab !== "files" && workbenchTab !== "preview") return;
		if (!activeThreadId || !activeThread || activeThread.workspaceId === UNBOUND_WORKSPACE_ID) return;
		void refreshThreadFiles(activeThreadId);
	}, [appMode, workbenchOpen, workbenchTab, activeThreadId, activeThread?.workspaceId, refreshThreadFiles]);

	const handleSavePreferences = useCallback(
		(patch: Partial<DesktopPreferences>): Promise<void> => {
			const run = prefQueueRef.current.then(async () => {
				const res = await desktopApi.savePreferences(patch);
				const { runtimeSyncWarning, ...cleanPrefs } = res;
				setPreferences(cleanPrefs);
				if (patch.theme) {
					applyThemeLocally(cleanPrefs.theme);
					await desktopApi.setWindowTheme(cleanPrefs.theme);
				}
				if (patch.defaultWorkbenchOpen !== undefined) {
					setWorkbenchOpen(cleanPrefs.defaultWorkbenchOpen);
				}
				if (runtimeSyncWarning) {
					throw new Error(runtimeSyncWarning);
				}
			});
			prefQueueRef.current = run.catch(() => {});
			return run;
		},
		[applyThemeLocally],
	);

	const handleMutatePreferences = useCallback((operation: PreferenceMutationOp): Promise<void> => {
		const run = prefQueueRef.current.then(async () => {
			const updated = await desktopApi.mutatePreferences(operation);
			setPreferences(updated);
		});
		prefQueueRef.current = run.catch(() => {});
		return run;
	}, []);

	const handleToggleTheme = async () => {
		const nextTheme = theme === "dark" ? "light" : "dark";
		applyThemeLocally(nextTheme);
		await handleSavePreferences({ theme: nextTheme });
	};

	const handleResyncVaultKeys = useCallback(async () => {
		setResyncingKeys(true);
		try {
			const res = await desktopApi.resyncVaultKeys();
			setVaultSummary(res.vaultSummary);
			setPresets(res.registry.providerPresets);
			setAuthStatus(res.registry.providerAuthStatus);
			setSyncWarnings(res.syncWarnings ?? []);
			if ((res.syncWarnings?.length ?? 0) === 0) {
				setBannerError(null);
			}
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		} finally {
			setResyncingKeys(false);
		}
	}, []);

	const handleRefreshProviderModels = useCallback(
		async (providerId?: string) => {
			setRefreshingModels(true);
			try {
				const res = await desktopApi.fetchProviderModels(providerId ? { providerId } : { allConfigured: true });
				setVaultSummary(res.vaultSummary);
				if (res.ok) {
					const count = providerId ? (res.models?.length ?? 0) : (res.totalModels ?? 0);
					pushToast(
						count > 0 ? `已捕捉并更新 ${count} 个最新可用模型` : "已连接检查，暂无更多新增模型",
						"ok",
					);
				} else if (res.error) {
					pushToast(res.error, "warn");
				}
				return res;
			} finally {
				setRefreshingModels(false);
			}
		},
		[pushToast],
	);

	const bindWorkspaceOntoActiveThread = async (ws: WorkspaceMountRecord) => {
		const before = threadFenceRef.current.getCurrent();
		if (!activeThread || !before || before.threadId !== activeThread.threadId) return;
		const res = await desktopApi.bindThreadWorkspace(activeThread.threadId, {
			workspaceId: ws.workspaceId,
			sandboxMode: preferences.defaultSandboxMode === "worktree" ? "worktree" : "direct",
			permissionLevel:
				preferences.defaultPermissionLevel === "none" ? "full-access" : preferences.defaultPermissionLevel,
		});
		if (!threadFenceRef.current.isCurrent(before)) return;
		const snap = res.snapshot;
		const boundToken = threadFenceRef.current.updateWorkspace(snap.thread.threadId, snap.thread.workspaceId);
		if (!boundToken) return;
		activeWorkspaceIdRef.current = snap.thread.workspaceId;
		setActiveWorkspaceId(snap.thread.workspaceId);
		void loadWorkspaceBuildings(snap.thread.workspaceId);
		setThreads((prev) => prev.map((t) => (t.threadId === snap.thread.threadId ? snap.thread : t)));
		setMessages(snap.messages);
		setDiff(snap.diff);
		setSessionArtifacts(snap.sessionArtifacts);
		setCheckpoints(snap.checkpoints ?? []);
		setPendingRewindConflict(snap.pendingRewindConflict ?? null);
		setThreadContextMeta({
			effectiveThinkingLevel: snap.effectiveThinkingLevel,
			availableThinkingLevels: snap.availableThinkingLevels,
			modelCapabilities: snap.modelCapabilities,
			contextUsage: snap.contextUsage,
			lastCompaction: snap.lastCompaction,
		});
		if (workbenchOpenRef.current) {
			void refreshThreadFiles(snap.thread.threadId);
		} else {
			setFiles([]);
			setFilesTruncated(false);
		}
		setSettingsOpen(false);
	};

	const handleBindWorkspaceToActiveThread = async () => {
		setBannerError(null);
		const picked = await desktopApi.pickWorkspaceFolder();
		if (picked.canceled || !picked.path) return;
		try {
			const res = await desktopApi.mountWorkspace(picked.path);
			const ws = res.workspace;
			setWorkspaces((prev) => {
				const filtered = prev.filter((w) => w.workspaceId !== ws.workspaceId);
				return [ws, ...filtered];
			});
			if (activeThread && activeThread.workspaceId === UNBOUND_WORKSPACE_ID) {
				await bindWorkspaceOntoActiveThread(ws);
				return;
			}
			setActiveWorkspaceId(ws.workspaceId);
			setSettingsOpen(false);
			const existingForWs = threads.filter((t) => t.workspaceId === ws.workspaceId);
			if (existingForWs.length > 0) {
				await loadThreadSnapshot(existingForWs[0].threadId);
			} else {
				await handleCreateThread(ws.workspaceId);
			}
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	const handlePickWorkspace = async () => {
		setBannerError(null);
		const picked = await desktopApi.pickWorkspaceFolder();
		if (picked.canceled || !picked.path) return;
		try {
			const res = await desktopApi.mountWorkspace(picked.path);
			const ws = res.workspace;
			setWorkspaces((prev) => {
				const filtered = prev.filter((w) => w.workspaceId !== ws.workspaceId);
				return [ws, ...filtered];
			});
			if (activeThread && activeThread.workspaceId === UNBOUND_WORKSPACE_ID && messages.length === 0) {
				await bindWorkspaceOntoActiveThread(ws);
				return;
			}
			setActiveWorkspaceId(ws.workspaceId);
			setSettingsOpen(false);
			const existingForWs = threads.filter((t) => t.workspaceId === ws.workspaceId);
			if (existingForWs.length > 0) {
				await loadThreadSnapshot(existingForWs[0].threadId);
			} else {
				await handleCreateThread(ws.workspaceId);
			}
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleCreateThread = async (workspaceId?: string) => {
		setBannerError(null);
		resetNormalSessionState();
		setWorkbenchOpen(false);
		const targetWsId = workspaceId?.trim() || undefined;
		const resolvedModel = resolveDefaultModelSelection({
			preferences,
			presets,
			authStatus,
			vaultSummary,
		});
		if (targetWsId) {
			const prevWs = activeWorkspaceIdRef.current;
			activeWorkspaceIdRef.current = targetWsId;
			setActiveWorkspaceId(targetWsId);
			if (prevWs !== targetWsId) {
				void loadWorkspaceBuildings(targetWsId);
			}
		} else {
			activeWorkspaceIdRef.current = UNBOUND_WORKSPACE_ID;
			setActiveWorkspaceId(UNBOUND_WORKSPACE_ID);
			setWorkspaceBuildings([]);
		}
		const createSnapGen = snapshotGenRef.current;
		try {
			const res = await desktopApi.createThread({
				...(targetWsId ? { workspaceId: targetWsId } : {}),
				sessionType: pendingSessionType,
				strategy: preferences.defaultStrategy,
				...(targetWsId ? { permissionLevel: preferences.defaultPermissionLevel } : {}),
				...(targetWsId && preferences.defaultSandboxMode === "worktree" ? { sandboxMode: "worktree" } : {}),
				...buildThreadModelDefaults({
					preferences,
					mainModel: resolvedModel,
					presets,
					authStatus,
					vaultSummary,
				}),
			});
			setThreads((prev) => [res.thread, ...prev]);
			if (createSnapGen !== snapshotGenRef.current) return;
			setSettingsOpen(false);
			await loadThreadSnapshot(res.thread.threadId);
		} catch (err) {
			if (createSnapGen === snapshotGenRef.current) {
				setBannerError(err instanceof Error ? err.message : String(err));
			}
		}
	};

	const handleDeleteThread = async (threadId: string) => {
		try {
			await desktopApi.deleteThread(threadId);
			await syncDeletedThreadLocally(threadId);
			pushToast("会话已移入回收站（14 天内可随时恢复）", "ok");
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleArchiveThread = async (threadId: string) => {
		try {
			await desktopApi.archiveThread(threadId);
			await syncDeletedThreadLocally(threadId);
			pushToast("已归档到收纳箱，随时可还原", "ok");
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleUnarchiveThread = async (threadId: string) => {
		try {
			await desktopApi.unarchiveThread(threadId);
			const res = await desktopApi.listThreads();
			setThreads(res.threads);
			setAppMode("normal");
			await loadThreadSnapshot(threadId);
			pushToast("会话已从归档还原", "ok");
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleRestoreTrashThread = async (threadId: string) => {
		try {
			await desktopApi.restoreThreadFromTrash(threadId);
			const res = await desktopApi.listThreads();
			setThreads(res.threads);
			setAppMode("normal");
			await loadThreadSnapshot(threadId);
			pushToast("会话已从回收站恢复", "ok");
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	createThreadFallbackRef.current = handleCreateThread;

	const handleDeleteWorkspace = async (workspaceId: string) => {
		setBannerError(null);
		try {
			await desktopApi.deleteWorkspace(workspaceId);
			const nextWorkspaces = workspaces.filter((w) => w.workspaceId !== workspaceId);
			const nextThreads = threads.filter((t) => t.workspaceId !== workspaceId);
			const activeWasDeleted =
				activeWorkspace?.workspaceId === workspaceId ||
				threads.some((t) => t.threadId === activeThreadId && t.workspaceId === workspaceId);

			setWorkspaces(nextWorkspaces);
			setThreads(nextThreads);

			if (activeWasDeleted) {
				resetNormalSessionState();
				resetRtsSessionState();
				setWorkbenchOpen(false);
				if (nextThreads.length > 0) {
					await loadThreadSnapshot(nextThreads[0].threadId);
				} else {
					const fallbackWsId = nextWorkspaces[0]?.workspaceId;
					activeWorkspaceIdRef.current = fallbackWsId;
					setActiveWorkspaceId(fallbackWsId);
					void loadWorkspaceBuildings(fallbackWsId);
				}
			}

			if (preferences.workspaceMeta[workspaceId]) {
				try {
					await handleMutatePreferences({ op: "deleteWorkspaceMeta", workspaceId });
				} catch (metaErr) {
					setBannerError(
						`已卸载项目，但清理分类元数据失败：${metaErr instanceof Error ? metaErr.message : String(metaErr)}`,
					);
				}
			}
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleRenameThread = async (threadId: string, nextTitle: string) => {
		const trimmed = nextTitle.trim();
		if (!trimmed) return;
		const res = await desktopApi.updateThreadConfig(threadId, { title: trimmed });
		setThreads((prev) => prev.map((t) => (t.threadId === res.thread.threadId ? res.thread : t)));
	};

	const handlePreviewRewind = useCallback(
		async (turnId: string): Promise<TurnRewindPreview> => {
			const targetThreadId = activeThreadIdRef.current;
			if (!targetThreadId) {
				throw new Error("未选择活动线程");
			}
			return desktopApi.previewThreadRewind(targetThreadId, turnId);
		},
		[],
	);

	const handleExecuteRewind = useCallback(
		async (turnId: string): Promise<TurnRewindResult> => {
			const targetThreadId = activeThreadIdRef.current;
			if (!targetThreadId) {
				throw new Error("未选择活动线程");
			}
			const sub = threadFenceRef.current.beginSubOp("rewind", targetThreadId);
			resyncInFlightRef.current.add(targetThreadId);
			try {
				const res = await desktopApi.rewindThreadToTurn(targetThreadId, turnId);
				if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
					const snap = res.snapshot as ThreadSnapshot;
					const snapSeq = typeof snap.lastSeq === "number" ? snap.lastSeq : 0;
					lastAppliedSeqByThreadRef.current.set(targetThreadId, snapSeq);
					setThreads((prev) => prev.map((t) => (t.threadId === snap.thread.threadId ? snap.thread : t)));
					setMessages(snap.messages);
					setDiff(snap.diff);
					setSessionArtifacts(snap.sessionArtifacts);
					if (snap.redBlue !== undefined) {
						setRedBlueState(snap.redBlue);
					}
					setApprovals(snap.approvals);
					setPendingQuestions(snap.pendingQuestions ?? []);
					setCheckpoints(snap.checkpoints ?? []);
					setPendingRewindConflict(snap.pendingRewindConflict ?? null);
					setPreview(snap.preview);
					setStreamingDraft(undefined);
					setLiveMetrics(null);
					setParallelPlan(null);
					setThreadContextMeta({
						effectiveThinkingLevel: snap.effectiveThinkingLevel,
						availableThinkingLevels: snap.availableThinkingLevels,
						modelCapabilities: snap.modelCapabilities,
						contextUsage: snap.contextUsage,
						lastCompaction: snap.lastCompaction,
					});
					toolDeltaSeqRef.current.clear();
					toolEndedRef.current.clear();
					if (workbenchOpenRef.current) {
						void refreshThreadFiles(targetThreadId);
					} else {
						setFiles([]);
						setFilesTruncated(false);
					}
					await desktopApi.subscribeThread(targetThreadId, snapSeq);
					if (threadFenceRef.current.isSubOpCurrent(sub)) {
						setThreadStreamStatus({ threadId: targetThreadId, status: "live" });
						pushToast("已安全回退到所选轮次之前", "ok");
					}
				}
				return res;
			} finally {
				resyncInFlightRef.current.delete(targetThreadId);
			}
		},
		[pushToast, refreshThreadFiles],
	);

	const handleResolveRewindConflict = useCallback(
		async (opId: string): Promise<void> => {
			const targetThreadId = activeThreadIdRef.current;
			if (!targetThreadId) return;
			await desktopApi.resolvePendingRewindConflict(targetThreadId, opId);
			await loadThreadSnapshot(targetThreadId);
		},
		[loadThreadSnapshot],
	);

	const handleCompactThread = async (customInstructions?: string) => {
		const targetThreadId = activeThreadId;
		if (!targetThreadId || compactingThreadIds[targetThreadId]) return;
		setBannerError(null);
		setCompactingThreadIds((prev) => ({ ...prev, [targetThreadId]: true }));
		try {
			const res = await desktopApi.compactThread(targetThreadId, customInstructions);
			setThreads((prev) => prev.map((t) => (t.threadId === res.thread.threadId ? res.thread : t)));
			if (activeThreadIdRef.current === targetThreadId) {
				setThreadContextMeta({
					effectiveThinkingLevel: res.snapshot.effectiveThinkingLevel,
					availableThinkingLevels: res.snapshot.availableThinkingLevels,
					modelCapabilities: res.snapshot.modelCapabilities,
					contextUsage: res.snapshot.contextUsage,
					lastCompaction: res.snapshot.lastCompaction,
				});
			}
		} catch (err) {
			if (activeThreadIdRef.current === targetThreadId) {
				setBannerError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			setCompactingThreadIds((prev) => {
				const next = { ...prev };
				delete next[targetThreadId];
				return next;
			});
		}
	};

	const handleSendTurn = async (
		text: string,
		mode: "send" | "queue" | "steer",
		attachmentIds?: string[],
		explicitReplyFindingId?: string,
		isAutoConverge = false,
	) => {
		const targetThreadId = activeThreadId;
		if (!targetThreadId) return;
		if (!isAutoConverge) {
			autoConvergeRef.current = { threadId: targetThreadId, rounds: 0, lastReviewRunId: undefined };
		}
		const compactMatch = text.trim().match(/^\/compact(?:\s+([\s\S]+))?$/);
		if (compactMatch && (!attachmentIds || attachmentIds.length === 0)) {
			await handleCompactThread(compactMatch[1]?.trim() || undefined);
			return;
		}
		setBannerError(null);
		const wasIdle = activeThread?.status !== "running" && activeThread?.status !== "waiting_approval";
		if (wasIdle) {
			const now = Date.now();
			setActivePlan(null);
			setParallelPlan(null);
			setLiveMetrics({
				threadId: targetThreadId,
				startedAtMs: now,
				stepStartedAtMs: now,
				streamedChars: 0,
				completedSteps: 0,
				completedOutputTokens: 0,
				completedGenMs: 0,
			});
		}
		const sendSub = threadFenceRef.current.beginSubOp("sendTurn", targetThreadId);
		try {
			const clientTurnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
			const linkedFindingId = explicitReplyFindingId ?? replyToFinding?.findingId;
			const reviewChainId =
				isAutoConverge && redBlueState?.conversationId === targetThreadId
					? redBlueState.autoConvergeBudget?.reviewChainId
					: undefined;
			const res = await desktopApi.sendTurn(targetThreadId, {
				text,
				clientTurnId,
				mode,
				autoConverge: isAutoConverge,
				...(reviewChainId ? { reviewChainId } : {}),
				...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
				...(linkedFindingId ? { replyToFindingId: linkedFindingId } : {}),
			});
			const stillHere = sendSub ? threadFenceRef.current.isSubOpCurrent(sendSub) : activeThreadIdRef.current === targetThreadId;
			if (linkedFindingId && stillHere) {
				setReplyToFinding(null);
			}
			if (res.status === "compacted") {
				setThreads((prev) => prev.map((t) => (t.threadId === res.thread.threadId ? res.thread : t)));
				if (stillHere) {
					setLiveMetrics(null);
					if (res.snapshot) {
						setThreadContextMeta({
							effectiveThinkingLevel: res.snapshot.effectiveThinkingLevel,
							availableThinkingLevels: res.snapshot.availableThinkingLevels,
							modelCapabilities: res.snapshot.modelCapabilities,
							contextUsage: res.snapshot.contextUsage,
							lastCompaction: res.snapshot.lastCompaction,
						});
					}
				}
			} else if (
				activeThread &&
				(activeThread.mainProviderId !== preferences.lastUsedProviderId ||
					activeThread.mainModelId !== preferences.lastUsedModelId)
			) {
				void handleSavePreferences({
					lastUsedProviderId: activeThread.mainProviderId,
					lastUsedModelId: activeThread.mainModelId,
				}).catch(() => {});
			}
		} catch (err) {
			const stillHere = sendSub ? threadFenceRef.current.isSubOpCurrent(sendSub) : activeThreadIdRef.current === targetThreadId;
			if (wasIdle && stillHere) {
				setLiveMetrics(null);
			}
			if (stillHere) {
				setBannerError(err instanceof Error ? err.message : String(err));
			}
			throw err;
		}
	};

	const handleUpdateConfig = async (
		patch: Partial<
			Pick<
				ThreadRecord,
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
	) => {
		if (!activeThreadId) return;
		const res = await desktopApi.updateThreadConfig(activeThreadId, patch);
		setThreads((prev) => prev.map((t) => (t.threadId === res.thread.threadId ? res.thread : t)));
	};

	const handleApplyDiff = async () => {
		const targetThreadId = activeThreadId;
		if (!targetThreadId) return;
		const sub = threadFenceRef.current.beginSubOp("apply", targetThreadId);
		setApplyError(null);
		try {
			const operationId = computeDiffOperationId(targetThreadId, diff);
			const res = await desktopApi.applyThreadDiff(targetThreadId, undefined, operationId);
			if (!sub || !threadFenceRef.current.isSubOpCurrent(sub)) return;
			setDiff(res.diff);
			pushToast("改动已安全写回原项目", "ok");
		} catch (err) {
			if (!sub || !threadFenceRef.current.isSubOpCurrent(sub)) return;
			if (err instanceof KernelApiError && err.status === 409) {
				const payload = err.payload as { conflictingPaths?: string[]; error?: string } | undefined;
				setApplyError({
					message: payload?.error ?? err.message,
					conflictingPaths: payload?.conflictingPaths,
				});
			} else {
				setApplyError({ message: err instanceof Error ? err.message : String(err) });
			}
		}
	};

	const handleToggleRedBlue = useCallback(async () => {
		const targetThreadId = activeThreadIdRef.current;
		if (!targetThreadId) return;
		const sub = threadFenceRef.current.beginSubOp("redBlue", targetThreadId);
		const thr = threads.find((t) => t.threadId === targetThreadId);
		const currentlyEnabled = Boolean(redBlueState ? redBlueState.enabled : thr?.redBlueEnabled);
		const nextEnabled = !currentlyEnabled;
		setBannerError(null);
		setRedBlueBusy(true);
		try {
			const res = await desktopApi.toggleConversationRedBlue(targetThreadId, nextEnabled);
			if (res.thread) {
				setThreads((prev) => prev.map((t) => (t.threadId === res.thread!.threadId ? res.thread! : t)));
			}
			if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
				setRedBlueState(res.redBlue);
				pushToast(nextEnabled ? "已开启红蓝双栏审查" : "已收起红蓝审查", "info");
			}
		} catch (err) {
			if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
				setBannerError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (!sub || threadFenceRef.current.isSubOpCurrent(sub)) {
				setRedBlueBusy(false);
			}
		}
	}, [redBlueState, threads, pushToast]);

	const handleAnswerQuestion = useCallback(
		async (questionId: string, input: ThreadQuestionAnswerInput) => {
			const targetThreadId = activeThreadIdRef.current;
			if (!targetThreadId) return;
			const res = await desktopApi.answerThreadQuestion(targetThreadId, questionId, input);
			setPendingQuestions((prev) =>
				prev.map((q) => (q.questionId === res.question.questionId ? res.question : q)),
			);
			pushToast(input.dismissed ? "已交给助手自行判断" : "已把你的选择告诉助手", "ok");
		},
		[pushToast],
	);

	const handleChangeInteractionStyle = useCallback(
		(next: DesktopInteractionStyle) => {
			const label =
				next === "claude" ? "Claude 温润" : next === "warm" ? "标准伙伴" : "极简干练";
			void handleSavePreferences({ interactionStyle: next })
				.then(() => pushToast(`已切换为「${label}」对话风格`, "ok"))
				.catch((err) => setBannerError(err instanceof Error ? err.message : String(err)));
		},
		[handleSavePreferences, pushToast],
	);

	const handleSlashAction = (cmd: "redblue" | "diff" | "compact" | "style" | "new") => {
		if (cmd === "redblue") {
			void handleToggleRedBlue();
			return;
		}
		if (cmd === "diff") {
			lastDrawerTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			setWorkbenchOpen(true);
			setWorkbenchTab("diff");
			return;
		}
		if (cmd === "compact") {
			pushToast("正在整理并压缩较早上下文…", "info");
			void handleCompactThread();
			return;
		}
		if (cmd === "style") {
			const order: DesktopInteractionStyle[] = ["claude", "warm", "concise"];
			const idx = order.indexOf(preferences.interactionStyle);
			const next = order[(idx + 1) % order.length];
			handleChangeInteractionStyle(next);
			return;
		}
		if (cmd === "new") {
			setAppMode("normal");
			const targetWs =
				activeWorkspaceIdRef.current && activeWorkspaceIdRef.current !== UNBOUND_WORKSPACE_ID
					? activeWorkspaceIdRef.current
					: undefined;
			void handleCreateThread(targetWs).then(() => pushToast("已开启新对话", "info"));
		}
	};

	const handleRecheckRedBlue = useCallback(
		async (customAuditPrompt?: string) => {
			const targetThreadId = activeThreadIdRef.current;
			if (!targetThreadId) return;
			const sub = threadFenceRef.current.beginSubOp("redBlue", targetThreadId);
			const trimmedCustom = customAuditPrompt?.trim() || "";
			const activeAreas: RedAuditCategory[] =
				preferences.redBlueFocusAreas && preferences.redBlueFocusAreas.length > 0
					? preferences.redBlueFocusAreas
					: ["bug", "motion_physics", "visual_craft", "interaction_ux"];
			setBannerError(null);
			setRedBlueBusy(true);
			if (trimmedCustom) {
				setActiveCustomAudit(trimmedCustom);
				pushToast(`已将纠察问题交给红方定向复核`, "info");
			}
			try {
				const opts = trimmedCustom
					? {
							auditFocusAreas: activeAreas,
							includeOptimizations: true,
							customAuditPrompt: trimmedCustom,
							goal: `${activeThread?.title || "当前任务"}\n[用户追加红方纠察问题]: ${trimmedCustom}`,
						}
					: {
							auditFocusAreas: activeAreas,
							includeOptimizations: false,
						};
				const res = await desktopApi.recheckConversationRedBlue(targetThreadId, opts);
				if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
					setRedBlueState(res.redBlue);
				}
			} catch (err) {
				if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
					if (trimmedCustom) {
						setActiveCustomAudit(null);
					}
					setBannerError(err instanceof Error ? err.message : String(err));
				}
			} finally {
				if (!sub || threadFenceRef.current.isSubOpCurrent(sub)) {
					setRedBlueBusy(false);
				}
			}
		},
		[activeThread?.title, preferences.redBlueFocusAreas, pushToast],
	);

	const handleStartSplitDrag = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
		const container = splitStageRef.current;
		if (!container) return;
		e.preventDefault();
		const rect = container.getBoundingClientRect();
		if (rect.width <= 0) return;
		const prevUserSelect = document.body.style.userSelect;
		document.body.style.userSelect = "none";

		const onMove = (moveEvt: MouseEvent) => {
			const pct = ((moveEvt.clientX - rect.left) / rect.width) * 100;
			const clamped = Math.min(65, Math.max(35, Math.round(pct * 10) / 10));
			setSplitRatio(clamped);
		};
		const onUp = () => {
			document.body.style.userSelect = prevUserSelect;
			window.removeEventListener("mousemove", onMove);
			window.removeEventListener("mouseup", onUp);
		};
		window.addEventListener("mousemove", onMove);
		window.addEventListener("mouseup", onUp);
	}, []);

	const handleCancelRedBlue = useCallback(async () => {
		const targetThreadId = activeThreadIdRef.current;
		if (!targetThreadId) return;
		const sub = threadFenceRef.current.beginSubOp("redBlue", targetThreadId);
		autoConvergeRef.current = { threadId: targetThreadId, rounds: 99, lastReviewRunId: undefined };
		setBannerError(null);
		setRedBlueBusy(true);
		try {
			const res = await desktopApi.cancelConversationRedBlue(targetThreadId);
			if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
				setRedBlueState(res.redBlue);
			}
		} catch (err) {
			if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
				setBannerError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (!sub || threadFenceRef.current.isSubOpCurrent(sub)) {
				setRedBlueBusy(false);
			}
		}
	}, []);

	const handleAcceptRedBlue = useCallback(async (findingIds?: string[], reason?: string) => {
		const targetThreadId = activeThreadIdRef.current;
		if (!targetThreadId) return;
		const sub = threadFenceRef.current.beginSubOp("redBlue", targetThreadId);
		setBannerError(null);
		setRedBlueBusy(true);
		try {
			const res = await desktopApi.acceptConversationRedBlue(targetThreadId, {
				...(findingIds ? { findingIds } : {}),
				...(reason ? { reason } : {}),
			});
			if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
				setRedBlueState(res.redBlue);
			}
		} catch (err) {
			if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
				setBannerError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (!sub || threadFenceRef.current.isSubOpCurrent(sub)) {
				setRedBlueBusy(false);
			}
		}
	}, []);

	const handleViewEvidence = useCallback((req: EvidenceFocusRequest, triggerEl?: HTMLElement | null) => {
		lastDrawerTriggerRef.current =
			triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
		setFocusEvidence({ ...req, nonce: req.nonce || Date.now() });
		setWorkbenchOpen(true);
		if (req.kind === "code") setWorkbenchTab("files");
		else if (req.kind === "diff") setWorkbenchTab("diff");
		else if (req.kind === "command") setWorkbenchTab("terminal");
	}, []);

	const handleAskBlue = useCallback((finding: VerificationFinding) => {
		setReplyToFinding(finding);
		setFocusComposerNonce((n) => n + 1);
	}, []);

	const handleFixAllRedBlueFindings = async (
		findings: VerificationFinding[],
		isAutoConverge = false,
	) => {
		const target = findings.filter((f) => f.status === "open");
		if (target.length === 0 || !activeThreadId) return;
		const lines = target.map((f, idx) => {
			const loc = f.lineStart !== undefined ? `${f.filePath}:${f.lineStart}` : f.filePath;
			return `${idx + 1}. [${f.severity}] (${f.findingId}) ${loc} — ${f.summary}`;
		});
		const hasOnlyAdvisories = target.every((f) => f.severity === "P2");
		const intro = hasOnlyAdvisories
			? target.length === 1
				? "请参考右侧红方的这条优化建议进一步打磨作品（改完后红方会自动复核）："
				: `请按以下勾选的 ${target.length} 条红方优化建议提升当前作品质感：`
			: target.length === 1
				? "请先修复右侧红方指出的这条问题（改完后红方会自动复检）："
				: `请逐项修复/优化以下 ${target.length} 条红方反馈（改完我会关注红方自动复检结果）：`;
		const prompt = [
			intro,
			...lines,
			"改好后用大白话告诉我改了哪儿、效果有哪些真实提升，以及还有没有遗留隐患。",
		].join("\n");
		if (!isAutoConverge) {
			pushToast(
				hasOnlyAdvisories
					? `已把 ${target.length} 项优化建议交给蓝方打磨`
					: target.length === 1
						? "已把这条红方问题交给蓝方修复，改完将自动复检"
						: `已把 ${target.length} 项红方反馈交给蓝方处理，改完将自动复检`,
				"info",
			);
		}
		await handleSendTurn(prompt, "send", undefined, target[0]?.findingId, isAutoConverge);
	};

	const handleInspectArtifact = useCallback(
		async (rawPath: string, mode: "preview" | "files") => {
			if (!activeThreadId || !activeThread) return;
			const targetThreadId = activeThreadId;
			const slashPath = rawPath.replace(/\\/g, "/");
			const workPrefix = activeThread.workingDir.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
			const relPath = slashPath.toLowerCase().startsWith(workPrefix.toLowerCase())
				? slashPath.slice(workPrefix.length)
				: slashPath.replace(/^\.\//, "");
			lastDrawerTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			setWorkbenchOpen(true);
			setWorkbenchTab(mode);
			setFocusArtifact({ path: relPath, mode, nonce: Date.now() });
			if (mode === "preview") {
				const sub = threadFenceRef.current.beginSubOp("preview", targetThreadId);
				try {
					const res = await desktopApi.startPreview(targetThreadId, relPath);
					if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
						setPreview(res.preview);
					}
				} catch {
					// Fallback silently if file cannot be served
				}
			}
		},
		[activeThreadId, activeThread],
	);

	const activeCampaign = useMemo(
		() => campaigns.find((c) => c.id === activeCampaignId),
		[campaigns, activeCampaignId],
	);

	const handleCreateAndStartCampaign = async (input: {
		goal: string;
		workspaceId?: string;
		maxCostUsd: number;
		maxConcurrency: number;
		defaultProviderId: string;
		defaultModelId: string;
		requireBlueprintApproval: boolean;
		enableLlmRedCritic: boolean;
	}) => {
		setBannerError(null);
		const res = await desktopApi.createCampaign({
			...input,
			autoStart: true,
		});
		setCampaigns((prev) => [res.campaign, ...prev]);
		setAppMode("rts");
		await loadCampaignSnapshot(res.campaign.id);
	};

	const handleDeleteCampaign = async (campaignId: string) => {
		setBannerError(null);
		try {
			await desktopApi.deleteCampaign(campaignId);
			const remaining = campaigns.filter((c) => c.id !== campaignId);
			setCampaigns(remaining);
			if (activeCampaignId === campaignId) {
				campaignSnapGenRef.current += 1;
				campaignFilesGenRef.current += 1;
				activeCampaignIdRef.current = undefined;
				setActiveCampaignId(undefined);
				setCampaignSnapshot(null);
				setCampaignDiff([]);
				setCampaignFiles([]);
				setCampaignPreview(undefined);
				setCampaignBattleLogs([]);
				setCampaignSectorComms({});
				await desktopApi.unsubscribeCampaign().catch(() => {});
				if (remaining.length > 0) {
					await loadCampaignSnapshot(remaining[0].id);
				}
			}
		} catch (err) {
			setBannerError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleApplyCampaign = async (force: boolean, selectedPaths?: string[]) => {
		if (!activeCampaignId) return;
		setRtsApplyState({ busy: true, error: null, conflicts: undefined, appliedResult: null });
		try {
			const result = await desktopApi.applyCampaign(activeCampaignId, { selectedPaths, force });
			setRtsApplyState({ busy: false, error: null, conflicts: undefined, appliedResult: result });
			await loadCampaignSnapshot(activeCampaignId);
		} catch (err) {
			if (err instanceof KernelApiError && err.status === 409) {
				const payload = err.payload as { error?: string; conflicts?: CampaignApplyConflict[] } | undefined;
				setRtsApplyState({
					busy: false,
					error: payload?.error ?? err.message,
					conflicts: payload?.conflicts,
					appliedResult: null,
				});
			} else {
				setRtsApplyState({
					busy: false,
					error: err instanceof Error ? err.message : String(err),
					appliedResult: null,
				});
			}
		}
	};

	const handleDiscardDiff = async () => {
		const targetThreadId = activeThreadId;
		if (!targetThreadId) return;
		const sub = threadFenceRef.current.beginSubOp("discard", targetThreadId);
		setApplyError(null);
		const res = await desktopApi.discardThreadDiff(targetThreadId);
		if (!sub || !threadFenceRef.current.isSubOpCurrent(sub)) return;
		setDiff(res.diff);
		if (workbenchOpenRef.current) {
			void refreshThreadFiles(targetThreadId);
		}
	};

	const canToggleWorkbench =
		appMode === "rts"
			? Boolean((!rtsDraftOpen && (campaignSnapshot || activeCampaign)) || workspaceBuildings.length > 0)
			: Boolean(activeThread);

	const redBlueSplitOpen = Boolean(
		appMode === "normal" &&
			activeThread &&
			(redBlueState ? redBlueState.enabled : Boolean(activeThread.redBlueEnabled)),
	);
	const effectiveSidebarCollapsed = sidebarCollapsedOverride ?? (isNarrowViewport && redBlueSplitOpen);
	const effectiveRedBlueState: ThreadRedBlueState | null = useMemo(() => {
		if (!activeThread) return redBlueState;
		if (redBlueState && redBlueState.conversationId === activeThread.threadId) {
			return redBlueState;
		}
		if (!activeThread.redBlueEnabled) return null;
		return {
			conversationId: activeThread.threadId,
			enabled: true,
			status: activeThread.redBlueStatus ?? "waiting_changes",
			currentRevision: activeThread.revision ?? 0,
			lastReviewedRevision: activeThread.lastReviewedRevision ?? 0,
			round: activeThread.redBlueRound ?? 0,
			hasReviewableChanges: (activeThread.revision ?? 0) > 0 || diff.length > 0,
			checkRuns: [],
			findings: [],
			messages: [],
			updatedAt: activeThread.updatedAt,
		};
	}, [activeThread, redBlueState, diff.length]);

	useEffect(() => {
		if (!preferences.redBlueAutoConverge) return;
		if (!activeThread || !effectiveRedBlueState || !effectiveRedBlueState.enabled) return;
		if (effectiveRedBlueState.conversationId !== activeThread.threadId) return;
		if (activeThread.status !== "idle" || redBlueBusy) return;
		if (effectiveRedBlueState.status !== "issues_found") return;
		const budget = effectiveRedBlueState.autoConvergeBudget;
		if (budget && (budget.cancelled || budget.roundsSpent >= budget.maxRounds)) return;
		if (
			typeof effectiveRedBlueState.autoConvergeRound === "number" &&
			typeof effectiveRedBlueState.autoConvergeMaxRounds === "number" &&
			effectiveRedBlueState.autoConvergeRound >= effectiveRedBlueState.autoConvergeMaxRounds
		) {
			return;
		}
		const openBlocking = effectiveRedBlueState.findings.filter(
			(f) => (f.severity === "P0" || f.severity === "P1") && f.status === "open",
		);
		if (openBlocking.length === 0) return;
		if (autoConvergeRef.current.threadId !== activeThread.threadId) {
			autoConvergeRef.current = { threadId: activeThread.threadId, rounds: 0 };
		}
		const reviewId =
			effectiveRedBlueState.activeReviewRunId ||
			`rev-${effectiveRedBlueState.currentRevision}-rnd-${effectiveRedBlueState.round}`;
		if (autoConvergeRef.current.lastReviewRunId === reviewId) return;
		if (autoConvergeRef.current.rounds >= 2) return;
		autoConvergeRef.current.lastReviewRunId = reviewId;
		autoConvergeRef.current.rounds += 1;
		pushToast(
			`红蓝自动收敛第 ${autoConvergeRef.current.rounds}/2 轮：发现 ${openBlocking.length} 项阻塞缺陷，正交给蓝方修复`,
			"info",
		);
		void handleFixAllRedBlueFindings(openBlocking, true);
	}, [
		preferences.redBlueAutoConverge,
		activeThread?.threadId,
		activeThread?.status,
		effectiveRedBlueState,
		redBlueBusy,
		pushToast,
	]);

	return (
		<div
			className="app-shell"
			data-density={preferences.density}
			data-prose-font={preferences.proseFontPreset ?? "modern"}
		>
			<TitleBar
				appMode={appMode}
				appVersion={appVersion}
				workspace={activeWorkspace}
				campaign={!rtsDraftOpen ? (campaignSnapshot?.campaign ?? activeCampaign) : undefined}
				theme={theme}
				workbenchOpen={workbenchOpen}
				canToggleWorkbench={canToggleWorkbench}
				onToggleWorkbench={() => {
					if (workbenchOpen) {
						closeWorkbenchDrawer();
					} else {
						lastDrawerTriggerRef.current =
							document.activeElement instanceof HTMLElement ? document.activeElement : null;
						setWorkbenchOpen(true);
					}
				}}
				onToggleTheme={() => void handleToggleTheme()}
			/>

			{appMode === "normal" && (
				<TacticalDrawer open={tacticalOpen} thread={activeThread} subagents={subagents} diff={diff} />
			)}

			{syncWarnings.length > 0 && (
				<div className="global-error-strip" title={syncWarnings[0]?.message || ""}>
					<span>
						部分已保存密钥未能同步到运行时（{syncWarnings.map((w) => w.providerId).join(", ")}）
						{syncWarnings[0]?.message?.includes("加密") ? " — 请在设置重新保存一次即可永久生效" : ""}
					</span>
					<div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
						<button
							type="button"
							className="btn-link"
							onClick={() => {
								setSettingsTab("models");
								setSettingsOpen(true);
							}}
						>
							前往重存密钥
						</button>
						<button
							type="button"
							className="btn-link"
							disabled={resyncingKeys}
							onClick={() => void handleResyncVaultKeys()}
						>
							{resyncingKeys ? "同步中…" : "重新同步密钥"}
						</button>
						<button type="button" className="btn-link" onClick={() => setSyncWarnings([])}>
							关闭
						</button>
					</div>
				</div>
			)}

			{bannerError && (
				<div className="global-error-strip">
					<span>{bannerError}</span>
					<button type="button" className="btn-link" onClick={() => setBannerError(null)}>
						关闭
					</button>
				</div>
			)}

			<div className="workspace-row">
				{settingsOpen && (
					<SettingsView
						activeTab={settingsTab}
						onSelectTab={setSettingsTab}
						appVersion={appVersion}
						appCommit={appCommit}
						electronMajor={electronMajor}
						kernelNodeMajor={kernelNodeMajor}
						presets={presets}
						authStatus={authStatus}
						vaultSummary={vaultSummary}
						preferences={preferences}
						workspaces={workspaces}
						threads={threads}
						activeThread={activeThread}
						onUpdateActiveThreadConfig={activeThread ? handleUpdateConfig : undefined}
						dataDir={dataDir}
						onPickWorkspace={() => void handlePickWorkspace()}
						onDeleteWorkspace={handleDeleteWorkspace}
						onSaveKey={async (payload) => {
							const res = await desktopApi.saveProviderKey(payload);
							setVaultSummary(res.vaultSummary);
							setPresets(res.registry.providerPresets);
							setAuthStatus(res.registry.providerAuthStatus);
							setSyncWarnings((prev) => prev.filter((w) => w.providerId !== payload.providerId));
							const resolved = resolveDefaultModelSelection({
								preferProviderId: payload.providerId,
								preferences,
								presets: res.registry.providerPresets,
								authStatus: res.registry.providerAuthStatus,
								vaultSummary: res.vaultSummary,
							});
							const prevDefaultReady =
								authStatus.some(
									(a) => a.providerId === preferences.defaultMainProviderId && (a.hasRuntimeKey || a.hasEnvKey),
								) ||
								vaultSummary.some((v) => v.providerId === preferences.defaultMainProviderId && v.hasSavedKey);
							if (!prevDefaultReady && resolved.configured) {
								void handleSavePreferences({
									defaultMainProviderId: resolved.providerId,
									defaultMainModelId: resolved.modelId,
									defaultSubProviderId: resolved.providerId,
									defaultSubModelId: resolved.modelId,
								}).catch(() => {});
							}
							if (
								activeThread &&
								activeThread.status !== "running" &&
								activeThread.status !== "waiting_approval" &&
								resolved.configured
							) {
								const curThreadSynced = authStatus.some(
									(a) => a.providerId === activeThread.mainProviderId && (a.hasRuntimeKey || a.hasEnvKey),
								);
								if (!curThreadSynced) {
									const updated = await desktopApi.updateThreadConfig(activeThread.threadId, {
										mainProviderId: resolved.providerId,
										mainModelId: resolved.modelId,
										subProviderId: resolved.providerId,
										subModelId: resolved.modelId,
									});
									setThreads((prev) =>
										prev.map((t) => (t.threadId === updated.thread.threadId ? updated.thread : t)),
									);
								}
							}
							return {
								discoveredCount: res.discoveredCount,
								discoveryError: res.discoveryError,
							};
						}}
						onRefreshProviderModels={handleRefreshProviderModels}
						onDeleteKey={async (providerId) => {
							const res = await desktopApi.deleteProviderKey(providerId);
							setVaultSummary(res.vaultSummary);
							setPresets(res.registry.providerPresets);
							setAuthStatus(res.registry.providerAuthStatus);
						}}
						onSavePreferences={handleSavePreferences}
						onMutatePreferences={handleMutatePreferences}
						onClose={() => setSettingsOpen(false)}
					/>
				)}
				<div
					className="workspace-stage"
					style={
						settingsOpen
							? { display: "none" }
							: { display: "flex", flex: 1, minWidth: 0, minHeight: 0 }
					}
				>
					<Sidebar
							appMode={appMode}
							workspaces={workspaces}
							threads={threads}
							campaigns={campaigns}
							activeWorkspaceId={activeWorkspace?.workspaceId}
							activeThreadId={activeThreadId}
							activeCampaignId={activeCampaignId}
							pendingSessionType={pendingSessionType}
							preferences={preferences}
							onMutatePreferences={handleMutatePreferences}
							onSelectAppMode={(mode) => {
								setAppMode(mode);
								if (mode === "rts") {
									const activeWs = activeWorkspaceIdRef.current;
									const wsCampaigns = activeWs
										? campaigns.filter(
												(c) =>
													(c.source?.kind === "mount" ? c.source.workspaceId : c.workspaceId) === activeWs,
											)
										: campaigns;
									if (!activeCampaignId && wsCampaigns.length > 0) {
										void loadCampaignSnapshot(wsCampaigns[0].id);
									} else if (!activeCampaignId) {
										setRtsDraftOpen(true);
										setWorkbenchOpen(false);
									}
								}
							}}
							onSelectSessionType={setPendingSessionType}
							onPickWorkspace={() => void handlePickWorkspace()}
							onSelectWorkspace={(wsId) => handleSelectWorkspace(wsId)}
							onSelectThread={(id) => {
								setAppMode("normal");
								void loadThreadSnapshot(id);
							}}
							onCreateThread={(wsId) => {
								setAppMode("normal");
								void handleCreateThread(wsId);
							}}
							onDeleteThread={(id) => void handleDeleteThread(id)}
							onArchiveThread={(id) => void handleArchiveThread(id)}
							onUnarchiveThread={handleUnarchiveThread}
							onRestoreTrashThread={handleRestoreTrashThread}
							onRenameThread={handleRenameThread}
							onSelectCampaign={(id) => {
								setAppMode("rts");
								setRtsDraftOpen(false);
								void loadCampaignSnapshot(id);
							}}
							onNewCampaignDraft={(wsId) => handleNewCampaignDraft(wsId)}
							onDeleteCampaign={(id) => void handleDeleteCampaign(id)}
							onDeleteWorkspace={handleDeleteWorkspace}
							onOpenSettings={(tab) => {
								if (tab) setSettingsTab(tab);
								setSettingsOpen(true);
							}}
							collapsed={effectiveSidebarCollapsed}
							onToggleCollapsed={() =>
								setSidebarCollapsedOverride((prev) => !(prev ?? effectiveSidebarCollapsed))
							}
						/>

						<div className="main-area">
							{appMode === "rts" ? (
								<>
									<div className="rts-pane-slot">
										<RtsBattlefieldPane
											workspaces={workspaces}
											activeWorkspaceId={activeWorkspace?.workspaceId}
											campaign={campaignSnapshot?.campaign ?? activeCampaign}
											snapshot={campaignSnapshot}
											diff={campaignDiff}
											files={campaignFiles}
											battleLogs={campaignBattleLogs}
											sectorComms={campaignSectorComms}
											draftOpen={rtsDraftOpen}
											preferences={preferences}
											presets={presets}
											authStatus={authStatus}
											vaultSummary={vaultSummary}
											selectedTileId={rtsSelectedTileId}
											timelineFocus={rtsTimelineFocus}
											campaignStreamStatus={campaignStreamStatus}
											sendKeyMode={preferences.sendKeyMode}
											onSelectTile={(tileId) => {
												setRtsSelectedTileId(tileId);
												if (!isNarrowViewport) {
													setWorkbenchOpen(true);
													setRtsWorkbenchTab("battlefield");
												}
											}}
											onRefreshCampaignSnapshot={async () => {
												if (activeCampaignId) {
													await loadCampaignSnapshot(activeCampaignId);
												}
											}}
											onOpenDraft={(open) => {
												if (open) {
													handleNewCampaignDraft();
												} else {
													setRtsDraftOpen(false);
												}
											}}
											onCreateAndStartCampaign={handleCreateAndStartCampaign}
											onStartCampaign={async () => {
												if (activeCampaignId) await desktopApi.startCampaign(activeCampaignId);
											}}
											onCancelCampaign={async () => {
												if (activeCampaignId) await desktopApi.cancelCampaign(activeCampaignId);
											}}
											onVerifyCampaign={async () => {
												if (activeCampaignId) {
													await desktopApi.verifyCampaign(activeCampaignId);
													await loadCampaignSnapshot(activeCampaignId);
												}
											}}
											onSendFollowUp={async (text) => {
												const targetCampaignId = campaignSnapshot?.campaign.id ?? activeCampaignId;
												if (!targetCampaignId) return;
												const baseRev =
													campaignSnapshot?.campaign.id === targetCampaignId
														? campaignSnapshot.campaign.revision
														: activeCampaign?.id === targetCampaignId
															? activeCampaign.revision
															: undefined;
												const res = await desktopApi.continueCampaign(targetCampaignId, {
													text,
													clientTurnId: `ct_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
													...(baseRev !== undefined ? { expectedBaseRevision: baseRev } : {}),
												});
												setCampaignSnapshot((prev) => {
													if (!prev || prev.campaign.id !== res.turn.campaignId) return prev;
													return {
														...prev,
														turns: mergeCampaignTurnRecord(prev.turns, res.turn),
													};
												});
											}}
											onResolveFollowUpTurn={async (turnId, action) => {
												const targetCampaignId = campaignSnapshot?.campaign.id ?? activeCampaignId;
												if (!targetCampaignId) return;
												const res = await desktopApi.resolveCampaignTurn(targetCampaignId, turnId, action);
												setCampaignSnapshot((prev) => {
													if (!prev || prev.campaign.id !== res.turn.campaignId) return prev;
													return {
														...prev,
														turns: mergeCampaignTurnRecord(prev.turns, res.turn),
													};
												});
											}}
											onResolveDecision={async (decision, optionId) => {
												if (!activeCampaignId) return;
												const idem = `dec_${decision.decisionId}_${Date.now()}`;
												await desktopApi.resolveCampaignDecision(activeCampaignId, decision.decisionId, {
													expectedRevision: decision.expectedRevision,
													chosenOptionId: optionId,
													idempotencyKey: idem,
												});
												await loadCampaignSnapshot(activeCampaignId);
											}}
											onOpenBarracks={() => setBarracksModalOpen(true)}
											onOpenComparison={() => setComparisonModalOpen(true)}
											onOpenDiffTab={() => {
												setWorkbenchOpen(true);
												setRtsWorkbenchTab("diff");
											}}
											onOpenFilesTab={(filePath) => {
												if (filePath) {
													setRtsFocusedFileRequest({ path: filePath, nonce: Date.now() + Math.random() });
												}
												setWorkbenchOpen(true);
												setRtsWorkbenchTab("files");
											}}
											onOpenPreviewTab={async (entryPath) => {
												if (!activeCampaignId) return;
												setWorkbenchOpen(true);
												setRtsWorkbenchTab("preview");
												const res = await desktopApi.startCampaignPreview(activeCampaignId, entryPath);
												setCampaignPreview(res.preview);
											}}
											onOpenArenaTab={() => {
												setWorkbenchOpen(true);
												setRtsWorkbenchTab("arena");
											}}
											onOpenSettingsModels={() => {
												setSettingsTab("models");
												setSettingsOpen(true);
											}}
										/>
									</div>

									{workbenchOpen && (
										<>
											<div
												className="workbench-backdrop"
												onClick={closeWorkbenchDrawer}
												aria-hidden="true"
											/>
											<div
												className="workbench-shell is-overlay-drawer"
												role="dialog"
												aria-label="RTS 模块与文件工作台"
											>
												<RtsWorkbench
													workspaceName={activeWorkspace?.name}
													projectBuildings={workspaceBuildings}
													campaign={campaignSnapshot?.campaign ?? activeCampaign}
													snapshot={campaignSnapshot}
													selectedTileId={rtsSelectedTileId}
													focusedFileRequest={rtsFocusedFileRequest}
													diff={campaignDiff}
													files={campaignFiles}
													sectorComms={campaignSectorComms}
													preview={campaignPreview}
													activeTab={rtsWorkbenchTab}
													applyState={rtsApplyState}
													mountRevisions={campaignMountRevisions}
													pendingMountConflicts={pendingMountConflicts}
													onSelectTile={(tileId) => setRtsSelectedTileId(tileId)}
													onFocusTimelineModule={(moduleId) => {
														setRtsTimelineFocus({ moduleId, nonce: Date.now() });
														closeWorkbenchDrawer();
													}}
													onSelectTab={(t) => {
														setRtsWorkbenchTab(t);
													}}
													onCloseDrawer={closeWorkbenchDrawer}
													onApply={handleApplyCampaign}
													onPreviewRollback={async (firstRevisionId) => {
														if (!activeCampaignId) throw new Error("No active campaign");
														return desktopApi.previewCampaignRollback(activeCampaignId, firstRevisionId);
													}}
													onConfirmRollback={async (previewId) => {
														if (!activeCampaignId) throw new Error("No active campaign");
														const receipt = await desktopApi.rollbackCampaign(
															activeCampaignId,
															previewId,
															`rb_${Date.now()}`,
														);
														await loadCampaignSnapshot(activeCampaignId);
														return receipt;
													}}
													onResolveMountConflict={async (opId) => {
														if (!activeCampaignId) return;
														await desktopApi.resolveCampaignMountConflict(activeCampaignId, opId);
														await loadCampaignSnapshot(activeCampaignId);
													}}
													onRefreshFiles={async () => {
														if (!activeCampaignId) return;
														const res = await desktopApi.listCampaignFiles(activeCampaignId);
														setCampaignFiles(res.files);
													}}
													onStartPreview={async (entryPath) => {
														if (!activeCampaignId) return;
														const res = await desktopApi.startCampaignPreview(activeCampaignId, entryPath);
														setCampaignPreview(res.preview);
													}}
													onStopPreview={async () => {
														if (!activeCampaignId) return;
														const res = await desktopApi.stopCampaignPreview(activeCampaignId);
														setCampaignPreview(res.preview);
													}}
												/>
											</div>
										</>
									)}
								</>
							) : (
								<>
									<div
										ref={splitStageRef}
										className={`arena-split-stage ${redBlueSplitOpen ? "is-split" : ""}`}
										style={
											redBlueSplitOpen && splitRatio !== null
												? ({
														gridTemplateColumns: `minmax(0, ${splitRatio}fr) minmax(0, ${100 - splitRatio}fr)`,
														"--split-left": `${splitRatio}%`,
													} as CSSProperties)
												: undefined
										}
									>
										<ConversationPane
											workspace={activeWorkspace}
											thread={activeThread}
											draftText={activeThreadId ? (draftsByThread[activeThreadId] ?? "") : ""}
											onDraftChange={(next) => {
												if (!activeThreadId) return;
												setDraftsByThread((prev) => ({ ...prev, [activeThreadId]: next }));
											}}
											messages={messages}
											approvals={approvals}
											pendingQuestions={pendingQuestions}
											checkpoints={checkpoints}
											pendingRewindConflict={pendingRewindConflict}
											threadStreamStatus={threadStreamStatus}
											streamingDraft={streamingDraft}
											liveMetrics={liveMetrics}
											activePlan={activePlan}
											parallelPlan={parallelPlan}
											showTurnMetrics={preferences.showTurnMetrics}
											showTokenSpeed={preferences.showTokenSpeed}
											sendKeyMode={preferences.sendKeyMode}
											interactionStyle={preferences.interactionStyle}
											onChangeInteractionStyle={handleChangeInteractionStyle}
											redBlueEnabled={redBlueSplitOpen}
											redBlueState={effectiveRedBlueState}
											onFixAllRedBlue={handleFixAllRedBlueFindings}
											settingsOpen={settingsOpen}
											workbenchOpen={workbenchOpen}
											resyncingKeys={resyncingKeys}
											refreshingModels={refreshingModels}
											onRefreshModels={() => void handleRefreshProviderModels()}
											presets={presets}
											authStatus={authStatus}
											vaultSummary={vaultSummary}
											visionBridgeLabel={resolveConfiguredVisionBridgeLabel({
												preferences,
												presets,
												authStatus,
												vaultSummary,
											})}
											defaultRedProviderId={preferences.defaultRedProviderId}
											defaultRedModelId={preferences.defaultRedModelId}
											effectiveThinkingLevel={threadContextMeta.effectiveThinkingLevel}
											availableThinkingLevels={threadContextMeta.availableThinkingLevels}
											modelCapabilities={threadContextMeta.modelCapabilities}
											contextUsage={threadContextMeta.contextUsage}
											lastCompaction={threadContextMeta.lastCompaction}
											compacting={Boolean(activeThreadId && compactingThreadIds[activeThreadId])}
											replyToFinding={replyToFinding}
											onClearReplyToFinding={() => setReplyToFinding(null)}
											focusComposerNonce={focusComposerNonce}
											onCompact={() => void handleCompactThread()}
											onPreviewRewind={handlePreviewRewind}
											onExecuteRewind={handleExecuteRewind}
											onResolveRewindConflict={handleResolveRewindConflict}
											onPickWorkspace={() => void handlePickWorkspace()}
											onBindWorkspace={() => void handleBindWorkspaceToActiveThread()}
											onCreateThread={(wsId) => void handleCreateThread(wsId)}
											onSend={handleSendTurn}
											onAbort={async () => {
												if (activeThreadId) await desktopApi.abortThread(activeThreadId);
											}}
											onUpdateConfig={handleUpdateConfig}
											onResolveApproval={async (decisionId, chosenOptionId) => {
												if (activeThreadId) {
													await desktopApi.resolveApproval(activeThreadId, decisionId, chosenOptionId);
												}
											}}
											onAnswerQuestion={handleAnswerQuestion}
											onSlashAction={handleSlashAction}
											onNotify={pushToast}
											onInspectArtifact={(p, mode) => void handleInspectArtifact(p, mode)}
											onOpenDiff={(triggerEl) => {
												lastDrawerTriggerRef.current =
													triggerEl ??
													(document.activeElement instanceof HTMLElement ? document.activeElement : null);
												setWorkbenchOpen(true);
												setWorkbenchTab("diff");
											}}
											onApplyDiff={handleApplyDiff}
											onToggleRedBlue={() => void handleToggleRedBlue()}
											onToggleWorkbench={(triggerEl) => {
												if (workbenchOpen) {
													closeWorkbenchDrawer();
												} else {
													lastDrawerTriggerRef.current =
														triggerEl ??
														(document.activeElement instanceof HTMLElement ? document.activeElement : null);
													setWorkbenchOpen(true);
												}
											}}
											onResyncKeys={handleResyncVaultKeys}
											diffCount={diff.length}
											onOpenSettings={() => {
												setSettingsTab("models");
												setSettingsOpen(true);
											}}
										/>

										{redBlueSplitOpen && effectiveRedBlueState && (
											<>
												<div
													className="arena-split-resizer"
													data-testid="arena-split-resizer"
													role="separator"
													aria-orientation="vertical"
													title="拖拽调节左右分栏宽度，双击恢复 1:1"
													onMouseDown={handleStartSplitDrag}
													onDoubleClick={() => setSplitRatio(null)}
												/>
												<RedReviewPane
													state={effectiveRedBlueState}
													liveStream={redBlueLiveStream}
													activeCustomAudit={activeCustomAudit}
													busy={redBlueBusy}
													blueBusy={
														activeThread?.status === "running" ||
														activeThread?.status === "waiting_approval"
													}
													presets={presets}
													authStatus={authStatus}
													vaultSummary={vaultSummary}
													redProviderId={activeThread?.redProviderId ?? preferences.defaultRedProviderId ?? ""}
													redModelId={activeThread?.redModelId ?? preferences.defaultRedModelId ?? ""}
													mainProviderId={activeThread?.mainProviderId}
													mainModelId={activeThread?.mainModelId}
													focusAreas={preferences.redBlueFocusAreas}
													onChangeFocusAreas={(nextAreas) =>
														void handleSavePreferences({ redBlueFocusAreas: nextAreas })
													}
													autoConverge={Boolean(preferences.redBlueAutoConverge)}
													onToggleAutoConverge={(enabled) => {
														if (!enabled && activeThread) {
															autoConvergeRef.current = { threadId: activeThread.threadId, rounds: 99 };
														}
														void handleSavePreferences({ redBlueAutoConverge: enabled }).then(() =>
															pushToast(
																enabled
																	? "已开启自动攻防收敛（最多自动返修 2 轮）"
																	: "已关闭自动攻防收敛",
																"info",
															),
														);
													}}
													onChangeRedModel={
														activeThread
															? (providerId, modelId) =>
																	void handleUpdateConfig({
																		redProviderId: providerId || null,
																		redModelId: modelId || null,
																	})
															: undefined
													}
													onClose={() => void handleToggleRedBlue()}
													onRecheck={(customPrompt) => void handleRecheckRedBlue(customPrompt)}
													onCancel={() => void handleCancelRedBlue()}
													onFixAllFindings={(items) => void handleFixAllRedBlueFindings(items)}
													onAcceptFindings={(ids, reason) => void handleAcceptRedBlue(ids, reason)}
													onViewEvidence={handleViewEvidence}
													onAskBlue={handleAskBlue}
												/>
											</>
										)}
									</div>

									{workbenchOpen && (
										<>
											<div
												className="workbench-backdrop"
												onClick={closeWorkbenchDrawer}
												aria-hidden="true"
											/>
											<div
												className="workbench-shell is-overlay-drawer"
												role="dialog"
												aria-label="文件与实证工作台"
											>
												<Workbench
													thread={activeThread}
													diff={diff}
													files={files}
													filesTruncated={filesTruncated}
													sessionArtifacts={sessionArtifacts}
													messages={messages}
													streamingDraft={streamingDraft}
													preview={preview}
													activeTab={workbenchTab}
													focusArtifact={focusArtifact}
													focusEvidence={focusEvidence}
													redBlueCheckRuns={effectiveRedBlueState?.checkRuns ?? []}
													applyError={applyError}
													onSelectTab={setWorkbenchTab}
													onCloseDrawer={closeWorkbenchDrawer}
													onApplyDiff={handleApplyDiff}
													onDiscardDiff={handleDiscardDiff}
													onRefreshFiles={async () => {
														const targetThreadId = activeThreadIdRef.current;
														if (!targetThreadId) return;
														await refreshThreadFiles(targetThreadId);
													}}
													onStartPreview={async (entryPath) => {
														const targetThreadId = activeThreadIdRef.current;
														if (!targetThreadId) return;
														const sub = threadFenceRef.current.beginSubOp("preview", targetThreadId);
														const res = await desktopApi.startPreview(targetThreadId, entryPath);
														if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
															setPreview(res.preview);
														}
													}}
													onStopPreview={async () => {
														const targetThreadId = activeThreadIdRef.current;
														if (!targetThreadId) return;
														const sub = threadFenceRef.current.beginSubOp("preview", targetThreadId);
														const res = await desktopApi.stopPreview(targetThreadId);
														if (sub && threadFenceRef.current.isSubOpCurrent(sub)) {
															setPreview(res.preview);
														}
													}}
												/>
											</div>
										</>
									)}
								</>
							)}
						</div>

						<BarracksModal
							open={barracksModalOpen}
							presets={presets}
							defaultProviderId={
								campaignSnapshot?.campaign.defaultProviderId ?? preferences.defaultMainProviderId
							}
							defaultModelId={campaignSnapshot?.campaign.defaultModelId ?? preferences.defaultMainModelId}
							onClose={() => setBarracksModalOpen(false)}
						/>

						{(campaignSnapshot?.campaign ?? activeCampaign) && (
							<ComparisonModal
								open={comparisonModalOpen}
								campaign={(campaignSnapshot?.campaign ?? activeCampaign)!}
								threads={threads}
								workspaces={workspaces}
								onClose={() => setComparisonModalOpen(false)}
							/>
						)}
				</div>
			</div>
			<ToastStack toasts={toasts} onDismiss={dismissToast} />
		</div>
	);
}
