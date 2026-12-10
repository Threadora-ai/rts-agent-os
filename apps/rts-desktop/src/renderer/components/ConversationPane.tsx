import { useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "../api.ts";
import {
	type DesktopInteractionStyle,
	type ExecutionStrategy,
	type LiveTurnMetrics,
	type ParallelSectorPlanItem,
	type PendingRewindConflictRecord,
	type PermissionLevel,
	type ProviderAuthStatus,
	type ProviderPreset,
	type SendKeyMode,
	type StreamingDraft,
	type ThinkingLevel,
	type ThreadApprovalCard,
	type ThreadAttachmentRecord,
	type ThreadContextUsage,
	type ThreadLastCompaction,
	type ThreadMessageRecord,
	type ThreadModelCapabilities,
	type ThreadParallelPlanPayload,
	type ThreadPlanState,
	type ThreadQuestionAnswerInput,
	type ThreadQuestionCard,
	type ThreadRecord,
	type ThreadRedBlueState,
	type ThreadStreamStatus,
	type ThreadToolCallRecord,
	type TurnCheckpoint,
	type TurnDeliverySummary,
	type TurnFollowUpSuggestion,
	type TurnRewindConflict,
	type TurnRewindFilePreview,
	type TurnRewindPreview,
	type TurnRewindResult,
	UNBOUND_WORKSPACE_ID,
	type VaultProviderSummary,
	type VerificationFinding,
	type WorkspaceMountRecord,
} from "../types.ts";
import {
	computeCacheHitPct,
	computeTokensPerSec,
	formatDurationMs,
	formatCostWithCny,
	formatTokPerSec,
	isDirectOpenAllowed,
} from "../utils/format.ts";
import { extractTurnToolFallbackFiles } from "../utils/artifact-scope.ts";
import { buildAvailableModelCatalog, resolveSelectableThinkingLevels } from "../utils/model-resolver.ts";
import {
	extractBrowserVerifyToolEvidence,
	extractDeliveryBrowserVerifyEvidence,
	extractRuntimeVisualEvidence,
} from "../utils/runtime-evidence.ts";
import { handleSpotlightMove } from "../utils/spotlight.ts";
import { AskUserCard } from "./AskUserCard.tsx";
import { Composer } from "./Composer.tsx";
import {
	ArrowDownIcon,
	CheckIcon,
	ChevronIcon,
	CodeIcon,
	CopyIcon,
	DiffIcon,
	EditIcon,
	ExternalIcon,
	EyeIcon,
	FolderIcon,
	PlusIcon,
	RefreshIcon,
	RtsRedCatMark,
	RtsThinkingGlyph,
	RtsWaveBars,
	SettingsIcon,
	ShieldIcon,
	SparklesIcon,
} from "./Icons.tsx";
import { MarkdownView } from "./MarkdownView.tsx";
import { ModelSelector } from "./ModelSelector.tsx";
import { RuntimeEvidenceGallery } from "./RuntimeEvidenceGallery.tsx";
import { SmoothCollapse } from "./SmoothCollapse.tsx";
import { TaskPlanCard } from "./TaskPlanCard.tsx";
import {
	BreathOrbLoader,
	CopyMorphButton,
	InkSwitch,
	LusionHeroField,
	MagneticDemoCard,
	OdometerNumber,
} from "./ui-moments/index.ts";

const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = {
	off: "关",
	minimal: "极低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
};

interface ConversationPaneProps {
	workspace?: WorkspaceMountRecord;
	thread?: ThreadRecord;
	draftText: string;
	onDraftChange: (next: string) => void;
	messages: ThreadMessageRecord[];
	approvals: ThreadApprovalCard[];
	pendingQuestions?: ThreadQuestionCard[];
	checkpoints?: TurnCheckpoint[];
	pendingRewindConflict?: PendingRewindConflictRecord | null;
	threadStreamStatus?: ThreadStreamStatus | null;
	streamingDraft?: StreamingDraft;
	liveMetrics: LiveTurnMetrics | null;
	activePlan?: ThreadPlanState | null;
	parallelPlan?: ThreadParallelPlanPayload | null;
	showTurnMetrics: boolean;
	showTokenSpeed: boolean;
	sendKeyMode: SendKeyMode;
	interactionStyle?: DesktopInteractionStyle;
	onChangeInteractionStyle?: (style: DesktopInteractionStyle) => void;
	redBlueEnabled: boolean;
	redBlueState?: ThreadRedBlueState | null;
	onFixAllRedBlue?: (findings: VerificationFinding[]) => Promise<void>;
	settingsOpen?: boolean;
	workbenchOpen?: boolean;
	resyncingKeys?: boolean;
	refreshingModels?: boolean;
	onRefreshModels?: () => void;
	presets: ProviderPreset[];
	authStatus: ProviderAuthStatus[];
	vaultSummary: VaultProviderSummary[];
	diffCount?: number;
	effectiveThinkingLevel?: ThinkingLevel;
	availableThinkingLevels?: ThinkingLevel[];
	modelCapabilities?: ThreadModelCapabilities;
	contextUsage?: ThreadContextUsage;
	lastCompaction?: ThreadLastCompaction;
	compacting?: boolean;
	onCompact?: () => void;
	onPreviewRewind?: (turnId: string) => Promise<TurnRewindPreview>;
	onExecuteRewind?: (turnId: string) => Promise<TurnRewindResult>;
	onResolveRewindConflict?: (opId: string) => Promise<void>;
	onPickWorkspace: () => void;
	onBindWorkspace: () => void;
	onCreateThread: (workspaceId?: string) => void;
	onSend: (text: string, mode: "send" | "queue" | "steer", attachmentIds?: string[]) => Promise<void>;
	onAbort: () => Promise<void>;
	onUpdateConfig: (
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
	) => Promise<void>;
	visionBridgeLabel?: string | null;
	defaultRedProviderId?: string;
	defaultRedModelId?: string;
	onResolveApproval: (decisionId: string, chosenOptionId: string) => Promise<void>;
	onAnswerQuestion?: (questionId: string, input: ThreadQuestionAnswerInput) => Promise<void>;
	onSlashAction?: (cmd: "redblue" | "diff" | "compact" | "style" | "new") => void;
	onNotify?: (message: string, kind?: "ok" | "info" | "warn") => void;
	onInspectArtifact?: (path: string, mode: "preview" | "files") => void;
	onOpenDiff?: (triggerEl?: HTMLElement | null) => void;
	onApplyDiff?: () => Promise<void>;
	onToggleRedBlue: () => void;
	onToggleWorkbench?: (triggerEl?: HTMLElement | null) => void;
	replyToFinding?: VerificationFinding | null;
	onClearReplyToFinding?: () => void;
	focusComposerNonce?: number;
	onResyncKeys?: () => Promise<void>;
	onOpenSettings: () => void;
}

interface TurnGroup {
	id: string;
	userMsg?: ThreadMessageRecord;
	assistantSteps: ThreadMessageRecord[];
}

function groupMessagesIntoTurns(messages: ThreadMessageRecord[]): TurnGroup[] {
	const groups: TurnGroup[] = [];
	let current: TurnGroup | null = null;

	for (const msg of messages) {
		if (msg.role === "user") {
			if (current) {
				groups.push(current);
			}
			current = { id: msg.messageId, userMsg: msg, assistantSteps: [] };
		} else {
			if (!current) {
				current = { id: msg.messageId, assistantSteps: [] };
			}
			current.assistantSteps.push(msg);
		}
	}
	if (current) {
		groups.push(current);
	}
	return groups;
}

function summarizeToolArgs(args: Record<string, unknown>): string {
	const pathVal = args.path ?? args.pattern ?? args.command ?? args.title ?? args.role ?? args.goal;
	if (typeof pathVal === "string" && pathVal.trim()) {
		const compact = pathVal.trim().replace(/\s+/g, " ");
		return compact.length > 72 ? `${compact.slice(0, 69)}...` : compact;
	}
	const keys = Object.keys(args);
	return keys.length > 0 ? keys.slice(0, 3).join(", ") : "";
}

function formatCompactDir(fullPath: string): string {
	const trimmed = fullPath.trim().replace(/[\\/]+$/, "");
	if (!trimmed) return fullPath;
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	if (parts.length <= 2) return trimmed.replace(/\\/g, "/");
	return `…/${parts.slice(-2).join("/")}`;
}

function formatDisplayRelPath(rawPath: string, workingDir: string): string {
	const { displayPath } = resolveDisplayFilePath(rawPath, workingDir);
	const normFull = displayPath.replace(/\\/g, "/");
	const normRoot = workingDir.trim().replace(/[\\/]+$/, "").replace(/\\/g, "/");
	if (normRoot && normFull.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
		return normFull.slice(normRoot.length + 1);
	}
	return formatCompactDir(displayPath);
}

function resolveDisplayFilePath(rawPath: string, workingDir: string): { displayPath: string; basename: string } {
	const trimmed = rawPath.trim();
	const isAbs = /^([A-Za-z]:[\\/]|\\\\|\/)/.test(trimmed);
	const sep = workingDir.includes("\\") ? "\\" : "/";
	const cleanDir = workingDir.replace(/[\\/]+$/, "");
	const full = isAbs ? trimmed : `${cleanDir}${sep}${trimmed.replace(/^\.[\\/]/, "").replace(/\//g, sep)}`;
	const parts = full.split(/[\\/]/);
	return {
		displayPath: full,
		basename: parts[parts.length - 1] || trimmed,
	};
}

function describeToolVerb(toolName: string): string {
	switch (toolName) {
		case "read":
			return "细读源码";
		case "read_batch":
			return "批量研读";
		case "edit":
			return "细致修改";
		case "write":
			return "撰写文件";
		case "patch_files":
			return "批量补丁";
		case "grep":
			return "搜索线索";
		case "find":
		case "ls":
			return "浏览目录";
		case "code_outline":
			return "结构大纲";
		case "find_symbol":
			return "符号定位";
		case "run_diagnostics":
			return "原生快检";
		case "browser_verify":
			return "真机验收";
		case "web_search":
			return "联机检索";
		case "web_fetch":
			return "抓取文档";
		case "analyze_image":
			return "视觉理解";
		case "list_threads":
			return "查看会话";
		case "rename_thread":
			return "整理标题";
		case "delete_thread":
			return "清理会话";
		case "delete_file":
			return "移除文件";
		case "move_file":
			return "移动文件";
		case "bg_start":
			return "启动后台服务";
		case "bg_output":
			return "查看服务日志";
		case "bg_stop":
			return "停止后台服务";
		case "powershell":
		case "bash":
			return "运行校验";
		case "update_plan":
			return "更新计划";
		case "ask_user":
			return "征询选择";
		case "delegate_subagent":
			return "专员协作";
		case "run_parallel_sectors":
			return "并行推进";
		default:
			return toolName;
	}
}

function describeLiveActivity(
	toolName: string | undefined,
	toolSummary: string | undefined,
	isWaitingApproval: boolean,
	hasFirstToken: boolean,
	waitingUserQuestion = false,
	elapsedMs = 0,
): string {
	if (waitingUserQuestion) return "先跟你对齐一下，选好方向我就接着推进…";
	if (isWaitingApproval) return "正在等你确认这条终端命令…";
	if (toolName) {
		const target = toolSummary ? ` ${toolSummary}` : "";
		switch (toolName) {
			case "read":
				return `正在细读${target || "文件内容"}…`;
			case "read_batch":
				return `正在并行研读多处切片${target ? `（${target}）` : ""}…`;
			case "edit":
				return `正在仔细修改${target || "代码"}…`;
			case "write":
				return `正在写入${target || "文件"}…`;
			case "patch_files":
				return `正在安全更新${target || "多处改动"}…`;
			case "grep":
				return `正在检索${target || "关键线索"}…`;
			case "find":
			case "ls":
				return `正在查看${target || "目录结构"}…`;
			case "code_outline":
				return `正在提取${target || "代码模块"}结构大纲…`;
			case "find_symbol":
				return `正在精准定位符号${target}…`;
			case "run_diagnostics":
				return `正在运行原生快速诊断${target ? `（${target}）` : ""}…`;
			case "browser_verify":
				return `正在用内置 Chromium 实测页面渲染与交互${target ? `（${target}）` : ""}…`;
			case "web_search":
				return `正在联网检索官方资料${target ? `：${target}` : ""}…`;
			case "web_fetch":
				return `正在抓取并提纯文档正文${target ? `（${target}）` : ""}…`;
			case "analyze_image":
				return `正在解析图片视觉信息${target}…`;
			case "list_threads":
				return "正在查看已有会话列表…";
			case "rename_thread":
				return `正在整理会话标题${target ? `（${target}）` : ""}…`;
			case "delete_thread":
				return `正在按你的要求处理会话清理${target ? `（${target}）` : ""}…`;
			case "delete_file":
				return `正在安全移除文件${target ? ` ${target}` : ""}…`;
			case "move_file":
				return `正在移动整理文件${target ? ` ${target}` : ""}…`;
			case "bg_start":
			case "bg_output":
			case "bg_stop":
				return `正在管理后台运行服务${target ? `（${target}）` : ""}…`;
			case "powershell":
			case "bash":
				return `正在执行${target ? `命令 ${target}` : "验证命令"}…`;
			case "update_plan":
				return "正在为你梳理推进步骤…";
			case "ask_user":
				return "正在准备选项，想先听听你的想法…";
			case "delegate_subagent":
				return `正在请专员协助${target ? `（${target}）` : ""}…`;
			case "run_parallel_sectors":
				return "正在协调多模块并行推进…";
			default:
				return `正在执行 ${toolName}${target}…`;
		}
	}
	if (hasFirstToken) return "正在组织语言与回复…";
	if (elapsedMs < 2000) return "正在读懂你的要求…";
	if (elapsedMs < 6000) return "正在拆解结构与上下文…";
	return "深度推演中，即将落笔…";
}

function getGentleGreeting(): string {
	const hour = new Date().getHours();
	if (hour < 9) return "早上好";
	if (hour < 12) return "上午好";
	if (hour < 18) return "下午好";
	return "晚上好";
}

function WelcomeHorizonEmblem() {
	return (
		<div className="welcome-emblem-wrap" aria-hidden="true">
			<svg className="welcome-emblem-svg" width="46" height="46" viewBox="0 0 48 48" fill="none">
				<g className="welcome-cat-breath">
					<path
						d="M19.8 17.2L14 11.5L12.6 21.8C11.4 24.4 11.4 28.4 13.2 31.4C15.4 35.1 19.3 37 24 37C28.7 37 32.6 35.1 34.8 31.4C36.6 28.4 36.6 24.4 35.4 21.8"
						stroke="#EA6A32"
						strokeWidth="2.5"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
					<path d="M19.8 17.2C22.4 16.5 25.4 16.5 28 17.2" stroke="#EA6A32" strokeWidth="2.5" strokeLinecap="round" />
					<path
						className="welcome-cat-ear"
						d="M28 17.2L34.4 10.8L35.4 21.8"
						stroke="#F0783A"
						strokeWidth="2.5"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
					<circle cx="19" cy="25.2" r="1.7" fill="#EA6A32" />
					<circle cx="29" cy="25.2" r="1.7" fill="#EA6A32" />
					<path
						d="M23 28.2H25L24 29.6L23 28.2Z"
						fill="#F0783A"
						stroke="#F0783A"
						strokeWidth="1"
						strokeLinejoin="round"
					/>
					<path d="M9.5 26.8L13.5 27.6M9.5 30.2L13.6 29.8" stroke="#F6A344" strokeWidth="1.9" strokeLinecap="round" />
					<path d="M38.5 26.8L34.5 27.6M38.5 30.2L34.4 29.8" stroke="#F6A344" strokeWidth="1.9" strokeLinecap="round" />
				</g>
			</svg>
		</div>
	);
}

function ToolCallItem({ tool }: { tool: ThreadToolCallRecord }) {
	const [expanded, setExpanded] = useState(false);
	const summary = summarizeToolArgs(tool.args);
	const isSubagent = tool.toolName === "delegate_subagent";
	const verbLabel = isSubagent ? "专员协作" : describeToolVerb(tool.toolName);

	const statusText =
		tool.status === "running"
			? "进行中"
			: tool.status === "error" || tool.isError
				? "未通过"
				: tool.status === "denied"
					? "已跳过"
					: "完成";

	return (
		<div className={`tool-card ${tool.status === "running" ? "is-running" : ""} ${isSubagent ? "is-subagent" : ""}`}>
			<button type="button" className="tool-card-head" onClick={() => setExpanded((v) => !v)}>
				<span className={`chevron ${expanded ? "is-open" : ""}`}>
					<ChevronIcon size={12} />
				</span>
				<span className="tool-name">
					<span className="tool-verb">{verbLabel}</span>
					{verbLabel !== tool.toolName && <span className="tool-raw-name">{tool.toolName}</span>}
				</span>
				{summary && <span className="tool-args-summary">{summary}</span>}
				<span className="tool-meta-right">
					{typeof tool.durationMs === "number" && <span className="tool-dur">{tool.durationMs}ms</span>}
					<span className={`tool-status st-${tool.status}`}>{statusText}</span>
				</span>
			</button>

			{!expanded && tool.status === "running" && tool.outputText && (
				<pre className="tool-pre tool-live-preview">{tool.outputText}</pre>
			)}

			<SmoothCollapse open={expanded}>
				<div className="tool-card-body">
					<div className="tool-sub-label">参数</div>
					<pre className="tool-pre">{JSON.stringify(tool.args, null, 2)}</pre>
					{tool.outputText && (
						<>
							<div className="tool-sub-label">输出</div>
							<pre className="tool-pre">{tool.outputText}</pre>
						</>
					)}
				</div>
			</SmoothCollapse>
		</div>
	);
}

function formatWriteStateLabel(delivery?: TurnDeliverySummary, fallbackSandbox?: ThreadRecord["sandboxMode"]): string {
	const state = delivery?.writeState;
	switch (state) {
		case "written_to_workspace":
			return "已保存至项目 · 随时可回退";
		case "isolated_pending_apply":
			return "已暂存隔离副本 · 确认后再写回";
		case "applied":
			return "已写回原项目";
		case "partially_applied":
			return "已部分写回原项目";
		case "conflict":
			return "存在写回冲突";
		case "rolled_back":
			return "已安全回退";
		case "no_changes":
			return "未改动项目文件";
		default:
			return fallbackSandbox === "direct" ? "已保存至项目" : "暂存隔离副本";
	}
}

function TurnDeliveryCard({
	delivery,
	fallbackFiles,
	toolCalls,
	thread,
	userPromptText,
	isLastTurn,
	hasThinkingOrPlan = false,
	diffCount,
	redBlueEnabled = false,
	redBlueState = null,
	onToggleRedBlue,
	onFixAllRedBlue,
	onInspectArtifact,
	onOpenDiff,
	onApplyDiff,
	onRetryTurn,
}: {
	delivery?: TurnDeliverySummary;
	fallbackFiles: string[];
	toolCalls?: ThreadToolCallRecord[];
	thread: ThreadRecord;
	userPromptText?: string;
	isLastTurn: boolean;
	hasThinkingOrPlan?: boolean;
	diffCount: number;
	redBlueEnabled?: boolean;
	redBlueState?: ThreadRedBlueState | null;
	onToggleRedBlue?: () => void;
	onFixAllRedBlue?: (findings: VerificationFinding[]) => Promise<void>;
	onInspectArtifact?: (path: string, mode: "preview" | "files") => void;
	onOpenDiff?: () => void;
	onApplyDiff?: () => Promise<void>;
	onRetryTurn?: (text: string) => Promise<void>;
}) {
	const [openErr, setOpenErr] = useState<string | null>(null);
	const [applying, setApplying] = useState(false);
	const [retrying, setRetrying] = useState(false);
	const [fixingRedBlue, setFixingRedBlue] = useState(false);
	const [showAllFiles, setShowAllFiles] = useState(false);

	const redBlueVisualEvidence = useMemo(
		() => (isLastTurn ? extractRuntimeVisualEvidence(redBlueState?.checkRuns) : null),
		[isLastTurn, redBlueState?.checkRuns],
	);
	const toolVisualEvidence = useMemo(() => extractBrowserVerifyToolEvidence(toolCalls), [toolCalls]);
	const deliveryVisualEvidence = useMemo(() => extractDeliveryBrowserVerifyEvidence(delivery), [delivery]);
	const visualEvidence = redBlueVisualEvidence ?? toolVisualEvidence ?? deliveryVisualEvidence;

	const filesList = delivery
		? (delivery.turnArtifacts ?? delivery.changedFiles)
		: fallbackFiles.map((p) => ({
				path: p,
				action: "modified" as const,
				location: thread.sandboxMode === "worktree" ? ("isolated" as const) : ("workspace" as const),
			}));

	const checks = delivery?.checks ?? [];
	const outcome = delivery?.outcome ?? "completed";
	const executionStatus =
		delivery?.executionStatus ??
		(outcome === "completed" ? "completed" : outcome === "cancelled" || outcome === "interrupted" ? "interrupted" : "failed");
	const verificationStatus = delivery?.verificationStatus ?? "not_run";
	const blockingIssues = delivery?.blockingIssues ?? [];

	const isPureQuietQa =
		delivery &&
		outcome === "completed" &&
		verificationStatus === "not_run" &&
		blockingIssues.length === 0 &&
		filesList.length === 0 &&
		checks.length === 0 &&
		!visualEvidence &&
		!delivery.generatedFallbackAnswer &&
		delivery.writeState === "no_changes";

	if (isPureQuietQa) {
		return null;
	}
	if (!delivery && filesList.length === 0 && !visualEvidence) {
		return null;
	}

	const writeStateLabel = formatWriteStateLabel(delivery, thread.sandboxMode);
	const visibleFiles = showAllFiles ? filesList : filesList.slice(0, 6);
	const hasHiddenFiles = !showAllFiles && filesList.length > 6;
	const pendingMoreCount =
		delivery && delivery.totalPendingFilesCount > filesList.length ? delivery.totalPendingFilesCount : 0;

	const openRedFindings =
		isLastTurn && redBlueEnabled && redBlueState
			? redBlueState.findings.filter((f) => (f.severity === "P0" || f.severity === "P1") && f.status === "open")
			: [];
	const activeRedStatus = isLastTurn && redBlueEnabled && redBlueState?.hasReviewableChanges ? redBlueState.status : null;

	const hasP0Blocking = blockingIssues.some((b) => b.severity === "P0");
	let outcomeLabel =
		executionStatus === "completed"
			? verificationStatus === "failed" || hasP0Blocking
				? "改动已保存 · 实测发现阻塞问题"
				: verificationStatus === "partial"
					? "改动已保存 · 校验部分完成"
					: verificationStatus === "passed"
						? "本轮已完成 · 实测通过"
						: "本轮已完成"
			: outcome === "cancelled" || outcome === "interrupted"
				? "已为你停下"
				: "遇到一点小状况";
	let outcomeClass =
		executionStatus === "completed"
			? verificationStatus === "failed" || hasP0Blocking
				? "is-err"
				: verificationStatus === "partial"
					? "is-warn"
					: "is-ok"
			: outcome === "cancelled" || outcome === "interrupted"
				? "is-warn"
				: "is-err";

	if (executionStatus === "completed" && activeRedStatus) {
		if (activeRedStatus === "running") {
			outcomeLabel = "初版已落盘 · 红方审查中…";
			outcomeClass = "is-warn";
		} else if (openRedFindings.length > 0) {
			outcomeLabel = `初版已落盘 · 待修红方 ${openRedFindings.length} 项`;
			outcomeClass = "is-warn";
		} else if (activeRedStatus === "passed") {
			outcomeLabel = "红蓝复检通过 · 已交付";
			outcomeClass = "is-ok";
		}
	}

	type StageState = "done" | "active" | "warn" | "idle";
	const planStage: StageState = hasThinkingOrPlan ? "done" : "idle";
	const implStage: StageState =
		executionStatus === "failed"
			? "warn"
			: filesList.length > 0 || executionStatus === "completed"
				? "done"
				: "idle";
	const redChecksList = redBlueState?.checkRuns ?? [];
	const latestRedRound = redChecksList.length > 0 ? Math.max(...redChecksList.map((c) => c.round)) : -1;
	const latestRoundChecks =
		latestRedRound >= 0 ? redChecksList.filter((c) => c.round === latestRedRound) : redChecksList;
	const hasAnyRedChecks = isLastTurn && redBlueEnabled && latestRoundChecks.length > 0;
	const redChecksFailed =
		hasAnyRedChecks && latestRoundChecks.some((c) => c.status === "failed" || c.status === "error");
	const verifyStage: StageState =
		checks.some((c) => c.status === "failed") ||
		redChecksFailed ||
		verificationStatus === "failed" ||
		verificationStatus === "partial" ||
		blockingIssues.length > 0
			? "warn"
			: verificationStatus === "passed" || checks.length > 0
				? "done"
				: activeRedStatus === "running"
					? "active"
					: hasAnyRedChecks
						? "done"
						: "idle";
	const arenaStage: StageState =
		isLastTurn && redBlueEnabled
			? activeRedStatus === "running"
				? "active"
				: openRedFindings.length > 0
					? "warn"
					: activeRedStatus === "passed"
						? "done"
						: "active"
			: "idle";

	const qualitySummary =
		activeRedStatus === "passed"
			? "RTS 提质护航 · 实测与红方复检已全部通过"
			: openRedFindings.length > 0
				? `RTS 提质护航 · 红方已拦截 ${openRedFindings.length} 处隐患，可一键让蓝方修好`
				: activeRedStatus === "running"
					? "RTS 提质护航 · 正在自动跑检查与红方把关…"
					: checks.length > 0 && checks.every((c) => c.status === "passed")
						? `RTS 提质护航 · 已通过 ${checks.length} 项本地实证检查`
						: "RTS 提质护航 · 已按隔离/回退安全链路保存";

	const qualityStages: Array<{ key: string; label: string; state: StageState; clickable?: boolean }> = [
		{ key: "plan", label: "梳理方案", state: planStage },
		{ key: "impl", label: "沙箱实现", state: implStage },
		{ key: "verify", label: "实证检查", state: verifyStage },
		{
			key: "arena",
			label: "红蓝把关",
			state: arenaStage,
			clickable: Boolean(isLastTurn && onToggleRedBlue && !redBlueEnabled && thread.workspaceId !== UNBOUND_WORKSPACE_ID),
		},
	];

	return (
		<div
			className={`artifact-delivery-card delivery-card spotlight-surface ${activeRedStatus === "passed" ? "is-redblue-passed" : ""}`}
			onMouseMove={handleSpotlightMove}
		>
			<div className="artifact-delivery-head">
				<div className="delivery-head-left">
					<span className={`delivery-outcome-pill ${outcomeClass}`}>
						<span className="delivery-outcome-dot" aria-hidden="true" />
						<span>{outcomeLabel}</span>
					</span>
					<span className={`delivery-write-pill st-${delivery?.writeState ?? thread.sandboxMode}`}>
						{writeStateLabel}
					</span>
				</div>
				<div className="delivery-head-actions">
					{openRedFindings.length > 0 && activeRedStatus !== "running" && onFixAllRedBlue && (
						<button
							type="button"
							className="btn-mono-primary btn-xs"
							data-testid="delivery-fix-redblue-btn"
							disabled={fixingRedBlue}
							onClick={() => {
								setFixingRedBlue(true);
								void onFixAllRedBlue(openRedFindings).finally(() => setFixingRedBlue(false));
							}}
						>
							{fixingRedBlue ? "提交修复中…" : `修复红方问题 (${openRedFindings.length})`}
						</button>
					)}
					{isLastTurn && thread.sandboxMode === "worktree" && diffCount > 0 && onApplyDiff && (
						<button
							type="button"
							className="btn-mono-primary btn-xs"
							disabled={applying}
							onClick={() => {
								setApplying(true);
								void onApplyDiff().finally(() => setApplying(false));
							}}
						>
							{applying ? "写回中…" : "写回原项目"}
						</button>
					)}
					{delivery?.nextAction?.kind === "open_diff" && onOpenDiff && (
						<button type="button" className="btn-secondary btn-xs" onClick={onOpenDiff}>
							查看变更
						</button>
					)}
					{delivery?.nextAction?.kind === "preview_file" && delivery.nextAction.targetPath && onInspectArtifact && (
						<button
							type="button"
							className="btn-secondary btn-xs"
							onClick={() => onInspectArtifact(delivery.nextAction!.targetPath!, "preview")}
						>
							预览页面
						</button>
					)}
					{delivery?.nextAction?.kind === "retry" && userPromptText && onRetryTurn && (
						<button
							type="button"
							className="btn-secondary btn-xs"
							disabled={retrying}
							onClick={() => {
								setRetrying(true);
								void onRetryTurn(userPromptText).finally(() => setRetrying(false));
							}}
						>
							{retrying ? "重试中…" : "重试本轮"}
						</button>
					)}
				</div>
			</div>

			{checks.length > 0 && (
				<div className="delivery-checks-row" aria-label="本轮验证检查">
					{checks.map((chk, idx) => (
						<span key={`${chk.name}-${idx}`} className={`delivery-check-chip st-${chk.status}`} title={chk.command}>
							{chk.status === "passed" ? "✓" : "✗"} {chk.name}
						</span>
					))}
				</div>
			)}

			<div className={`rts-quality-bar ${!activeRedStatus && openRedFindings.length === 0 && checks.length === 0 ? "is-quiet" : ""}`}>
				<div className="rts-quality-track" data-testid="rts-quality-track" aria-label="RTS 提质质量链">
					{qualityStages.map((stg, idx) => (
						<div key={stg.key} className="rts-q-item">
							{idx > 0 && <span className={`rts-q-line st-${stg.state}`} aria-hidden="true" />}
							{stg.clickable ? (
								<button
									type="button"
									className={`rts-q-node is-action st-${stg.state}`}
									onClick={onToggleRedBlue}
									title="开启右侧红蓝对抗把关，提升最终交付质量"
								>
									<span className="rts-q-dot" />
									<span>+ {stg.label}</span>
								</button>
							) : (
								<span className={`rts-q-node st-${stg.state}`}>
									<span className="rts-q-dot" />
									<span>{stg.label}</span>
								</span>
							)}
						</div>
					))}
				</div>
				<div className="rts-quality-badge" data-testid="rts-quality-badge">
					{qualitySummary}
				</div>
			</div>

			{blockingIssues.length > 0 && (
				<div className="delivery-blocking-issues" data-testid="delivery-blocking-issues">
					{blockingIssues.slice(0, 4).map((issue, idx) => (
						<div key={`${issue.ruleId}-${idx}`} className="delivery-blocking-item">
							<span className={`delivery-sev-tag sev-${issue.severity.toLowerCase()}`}>{issue.severity}</span>
							<span className="delivery-blocking-text">{issue.summary}</span>
						</div>
					))}
					{blockingIssues.length > 4 && (
						<div className="delivery-blocking-more">还有 {blockingIssues.length - 4} 项提醒，可在工具回执中查看</div>
					)}
				</div>
			)}

			{visualEvidence && (
				<RuntimeEvidenceGallery
					evidence={visualEvidence}
					compact
					onInspectEntry={onInspectArtifact ? (entryPath) => onInspectArtifact(entryPath, "preview") : undefined}
				/>
			)}

			{visibleFiles.length > 0 && (
				<div className="artifact-list">
					{visibleFiles.map((fileRec) => {
						const { displayPath, basename } = resolveDisplayFilePath(fileRec.path, thread.workingDir);
						const compactPath = formatDisplayRelPath(fileRec.path, thread.workingDir);
						const isDeleted = fileRec.action === "deleted";
						const isWebPreviewable = !isDeleted && /\.(html?|svg)$/i.test(basename);
						const canDirectOpen = !isDeleted && isDirectOpenAllowed(basename);
						return (
							<div key={fileRec.path} className="artifact-row">
								<div className="artifact-info" title={displayPath}>
									<span className="artifact-name">
										{basename}
										<span className={`delivery-file-act act-${fileRec.action}`}>
											{fileRec.action === "added" ? "新建" : fileRec.action === "deleted" ? "已删" : "修改"}
										</span>
									</span>
									<span className="artifact-path">{compactPath}</span>
								</div>
								{!isDeleted && (
									<div className="artifact-actions">
										{isWebPreviewable && onInspectArtifact && (
											<button
												type="button"
												className="btn-chip-action"
												onClick={() => onInspectArtifact(fileRec.path, "preview")}
												title="在右侧抽屉中预览页面"
											>
												<EyeIcon size={12} />
												<span>预览</span>
											</button>
										)}
										{onInspectArtifact && (
											<button
												type="button"
												className="btn-chip-action"
												onClick={() => onInspectArtifact(fileRec.path, "files")}
												title="在右侧抽屉中查看源码"
											>
												<CodeIcon size={12} />
												<span>源码</span>
											</button>
										)}
										{canDirectOpen && (
											<button
												type="button"
												className="btn-chip-action is-primary-chip"
												onClick={() => {
													setOpenErr(null);
													void desktopApi
														.openLocalFile({ path: fileRec.path, threadId: thread.threadId })
														.catch((e) => {
															setOpenErr(e instanceof Error ? e.message : String(e));
														});
												}}
												title={isWebPreviewable ? "用系统默认浏览器打开此网页" : "用默认查看器打开安全文档/图片"}
											>
												<ExternalIcon size={12} />
												<span>{isWebPreviewable ? "浏览器打开" : "打开文件"}</span>
											</button>
										)}
										<button
											type="button"
											className={`btn-chip-action ${!canDirectOpen ? "is-primary-chip" : ""}`}
											onClick={() => {
												setOpenErr(null);
												void desktopApi
													.revealInExplorer({ path: fileRec.path, threadId: thread.threadId })
													.catch((e) => {
														setOpenErr(e instanceof Error ? e.message : String(e));
													});
											}}
											title="在 Windows 资源管理器中打开所在文件夹并选中"
										>
											<FolderIcon size={12} />
											<span>打开文件夹</span>
										</button>
									</div>
								)}
							</div>
						);
					})}
					{hasHiddenFiles && (
						<button type="button" className="btn-link delivery-more-btn" onClick={() => setShowAllFiles(true)}>
							展开全部 {filesList.length} 个变更文件
						</button>
					)}
				</div>
			)}

			{pendingMoreCount > 0 && (
				<div className="delivery-cumulative-note">
					本会话隔离副本累计待写回 {pendingMoreCount} 个文件（高于本轮增量）
				</div>
			)}

			{openErr && <div className="artifact-open-err">{openErr}</div>}
		</div>
	);
}

function LiveRunStrip({
	thread,
	liveMetrics,
	showTokenSpeed,
	waitingUserQuestion = false,
}: {
	thread: ThreadRecord;
	liveMetrics: LiveTurnMetrics | null;
	showTokenSpeed: boolean;
	waitingUserQuestion?: boolean;
}) {
	const [nowMs, setNowMs] = useState(() => Date.now());
	const fallbackStartRef = useRef<number>(Date.now());

	useEffect(() => {
		if (!liveMetrics) {
			fallbackStartRef.current = Date.now();
		}
	}, [thread.threadId, thread.status, liveMetrics]);

	useEffect(() => {
		const timer = setInterval(() => setNowMs(Date.now()), 100);
		return () => clearInterval(timer);
	}, []);

	const startedAt = liveMetrics?.startedAtMs ?? fallbackStartRef.current;
	const elapsedMs = Math.max(0, nowMs - startedAt);
	const stepNum = (liveMetrics?.completedSteps ?? 0) + 1;

	let speedBadge: string | null = null;
	if (showTokenSpeed && liveMetrics) {
		const completedTps = computeTokensPerSec(liveMetrics.completedOutputTokens, liveMetrics.completedGenMs);
		if (completedTps > 0) {
			speedBadge = `已完成均速 ${formatTokPerSec(completedTps)}`;
		} else if (
			liveMetrics.firstTokenAtMs &&
			liveMetrics.streamedChars >= 12 &&
			nowMs - liveMetrics.firstTokenAtMs >= 300
		) {
			// Approximate token estimate during live streaming until message_end delivers real usage counts
			const estTokens = liveMetrics.streamedChars * 0.55;
			const estTps = (estTokens * 1000) / Math.max(300, nowMs - liveMetrics.firstTokenAtMs);
			speedBadge = `估算 ~${formatTokPerSec(estTps)}`;
		}
	}

	const phaseLabel = describeLiveActivity(
		liveMetrics?.activeToolName,
		liveMetrics?.activeToolSummary,
		thread.status === "waiting_approval",
		Boolean(liveMetrics?.firstTokenAtMs),
		waitingUserQuestion,
		elapsedMs,
	);

	return (
		<div className={`live-run-strip ${waitingUserQuestion ? "" : "is-live-kinetic"}`} role="status" aria-live="polite">
			<div className="live-run-main">
				{waitingUserQuestion ? (
					<RtsThinkingGlyph size={18} active={false} className="live-run-glyph" />
				) : (
					<BreathOrbLoader variant="orb" size={16} tone="accent" />
				)}
				<span className={`live-run-phase ${waitingUserQuestion ? "" : "is-shimmer"}`}>{phaseLabel}</span>
				{!waitingUserQuestion && <RtsWaveBars />}
				{stepNum > 1 && <span className="live-run-step">第 {stepNum} 步</span>}
				<span className="live-run-right">
					<span>耗时 {formatDurationMs(elapsedMs)}</span>
					{speedBadge && <span className="live-run-speed">· {speedBadge}</span>}
				</span>
			</div>
			{liveMetrics?.latestNarration && (
				<div className="live-run-narration" data-testid="live-run-narration">
					{liveMetrics.latestNarration}
				</div>
			)}
		</div>
	);
}

function formatParallelSectorStatus(status: ParallelSectorPlanItem["status"]): string {
	switch (status) {
		case "active":
			return "执行中";
		case "completed":
			return "完成";
		case "failed":
			return "失败";
		case "blocked":
			return "阻塞";
		default:
			return "排队";
	}
}

function ParallelDispatchStrip({ plan }: { plan: ThreadParallelPlanPayload }) {
	const doneCount = plan.sectors.filter((s) => s.status === "completed").length;
	return (
		<div className="parallel-dispatch-strip" data-testid="parallel-dispatch-strip" role="status" aria-live="polite">
			<div className="parallel-dispatch-head">
				<span className="parallel-dispatch-badge">
					已自动拆分为 {plan.sectors.length} 个并行模块 · {doneCount}/{plan.sectors.length}
				</span>
				{plan.goal && <span className="parallel-dispatch-goal">{plan.goal}</span>}
			</div>
			<div className="parallel-sector-chips">
				{plan.sectors.map((sec) => {
					const rootsText = sec.writeRoots.join(", ");
					return (
						<div key={sec.sectorId} className={`parallel-sector-chip st-${sec.status}`} title={sec.error || rootsText}>
							<span className="parallel-sector-name">{sec.name || sec.sectorId}</span>
							{rootsText && <code className="parallel-sector-roots">{rootsText}</code>}
							<span className={`parallel-sector-st st-${sec.status}`}>{formatParallelSectorStatus(sec.status)}</span>
						</div>
					);
				})}
			</div>
		</div>
	);
}

function AssistantTurnBlock({
	group,
	thread,
	isLastTurn,
	isTurnActive = false,
	threadLocked = false,
	diffCount,
	redBlueEnabled = false,
	redBlueState = null,
	showTurnMetrics,
	showTokenSpeed,
	onInspectArtifact,
	onOpenDiff,
	onApplyDiff,
	onRetryTurn,
	onRegenerateTurn,
	onSendSuggestion,
	onToggleRedBlue,
	onFixAllRedBlue,
	onNotify,
}: {
	group: TurnGroup;
	thread: ThreadRecord;
	isLastTurn: boolean;
	isTurnActive?: boolean;
	threadLocked?: boolean;
	diffCount: number;
	redBlueEnabled?: boolean;
	redBlueState?: ThreadRedBlueState | null;
	showTurnMetrics: boolean;
	showTokenSpeed: boolean;
	onInspectArtifact?: (path: string, mode: "preview" | "files") => void;
	onOpenDiff?: () => void;
	onApplyDiff?: () => Promise<void>;
	onRetryTurn?: (text: string) => Promise<void>;
	onRegenerateTurn?: () => Promise<void>;
	onSendSuggestion?: (item: TurnFollowUpSuggestion) => Promise<void>;
	onToggleRedBlue?: () => void;
	onFixAllRedBlue?: (findings: VerificationFinding[]) => Promise<void>;
	onNotify?: (message: string, kind?: "ok" | "info" | "warn") => void;
}) {
	const [regenerating, setRegenerating] = useState(false);
	const [replyFolded, setReplyFolded] = useState(false);
	const [processOpen, setProcessOpen] = useState<boolean>(isTurnActive);
	const userToggledProcessRef = useRef(false);
	const prevTurnActiveRef = useRef(isTurnActive);

	useEffect(() => {
		if (isTurnActive && !userToggledProcessRef.current) {
			setProcessOpen(true);
		} else if (prevTurnActiveRef.current && !isTurnActive && !userToggledProcessRef.current) {
			const timer = setTimeout(() => setProcessOpen(false), 420);
			prevTurnActiveRef.current = isTurnActive;
			return () => clearTimeout(timer);
		}
		prevTurnActiveRef.current = isTurnActive;
	}, [isTurnActive]);

	const steps = group.assistantSteps;
	if (steps.length === 0) return null;

	// Choose final non-empty step as the closing reply, while keeping all prior step prose visible chronologically.
	let finalIdx = steps.length - 1;
	for (let i = steps.length - 1; i >= 0; i -= 1) {
		if (steps[i].content.trim()) {
			finalIdx = i;
			break;
		}
	}
	const finalStep = steps[finalIdx];
	const allProseText = steps
		.map((s) => s.content.trim())
		.filter(Boolean)
		.join("\n\n");
	const copyPayload = finalStep.content.trim() || allProseText;
	const isLongFinalReply =
		!isTurnActive &&
		Boolean(finalStep.content.trim()) &&
		(finalStep.content.length > 900 || finalStep.content.split(/\r?\n/).length > 14);
	let turnDelivery: TurnDeliverySummary | undefined;
	for (let i = steps.length - 1; i >= 0; i -= 1) {
		if (steps[i].delivery) {
			turnDelivery = steps[i].delivery;
			break;
		}
	}
	const allTools: ThreadToolCallRecord[] = [];
	let errorCount = 0;

	steps.forEach((st) => {
		if (st.toolCalls) {
			for (const tc of st.toolCalls) {
				allTools.push(tc);
				if (tc.status === "error" || tc.status === "denied" || tc.isError) {
					errorCount += 1;
				}
			}
		}
	});

	const touchedFiles = extractTurnToolFallbackFiles(allTools, thread.workingDir, thread.sandboxMode).map(
		(f) => f.path,
	);

	let sumInput = 0;
	let sumCacheRead = 0;
	let sumCacheWrite = 0;
	let sumOutput = 0;
	let sumTimedOutput = 0;
	let sumCost = 0;
	let sumDurationMs = 0;
	let sumGenMs = 0;
	let modelLabel = thread.mainModelId;
	for (const st of steps) {
		if (st.usage) {
			sumInput += st.usage.inputTokens;
			sumCacheRead += st.usage.cacheReadTokens;
			sumCacheWrite += st.usage.cacheWriteTokens;
			sumOutput += st.usage.outputTokens;
			sumCost += st.usage.costUsd;
			sumDurationMs += st.usage.durationMs ?? 0;
			const genMs = st.usage.generationMs ?? 0;
			if (genMs > 0) {
				sumGenMs += genMs;
				sumTimedOutput += st.usage.outputTokens;
			}
			if (st.usage.model) modelLabel = st.usage.model;
		}
	}
	let sumToolMs = 0;
	for (const tc of allTools) {
		if (typeof tc.durationMs === "number" && tc.durationMs > 0) {
			sumToolMs += tc.durationMs;
		}
	}
	const userTs = group.userMsg ? Date.parse(group.userMsg.createdAt) : Number.NaN;
	const endTs = Date.parse(steps[steps.length - 1].createdAt);
	const wallMs = Number.isFinite(userTs) && Number.isFinite(endTs) && endTs > userTs ? endTs - userTs : 0;
	const displayDurationMs = wallMs > 0 ? wallMs : sumDurationMs + sumToolMs;
	const turnTokPerSec =
		sumGenMs > 0
			? computeTokensPerSec(sumTimedOutput, sumGenMs)
			: displayDurationMs > 0 && sumOutput > 0
				? computeTokensPerSec(sumOutput, Math.max(250, displayDurationMs - sumToolMs), 250)
				: 0;
	const sumPrompt = sumInput + sumCacheRead + sumCacheWrite;
	const hitPct = Math.round(computeCacheHitPct(sumInput, sumCacheRead, sumCacheWrite));
	const historyThinkingBlocks = steps
		.map((st) => st.thinking?.trim() || "")
		.filter(Boolean);

	const hasProcess = historyThinkingBlocks.length > 0 || allTools.length > 0 || steps.length > 1;
	const totalThinkingChars = historyThinkingBlocks.join("\n\n").length;

	return (
		<article className="msg-row msg-assistant-row">
			{hasProcess && (
				<details
					className={`trace-collapse turn-process-capsule ${isTurnActive ? "is-live" : ""}`}
					data-testid="turn-process-capsule"
					open={processOpen}
					onToggle={(e) => {
						const nextOpen = e.currentTarget.open;
						if (nextOpen !== processOpen) {
							userToggledProcessRef.current = true;
							setProcessOpen(nextOpen);
						}
					}}
				>
					<summary className="trace-summary process-capsule-summary">
						<span className="trace-summary-left">
							<RtsThinkingGlyph size={16} active={isTurnActive} className="process-capsule-glyph" />
							<span className="process-capsule-title">
								{isTurnActive ? "正在思考与推进…" : "已思考"}
							</span>
							{isTurnActive && <RtsWaveBars className="is-compact" />}
							{!isTurnActive && (
								<span className="process-capsule-stats">
									{allTools.length > 0 ? `· ${allTools.length} 项操作` : `· ${steps.length} 步`}
								</span>
							)}
						</span>
						<span className="trace-summary-right">
							{displayDurationMs > 0 && <span className="trace-dur">{formatDurationMs(displayDurationMs)}</span>}
							{errorCount > 0 && <span className="trace-err-pill">{errorCount} 次受阻 / 重试</span>}
							<span className={`chevron ${processOpen ? "is-open" : ""}`}>
								<ChevronIcon size={11} />
							</span>
						</span>
					</summary>
					<div className="trace-body">
						<div className="cot-timeline">
							{steps.map((st, stepIdx) => {
								const stepTools = st.toolCalls ?? [];
								const hasStepThinking = Boolean(st.thinking?.trim());
								const hasMidProse = stepIdx !== finalIdx && Boolean(st.content.trim());
								if (!hasStepThinking && !hasMidProse && stepTools.length === 0) {
									return null;
								}
								return (
									<div key={st.messageId || `proc-step-${stepIdx}`} className="cot-step-group">
										{hasStepThinking && (
											<div className="cot-item is-thought" data-testid="turn-thinking-history">
												<span className="cot-node" aria-hidden="true" />
												<div className="cot-content">
													<div className="process-step-tag">思考 · 第 {stepIdx + 1} 步</div>
													<div className="trace-notes">{st.thinking!.trim()}</div>
												</div>
											</div>
										)}
										{hasMidProse && (
											<div className="cot-item is-thought is-step-prose" data-testid="assistant-step-prose">
												<span className="cot-node" aria-hidden="true" />
												<div className="cot-content">
													<div className="process-step-tag">过程同步 · 第 {stepIdx + 1} 步</div>
													<div className="assistant-step-narration">
														<MarkdownView content={st.content} threadId={thread.threadId} />
													</div>
												</div>
											</div>
										)}
										{stepTools.map((tc) => (
											<div
												key={tc.toolCallId}
												className={`cot-item is-tool st-${tc.status}`}
												data-testid="step-inline-tools"
											>
												<span className="cot-node" aria-hidden="true" />
												<div className="cot-content">
													<ToolCallItem tool={tc} />
												</div>
											</div>
										))}
									</div>
								);
							})}
						</div>
					</div>
				</details>
			)}

			{finalStep.content.trim() && (
				<div className="msg-assistant-body-wrap">
					<div className={`msg-assistant-body ${isLongFinalReply && replyFolded ? "is-folded" : ""}`}>
						<MarkdownView content={finalStep.content} threadId={thread.threadId} />
					</div>
					{isLongFinalReply && replyFolded && (
						<button
							type="button"
							className="msg-fold-fade-btn"
							onClick={() => setReplyFolded(false)}
						>
							展开完整内容（{finalStep.content.length.toLocaleString()} 字）
						</button>
					)}
				</div>
			)}

			{turnDelivery?.plan && turnDelivery.plan.steps.length > 0 && (
				<TaskPlanCard plan={turnDelivery.plan} mode="completed" />
			)}

			<TurnDeliveryCard
				delivery={turnDelivery}
				fallbackFiles={touchedFiles}
				toolCalls={allTools}
				thread={thread}
				userPromptText={group.userMsg?.content}
				isLastTurn={isLastTurn}
				hasThinkingOrPlan={Boolean(turnDelivery?.plan || historyThinkingBlocks.length > 0 || steps.length > 1)}
				diffCount={diffCount}
				redBlueEnabled={redBlueEnabled}
				redBlueState={redBlueState}
				onToggleRedBlue={onToggleRedBlue}
				onFixAllRedBlue={onFixAllRedBlue}
				onInspectArtifact={onInspectArtifact}
				onOpenDiff={onOpenDiff}
				onApplyDiff={onApplyDiff}
				onRetryTurn={onRetryTurn}
			/>

			{!isTurnActive && (copyPayload || isLongFinalReply || (group.userMsg?.content && onRegenerateTurn)) && (
				<div className="msg-actions-bar" data-testid="msg-actions-bar">
					{copyPayload && (
						<CopyMorphButton
							text={copyPayload}
							className="msg-act-btn"
							size={12}
							testId="msg-copy-btn"
							title="复制这段回答"
							onCopied={() => onNotify?.("已复制回答到剪贴板", "ok")}
						/>
					)}
					{isLongFinalReply && (
						<button
							type="button"
							className="msg-act-btn"
							data-testid="msg-fold-btn"
							aria-expanded={!replyFolded}
							onClick={() => setReplyFolded((v) => !v)}
							title={replyFolded ? "展开这条完整回复" : "先收起较长的文字回复"}
						>
							<span className={`chevron ${replyFolded ? "" : "is-open"}`}>
								<ChevronIcon size={11} />
							</span>
							<span>
								{replyFolded
									? `展开完整回复 (${finalStep.content.length.toLocaleString()} 字)`
									: "收起长回复"}
							</span>
						</button>
					)}
					{group.userMsg?.content && onRegenerateTurn && (
						<button
							type="button"
							className="msg-act-btn"
							data-testid="msg-regen-btn"
							disabled={threadLocked || regenerating}
							onClick={() => {
								setRegenerating(true);
								void onRegenerateTurn().finally(() => setRegenerating(false));
							}}
							title="重新回答这一轮"
						>
							<RefreshIcon size={12} />
							<span>{regenerating ? "重来中…" : "重新生成"}</span>
						</button>
					)}
				</div>
			)}

			{isLastTurn && !isTurnActive && turnDelivery?.suggestions && turnDelivery.suggestions.length > 0 && onSendSuggestion && (
				<div className="followup-chips-row" data-testid="followup-chips" aria-label="推荐的下一步操作">
					{turnDelivery.suggestions.map((item) => (
						<button
							key={item.id}
							type="button"
							className={`followup-chip kind-${item.kind}`}
							data-testid="followup-chip"
							disabled={threadLocked}
							onClick={() => void onSendSuggestion(item)}
							title={item.prompt}
						>
							<SparklesIcon size={11} />
							<span>{item.label}</span>
						</button>
					))}
				</div>
			)}

			{!isTurnActive && showTurnMetrics && sumPrompt + sumOutput > 0 && (
				<div className="msg-usage-line">
					{displayDurationMs > 0 && (
						<span className="usage-dur">
							本轮耗时 <OdometerNumber value={formatDurationMs(displayDurationMs)} />
						</span>
					)}
					{showTokenSpeed && turnTokPerSec > 0 && (
						<span className="usage-speed">· {formatTokPerSec(turnTokPerSec)}</span>
					)}
					<span className={hitPct >= 50 ? "usage-hit-good" : ""}>
						· 缓存命中 <OdometerNumber value={`${hitPct}%`} />
					</span>
					<span>· 读缓存 {sumCacheRead.toLocaleString()}</span>
					<span>· 新输入 {sumInput.toLocaleString()}</span>
					<span>· 输出 {sumOutput.toLocaleString()}</span>
					<span
						title={
							isLastTurn && thread.usage?.usageBreakdown
								? [
										`主模型: $${thread.usage.usageBreakdown.main.costUsd.toFixed(4)} (${thread.usage.usageBreakdown.main.totalTokens.toLocaleString()} tok)`,
										`子代理: $${thread.usage.usageBreakdown.subagents.costUsd.toFixed(4)} (${thread.usage.usageBreakdown.subagents.totalTokens.toLocaleString()} tok)`,
										`视觉桥接: $${thread.usage.usageBreakdown.visionBridge.costUsd.toFixed(4)} (${thread.usage.usageBreakdown.visionBridge.totalTokens.toLocaleString()} tok)`,
										`红方审查: $${thread.usage.usageBreakdown.redCritic.costUsd.toFixed(4)} (${thread.usage.usageBreakdown.redCritic.totalTokens.toLocaleString()} tok)`,
									].join(" | ")
								: undefined
						}
					>
						·{" "}
						<OdometerNumber
							value={
								formatCostWithCny(sumCost, 7.2, {
									hasTokens: sumPrompt + sumOutput > 0,
									costStatus: isLastTurn ? thread.usage?.costStatus : undefined,
								}) || `$${sumCost.toFixed(4)}`
							}
						/>
					</span>
					<span className="usage-model">{modelLabel}</span>
				</div>
			)}
		</article>
	);
}

function UserMessageAttachments({
	threadId,
	attachments,
}: {
	threadId: string;
	attachments: ThreadAttachmentRecord[];
}) {
	const [urls, setUrls] = useState<Record<string, string>>({});
	const [lightbox, setLightbox] = useState<{ url: string; label: string } | null>(null);

	useEffect(() => {
		let cancelled = false;
		const createdUrls: string[] = [];
		const nextMap: Record<string, string> = {};
		void Promise.all(
			attachments.map(async (att) => {
				try {
					const res = await desktopApi.getThreadAttachment(threadId, att.attachmentId);
					if (cancelled) return;
					const copy = new Uint8Array(res.bytes.byteLength);
					copy.set(res.bytes);
					const url = URL.createObjectURL(new Blob([copy], { type: res.mimeType || att.mimeType }));
					createdUrls.push(url);
					nextMap[att.attachmentId] = url;
				} catch {
					// Ignore missing/unloaded attachment thumbnail
				}
			}),
		).then(() => {
			if (!cancelled) {
				setUrls(nextMap);
			}
		});

		return () => {
			cancelled = true;
			for (const url of createdUrls) {
				URL.revokeObjectURL(url);
			}
		};
	}, [threadId, attachments]);

	useEffect(() => {
		if (!lightbox) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setLightbox(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [lightbox]);

	return (
		<>
			<div className="msg-user-attachments">
				{attachments.map((att) => {
					const url = urls[att.attachmentId];
					const label = att.originalName || `${att.width}×${att.height}`;
					return (
						<button
							key={att.attachmentId}
							type="button"
							className="msg-user-att-card"
							disabled={!url}
							onClick={() => url && setLightbox({ url, label })}
							title={`${label} (${att.width}×${att.height})`}
						>
							{url ? (
								<img src={url} alt={label} className="msg-user-att-thumb" />
							) : (
								<span className="msg-user-att-placeholder">
									{att.width}×{att.height}
								</span>
							)}
						</button>
					);
				})}
			</div>
			{lightbox && (
				<div
					className="image-lightbox-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label={lightbox.label}
					onClick={() => setLightbox(null)}
				>
					<div className="image-lightbox-inner" onClick={(e) => e.stopPropagation()}>
						<img src={lightbox.url} alt={lightbox.label} className="image-lightbox-img" />
						<div className="image-lightbox-bar">
							<span>{lightbox.label}</span>
							<button type="button" className="btn-secondary btn-xs" onClick={() => setLightbox(null)}>
								关闭预览
							</button>
						</div>
					</div>
				</div>
			)}
		</>
	);
}

interface StarterIntentCard {
	title: string;
	desc: string;
	prompt: string;
	icon: "explore" | "craft" | "verify";
}

const STARTER_PROMPTS_BOUND: StarterIntentCard[] = [
	{
		title: "10 秒生成物理微交互页",
		desc: "用纯 HTML/JS 写出可拖拽弹簧控件 + 实时预览与双视口自检。",
		prompt:
			"创建一个带有磁性光标点阵背景与弹簧物理切换开关的独立单文件 HTML 作品页面，确保桌面与手机窄屏均无溢出。",
		icon: "craft",
	},
	{
		title: "红蓝对抗真机抓错闭环",
		desc: "体验 Chromium 探针抓死按钮/原地空转，再由红方审查出清。",
		prompt:
			"为当前项目关键界面做一轮全面检验，开启红蓝实证审查并验证所有交互和动效真实生效。",
		icon: "verify",
	},
	{
		title: "摸清项目脉络与安全重构",
		desc: "先看全局结构与入口边界，用大白话梳理各模块职责。",
		prompt: "先浏览这个项目的目录结构和核心文件，并用通俗的话总结每个模块是干嘛的。",
		icon: "explore",
	},
];

const STARTER_PROMPTS_UNBOUND: StarterIntentCard[] = [
	{
		title: "认识 RTS-Agent OS 提质链路",
		desc: "了解按轮隔离、Chromium 实测证据与红蓝双栏攻防。",
		prompt: "先介绍下你能帮我完成哪些工程任务？支持哪些本地控制？",
		icon: "explore",
	},
	{
		title: "互动动画与物理架构设计",
		desc: "聊聊前端微交互手感、弹簧阻尼或高帧率 Canvas 实现。",
		prompt: "结合阻尼弹簧与 Web Animations API，给我一套兼顾性能与手感的微交互实现思路。",
		icon: "craft",
	},
	{
		title: "状态机与容错恢复设计",
		desc: "对齐接口契约与幂等边界条件，再落手编码。",
		prompt: "帮我设计一个 TypeScript 状态机，保证重启恢复时的幂等性。",
		icon: "verify",
	},
];

function formatRewindActionLabel(action: TurnRewindFilePreview["action"]): string {
	switch (action) {
		case "delete_created":
			return "删除新建文件";
		case "restore_deleted":
			return "恢复已删文件";
		case "restore_modified":
			return "恢复原文件内容";
		default:
			return "内容净无变化";
	}
}

function formatRewindConflictReason(reason: TurnRewindConflict["reason"]): string {
	switch (reason) {
		case "file_modified_externally":
			return "外部修改冲突";
		case "file_deleted_externally":
			return "文件已被外部删除";
		case "file_created_externally":
			return "目标位置已被外部新建文件占用";
		case "inter_turn_external_edit":
			return "轮次之间存在外部编辑";
		case "recovery_conflict":
			return "恢复过程文件冲突";
		case "unsafe_path":
			return "路径校验受限";
	}
}

function RewindConfirmDialog({
	checkpoint,
	preview,
	loading,
	executing,
	errorMessage,
	errorConflicts,
	onConfirm,
	onClose,
}: {
	checkpoint: TurnCheckpoint;
	preview: TurnRewindPreview | null;
	loading: boolean;
	executing: boolean;
	errorMessage: string | null;
	errorConflicts: TurnRewindConflict[];
	onConfirm: () => void;
	onClose: () => void;
}) {
	const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
	const closeBtnRef = useRef<HTMLButtonElement | null>(null);
	const canRewind = Boolean(preview?.canRewind) && !loading;
	const conflicts = errorConflicts.length > 0 ? errorConflicts : (preview?.conflicts ?? []);

	useEffect(() => {
		const target = canRewind ? confirmBtnRef.current : closeBtnRef.current;
		target?.focus();
	}, [canRewind, loading]);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !executing) {
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [executing, onClose]);

	return (
		<div
			className="rewind-dialog-backdrop"
			role="dialog"
			aria-modal="true"
			aria-labelledby="rewind-dialog-title"
			onClick={() => {
				if (!executing) onClose();
			}}
		>
			<div className="rewind-dialog-panel" onClick={(e) => e.stopPropagation()}>
				<div className="rewind-dialog-head">
					<h3 id="rewind-dialog-title">确认回退到第 {checkpoint.sequenceIndex} 轮之前</h3>
					<button
						ref={closeBtnRef}
						type="button"
						className="btn-secondary btn-xs"
						disabled={executing}
						onClick={onClose}
					>
						关闭
					</button>
				</div>

				<p className="rewind-dialog-note">
					工作区将被恢复至该轮执行前状态；被回退的对话分支与图片附件会安全保留在底层会话树中，不会删除。
				</p>

				{loading && <div className="rewind-dialog-status">正在校验工作区文件状态…</div>}

				{!loading && preview && (
					<div className="rewind-dialog-body">
						<div className="rewind-meta-row">
							<span>将回退轮次数：{preview.affectedTurnIds.length} 轮</span>
							<span>涉及工作区文件：{preview.affectedFiles.length} 项</span>
						</div>

						{preview.affectedFiles.length > 0 ? (
							<ul className="rewind-file-list" aria-label="受影响的文件列表">
								{preview.affectedFiles.map((f) => (
									<li key={f.relPath} className="rewind-file-item">
										<code className="rewind-file-path">{f.relPath}</code>
										<span className={`rewind-file-action act-${f.action}`}>
											{formatRewindActionLabel(f.action)}
										</span>
									</li>
								))}
							</ul>
						) : (
							<div className="rewind-dialog-empty">涉及轮次未对工作区产生文件改动，仅回退对话焦点。</div>
						)}

						{!preview.canRewind && preview.reason === "incomplete_coverage" && (
							<div className="rewind-dialog-warn">
								<strong>无法整轮回退：</strong>
								<span>
									{preview.blockedReasons?.join("；") ||
										"该范围包含非受控终端写入、外部扩展或 MCP 工具调用，无法安全追溯全部工作区变更。"}
								</span>
							</div>
						)}

						{conflicts.length > 0 && (
							<div className="rewind-dialog-warn">
								<strong>检测到文件冲突，已阻止覆盖：</strong>
								<ul className="rewind-conflict-list">
									{conflicts.map((c) => (
										<li key={`${c.relPath}:${c.reason}`}>
											<code>{c.relPath}</code> · {formatRewindConflictReason(c.reason)}
											{c.detail ? `（${c.detail}）` : ""}
										</li>
									))}
								</ul>
							</div>
						)}
					</div>
				)}

				{errorMessage && <div className="rewind-dialog-warn">{errorMessage}</div>}

				<div className="rewind-dialog-actions">
					<button type="button" className="btn-secondary btn-sm" disabled={executing} onClick={onClose}>
						取消
					</button>
					<button
						ref={confirmBtnRef}
						type="button"
						className="btn-primary btn-sm"
						disabled={!canRewind || executing}
						onClick={onConfirm}
					>
						{executing ? "正在回退…" : "确认回退"}
					</button>
				</div>
			</div>
		</div>
	);
}

export function ConversationPane({
	workspace,
	thread,
	draftText,
	onDraftChange,
	messages,
	approvals,
	pendingQuestions = [],
	checkpoints = [],
	pendingRewindConflict = null,
	threadStreamStatus = null,
	streamingDraft,
	liveMetrics,
	activePlan = null,
	parallelPlan,
	showTurnMetrics,
	showTokenSpeed,
	sendKeyMode,
	interactionStyle = "claude",
	onChangeInteractionStyle,
	redBlueEnabled,
	redBlueState = null,
	onFixAllRedBlue,
	settingsOpen = false,
	workbenchOpen = false,
	resyncingKeys = false,
	refreshingModels = false,
	onRefreshModels,
	presets,
	authStatus,
	vaultSummary,
	visionBridgeLabel = null,
	defaultRedProviderId = "",
	defaultRedModelId = "",
	diffCount = 0,
	effectiveThinkingLevel,
	availableThinkingLevels,
	modelCapabilities,
	contextUsage,
	lastCompaction,
	compacting = false,
	onCompact,
	onPreviewRewind,
	onExecuteRewind,
	onResolveRewindConflict,
	onPickWorkspace,
	onBindWorkspace,
	onCreateThread,
	onSend,
	onAbort,
	onUpdateConfig,
	onResolveApproval,
	onAnswerQuestion,
	onSlashAction,
	onNotify,
	onInspectArtifact,
	onOpenDiff,
	onApplyDiff,
	onToggleRedBlue,
	onToggleWorkbench,
	replyToFinding = null,
	onClearReplyToFinding,
	focusComposerNonce = 0,
	onResyncKeys,
	onOpenSettings,
}: ConversationPaneProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const innerRef = useRef<HTMLDivElement | null>(null);
	const thinkingBodyRef = useRef<HTMLDivElement | null>(null);
	const isNearBottomRef = useRef(true);
	const lastScrollTopRef = useRef(0);
	const popoverWrapRef = useRef<HTMLDivElement | null>(null);
	const thinkingStartRef = useRef<number | null>(null);
	const userCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const turnRowRefs = useRef<Record<string, HTMLDivElement | null>>({});
	const [configPopoverOpen, setConfigPopoverOpen] = useState(false);
	const [switchedModelNotice, setSwitchedModelNotice] = useState(false);
	const [showScrollBtn, setShowScrollBtn] = useState(false);
	const [streamingThinkingOpen, setStreamingThinkingOpen] = useState(true);
	const [editingUserMsgId, setEditingUserMsgId] = useState<string | null>(null);
	const [editingUserText, setEditingUserText] = useState("");
	const [copiedUserMsgId, setCopiedUserMsgId] = useState<string | null>(null);
	const [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({});
	const [thinkingSec, setThinkingSec] = useState<number | null>(null);
	const pendingApprovals = approvals.filter((a) => a.status === "pending");
	const visiblePendingQuestions = pendingQuestions.filter((q) => q.status === "pending");
	const turns = useMemo(() => groupMessagesIntoTurns(messages), [messages]);
	const checkpointsByUserMsgId = useMemo(() => {
		const map = new Map<string, TurnCheckpoint>();
		for (const cp of checkpoints) {
			if (cp.state === "completed") {
				map.set(cp.userMessageId, cp);
			}
		}
		return map;
	}, [checkpoints]);

	const [rewindDialog, setRewindDialog] = useState<{
		checkpoint: TurnCheckpoint;
		preview: TurnRewindPreview | null;
		loading: boolean;
		executing: boolean;
		errorMessage: string | null;
		errorConflicts: TurnRewindConflict[];
	} | null>(null);
	const [resolvingConflict, setResolvingConflict] = useState(false);

	useEffect(() => {
		setRewindDialog(null);
		setConfigPopoverOpen(false);
		setSwitchedModelNotice(false);
		setShowScrollBtn(false);
		setStreamingThinkingOpen(true);
		setEditingUserMsgId(null);
		setEditingUserText("");
		setCollapsedTurns({});
		isNearBottomRef.current = true;
		lastScrollTopRef.current = 0;
	}, [thread?.threadId]);

	useEffect(() => {
		setStreamingThinkingOpen(true);
	}, [streamingDraft?.messageId]);

	useEffect(() => {
		const tb = thinkingBodyRef.current;
		if (!tb || !streamingThinkingOpen) return;
		tb.scrollTop = tb.scrollHeight;
	}, [streamingDraft?.thinking, streamingThinkingOpen]);

	useEffect(() => {
		return () => {
			if (userCopyTimerRef.current) clearTimeout(userCopyTimerRef.current);
		};
	}, []);

	useEffect(() => {
		if (!streamingDraft) {
			thinkingStartRef.current = null;
			setThinkingSec(null);
			return;
		}
		if (streamingDraft.thinking && thinkingStartRef.current === null) {
			thinkingStartRef.current = Date.now();
		}
		if (streamingDraft.thinking && streamingDraft.content.trim() && thinkingSec === null) {
			const start = thinkingStartRef.current ?? Date.now();
			setThinkingSec(Math.max(0.1, Number(((Date.now() - start) / 1000).toFixed(1))));
		}
	}, [streamingDraft, thinkingSec]);

	useEffect(() => {
		if (!configPopoverOpen) return;
		const onDocMouseDown = (e: MouseEvent) => {
			if (popoverWrapRef.current && !popoverWrapRef.current.contains(e.target as Node)) {
				setConfigPopoverOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				setConfigPopoverOpen(false);
			}
		};
		window.addEventListener("mousedown", onDocMouseDown);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("mousedown", onDocMouseDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [configPopoverOpen]);

	const openRewindPreview = (cp: TurnCheckpoint) => {
		if (!onPreviewRewind) return;
		setRewindDialog({
			checkpoint: cp,
			preview: null,
			loading: true,
			executing: false,
			errorMessage: null,
			errorConflicts: [],
		});
		void onPreviewRewind(cp.turnId)
			.then((preview) => {
				setRewindDialog((cur) => (cur && cur.checkpoint.turnId === cp.turnId ? { ...cur, preview, loading: false } : cur));
			})
			.catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				setRewindDialog((cur) =>
					cur && cur.checkpoint.turnId === cp.turnId ? { ...cur, loading: false, errorMessage: msg } : cur,
				);
			});
	};

	const executeRewindFromDialog = () => {
		if (!rewindDialog || !onExecuteRewind) return;
		const turnId = rewindDialog.checkpoint.turnId;
		setRewindDialog((cur) => (cur ? { ...cur, executing: true, errorMessage: null, errorConflicts: [] } : cur));
		void onExecuteRewind(turnId)
			.then(() => {
				setRewindDialog(null);
			})
			.catch((err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				const payload =
					err && typeof err === "object" && "payload" in err
						? ((err as { payload?: { conflicts?: TurnRewindConflict[] } }).payload ?? undefined)
						: undefined;
				const errConflicts = Array.isArray(payload?.conflicts) ? payload.conflicts : [];
				setRewindDialog((cur) =>
					cur && cur.checkpoint.turnId === turnId
						? { ...cur, executing: false, errorMessage: msg, errorConflicts: errConflicts }
						: cur,
				);
			});
	};

	useEffect(() => {
		const el = scrollRef.current;
		if (!el || !isNearBottomRef.current) return;
		el.scrollTop = el.scrollHeight;
		lastScrollTopRef.current = el.scrollTop;
	}, [
		messages.length,
		streamingDraft?.content,
		streamingDraft?.thinking,
		streamingDraft?.toolCalls,
		activePlan,
		parallelPlan,
		visiblePendingQuestions.length,
		pendingApprovals.length,
		liveMetrics?.activeToolName,
		redBlueState?.status,
		redBlueState?.findings.length,
	]);

	useEffect(() => {
		const inner = innerRef.current;
		const scroller = scrollRef.current;
		if (!inner || !scroller || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			if (!isNearBottomRef.current) return;
			scroller.scrollTop = scroller.scrollHeight;
			lastScrollTopRef.current = scroller.scrollTop;
		});
		observer.observe(inner);
		return () => observer.disconnect();
	}, [thread?.threadId]);

	const modelCatalog = useMemo(
		() => buildAvailableModelCatalog(presets, authStatus, vaultSummary),
		[presets, authStatus, vaultSummary],
	);

	const hasAnyConfiguredProvider = useMemo(
		() => modelCatalog.some((m) => m.configured),
		[modelCatalog],
	);

	if (!thread) {
		return (
			<main className="conv-pane conv-welcome">
				<div className="welcome-minimal">
					<WelcomeHorizonEmblem />
					<h1>准备开始对话</h1>
					<p className="muted-sm">点击新建对话即可直接提问，或挂载本地项目目录开始开发。</p>
					{!hasAnyConfiguredProvider && (
						<div
							className="onboarding-banner"
							data-testid="empty-provider-onboarding"
							role="region"
							aria-label="首次使用模型配置引导"
						>
							<div className="onboarding-banner-copy">
								<strong>尚未配置模型服务商 API 密钥</strong>
								<span>首次使用前，请先到「模型与密钥库」填入或添加兼容接口，配置完成后即可直接对话。</span>
							</div>
							<button
								type="button"
								className="btn-mono-primary btn-xs"
								data-testid="onboarding-open-models"
								onClick={onOpenSettings}
							>
								立即配置模型密钥 →
							</button>
						</div>
					)}
					<div className="welcome-actions">
						<button type="button" className="btn-mono-primary-lg" onClick={() => onCreateThread(workspace?.workspaceId)}>
							<PlusIcon size={15} />
							<span>新建 RTS 对话</span>
						</button>
						<button type="button" className="btn-secondary" onClick={onPickWorkspace}>
							<FolderIcon size={15} />
							<span>打开项目文件夹</span>
						</button>
					</div>
				</div>
			</main>
		);
	}

	const isUnbound = !workspace || workspace.kind === "unbound" || thread.workspaceId === UNBOUND_WORKSPACE_ID;
	const isRunning = thread.status === "running" || thread.status === "waiting_approval";
	const readyModels = modelCatalog.filter((m) => m.configured);
	const unconfiguredModels = modelCatalog.filter((m) => !m.configured);
	const mainValue = `${thread.mainProviderId}::${thread.mainModelId}`;
	const subValue = `${thread.subProviderId}::${thread.subModelId}`;
	const redValue =
		thread.redProviderId && thread.redModelId ? `${thread.redProviderId}::${thread.redModelId}` : "";
	const currentModelOption = modelCatalog.find((opt) => `${opt.providerId}::${opt.modelId}` === mainValue);
	const currentModelLabel = currentModelOption?.label ?? `${thread.mainProviderId} · ${thread.mainModelId}`;
	const subInCatalog = modelCatalog.some((opt) => `${opt.providerId}::${opt.modelId}` === subValue);
	const redInCatalog = !redValue || modelCatalog.some((opt) => `${opt.providerId}::${opt.modelId}` === redValue);
	const redDefaultLabel =
		defaultRedProviderId && defaultRedModelId
			? `跟随全局红队默认 (${defaultRedProviderId} · ${defaultRedModelId})`
			: "跟随当前主模型";
	const thinkingOptions: ThinkingLevel[] = resolveSelectableThinkingLevels({
		backendLevels: availableThinkingLevels,
		supportsReasoning: Boolean(currentModelOption?.reasoning),
	});
	const thinkingLockedOff = thinkingOptions.length === 1 && thinkingOptions[0] === "off";
	const rawThinking = effectiveThinkingLevel ?? thread.thinkingLevel ?? "medium";
	const selectedThinking = thinkingOptions.includes(rawThinking)
		? rawThinking
		: thinkingOptions.includes("medium")
			? "medium"
			: thinkingOptions[0];
	const strategyShortLabel =
		thread.strategy === "only" ? "单兵 Only" : thread.strategy === "ultra" ? "全力并发 Ultra" : "智能编队 Auto";
	const permissionShortLabel =
		thread.permissionLevel === "full-access"
			? "全权自主"
			: thread.permissionLevel === "read-write"
				? "标准读写"
				: thread.permissionLevel === "read-only"
					? "只读"
					: thread.permissionLevel === "write-only"
						? "只写"
						: "停用";
	const permissionToneClass =
		thread.permissionLevel === "full-access"
			? "is-full"
			: thread.permissionLevel === "read-only" || thread.permissionLevel === "none"
				? "is-restricted"
				: "is-guarded";
	const lastTurn = turns[turns.length - 1];
	const activeTurnHasLiveCapsule =
		thread.status === "running" &&
		Boolean(
			lastTurn &&
				(lastTurn.assistantSteps.length > 1 ||
					lastTurn.assistantSteps.some(
						(st) => Boolean(st.thinking?.trim()) || (st.toolCalls?.length ?? 0) > 0,
					)),
		);
	const showLiveRunStrip = !(
		thread.status === "running" &&
		visiblePendingQuestions.length === 0 &&
		(Boolean(streamingDraft?.thinking?.trim()) || activeTurnHasLiveCapsule)
	);

	let headroomLabel: string | null = null;
	if (contextUsage && contextUsage.contextWindow > 0) {
		const winK = `${Math.round(contextUsage.contextWindow / 1000)}k`;
		if (contextUsage.tokens !== null && contextUsage.percent !== null) {
			headroomLabel = `${Math.round(contextUsage.tokens / 1000)}k / ${winK} (${Math.round(contextUsage.percent)}%)`;
		} else {
			headroomLabel = `${lastCompaction ? "已压缩" : "待统计"} · ${winK}`;
		}
	}

	const handleSwitchMainModel = async (providerId: string, modelId: string) => {
		if (thread.usage.turns > 0) {
			setSwitchedModelNotice(true);
		}
		await onUpdateConfig({ mainProviderId: providerId, mainModelId: modelId });
	};

	const starterList = isUnbound ? STARTER_PROMPTS_UNBOUND : STARTER_PROMPTS_BOUND;

	const olderTurnIds = turns.length > 1 ? turns.slice(0, -1).map((t) => t.id) : [];
	const allOlderCollapsed = olderTurnIds.length > 0 && olderTurnIds.every((id) => Boolean(collapsedTurns[id]));
	const isEmptyCentered = messages.length === 0 && !streamingDraft && !isRunning;

	return (
		<main className={`conv-pane ${isEmptyCentered ? "is-empty-centered-pane" : ""}`}>
			<div className="ambient-aurora-layer" aria-hidden="true">
				<span className="aurora-orb orb-a" />
				<span className="aurora-orb orb-b" />
			</div>
			{isEmptyCentered && <LusionHeroField />}

			<header className="conv-session-header">
				<div className="session-header-left">
					{isUnbound ? (
						<button
							type="button"
							className="session-pill-btn is-unbound"
							disabled={isRunning}
							onClick={onBindWorkspace}
							title="选择一个本地文件夹挂载到此对话，继续同一条思路"
						>
							<FolderIcon size={13} />
							<span>未绑定项目 · 选择目录</span>
						</button>
					) : (
						<button
							type="button"
							className="session-pill-btn"
							onClick={onPickWorkspace}
							title={workspace.rootPath}
						>
							<FolderIcon size={13} />
							<span className="session-ws-name">{workspace.name}</span>
							<span className={`sandbox-chip ${thread.sandboxMode === "direct" ? "is-direct" : "is-worktree"}`}>
								{thread.sandboxMode === "direct" ? "原地直改" : "隔离副本"}
							</span>
						</button>
					)}

					<ModelSelector
						value={mainValue}
						currentLabel={currentModelLabel}
						readyModels={readyModels}
						unconfiguredModels={unconfiguredModels}
						disabled={isRunning}
						refreshing={refreshingModels}
						onRefreshModels={onRefreshModels}
						onSelect={(providerId, modelId) => void handleSwitchMainModel(providerId, modelId)}
					/>

					<button
						type="button"
						className={`strategy-live-pill st-${thread.strategy}`}
						data-testid="header-strategy-pill"
						onClick={() => setConfigPopoverOpen((v) => !v)}
						title="当前推进与多智能体调度策略（点击切换 Only / Auto / Ultra 与子代理、红队模型）"
					>
						{strategyShortLabel}
					</button>

					{!isUnbound && (
						<button
							type="button"
							className={`permission-live-pill ${permissionToneClass}`}
							data-testid="header-permission-pill"
							disabled={isRunning}
							onClick={() => {
								if (thread.permissionLevel === "full-access") {
									void onUpdateConfig({ permissionLevel: "read-write" });
								} else if (thread.permissionLevel === "read-write") {
									void onUpdateConfig({ permissionLevel: "full-access" });
								} else {
									setConfigPopoverOpen((v) => !v);
								}
							}}
							title="工作区工具权限（全权自主可直接改移删文件并跑测且支持一键回退；点击在全权自主与标准读写间切换）"
						>
							{permissionShortLabel}
						</button>
					)}
				</div>

				<div className="session-header-right">
					{!isUnbound && (
						<InkSwitch
							checked={redBlueEnabled}
							onToggle={onToggleRedBlue}
							testId="toggle-red-blue-btn"
							tone="red"
							label="红蓝审查"
							icon={<RtsRedCatMark size={15} active={redBlueEnabled} className="redblue-toggle-cat" />}
							title="开启后将在右侧并排展示红方证据审查与双栏攻防过程"
						/>
					)}

					{!isUnbound && onToggleWorkbench && (
						<button
							type="button"
							className={`session-pill-btn ${workbenchOpen ? "is-active" : ""}`}
							onClick={(e) => onToggleWorkbench(e.currentTarget)}
							title="打开或关闭右侧文件 / Diff / 终端抽屉"
						>
							<DiffIcon size={13} />
							<span>{diffCount > 0 ? `变更 (${diffCount})` : "工作台"}</span>
						</button>
					)}

					<div ref={popoverWrapRef} className="session-popover-wrap">
						<button
							type="button"
							className={`session-pill-btn ${configPopoverOpen ? "is-active" : ""}`}
							aria-expanded={configPopoverOpen}
							aria-haspopup="dialog"
							onClick={() => setConfigPopoverOpen((v) => !v)}
							title="推进策略、工具权限、子代理模型、推理深度与上下文压缩"
						>
							<SettingsIcon size={13} />
							<span>配置</span>
						</button>

						{configPopoverOpen && (
							<div className="session-settings-popover" role="dialog" aria-label="会话高级配置">
								<div className="popover-row">
									<span className="popover-label">推进策略</span>
									<select
										className="popover-select"
										value={thread.strategy}
										disabled={isRunning}
										onChange={(e) => void onUpdateConfig({ strategy: e.target.value as ExecutionStrategy })}
									>
										<option value="auto">Auto（智能）</option>
										<option value="only">Only（主模型直行）</option>
										<option value="ultra">Ultra（积极并行）</option>
									</select>
								</div>

								<div className="popover-row">
									<span className="popover-label">工具权限</span>
									<select
										className="popover-select"
										value={thread.permissionLevel}
										disabled={isRunning || isUnbound}
										title={isUnbound ? "绑定项目目录后可开启文件与终端权限" : undefined}
										onChange={(e) => void onUpdateConfig({ permissionLevel: e.target.value as PermissionLevel })}
									>
										<option value="none">不许读（纯问答）</option>
										<option value="read-only">只读</option>
										<option value="write-only">只写</option>
										<option value="read-write">可读写</option>
										<option value="full-access">全权接管</option>
									</select>
								</div>

								<div className="popover-row">
									<span className="popover-label">子代理模型</span>
									<select
										className="popover-select"
										value={subValue}
										disabled={isRunning}
										onChange={(e) => {
											const sepIdx = e.target.value.indexOf("::");
											if (sepIdx <= 0) return;
											const subProviderId = e.target.value.slice(0, sepIdx);
											const subModelId = e.target.value.slice(sepIdx + 2);
											void onUpdateConfig({ subProviderId, subModelId });
										}}
									>
										{!subInCatalog && (
											<option key={`pop-sub-fallback-${subValue}`} value={subValue}>
												{thread.subProviderId} · {thread.subModelId}
											</option>
										)}
										{modelCatalog.map((opt) => (
											<option key={`pop-sub-${opt.providerId}-${opt.modelId}`} value={`${opt.providerId}::${opt.modelId}`}>
												{opt.label}
											</option>
										))}
									</select>
								</div>

								<div className="popover-row">
									<span className="popover-label">红队模型</span>
									<select
										className="popover-select"
										data-testid="popover-red-model-select"
										value={redValue}
										disabled={isRunning}
										onChange={(e) => {
											if (!e.target.value) {
												void onUpdateConfig({ redProviderId: null, redModelId: null });
												return;
											}
											const sepIdx = e.target.value.indexOf("::");
											if (sepIdx <= 0) return;
											const redProviderId = e.target.value.slice(0, sepIdx);
											const redModelId = e.target.value.slice(sepIdx + 2);
											void onUpdateConfig({ redProviderId, redModelId });
										}}
									>
										<option value="">{redDefaultLabel}</option>
										{!redInCatalog && (
											<option key={`pop-red-fallback-${redValue}`} value={redValue}>
												{thread.redProviderId} · {thread.redModelId}
											</option>
										)}
										{modelCatalog.map((opt) => (
											<option key={`pop-red-${opt.providerId}-${opt.modelId}`} value={`${opt.providerId}::${opt.modelId}`}>
												{opt.label}
											</option>
										))}
									</select>
								</div>

								<div className="popover-row">
									<span className="popover-label">推理深度</span>
									<select
										className="popover-select"
										value={selectedThinking}
										disabled={isRunning || thinkingLockedOff}
										onChange={(e) => void onUpdateConfig({ thinkingLevel: e.target.value as ThinkingLevel })}
									>
										{thinkingOptions.map((lvl) => (
											<option key={`pop-think-${lvl}`} value={lvl}>
												{THINKING_LEVEL_LABELS[lvl]}
											</option>
										))}
									</select>
								</div>

								<div className="popover-footer">
									<span className="popover-headroom">{headroomLabel || "上下文就绪"}</span>
									{onCompact && (
										<button
											type="button"
											className="btn-secondary btn-xs"
											disabled={isRunning || compacting || messages.length === 0}
											onClick={() => {
												setConfigPopoverOpen(false);
												onCompact();
											}}
										>
											{compacting ? "压缩中…" : "压缩上下文"}
										</button>
									)}
								</div>
							</div>
						)}
					</div>
				</div>
			</header>

			<div className={`conv-stage-body ${isEmptyCentered ? "is-empty-centered" : ""}`}>
				<div className="conv-scroll-region">
					<div
						ref={scrollRef}
						className={`conv-scroll ${isEmptyCentered ? "is-empty-scroll" : ""}`}
						onScroll={(e) => {
							const el = e.currentTarget;
							const distFromBottom = el.scrollHeight - el.clientHeight - el.scrollTop;
							const prevTop = lastScrollTopRef.current;
							lastScrollTopRef.current = el.scrollTop;
							if (distFromBottom < 48) {
								isNearBottomRef.current = true;
							} else if (el.scrollTop < prevTop - 4 && distFromBottom > 72) {
								// Only detach auto-scroll when the user intentionally scrolls up; never detach on height growth.
								isNearBottomRef.current = false;
							}
							setShowScrollBtn(distFromBottom > 120);
						}}
					>
						<div ref={innerRef} className="conv-inner">
							{threadStreamStatus &&
								threadStreamStatus.threadId === thread.threadId &&
								threadStreamStatus.status !== "live" && (
									<div className="stream-status-banner" role="status" aria-live="polite">
										{threadStreamStatus.status === "reconnecting"
											? `事件流已断开，正在重连（第 ${threadStreamStatus.attempt ?? 1} 次）…`
											: `检测到事件游标需要同步（${threadStreamStatus.reason ?? "snapshot"}），正在刷新最新快照…`}
									</div>
								)}

							{pendingRewindConflict && pendingRewindConflict.threadId === thread.threadId && (
								<div className="rewind-conflict-banner" role="alert">
									<div className="rewind-conflict-copy">
										<strong>存在未解决的回退恢复冲突：</strong>
										<span>
											涉及 {pendingRewindConflict.conflictPaths.join("、")}（操作 {pendingRewindConflict.opId}）
										</span>
									</div>
									{onResolveRewindConflict && (
										<button
											type="button"
											className="btn-secondary btn-xs"
											disabled={resolvingConflict}
											onClick={() => {
												setResolvingConflict(true);
												void onResolveRewindConflict(pendingRewindConflict.opId).finally(() =>
													setResolvingConflict(false),
												);
											}}
										>
											{resolvingConflict ? "处理中…" : "解除恢复锁定"}
										</button>
									)}
								</div>
							)}

							{isEmptyCentered && (
								<div className="conv-empty-minimal conv-empty-hero">
									<WelcomeHorizonEmblem />
									<div className="empty-positioning-pill">轻量化模型提质工作台 · 思路透明 · 红蓝护航</div>
									<h2 className="conv-editorial-greeting">
										{isUnbound
											? `${getGentleGreeting()}，想先聊聊什么，或者一起理清思路？`
											: `${getGentleGreeting()}，我在。今天想一起推进哪一部分？`}
									</h2>
									<div className="starter-sub">
										{isUnbound ? (
											<span>当前为自由对话；需要读写代码或跑测试时，随时在上方选好项目目录就行。</span>
										) : (
											<>
												<span className="starter-ws-badge">{workspace.name}</span>
												<code className="starter-path-pill" title={thread.workingDir}>
													{formatCompactDir(thread.workingDir)}
												</code>
											</>
										)}
									</div>
									{!hasAnyConfiguredProvider && (
										<div className="onboarding-banner" data-testid="empty-provider-onboarding" role="region" aria-label="首次使用模型配置引导">
											<div className="onboarding-banner-copy">
												<strong>尚未配置任何模型 API 密钥</strong>
												<span>点击右侧按钮配置 DeepSeek / OpenAI / Anthropic 或自定义接口，密钥将使用本机 DPAPI 加密保存。</span>
											</div>
											<button
												type="button"
												className="btn-mono-primary btn-xs"
												data-testid="onboarding-open-models"
												onClick={onOpenSettings}
											>
												配置模型密钥 →
											</button>
										</div>
									)}
								</div>
							)}

					{lastCompaction && (
						<details className="compaction-banner">
							<summary>
								<span>
									已压缩较早上下文（第 {lastCompaction.count} 次 ·{" "}
									{new Date(lastCompaction.at).toLocaleTimeString("zh-CN", {
										hour: "2-digit",
										minute: "2-digit",
									})}
									）
								</span>
							</summary>
							<pre className="compaction-summary-pre">{lastCompaction.summary}</pre>
						</details>
					)}

					{turns.length >= 2 && (
						<div className="conv-turns-toolbar">
							<span className="conv-turns-count">共 {turns.length} 轮对话</span>
							<button
								type="button"
								className="btn-link conv-turns-fold-btn"
								data-testid="collapse-older-turns-btn"
								onClick={() => {
									const nextVal = !allOlderCollapsed;
									setCollapsedTurns((prev) => {
										const next = { ...prev };
										for (const id of olderTurnIds) {
											next[id] = nextVal;
										}
										return next;
									});
								}}
								title={allOlderCollapsed ? "展开全部历史对话轮次" : "一键收起较早轮次，保持视野聚焦"}
							>
								<span className={`chevron ${allOlderCollapsed ? "" : "is-open"}`}>
									<ChevronIcon size={11} />
								</span>
								<span>{allOlderCollapsed ? "展开全部轮次" : "收起较早轮次"}</span>
							</button>
						</div>
					)}

					{turns.map((turn, idx) => {
						const turnCheckpoint = turn.userMsg ? checkpointsByUserMsgId.get(turn.userMsg.messageId) : undefined;
						const threadLocked = thread.status === "running" || thread.status === "waiting_approval";
						const userMsg = turn.userMsg;
						const isEditingThis = Boolean(userMsg && editingUserMsgId === userMsg.messageId);
						const isTurnCollapsed = Boolean(collapsedTurns[turn.id]);
						const toggleTurnCollapse = () =>
							setCollapsedTurns((prev) => ({ ...prev, [turn.id]: !prev[turn.id] }));
						const turnPromptPreview = userMsg?.content?.trim().replace(/\s+/g, " ") || "助手独立回应";
						const turnReplyCount = turn.assistantSteps.filter((s) => s.content.trim()).length;
						const turnToolsCount = turn.assistantSteps.reduce((n, s) => n + (s.toolCalls?.length ?? 0), 0);
						return (
							<div
								key={turn.id}
								ref={(el) => {
									turnRowRefs.current[turn.id] = el;
								}}
								className={`turn-unit ${isTurnCollapsed ? "is-collapsed" : ""}`}
							>
								{isTurnCollapsed && (
									<div className="turn-collapsed-summary" data-testid="turn-collapsed-summary">
										<span className="turn-collapsed-index">第 {idx + 1} 轮</span>
										<span className="turn-collapsed-prompt" title={turnPromptPreview}>
											{turnPromptPreview}
										</span>
										<span className="turn-collapsed-stats">
											{turnReplyCount > 0 ? `${turnReplyCount} 段回复` : "无回复"}
											{turnToolsCount > 0 ? ` · ${turnToolsCount} 项操作` : ""}
										</span>
										<button
											type="button"
											className="btn-chip-action"
											data-testid="turn-collapse-btn"
											aria-expanded={false}
											onClick={toggleTurnCollapse}
										>
											<ChevronIcon size={11} />
											<span>展开</span>
										</button>
									</div>
								)}
								<SmoothCollapse open={!isTurnCollapsed}>
									<div className="turn-unit-body">
										{userMsg ? (
											<div className="msg-row msg-user-row">
												{isEditingThis ? (
													<div className="inline-edit-box" data-testid="inline-edit-box">
														<textarea
															className="inline-edit-textarea"
															value={editingUserText}
															onChange={(e) => setEditingUserText(e.target.value)}
															rows={3}
															autoFocus
														/>
														<div className="inline-edit-actions">
															<button
																type="button"
																className="btn-secondary btn-xs"
																onClick={() => {
																	setEditingUserMsgId(null);
																	setEditingUserText("");
																}}
															>
																取消
															</button>
															<button
																type="button"
																className="btn-primary btn-xs"
																disabled={!editingUserText.trim() || threadLocked}
																onClick={() => {
																	const nextText = editingUserText.trim();
																	if (!nextText) return;
																	setEditingUserMsgId(null);
																	setEditingUserText("");
																	void (async () => {
																		if (turnCheckpoint?.coverage === "complete" && onExecuteRewind) {
																			await onExecuteRewind(turnCheckpoint.turnId);
																		}
																		await onSend(nextText, "send");
																	})();
																}}
															>
																保存并重发
															</button>
														</div>
													</div>
												) : (
													<>
														<div className="msg-user-bubble">
															{userMsg.replyToFindingId && (
																<div className="user-reply-finding-badge" data-testid="user-reply-finding-badge">
																	针对红方问题 {userMsg.replyToFindingId}
																</div>
															)}
															{userMsg.attachments && userMsg.attachments.length > 0 && (
																<UserMessageAttachments
																	threadId={thread.threadId}
																	attachments={userMsg.attachments}
																/>
															)}
															{userMsg.content && <div>{userMsg.content}</div>}
														</div>
														<div className="turn-rewind-bar">
															{!isTurnCollapsed && (
																<button
																	type="button"
																	className="msg-act-btn msg-user-act"
																	data-testid="turn-collapse-btn"
																	aria-expanded={true}
																	onClick={toggleTurnCollapse}
																	title="收起这一轮对话，只保留一行摘要"
																>
																	<ChevronIcon size={11} />
																	<span>收起</span>
																</button>
															)}
															{userMsg.content && (
																<button
																	type="button"
																	className="msg-act-btn msg-user-act"
																	onClick={() => {
																		void navigator.clipboard?.writeText(userMsg.content).catch(() => {});
																		setCopiedUserMsgId(userMsg.messageId);
																		if (userCopyTimerRef.current) clearTimeout(userCopyTimerRef.current);
																		userCopyTimerRef.current = setTimeout(() => setCopiedUserMsgId(null), 1600);
																		onNotify?.("已复制你的提问", "ok");
																	}}
																	title="复制这条提问"
																>
																	{copiedUserMsgId === userMsg.messageId ? (
																		<CheckIcon size={11} />
																	) : (
																		<CopyIcon size={11} />
																	)}
																	<span>{copiedUserMsgId === userMsg.messageId ? "已复制" : "复制"}</span>
																</button>
															)}
															{userMsg.content && (
																<button
																	type="button"
																	className="msg-act-btn msg-user-act"
																	disabled={threadLocked}
																	onClick={() => {
																		setEditingUserMsgId(userMsg.messageId);
																		setEditingUserText(userMsg.content);
																	}}
																	title="修改这句话并重新发送"
																>
																	<EditIcon size={11} />
																	<span>编辑</span>
																</button>
															)}
															{turnCheckpoint && onPreviewRewind && (
																<button
																	type="button"
																	className={`btn-turn-rewind ${turnCheckpoint.coverage === "incomplete" ? "is-incomplete" : ""}`}
																	data-turn-id={turnCheckpoint.turnId}
																	disabled={threadLocked}
																	aria-label={
																		turnCheckpoint.coverage === "complete"
																			? `回退到第 ${turnCheckpoint.sequenceIndex} 轮之前`
																			: `查看第 ${turnCheckpoint.sequenceIndex} 轮不可整轮回退原因`
																	}
																	title={
																		turnCheckpoint.coverage === "complete"
																			? "预览并安全回退此轮及之后的工作区变更与对话焦点"
																			: (turnCheckpoint.coverageReason ?? "此轮包含不可追溯的终端或 MCP 写入，不可整轮回退")
																	}
																	onClick={() => openRewindPreview(turnCheckpoint)}
																>
																	{turnCheckpoint.coverage === "complete" ? "回退到此轮之前" : "不可回退"}
																</button>
															)}
														</div>
													</>
												)}
											</div>
										) : (
											!isTurnCollapsed && (
												<div className="turn-rewind-bar is-orphan-turn">
													<button
														type="button"
														className="msg-act-btn msg-user-act"
														data-testid="turn-collapse-btn"
														aria-expanded={true}
														onClick={toggleTurnCollapse}
													>
														<ChevronIcon size={11} />
														<span>收起</span>
													</button>
												</div>
											)
										)}
										<AssistantTurnBlock
											group={turn}
											thread={thread}
											isLastTurn={idx === turns.length - 1 && !streamingDraft}
											isTurnActive={idx === turns.length - 1 && isRunning}
											threadLocked={threadLocked}
											diffCount={diffCount}
											redBlueEnabled={redBlueEnabled}
											redBlueState={redBlueState}
											showTurnMetrics={showTurnMetrics}
											showTokenSpeed={showTokenSpeed}
											onToggleRedBlue={onToggleRedBlue}
											onInspectArtifact={onInspectArtifact}
											onOpenDiff={onOpenDiff}
											onApplyDiff={onApplyDiff}
											onFixAllRedBlue={onFixAllRedBlue}
											onRetryTurn={async (txt) => {
												await onSend(txt, "send");
											}}
											onRegenerateTurn={
												userMsg?.content
													? async () => {
															if (turnCheckpoint?.coverage === "complete" && onExecuteRewind) {
																await onExecuteRewind(turnCheckpoint.turnId);
															}
															await onSend(userMsg.content, "send");
														}
													: undefined
											}
											onSendSuggestion={async (item) => {
												await onSend(item.prompt, "send");
											}}
											onNotify={onNotify}
										/>
									</div>
								</SmoothCollapse>
							</div>
						);
					})}

					{(thread.status === "running" || thread.status === "waiting_approval") &&
						(Boolean(activePlan?.steps.length) ||
							Boolean(parallelPlan?.sectors.length) ||
							showLiveRunStrip) && (
							<div className="live-turn-stage">
								{activePlan && activePlan.steps.length > 0 && <TaskPlanCard plan={activePlan} mode="live" />}
								{parallelPlan && parallelPlan.sectors.length > 0 && (
									<ParallelDispatchStrip plan={parallelPlan} />
								)}
								{showLiveRunStrip && (
									<LiveRunStrip
										thread={thread}
										liveMetrics={liveMetrics}
										showTokenSpeed={showTokenSpeed}
										waitingUserQuestion={visiblePendingQuestions.length > 0}
									/>
								)}
							</div>
						)}

					{streamingDraft && (
						<article className="msg-row msg-assistant-row is-streaming">
							{streamingDraft.thinking && (
								<details
									className={`thinking-box ${streamingDraft.content.trim() ? "is-done" : "is-live"}`}
									data-testid="live-thinking-box"
									open={streamingThinkingOpen}
									onToggle={(e) => setStreamingThinkingOpen(e.currentTarget.open)}
								>
									<summary>
										<span className="thinking-summary-lead">
											<RtsThinkingGlyph
												size={17}
												active={!streamingDraft.content.trim()}
												className="thinking-glyph"
											/>
											<span className={streamingDraft.content.trim() ? "" : "thinking-shimmer"}>
												{thinkingSec !== null
													? `思考过程 · 已用时 ${thinkingSec}s`
													: "正在梳理思路…"}
											</span>
											{!streamingDraft.content.trim() && <RtsWaveBars className="is-compact" />}
										</span>
										<span className="thinking-char-count">
											{streamingDraft.thinking.length.toLocaleString()} 字
										</span>
									</summary>
									<div ref={thinkingBodyRef} className="thinking-body" data-testid="live-thinking-body">
										{streamingDraft.thinking}
									</div>
								</details>
							)}
							{(() => {
								const visibleStreamTools =
									activePlan && activePlan.steps.length > 0
										? streamingDraft.toolCalls.filter((tc) => tc.toolName !== "update_plan")
										: streamingDraft.toolCalls;
								return visibleStreamTools.length > 0 ? (
									<div className="tool-calls-stack">
										{visibleStreamTools.map((tc) => (
											<ToolCallItem key={tc.toolCallId} tool={tc} />
										))}
									</div>
								) : null;
							})()}
							{streamingDraft.content && (
								<div className="msg-assistant-body is-live-streaming">
									<MarkdownView content={streamingDraft.content} threadId={thread.threadId} />
									<span className="stream-live-caret" aria-hidden="true" />
								</div>
							)}
						</article>
					)}

					{onAnswerQuestion &&
						visiblePendingQuestions.map((question) => (
							<AskUserCard key={question.questionId} question={question} onAnswer={onAnswerQuestion} />
						))}

					{pendingApprovals.map((apr) => (
						<div key={apr.decisionId} className="approval-card">
							<div className="approval-head">
								<ShieldIcon size={15} />
								<span>{apr.title}</span>
							</div>
							<p className="approval-summary">{apr.summary}</p>
							{apr.command && <pre className="approval-cmd">{apr.command}</pre>}
							<div className="approval-actions">
								{apr.options.map((opt) => (
									<button
										key={opt.id}
										type="button"
										className={
											opt.id === "allow_once"
												? "btn-primary btn-sm"
												: opt.id === "deny"
													? "btn-danger-ghost btn-sm"
													: "btn-secondary btn-sm"
										}
										onClick={() => void onResolveApproval(apr.decisionId, opt.id)}
										title={opt.effect}
									>
										{opt.label}
									</button>
								))}
							</div>
						</div>
					))}

					{thread.status === "interrupted" && (thread.recoveryNote || thread.lastError) && (
						<div className="thread-recovery-box">
							<strong>已安全恢复：</strong>
							<span>{thread.recoveryNote || thread.lastError}</span>
						</div>
					)}

					{thread.status === "error" && thread.lastError && (
						<div className="thread-error-box">
							<strong>本轮运行出错：</strong>
							<span>{thread.lastError}</span>
						</div>
					)}
				</div>
			</div>

			{turns.length >= 2 && (
				<nav className="turn-minimap" data-testid="turn-minimap" aria-label="对话轮次快速跳转">
					{turns.map((t, idx) => (
						<button
							key={t.id}
							type="button"
							className={`turn-minimap-dot ${idx === turns.length - 1 ? "is-latest" : ""} ${collapsedTurns[t.id] ? "is-collapsed" : ""}`}
							data-turn-idx={idx}
							title={`第 ${idx + 1} 轮：${(t.userMsg?.content || "助手响应").trim().slice(0, 36)}`}
							onClick={() => {
								setCollapsedTurns((prev) => (prev[t.id] ? { ...prev, [t.id]: false } : prev));
								requestAnimationFrame(() => {
									turnRowRefs.current[t.id]?.scrollIntoView({ behavior: "smooth", block: "start" });
								});
							}}
						/>
					))}
				</nav>
			)}

			{showScrollBtn && (
				<div className="scroll-bottom-anchor">
					<button
						type="button"
						className={`scroll-bottom-fab ${streamingDraft ? "is-live" : ""}`}
						data-testid="scroll-to-bottom-btn"
						onClick={() => {
							isNearBottomRef.current = true;
							setShowScrollBtn(false);
							if (scrollRef.current) {
								scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
								lastScrollTopRef.current = scrollRef.current.scrollHeight;
							}
						}}
						title="回到底部"
						aria-label="滚动到底部"
					>
						<ArrowDownIcon size={13} />
						<span>{streamingDraft ? "看最新回复" : "回到底部"}</span>
					</button>
				</div>
			)}
			</div>

			<Composer
				key="persistent-thread-composer"
				thread={thread}
				draftText={draftText}
				onDraftChange={onDraftChange}
				isUnbound={isUnbound}
				hasMessages={messages.length > 0}
				settingsOpen={settingsOpen}
				redBlueEnabled={redBlueEnabled}
				interactionStyle={interactionStyle}
				onChangeInteractionStyle={onChangeInteractionStyle}
				presets={presets}
				authStatus={authStatus}
				vaultSummary={vaultSummary}
				sendKeyMode={sendKeyMode}
				modelCapabilities={modelCapabilities}
				visionBridgeLabel={visionBridgeLabel}
				effectiveThinkingLevel={selectedThinking}
				availableThinkingLevels={thinkingOptions}
				onChangeThinkingLevel={(lvl) => onUpdateConfig({ thinkingLevel: lvl })}
				switchedModelNotice={switchedModelNotice}
				resyncingKeys={resyncingKeys}
				replyToFinding={replyToFinding}
				onClearReplyToFinding={onClearReplyToFinding}
				focusComposerNonce={focusComposerNonce}
				onBindWorkspace={onBindWorkspace}
				onResyncKeys={onResyncKeys}
				onSlashAction={onSlashAction}
				onSend={onSend}
				onAbort={onAbort}
				onSwitchMainModel={handleSwitchMainModel}
				onOpenSettings={onOpenSettings}
			/>

			{isEmptyCentered && (
				<div className="starter-card-grid-wrap">
					<div className="starter-card-grid">
						{starterList.map((item) => (
							<MagneticDemoCard
								key={item.title}
								className="starter-card"
								onClick={() => onDraftChange(item.prompt)}
							>
								<div className="starter-card-head">
									<span className={`starter-card-icon ic-${item.icon}`} aria-hidden="true">
										{item.icon === "explore" ? (
											<FolderIcon size={13} />
										) : item.icon === "craft" ? (
											<CodeIcon size={13} />
										) : (
											<RtsRedCatMark size={15} />
										)}
									</span>
									<strong>{item.title}</strong>
								</div>
								<span className="starter-card-desc">{item.desc}</span>
							</MagneticDemoCard>
						))}
					</div>
				</div>
			)}
			</div>

			{rewindDialog && (
				<RewindConfirmDialog
					checkpoint={rewindDialog.checkpoint}
					preview={rewindDialog.preview}
					loading={rewindDialog.loading}
					executing={rewindDialog.executing}
					errorMessage={rewindDialog.errorMessage}
					errorConflicts={rewindDialog.errorConflicts}
					onConfirm={executeRewindFromDialog}
					onClose={() => {
						if (!rewindDialog.executing) setRewindDialog(null);
					}}
				/>
			)}
		</main>
	);
}
