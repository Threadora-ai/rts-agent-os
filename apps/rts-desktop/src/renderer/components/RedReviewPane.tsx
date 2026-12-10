import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type {
	EvidenceFocusRequest,
	ProviderAuthStatus,
	ProviderPreset,
	RedAuditCategory,
	RedBlueArenaMessage,
	RedBlueCheckRun,
	RedBlueCheckStatus,
	RedBlueClearanceStatus,
	RedBlueLiveStreamState,
	ThreadRedBlueState,
	ThreadRedBlueStatus,
	VaultProviderSummary,
	VerificationFinding,
} from "../types.ts";
import { buildAvailableModelCatalog } from "../utils/model-resolver.ts";
import { extractRuntimeVisualEvidence } from "../utils/runtime-evidence.ts";
import { handleSpotlightMove } from "../utils/spotlight.ts";
import { CheckIcon, ChevronIcon, RtsRedCatMark, SparklesIcon, TerminalIcon, XIcon } from "./Icons.tsx";
import { RuntimeEvidenceGallery } from "./RuntimeEvidenceGallery.tsx";
import { SmoothCollapse } from "./SmoothCollapse.tsx";
import { BreathOrbLoader, InkSwitch } from "./ui-moments/index.ts";

const RED_QUICK_AUDIT_CHIPS = [
	"检查是否存在原地踏步/物理失真",
	"检查窄屏布局与文字裁切",
	"检查按钮交互是否真实生效",
] as const;

const RED_AUDIT_FOCUS_OPTIONS: Array<{ id: RedAuditCategory; label: string; desc: string }> = [
	{ id: "bug", label: "漏洞与逻辑", desc: "边界条件、异步竞争、空值异常与实现缺口" },
	{ id: "motion_physics", label: "动效与物理", desc: "原地踏步/位移脱节、关键帧中断与布局抖动" },
	{ id: "visual_craft", label: "视觉与排版", desc: "文字裁切、窄屏溢出、字体对比度与层次" },
	{ id: "interaction_ux", label: "交互与边界", desc: "按钮失灵、空状态/加载态缺失与反馈盲区" },
	{ id: "architecture_perf", label: "结构与性能", desc: "重复代码、紧耦合与无谓重渲染" },
];

const CATEGORY_LABELS: Record<RedAuditCategory, string> = {
	bug: "漏洞与逻辑",
	motion_physics: "动效与物理",
	visual_craft: "视觉与排版",
	interaction_ux: "交互与边界",
	architecture_perf: "结构与性能",
};

function inferFindingCategory(finding: VerificationFinding): RedAuditCategory {
	if (finding.category && finding.category in CATEGORY_LABELS) {
		return finding.category;
	}
	const text = `${finding.summary} ${finding.ruleId ?? ""} ${finding.filePath}`.toLowerCase();
	if (/animation|keyframe|transform|motion|physics|动画|原地|位移|帧|物理|卡顿/.test(text)) {
		return "motion_physics";
	}
	if (/overflow|truncat|font|contrast|color|svg|css|layout|裁切|窄屏|对齐|排版|字体|视觉|配色/.test(text)) {
		return "visual_craft";
	}
	if (/click|button|hover|focus|toast|aria|disabled|交互|按钮|弹窗|加载|反馈|提示/.test(text)) {
		return "interaction_ux";
	}
	if (/refactor|duplicate|perf|memory|complexity|冗余|重复|耦合|性能|拆分/.test(text)) {
		return "architecture_perf";
	}
	return "bug";
}

interface RedReviewPaneProps {
	state: ThreadRedBlueState;
	liveStream?: RedBlueLiveStreamState | null;
	activeCustomAudit?: string | null;
	busy?: boolean;
	blueBusy?: boolean;
	presets?: ProviderPreset[];
	authStatus?: ProviderAuthStatus[];
	vaultSummary?: VaultProviderSummary[];
	redProviderId?: string;
	redModelId?: string;
	mainProviderId?: string;
	mainModelId?: string;
	focusAreas?: RedAuditCategory[];
	onChangeFocusAreas?: (next: RedAuditCategory[]) => void;
	autoConverge?: boolean;
	onToggleAutoConverge?: (enabled: boolean) => void;
	onChangeRedModel?: (providerId: string, modelId: string) => void;
	onClose: () => void;
	onRecheck: (customAuditPrompt?: string) => void;
	onCancel: () => void;
	onFixAllFindings?: (findings: VerificationFinding[]) => void;
	onAcceptFindings: (findingIds?: string[], reason?: string) => void;
	onViewEvidence: (req: EvidenceFocusRequest, triggerEl?: HTMLElement | null) => void;
	onAskBlue: (finding: VerificationFinding) => void;
}

const ARENA_STATUS_LABELS: Record<ThreadRedBlueStatus, string> = {
	idle: "待命",
	waiting_changes: "等待本轮变更",
	running: "审查中",
	passed: "实测通过",
	issues_found: "发现阻塞问题",
	accepted_with_warnings: "已带已知问题交付",
	cancelled: "已停止审查",
	error: "审查未完整完成",
};

const CHECK_STATUS_LABELS: Record<RedBlueCheckStatus, string> = {
	running: "运行中",
	passed: "通过",
	failed: "未通过",
	skipped: "已跳过",
	not_applicable: "不适用",
	timed_out: "超时",
	cancelled: "已中止",
	parse_error: "解析异常",
	error: "执行失败",
};

const CLEARANCE_LABELS: Record<RedBlueClearanceStatus, string> = {
	open: "待蓝方修复",
	rechecked_passed: "已实测通过",
	rechecked_code_reviewed: "已复审通过",
	rechecked_still_failing: "复检仍存在",
	not_rechecked: "尚未复检",
	accepted_exception: "已忽略例外",
};

function formatCheckShortName(run: RedBlueCheckRun): string {
	switch (run.source) {
		case "wave1":
			if (run.checkKey === "wave1:runtime-browser" || run.runtimeEvidence) return "浏览器实测";
			if (run.checkKey.includes("syntax") || run.title.includes("语法")) return "语法结构";
			if (run.checkKey.includes("test") || run.title.includes("测试")) return "自动化测试";
			return run.title.replace(/^Wave 1[AB]?\s*[·•-]\s*/i, "") || "基础实测";
		case "wave2a":
			return "安全扫描";
		case "wave2b":
			return "红方审阅";
		case "wave3":
			return "规范建议";
		default:
			return run.title;
	}
}

function formatCheckGlyph(status: RedBlueCheckStatus): string {
	switch (status) {
		case "passed":
			return "✓";
		case "failed":
		case "error":
		case "timed_out":
		case "parse_error":
			return "!";
		case "running":
			return "●";
		default:
			return "—";
	}
}

function formatSeverityLabel(severity: VerificationFinding["severity"]): string {
	switch (severity) {
		case "P0":
			return "严重 · P0";
		case "P1":
			return "重要 · P1";
		default:
			return "建议 · P2";
	}
}

function resolveFindingEvidenceRequest(finding: VerificationFinding): EvidenceFocusRequest {
	const codeRef = finding.evidenceRefs?.find((r) => r.kind === "code");
	if (codeRef && codeRef.kind === "code") {
		return {
			kind: "code",
			relPath: codeRef.relPath,
			lineStart: codeRef.lineStart ?? finding.lineStart,
			lineEnd: codeRef.lineEnd ?? finding.lineEnd,
			quote: codeRef.quote,
			nonce: Date.now(),
		};
	}
	const cmdRef = finding.evidenceRefs?.find((r) => r.kind === "command");
	if (cmdRef && cmdRef.kind === "command") {
		return {
			kind: "command",
			checkRunId: cmdRef.checkRunId,
			quote: cmdRef.excerpt,
			nonce: Date.now(),
		};
	}
	return {
		kind: "code",
		relPath: finding.filePath,
		lineStart: finding.lineStart,
		lineEnd: finding.lineEnd,
		quote: finding.evidence,
		nonce: Date.now(),
	};
}

function getFindingQuote(finding: VerificationFinding): string {
	const codeRef = finding.evidenceRefs?.find((r) => r.kind === "code");
	if (codeRef && codeRef.kind === "code" && codeRef.quote) return codeRef.quote;
	const cmdRef = finding.evidenceRefs?.find((r) => r.kind === "command");
	if (cmdRef && cmdRef.kind === "command" && cmdRef.excerpt) return cmdRef.excerpt;
	return finding.evidence;
}

function renderMessageVerdict(verdict?: RedBlueArenaMessage["verdict"]): string | null {
	switch (verdict) {
		case "confirmed":
			return "已核实";
		case "passed":
			return "通过";
		case "advisory":
			return "建议";
		case "skipped":
			return "已跳过";
		case "error":
			return "异常";
		case "cancelled":
			return "已中止";
		case "rechecked_passed":
			return "复检通过";
		case "rechecked_still_failing":
			return "仍存在";
		case "accepted_exception":
			return "接受例外";
		default:
			return null;
	}
}

function RedFindingCard({
	finding,
	busy,
	blueBusy,
	isRunning,
	checked,
	onToggleCheck,
	onFixSingle,
	onAcceptFinding,
	onViewEvidence,
	onAskBlue,
}: {
	finding: VerificationFinding;
	busy: boolean;
	blueBusy: boolean;
	isRunning: boolean;
	checked?: boolean;
	onToggleCheck?: (findingId: string) => void;
	onFixSingle?: (finding: VerificationFinding) => void;
	onAcceptFinding: (findingId: string) => void;
	onViewEvidence: (req: EvidenceFocusRequest, triggerEl?: HTMLElement | null) => void;
	onAskBlue: (finding: VerificationFinding) => void;
}) {
	const [evidenceOpen, setEvidenceOpen] = useState(false);
	const [repairedExpanded, setRepairedExpanded] = useState(false);
	const clearState = finding.clearanceStatus ?? (finding.status === "repaired" ? "rechecked_passed" : "open");
	const category = inferFindingCategory(finding);
	const quote = getFindingQuote(finding);
	const locText =
		finding.lineStart !== undefined
			? `${finding.filePath}:${finding.lineStart}${finding.lineEnd && finding.lineEnd !== finding.lineStart ? `-${finding.lineEnd}` : ""}`
			: finding.filePath;

	if (finding.status === "repaired") {
		return (
			<article
				className={`red-finding-card sev-${finding.severity} st-repaired`}
				data-testid="redblue-finding-card"
				data-severity={finding.severity}
			>
				<button
					type="button"
					className="red-repaired-head"
					aria-expanded={repairedExpanded}
					onClick={() => setRepairedExpanded((v) => !v)}
				>
					<span className="red-repaired-check" aria-hidden="true">
						<CheckIcon size={10} />
					</span>
					<span className="red-repaired-badge">已修复</span>
					<code className="red-finding-loc">{locText}</code>
					<span className="red-repaired-summary" title={finding.summary}>
						{finding.summary}
					</span>
					<span className={`chevron ${repairedExpanded ? "is-open" : ""}`}>
						<ChevronIcon size={11} />
					</span>
				</button>
				<SmoothCollapse open={repairedExpanded}>
					<div className="red-repaired-detail">
						{finding.clearanceNote && <div className="red-finding-note">{finding.clearanceNote}</div>}
						{quote && <pre className="red-finding-quote">{quote}</pre>}
						<div className="red-finding-actions">
							<button
								type="button"
								className="btn-chip-action"
								data-testid="finding-view-evidence-btn"
								onClick={(e) => onViewEvidence(resolveFindingEvidenceRequest(finding), e.currentTarget)}
							>
								看证据
							</button>
						</div>
					</div>
				</SmoothCollapse>
			</article>
		);
	}

	return (
		<article
			className={`red-finding-card sev-${finding.severity} st-${finding.status} spotlight-surface`}
			data-testid="redblue-finding-card"
			data-severity={finding.severity}
			onMouseMove={handleSpotlightMove}
		>
			<div className="red-finding-head">
				{finding.status === "open" && onToggleCheck && (
					<input
						type="checkbox"
						className="red-finding-check"
						aria-label={`勾选反馈条目 ${finding.summary}`}
						checked={Boolean(checked)}
						onChange={() => onToggleCheck(finding.findingId)}
					/>
				)}
				<span className={`red-sev-badge sev-${finding.severity}`}>{formatSeverityLabel(finding.severity)}</span>
				<span className={`red-cat-badge cat-${category}`}>{CATEGORY_LABELS[category]}</span>
				<code className="red-finding-loc">{locText}</code>
				<span className={`red-clear-badge clr-${clearState}`}>
					{CLEARANCE_LABELS[clearState] ?? finding.status}
				</span>
			</div>

			<div className="red-finding-summary">{finding.summary}</div>

			{finding.clearanceNote && <div className="red-finding-note">{finding.clearanceNote}</div>}

			{(quote || finding.suggestedVerifierCmd) && (
				<div className="red-evidence-disclosure">
					<button
						type="button"
						className="btn-link red-evidence-toggle"
						data-testid="finding-toggle-evidence-btn"
						aria-expanded={evidenceOpen}
						onClick={() => setEvidenceOpen((v) => !v)}
					>
						<span className={`chevron ${evidenceOpen ? "is-open" : ""}`}>
							<ChevronIcon size={11} />
						</span>
						<span>{evidenceOpen ? "收起代码摘录" : "展开代码摘录与建议命令"}</span>
					</button>
					<SmoothCollapse open={evidenceOpen}>
						<div className="red-evidence-body">
							{quote && <pre className="red-finding-quote">{quote}</pre>}
							{finding.suggestedVerifierCmd && (
								<div className="red-suggested-cmd">
									<span className="red-suggested-label">建议验证命令：</span>
									<code>{finding.suggestedVerifierCmd}</code>
								</div>
							)}
						</div>
					</SmoothCollapse>
				</div>
			)}

			<div className="red-finding-actions">
				{finding.status === "open" && onFixSingle && (
					<button
						type="button"
						className="btn-chip-action is-primary-chip"
						data-testid="finding-fix-single-btn"
						disabled={busy || blueBusy || isRunning}
						onClick={() => onFixSingle(finding)}
					>
						<SparklesIcon size={11} />
						<span>让蓝方修这条</span>
					</button>
				)}
				<button
					type="button"
					className="btn-chip-action"
					data-testid="finding-view-evidence-btn"
					onClick={(e) => onViewEvidence(resolveFindingEvidenceRequest(finding), e.currentTarget)}
				>
					看证据
				</button>
				{finding.status === "open" && (
					<>
						<button
							type="button"
							className="btn-chip-action"
							data-testid="finding-ask-blue-btn"
							onClick={() => onAskBlue(finding)}
						>
							让蓝方解释
						</button>
						<button
							type="button"
							className="btn-chip-action"
							disabled={busy}
							onClick={() => onAcceptFinding(finding.findingId)}
						>
							忽略此条
						</button>
					</>
				)}
			</div>
		</article>
	);
}

export function RedReviewPane({
	state,
	liveStream = null,
	activeCustomAudit = null,
	busy = false,
	blueBusy = false,
	presets,
	authStatus,
	vaultSummary,
	redProviderId,
	redModelId,
	mainProviderId,
	mainModelId,
	focusAreas = ["bug", "motion_physics", "visual_craft", "interaction_ux"],
	onChangeFocusAreas,
	autoConverge = false,
	onToggleAutoConverge,
	onChangeRedModel,
	onClose,
	onRecheck,
	onCancel,
	onFixAllFindings,
	onAcceptFindings,
	onViewEvidence,
	onAskBlue,
}: RedReviewPaneProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const streamPreRef = useRef<HTMLPreElement | null>(null);
	const customAuditInputRef = useRef<HTMLInputElement | null>(null);
	const stickToBottomRef = useRef(true);
	const lastScrollTopRef = useRef(0);
	const [expandedCheckId, setExpandedCheckId] = useState<string | null>(null);
	const [timelineOpen, setTimelineOpen] = useState(false);
	const [customAuditText, setCustomAuditText] = useState("");
	const [selectedFindingIds, setSelectedFindingIds] = useState<Record<string, boolean>>({});
	const [categoryFilter, setCategoryFilter] = useState<"all" | RedAuditCategory>("all");
	const isRunning = state.status === "running" || state.checkRuns.some((c) => c.status === "running");

	const redModelOptions = useMemo(() => {
		if (!presets || !authStatus) return [];
		return buildAvailableModelCatalog(presets, authStatus, vaultSummary ?? []).filter(
			(opt) => opt.configured || (redProviderId === opt.providerId && redModelId === opt.modelId),
		);
	}, [presets, authStatus, vaultSummary, redProviderId, redModelId]);

	const selectedRedKey = redProviderId && redModelId ? `${redProviderId}::${redModelId}` : "";
	const fallbackMainLabel = mainModelId
		? `随主模型 (${mainProviderId ? `${mainProviderId}/` : ""}${mainModelId})`
		: "跟随当前主模型";
	const activeCriticBadge =
		state.criticModelId && state.criticModelId.trim()
			? `${state.criticProviderId ? `${state.criticProviderId}/` : ""}${state.criticModelId}`
			: "";

	const handleSubmitCustomAudit = (e: FormEvent) => {
		e.preventDefault();
		const trimmed = customAuditText.trim();
		if (!trimmed || busy || isRunning || !state.hasReviewableChanges) return;
		setCustomAuditText("");
		onRecheck(trimmed);
	};

	useEffect(() => {
		setExpandedCheckId(null);
	}, [state.round, state.currentRevision]);

	const blockingFindings = useMemo(() => {
		const list = state.findings.filter((f) => f.severity === "P0" || f.severity === "P1");
		return [...list].sort((a, b) => {
			const aOpen = a.status === "open" ? 0 : 1;
			const bOpen = b.status === "open" ? 0 : 1;
			if (aOpen !== bOpen) return aOpen - bOpen;
			return a.severity.localeCompare(b.severity);
		});
	}, [state.findings]);

	const openBlockingFindings = useMemo(
		() => blockingFindings.filter((f) => f.status === "open"),
		[blockingFindings],
	);
	const openBlockingCount = openBlockingFindings.length;
	const repairedCount = useMemo(
		() => blockingFindings.filter((f) => f.status === "repaired").length,
		[blockingFindings],
	);

	const advisoryFindings = useMemo(
		() => state.findings.filter((f) => f.severity === "P2"),
		[state.findings],
	);

	const selectableFindings = useMemo(
		() => [...openBlockingFindings, ...advisoryFindings.filter((f) => f.status === "open")],
		[openBlockingFindings, advisoryFindings],
	);

	const selectedFindings = useMemo(
		() => selectableFindings.filter((f) => Boolean(selectedFindingIds[f.findingId])),
		[selectableFindings, selectedFindingIds],
	);

	const toggleFindingSelection = (findingId: string) => {
		setSelectedFindingIds((prev) => ({ ...prev, [findingId]: !prev[findingId] }));
	};

	const visibleBlockingFindings = useMemo(
		() =>
			categoryFilter === "all"
				? blockingFindings
				: blockingFindings.filter((f) => inferFindingCategory(f) === categoryFilter),
		[blockingFindings, categoryFilter],
	);

	const visibleAdvisoryFindings = useMemo(
		() =>
			categoryFilter === "all"
				? advisoryFindings
				: advisoryFindings.filter((f) => inferFindingCategory(f) === categoryFilter),
		[advisoryFindings, categoryFilter],
	);

	const handleToggleFocusArea = (cat: RedAuditCategory) => {
		if (!onChangeFocusAreas) return;
		const exists = focusAreas.includes(cat);
		if (exists && focusAreas.length <= 1) return;
		const next = exists ? focusAreas.filter((item) => item !== cat) : [...focusAreas, cat];
		onChangeFocusAreas(next);
	};

	const checkRunsOrdered = useMemo(() => {
		const list = [...state.checkRuns];
		return list.sort((a, b) => {
			if (a.round !== b.round) return b.round - a.round;
			return a.startedAt.localeCompare(b.startedAt);
		});
	}, [state.checkRuns]);

	const latestRoundChecks = useMemo(() => {
		if (checkRunsOrdered.length === 0) return [];
		const topRound = checkRunsOrdered[0].round;
		return checkRunsOrdered.filter((c) => c.round === topRound);
	}, [checkRunsOrdered]);

	const selectedCheck = useMemo(
		() => checkRunsOrdered.find((c) => c.checkRunId === expandedCheckId) ?? null,
		[checkRunsOrdered, expandedCheckId],
	);

	const runtimeVisualEvidence = useMemo(
		() => extractRuntimeVisualEvidence(state.checkRuns),
		[state.checkRuns],
	);

	const recentMessages = useMemo(() => state.messages.slice(-40), [state.messages]);

	const isEmptyWaiting =
		!state.hasReviewableChanges && state.checkRuns.length === 0 && state.findings.length === 0 && !liveStream;

	useEffect(() => {
		const el = scrollRef.current;
		if (!el || !stickToBottomRef.current) return;
		el.scrollTop = el.scrollHeight;
		lastScrollTopRef.current = el.scrollTop;
	}, [
		state.checkRuns.length,
		state.findings.length,
		state.messages.length,
		liveStream?.text,
		liveStream?.thinking,
		liveStream?.activeTool,
	]);

	useEffect(() => {
		const pre = streamPreRef.current;
		if (!pre) return;
		pre.scrollTop = pre.scrollHeight;
	}, [liveStream?.text, liveStream?.thinking]);

	return (
		<section className="red-review-pane" data-testid="red-review-pane" aria-label="红方审查面板">
			<header className="red-pane-header">
				<div className="red-pane-title-group">
					<RtsRedCatMark size={19} active={isRunning} className="red-pane-icon red-pane-cat-icon" />
					<strong className="red-pane-title">红方审查</strong>
					<span className={`red-status-pill st-${state.status}`} data-testid="redblue-status-pill">
						{ARENA_STATUS_LABELS[state.status] ?? state.status}
					</span>
					{(state.currentRevision > 0 || state.round > 0) && (
						<span className="red-rev-pill">
							rev-{state.currentRevision} · 第 {state.round} 轮
						</span>
					)}
					{activeCriticBadge && (
						<span className="red-critic-pill" data-testid="redblue-critic-badge" title={`本轮实际执行审阅的红方模型：${activeCriticBadge}`}>
							{activeCriticBadge}
						</span>
					)}
				</div>

				<div className="red-pane-actions">
					{onChangeRedModel && (
						<select
							className="red-model-select"
							data-testid="redblue-model-select"
							aria-label="选择红方审查模型"
							title="独立指定红方审查模型（默认随主模型）"
							disabled={busy || isRunning}
							value={selectedRedKey}
							onChange={(e) => {
								const val = e.target.value;
								if (!val) {
									onChangeRedModel("", "");
									return;
								}
								const [pid, ...rest] = val.split("::");
								onChangeRedModel(pid, rest.join("::"));
							}}
						>
							<option value="">{fallbackMainLabel}</option>
							{redProviderId &&
								redModelId &&
								!redModelOptions.some((o) => o.providerId === redProviderId && o.modelId === redModelId) && (
									<option value={selectedRedKey}>{`${redProviderId} / ${redModelId}`}</option>
								)}
							{redModelOptions.map((opt) => (
								<option key={`${opt.providerId}::${opt.modelId}`} value={`${opt.providerId}::${opt.modelId}`}>
									{opt.providerName} / {opt.modelId}
								</option>
							))}
						</select>
					)}
					{onToggleAutoConverge && (
						<InkSwitch
							checked={Boolean(autoConverge)}
							onToggle={() => onToggleAutoConverge(!autoConverge)}
							label="自动收敛"
							activeLabel="自动收敛 · 开"
							testId="redblue-auto-converge-toggle"
							className="red-auto-converge-btn"
							tone="red"
							title="开启后若红方揪出 P0/P1 阻塞缺陷，最多自动驱动蓝方修复并复检 2 轮"
						/>
					)}

					{isRunning ? (
						<button
							type="button"
							className="btn-danger-ghost btn-xs"
							data-testid="redblue-cancel-btn"
							disabled={busy}
							onClick={onCancel}
						>
							停止审查
						</button>
					) : (
						<button
							type="button"
							className="btn-secondary btn-xs"
							data-testid="redblue-recheck-btn"
							disabled={busy}
							onClick={() => onRecheck()}
						>
							请求复检
						</button>
					)}

					{openBlockingCount > 0 && !isRunning && (
						<button
							type="button"
							className="btn-secondary btn-xs"
							data-testid="redblue-accept-btn"
							disabled={busy}
							onClick={() => onAcceptFindings(undefined, "用户确认带着已知问题继续交付")}
							title="将当前开放的 P0/P1 问题标为接受例外，允许继续交付"
						>
							带已知问题交付
						</button>
					)}

					<button
						type="button"
						className="btn-icon-subtle"
						data-testid="redblue-close-btn"
						onClick={onClose}
						title="收起红方分栏（保留本轮审查记录，后续回合不再自动唤起红方）"
						aria-label="收起红方审查"
					>
						<XIcon size={13} />
					</button>
				</div>
			</header>

			<div
				ref={scrollRef}
				className="red-pane-scroll"
				onScroll={(e) => {
					const el = e.currentTarget;
					const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
					const prev = lastScrollTopRef.current;
					lastScrollTopRef.current = el.scrollTop;
					if (dist < 40) {
						stickToBottomRef.current = true;
					} else if (el.scrollTop < prev - 4 && dist > 64) {
						stickToBottomRef.current = false;
					}
				}}
			>
				{!isEmptyWaiting && (
					<div
						className={`red-lifecycle-banner ${
							blueBusy && openBlockingCount > 0
								? "is-fixing"
								: isRunning
									? "is-running"
									: openBlockingCount > 0
										? "is-open"
										: state.status === "passed"
											? "is-passed"
											: "is-neutral"
						}`}
						data-testid="redblue-lifecycle-banner"
					>
						<div className="red-lifecycle-copy">
							<strong className="red-lifecycle-title">
								{blueBusy && openBlockingCount > 0
									? `蓝方正在按清单修补 ${openBlockingCount} 处问题…`
									: isRunning
										? `红方正在帮这一版把关（第 ${state.round} 轮 · rev-${state.currentRevision}）…`
										: openBlockingCount > 0
											? `发现 ${openBlockingCount} 处待处理问题 · 蓝方尚未修改`
											: state.status === "passed"
												? "红方复检已全部通过 · 可以放心交付"
												: state.status === "accepted_with_warnings"
													? "已按确认保留当前版本交付"
													: "红方审查记录已同步"}
							</strong>
							<span className="red-lifecycle-sub">
								{blueBusy && openBlockingCount > 0
									? "左侧蓝方改完并保存文件后，将自动发起新一轮红方复检。"
									: isRunning && activeCustomAudit
										? `正在重点纠察：「${activeCustomAudit}」`
										: isRunning
											? "基础检测和红方深度审阅结果正在实时同步中。"
										: openBlockingCount > 0
											? "蓝方已经能直接看到这些红方问题；点下方按钮即可一键修好并自动复检。"
											: state.status === "passed"
												? repairedCount > 0
													? `本轮已核验并修复全部 ${repairedCount} 处重点隐患，当前版本表现稳妥。`
													: "语法、测试与红方对抗检查全部绿灯通过。"
												: ""}
							</span>
						</div>
						{openBlockingCount > 0 && !isRunning && onFixAllFindings && (
							<button
								type="button"
								className="btn-mono-primary btn-xs red-fix-all-btn"
								data-testid="redblue-fix-all-btn"
								disabled={busy || blueBusy}
								onClick={() => onFixAllFindings(openBlockingFindings)}
							>
								<SparklesIcon size={12} />
								<span>{blueBusy ? "蓝方修复中…" : `让蓝方一键修复全部问题 (${openBlockingCount})`}</span>
							</button>
						)}
					</div>
				)}

				{liveStream && (
					<div className="red-live-stream-card" data-testid="redblue-live-stream" role="status">
						<div className="red-live-stream-head">
							<RtsRedCatMark size={17} active className="red-live-cat-icon" />
							<BreathOrbLoader variant="signal" tone="red" size={14} />
							<span className="red-live-label">红方实时把关中</span>
							{liveStream.activeTool && <span className="red-live-tool">{liveStream.activeTool}</span>}
						</div>
						{(liveStream.thinking || liveStream.text) && (
							<pre ref={streamPreRef} className="red-live-pre">
								{liveStream.thinking
									? `[思路]\n${liveStream.thinking}${liveStream.text ? `\n\n[审查输出]\n${liveStream.text}` : ""}`
									: liveStream.text}
							</pre>
						)}
					</div>
				)}

				{isEmptyWaiting && (
					<div className="red-empty-state" data-testid="redblue-empty-state">
						<RtsRedCatMark size={36} className="red-empty-cat" />
						<div className="red-empty-badge">等待本轮变更</div>
						<p className="red-empty-copy">
							红蓝把关已开启。在左侧让模型写出或修改代码后，实证检查和红方挑刺会自动在这里展开；纯聊天问答不会空耗检查。
						</p>
					</div>
				)}

				{onChangeFocusAreas && (
					<div className="red-focus-lens-bar" data-testid="redblue-focus-lenses" role="group" aria-label="红方侦探审查方向">
						<span className="red-focus-lens-label">侦探方向</span>
						<div className="red-focus-lens-chips">
							{RED_AUDIT_FOCUS_OPTIONS.map((opt) => {
								const active = focusAreas.includes(opt.id);
								return (
									<button
										key={opt.id}
										type="button"
										className={`red-focus-lens-chip ${active ? "is-active" : ""}`}
										aria-pressed={active}
										title={opt.desc}
										onClick={() => handleToggleFocusArea(opt.id)}
									>
										{opt.label}
									</button>
								);
							})}
						</div>
					</div>
				)}

				{checkRunsOrdered.length > 0 && (
					<div className="red-check-strip-wrap">
						<div className="red-check-strip" data-testid="redblue-check-list" role="list" aria-label="检查流水灯带">
							{latestRoundChecks.map((run) => {
								const isSelected = expandedCheckId === run.checkRunId;
								return (
									<button
										key={run.checkRunId}
										type="button"
										role="listitem"
										className={`red-check-pill st-${run.status} ${isSelected ? "is-selected" : ""}`}
										data-testid="redblue-check-item"
										aria-expanded={isSelected}
										title={`${run.title}：${run.summary}`}
										onClick={() =>
											setExpandedCheckId((cur) => (cur === run.checkRunId ? null : run.checkRunId))
										}
									>
										<span className="red-check-glyph" aria-hidden="true">
											{formatCheckGlyph(run.status)}
										</span>
										<span className="red-check-short">{formatCheckShortName(run)}</span>
									</button>
								);
							})}
						</div>
						<SmoothCollapse open={Boolean(selectedCheck)}>
							{selectedCheck && (
								<div className="red-check-detail-card" data-testid="redblue-check-detail">
									<div className="red-check-top">
										<span className="red-check-title">{selectedCheck.title}</span>
										<div className="red-check-meta">
											{typeof selectedCheck.durationMs === "number" && (
												<span className="red-check-dur">{selectedCheck.durationMs}ms</span>
											)}
											<span className={`red-check-badge st-${selectedCheck.status}`}>
												{CHECK_STATUS_LABELS[selectedCheck.status] ?? selectedCheck.status}
											</span>
										</div>
									</div>
									<div className="red-check-summary">{selectedCheck.summary}</div>
									{(selectedCheck.runtimeEvidence || selectedCheck.staging) && (
										<div className="red-check-meta-chips">
											{selectedCheck.runtimeEvidence && (
												<>
													<span className="red-check-meta-chip">
														入口: {selectedCheck.runtimeEvidence.entryPath}
													</span>
													<span className="red-check-meta-chip">
														{selectedCheck.runtimeEvidence.reused
															? "命中缓存收据 · 免重跑"
															: "真实 Chromium 实测"}
													</span>
												</>
											)}
											{selectedCheck.staging && (
												<span className="red-check-meta-chip">
													{selectedCheck.staging.mode === "scoped" ? "增量隔离" : "完整隔离"}{" "}
													{selectedCheck.staging.copiedFiles}/
													{selectedCheck.staging.inventoryFiles} 文件
												</span>
											)}
										</div>
									)}
									{(selectedCheck.command || selectedCheck.outputExcerpt) && (
										<div className="red-check-foot">
											{selectedCheck.command && (
												<code className="red-check-cmd">
													{[selectedCheck.command, ...(selectedCheck.args ?? [])].join(" ")}
												</code>
											)}
											<button
												type="button"
												className="btn-link red-evidence-link"
												onClick={(e) =>
													onViewEvidence(
														{
															kind: "command",
															checkRunId: selectedCheck.checkRunId,
															quote: selectedCheck.outputExcerpt,
															nonce: Date.now(),
														},
														e.currentTarget,
													)
												}
											>
												<TerminalIcon size={12} />
												<span>看输出</span>
											</button>
										</div>
									)}
								</div>
							)}
						</SmoothCollapse>
					</div>
				)}

				{runtimeVisualEvidence && <RuntimeEvidenceGallery evidence={runtimeVisualEvidence} compact />}

				{(blockingFindings.length > 0 || advisoryFindings.length > 0) && (
					<div className="red-filter-pills" role="group" aria-label="按类别筛选红方反馈">
						<button
							type="button"
							className={`red-filter-pill ${categoryFilter === "all" ? "is-active" : ""}`}
							onClick={() => setCategoryFilter("all")}
						>
							全部 ({blockingFindings.length + advisoryFindings.length})
						</button>
						{RED_AUDIT_FOCUS_OPTIONS.map((opt) => {
							const cnt =
								blockingFindings.filter((f) => inferFindingCategory(f) === opt.id).length +
								advisoryFindings.filter((f) => inferFindingCategory(f) === opt.id).length;
							if (cnt === 0) return null;
							return (
								<button
									key={`flt-${opt.id}`}
									type="button"
									className={`red-filter-pill ${categoryFilter === opt.id ? "is-active" : ""}`}
									onClick={() => setCategoryFilter(opt.id)}
								>
									{opt.label} ({cnt})
								</button>
							);
						})}
					</div>
				)}

				{blockingFindings.length > 0 && (
					<div className="red-section">
						<div className="red-section-head">
							<span>
								问题雷达 {openBlockingCount > 0 ? `· ${openBlockingCount} 项待修` : "· 已全部关闭"}
							</span>
							{repairedCount > 0 && <span className="red-repaired-tally">已修 {repairedCount} 项</span>}
						</div>
						<div className="red-findings-list" data-testid="redblue-findings-list">
							{visibleBlockingFindings.map((finding) => (
								<RedFindingCard
									key={finding.findingId}
									finding={finding}
									busy={busy}
									blueBusy={blueBusy}
									isRunning={isRunning}
									checked={Boolean(selectedFindingIds[finding.findingId])}
									onToggleCheck={toggleFindingSelection}
									onFixSingle={onFixAllFindings ? (f) => onFixAllFindings([f]) : undefined}
									onAcceptFinding={(fid) => onAcceptFindings([fid], "用户接受此项例外")}
									onViewEvidence={onViewEvidence}
									onAskBlue={onAskBlue}
								/>
							))}
						</div>
					</div>
				)}

				{advisoryFindings.length > 0 && (
					<details open className="redblue-advisory-box" data-testid="redblue-advisory-details">
						<summary>侦探优化与打磨建议 ({advisoryFindings.length}) — 可勾选喂回蓝方继续提升</summary>
						<div className="red-advisory-list">
							{visibleAdvisoryFindings.map((f) => {
								const cat = inferFindingCategory(f);
								const checked = Boolean(selectedFindingIds[f.findingId]);
								return (
									<div key={f.findingId} className={`red-advisory-row ${checked ? "is-checked" : ""}`}>
										<div className="red-advisory-head">
											{f.status === "open" && (
												<input
													type="checkbox"
													className="red-finding-check"
													aria-label={`勾选优化建议 ${f.summary}`}
													checked={checked}
													onChange={() => toggleFindingSelection(f.findingId)}
												/>
											)}
											<span className="red-sev-badge sev-P2">优化</span>
											<span className={`red-cat-badge cat-${cat}`}>{CATEGORY_LABELS[cat]}</span>
											<code>{f.filePath}{f.lineStart ? `:${f.lineStart}` : ""}</code>
											<div className="red-advisory-actions">
												<button
													type="button"
													className="btn-link"
													onClick={(e) => onViewEvidence(resolveFindingEvidenceRequest(f), e.currentTarget)}
												>
													看证据
												</button>
												{f.status === "open" && onFixAllFindings && (
													<button
														type="button"
														className="btn-chip-action is-primary-chip"
														disabled={busy || blueBusy || isRunning}
														onClick={() => onFixAllFindings([f])}
													>
														<SparklesIcon size={10} />
														<span>交蓝方优化</span>
													</button>
												)}
											</div>
										</div>
										<div className="red-advisory-text">{f.summary}</div>
									</div>
								);
							})}
						</div>
					</details>
				)}

				{recentMessages.length > 0 && (
					<div className="red-section">
						<button
							type="button"
							className="red-section-toggle"
							aria-expanded={timelineOpen}
							onClick={() => setTimelineOpen((v) => !v)}
						>
							<span>攻防协作记录（{recentMessages.length} 条）</span>
							<span className={`chevron ${timelineOpen ? "is-open" : ""}`}>
								<ChevronIcon size={11} />
							</span>
						</button>
						<SmoothCollapse open={timelineOpen}>
							<div className="red-timeline" data-testid="redblue-timeline">
								{recentMessages.map((msg) => {
									const verdictText = renderMessageVerdict(msg.verdict);
									return (
										<div key={msg.messageId} className={`red-msg-row side-${msg.side}`}>
											<div className="red-msg-meta">
												<span className={`red-side-pill side-${msg.side}`}>
													{msg.side === "red" ? "红方" : msg.side === "blue" ? "蓝方" : "系统"}
												</span>
												{msg.beforeRevision !== undefined && msg.afterRevision !== undefined && (
													<span className="red-msg-rev">
														rev-{msg.beforeRevision} → rev-{msg.afterRevision}
													</span>
												)}
												{verdictText && <span className="red-msg-verdict">{verdictText}</span>}
												{msg.replyToFindingId && (
													<span className="red-msg-link">回应 {msg.replyToFindingId}</span>
												)}
											</div>
											<div className="red-msg-text">{msg.text}</div>
										</div>
									);
								})}
							</div>
						</SmoothCollapse>
					</div>
				)}
			</div>

			{selectedFindings.length > 0 && onFixAllFindings && (
				<div className="red-selection-bar" data-testid="redblue-selection-bar">
					<span className="red-selection-count">已选中 {selectedFindings.length} 项（可跨漏洞与优化混合勾选）</span>
					<div className="red-selection-actions">
						<button
							type="button"
							className="btn-secondary btn-xs"
							onClick={() => setSelectedFindingIds({})}
						>
							清空
						</button>
						<button
							type="button"
							className="btn-mono-primary btn-xs"
							data-testid="redblue-send-selected-btn"
							disabled={busy || blueBusy || isRunning}
							onClick={() => {
								const batch = [...selectedFindings];
								setSelectedFindingIds({});
								onFixAllFindings(batch);
							}}
						>
							<SparklesIcon size={11} />
							<span>将已选 {selectedFindings.length} 项反馈给蓝方修复/优化</span>
						</button>
					</div>
				</div>
			)}

			<form
				className="red-custom-audit-bar"
				data-testid="redblue-custom-audit-form"
				onSubmit={handleSubmitCustomAudit}
			>
				<div className="red-audit-quick-chips">
					{RED_QUICK_AUDIT_CHIPS.map((preset) => (
						<button
							key={preset}
							type="button"
							className="red-audit-chip"
							disabled={busy || isRunning || !state.hasReviewableChanges}
							onClick={() => {
								setCustomAuditText(preset);
								customAuditInputRef.current?.focus();
							}}
						>
							{preset}
						</button>
					))}
				</div>
				<div className="red-audit-input-row">
					<input
						ref={customAuditInputRef}
						type="text"
						className="red-audit-input"
						data-testid="redblue-custom-audit-input"
						value={customAuditText}
						onChange={(e) => setCustomAuditText(e.target.value)}
						placeholder="向红方补充纠察问题，如：为什么在原地骑车？"
						disabled={busy || isRunning || !state.hasReviewableChanges}
					/>
					<button
						type="submit"
						className="btn-mono-primary btn-xs red-audit-submit"
						data-testid="redblue-custom-audit-submit"
						disabled={busy || isRunning || !state.hasReviewableChanges || !customAuditText.trim()}
					>
						<SparklesIcon size={11} />
						<span>定向纠察</span>
					</button>
				</div>
			</form>
		</section>
	);
}
