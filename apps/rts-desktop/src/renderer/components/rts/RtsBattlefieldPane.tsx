import { useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "../../api.ts";
import type {
	CampaignRecord,
	CampaignSnapshot,
	CampaignStreamStatus,
	CampaignUsageSummary,
	DecisionCard,
	DesktopPreferences,
	ProviderAuthStatus,
	ProviderPreset,
	SendKeyMode,
	ThreadDiffFile,
	VaultProviderSummary,
	VerificationFinding,
	WorkspaceMountRecord,
} from "../../types.ts";
import { formatDurationMs, isDirectOpenAllowed } from "../../utils/format.ts";
import { ChevronIcon, ExternalIcon, EyeIcon, FolderIcon, MoreIcon, SendIcon } from "../Icons.tsx";
import { MarkdownView } from "../MarkdownView.tsx";
import { DecisionGatePanel } from "./DecisionGatePanel.tsx";
import { formatModuleMetrics, resolveModuleTelemetry } from "./module-telemetry-format.ts";

export interface RtsBattlefieldPaneProps {
	workspaces: WorkspaceMountRecord[];
	activeWorkspaceId?: string;
	campaign?: CampaignRecord;
	snapshot?: CampaignSnapshot | null;
	diff: ThreadDiffFile[];
	files: Array<{ path: string; size: number }>;
	battleLogs: string[];
	sectorComms: Record<string, string>;
	draftOpen: boolean;
	preferences: DesktopPreferences;
	presets: ProviderPreset[];
	authStatus: ProviderAuthStatus[];
	vaultSummary: VaultProviderSummary[];
	selectedTileId?: string;
	timelineFocus?: { moduleId: string; nonce: number } | null;
	campaignStreamStatus?: CampaignStreamStatus | null;
	sendKeyMode: SendKeyMode;
	onSelectTile: (tileId: string) => void;
	onRefreshCampaignSnapshot?: () => Promise<void>;
	onOpenDraft: (open: boolean) => void;
	onCreateAndStartCampaign: (input: {
		goal: string;
		workspaceId?: string;
		maxCostUsd: number;
		maxConcurrency: number;
		defaultProviderId: string;
		defaultModelId: string;
		requireBlueprintApproval: boolean;
		enableLlmRedCritic: boolean;
	}) => Promise<void>;
	onStartCampaign: () => Promise<void>;
	onCancelCampaign: () => Promise<void>;
	onVerifyCampaign: () => Promise<void>;
	onSendFollowUp: (text: string) => Promise<void>;
	onResolveFollowUpTurn: (
		turnId: string,
		action: "confirm_write" | "switch_to_question" | "cancel",
	) => Promise<void>;
	onResolveDecision: (decision: DecisionCard, optionId: string) => Promise<void>;
	onOpenBarracks: () => void;
	onOpenComparison: () => void;
	onOpenDiffTab: () => void;
	onOpenFilesTab: (filePath?: string) => void;
	onOpenPreviewTab: (entryPath?: string) => void;
	onOpenArenaTab: () => void;
	onOpenSettingsModels: () => void;
}

const CAMPAIGN_STATUS_ZH: Record<CampaignRecord["status"], string> = {
	draft: "待开始",
	scouting: "侦察规划中",
	awaiting_blueprint: "待批复蓝图",
	running: "推进中",
	verifying: "红蓝验审中",
	completed: "已完成",
	failed: "已暂停",
	cancelled: "已中止",
	interrupted: "重启已恢复",
};

const SECTOR_STATUS_ZH: Record<string, string> = {
	pending: "待命",
	ready: "就绪",
	active: "施工中",
	verifying: "验审中",
	damaged: "待修复",
	repairing: "修复中",
	completed: "已完成",
	failed: "未完成",
	blocked: "等待前置",
};

function formatCompactCostAndTokens(u?: CampaignUsageSummary): string {
	if (!u || u.steps === 0) return "";
	const tok = u.totalTokens >= 1000 ? `${(u.totalTokens / 1000).toFixed(1)}K` : `${u.totalTokens}`;
	return `${tok} · $${u.totalCostUsd.toFixed(4)}`;
}

function summarizeWorkerComms(raw: string | undefined, fallback: string): string {
	if (!raw || !raw.trim()) return fallback;
	const cleanLines = raw
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("```") && !l.startsWith("{") && !l.startsWith("}"));
	const picked = cleanLines[cleanLines.length - 1] ?? cleanLines[0] ?? fallback;
	return picked.length > 110 ? `${picked.slice(0, 107)}…` : picked;
}

function findingStatusLabel(status: VerificationFinding["status"]): string {
	switch (status) {
		case "repaired":
			return "已修";
		case "escalated":
			return "已保留";
		default:
			return "待修";
	}
}

export function RtsBattlefieldPane({
	workspaces,
	activeWorkspaceId,
	campaign,
	snapshot,
	diff,
	files,
	sectorComms,
	draftOpen,
	preferences,
	presets,
	authStatus,
	vaultSummary,
	selectedTileId,
	timelineFocus,
	campaignStreamStatus,
	sendKeyMode,
	onSelectTile,
	onRefreshCampaignSnapshot,
	onOpenDraft,
	onCreateAndStartCampaign,
	onStartCampaign,
	onCancelCampaign,
	onVerifyCampaign,
	onSendFollowUp,
	onResolveFollowUpTurn,
	onResolveDecision,
	onOpenBarracks,
	onOpenComparison,
	onOpenDiffTab,
	onOpenFilesTab,
	onOpenPreviewTab,
	onOpenArenaTab,
	onOpenSettingsModels,
}: RtsBattlefieldPaneProps) {
	const [goal, setGoal] = useState("");
	const [targetWorkspaceId, setTargetWorkspaceId] = useState<string>(activeWorkspaceId ?? "");
	const [providerId, setProviderId] = useState<string>(preferences.defaultMainProviderId || "deepseek");
	const [modelId, setModelId] = useState<string>(preferences.defaultMainModelId || "deepseek-chat");
	const [maxCostUsd, setMaxCostUsd] = useState<number>(1.0);
	const [maxConcurrency, setMaxConcurrency] = useState<number>(preferences.maxConcurrentSubagents || 3);
	const [requireBlueprintApproval, setRequireBlueprintApproval] = useState(false);
	const [enableLlmRedCritic, setEnableLlmRedCritic] = useState(true);
	const [submitting, setSubmitting] = useState(false);
	const [errMsg, setErrMsg] = useState<string | null>(null);

	const [followUpText, setFollowUpText] = useState("");
	const [sendingFollowUp, setSendingFollowUp] = useState(false);
	const [followUpErr, setFollowUpErr] = useState<string | null>(null);
	const [expandedSectors, setExpandedSectors] = useState<Record<string, boolean>>({});
	const [expandedP2, setExpandedP2] = useState(false);
	const [reconOpen, setReconOpen] = useState(false);
	const [moreMenuOpen, setMoreMenuOpen] = useState(false);
	const [pulsedModuleId, setPulsedModuleId] = useState<string | null>(null);

	const streamRef = useRef<HTMLDivElement | null>(null);
	const moduleRefs = useRef<Record<string, HTMLDivElement | null>>({});
	const moduleRowBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
	const lastAutoScrollKeyRef = useRef<string>("");
	const isNearBottomRef = useRef<boolean>(true);

	useEffect(() => {
		setTargetWorkspaceId(activeWorkspaceId ?? "");
	}, [activeWorkspaceId, draftOpen]);

	useEffect(() => {
		setMoreMenuOpen(false);
	}, [campaign?.id]);

	useEffect(() => {
		if (!timelineFocus?.moduleId) return;
		isNearBottomRef.current = false;
		const targetEl = moduleRefs.current[timelineFocus.moduleId];
		if (targetEl) {
			targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
			setPulsedModuleId(timelineFocus.moduleId);
			const t = window.setTimeout(() => setPulsedModuleId(null), 1600);
			return () => window.clearTimeout(t);
		}
	}, [timelineFocus]);

	const isDraftVisible = draftOpen || !campaign || !snapshot;
	const snapshotTurns = snapshot?.turns;
	const lastSnapshotTurn =
		snapshotTurns && snapshotTurns.length > 0 ? snapshotTurns[snapshotTurns.length - 1] : undefined;
	const pendingDecisionCount = snapshot?.decisions.filter((d) => d.status === "pending").length ?? 0;
	const autoScrollKey = `${campaign?.id ?? ""}:${snapshotTurns?.length ?? 0}:${lastSnapshotTurn?.turnId ?? ""}:${lastSnapshotTurn?.status ?? ""}:${lastSnapshotTurn?.assistantResponse?.length ?? 0}:${snapshot?.campaign.status ?? ""}:${pendingDecisionCount}`;

	useEffect(() => {
		if (isDraftVisible || timelineFocus) return;
		if (lastAutoScrollKeyRef.current === autoScrollKey) return;
		const frame = window.requestAnimationFrame(() => {
			if (streamRef.current) {
				streamRef.current.scrollTop = streamRef.current.scrollHeight;
				isNearBottomRef.current = true;
				lastAutoScrollKeyRef.current = autoScrollKey;
			}
		});
		return () => window.cancelAnimationFrame(frame);
	}, [autoScrollKey, isDraftVisible, timelineFocus]);

	useEffect(() => {
		if (isDraftVisible) return;
		const el = streamRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			if (isNearBottomRef.current && streamRef.current) {
				streamRef.current.scrollTop = streamRef.current.scrollHeight;
			}
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [isDraftVisible]);

	const hasKeyForSelected = useMemo(() => {
		const auth = authStatus.find((a) => a.providerId === providerId);
		const saved = vaultSummary.find((v) => v.providerId === providerId);
		return Boolean(auth?.hasRuntimeKey || auth?.hasEnvKey || saved?.hasSavedKey);
	}, [authStatus, vaultSummary, providerId]);

	const hasAnyConfiguredProvider = useMemo(
		() => authStatus.some((a) => a.hasRuntimeKey || a.hasEnvKey) || vaultSummary.some((v) => v.hasSavedKey),
		[authStatus, vaultSummary],
	);

	useEffect(() => {
		if (hasKeyForSelected || !hasAnyConfiguredProvider) return;
		const configuredPreset = presets.find((p) => {
			const auth = authStatus.find((a) => a.providerId === p.id);
			const saved = vaultSummary.find((v) => v.providerId === p.id);
			return Boolean(auth?.hasRuntimeKey || auth?.hasEnvKey || saved?.hasSavedKey);
		});
		if (configuredPreset?.models[0]) {
			setProviderId(configuredPreset.id);
			setModelId(configuredPreset.models[0].id);
			return;
		}
		const configuredCustom = vaultSummary.find((v) => {
			if (!v.isCustom || !v.modelId) return false;
			const auth = authStatus.find((a) => a.providerId === v.providerId);
			return Boolean(auth?.hasRuntimeKey || auth?.hasEnvKey || v.hasSavedKey);
		});
		if (configuredCustom?.modelId) {
			setProviderId(configuredCustom.providerId);
			setModelId(configuredCustom.modelId);
		}
	}, [hasKeyForSelected, hasAnyConfiguredProvider, presets, authStatus, vaultSummary]);

	const activeWsObj = workspaces.find((w) => w.workspaceId === targetWorkspaceId);

	if (isDraftVisible) {
		return (
			<section className="rts-pane rts-draft-pane rts-draft-minimal">
				<div className="rts-draft-center">
					<div className="rts-draft-min-head">
						<h2>新建 RTS 作战</h2>
						<span className="muted-sm">
							{activeWsObj
								? "独立沙盘副本，确认后写回原项目"
								: "当前未绑定本地目录，将在独立沙盘目录执行"}
						</span>
					</div>

					{!hasAnyConfiguredProvider ? (
						<div className="onboarding-banner" data-testid="empty-provider-onboarding" role="region" aria-label="首次使用模型配置引导">
							<div className="onboarding-banner-copy">
								<strong>尚未配置模型服务商 API 密钥</strong>
								<span>首次使用前，请先配置 DeepSeek / OpenAI / Anthropic 或自定义接口，密钥将使用本机 DPAPI 加密保存。</span>
							</div>
							<button
								type="button"
								className="btn-mono-primary btn-xs"
								data-testid="onboarding-open-models"
								onClick={onOpenSettingsModels}
							>
								配置模型密钥 →
							</button>
						</div>
					) : (
						!hasKeyForSelected && (
							<div className="composer-warn-banner">
								<span>服务商（{providerId}）尚未配置 API 密钥。</span>
								<button type="button" className="btn-link" onClick={onOpenSettingsModels}>
									去配置 →
								</button>
							</div>
						)
					)}

					{errMsg && <div className="composer-warn-banner">{errMsg}</div>}

					<div className="composer-box rts-draft-composer">
						<textarea
							rows={3}
							className="composer-textarea"
							placeholder="描述你想让团队协作完成的任务…"
							value={goal}
							onChange={(e) => setGoal(e.target.value)}
							onKeyDown={(e) => {
								const hit =
									sendKeyMode === "ctrl-enter"
										? (e.ctrlKey || e.metaKey) && e.key === "Enter"
										: e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey;
								if (hit && goal.trim() && hasKeyForSelected && !submitting) {
									e.preventDefault();
									setSubmitting(true);
									setErrMsg(null);
									void onCreateAndStartCampaign({
										goal: goal.trim(),
										workspaceId: targetWorkspaceId || undefined,
										maxCostUsd,
										maxConcurrency,
										defaultProviderId: providerId,
										defaultModelId: modelId,
										requireBlueprintApproval,
										enableLlmRedCritic,
									})
										.then(() => {
											setGoal("");
											onOpenDraft(false);
										})
										.catch((err) => setErrMsg(err instanceof Error ? err.message : String(err)))
										.finally(() => setSubmitting(false));
								}
							}}
						/>
						<div className="composer-toolbar">
							<select
								className="rts-inline-ws-select"
								value={targetWorkspaceId}
								onChange={(e) => setTargetWorkspaceId(e.target.value)}
								title="选择目标项目"
							>
								{workspaces.map((ws) => (
									<option key={ws.workspaceId} value={ws.workspaceId}>
										项目：{ws.name}
									</option>
								))}
								<option value="">独立沙盘</option>
							</select>
							<button
								type="button"
								className="btn-mono-primary btn-sm"
								disabled={submitting || !goal.trim() || !hasKeyForSelected}
								onClick={async () => {
									setSubmitting(true);
									setErrMsg(null);
									try {
										await onCreateAndStartCampaign({
											goal: goal.trim(),
											workspaceId: targetWorkspaceId || undefined,
											maxCostUsd,
											maxConcurrency,
											defaultProviderId: providerId,
											defaultModelId: modelId,
											requireBlueprintApproval,
											enableLlmRedCritic,
										});
										setGoal("");
										onOpenDraft(false);
									} catch (err) {
										setErrMsg(err instanceof Error ? err.message : String(err));
									} finally {
										setSubmitting(false);
									}
								}}
							>
								{submitting ? "部署中…" : "开始作战"}
							</button>
						</div>
					</div>

					<details className="rts-advanced-toggle">
						<summary>
							<span>
								高级设置 · {modelId} · 预算上限 ${maxCostUsd.toFixed(2)} · {maxConcurrency} 路并行
							</span>
							<button
								type="button"
								className="btn-link"
								onClick={(e) => {
									e.preventDefault();
									onOpenBarracks();
								}}
							>
								兵营编队
							</button>
						</summary>
						<div className="rts-form-grid rts-advanced-grid">
							<label className="field-block">
								<span>主模型</span>
								<select
									value={`${providerId}::${modelId}`}
									onChange={(e) => {
										const [p, m] = e.target.value.split("::");
										if (p && m) {
											setProviderId(p);
											setModelId(m);
										}
									}}
								>
									{presets.flatMap((p) =>
										p.models.map((m) => (
											<option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
												{p.name} / {m.name}
											</option>
										)),
									)}
									{vaultSummary
										.filter((v) => v.isCustom && v.modelId)
										.map((v) => (
											<option key={`${v.providerId}::${v.modelId}`} value={`${v.providerId}::${v.modelId}`}>
												{v.name || v.providerId} / {v.modelId}
											</option>
										))}
								</select>
							</label>

							<label className="field-block">
								<span>预算上限 (USD)</span>
								<select value={String(maxCostUsd)} onChange={(e) => setMaxCostUsd(Number(e.target.value))}>
									<option value="0.5">$0.50</option>
									<option value="1">$1.00（推荐）</option>
									<option value="2">$2.00</option>
									<option value="5">$5.00</option>
								</select>
							</label>

							<label className="field-block">
								<span>并发工兵数</span>
								<select
									value={String(maxConcurrency)}
									onChange={(e) => setMaxConcurrency(Math.max(1, Math.min(6, Number(e.target.value) || 3)))}
								>
									{[1, 2, 3, 4, 5, 6].map((n) => (
										<option key={n} value={n}>
											{n} 路并行
										</option>
									))}
								</select>
							</label>

							<div className="rts-draft-checks">
								<label className="rts-checkbox-row">
									<input
										type="checkbox"
										checked={requireBlueprintApproval}
										onChange={(e) => setRequireBlueprintApproval(e.target.checked)}
									/>
									<span>侦察后停下审批蓝图</span>
								</label>
								<label className="rts-checkbox-row">
									<input
										type="checkbox"
										checked={enableLlmRedCritic}
										onChange={(e) => setEnableLlmRedCritic(e.target.checked)}
									/>
									<span>开启红军模型深度验收</span>
								</label>
							</div>
						</div>
					</details>
				</div>
			</section>
		);
	}

	const isRunning = ["scouting", "awaiting_blueprint", "running", "verifying"].includes(campaign.status);
	const usage = snapshot.usage;
	const phaseUsage = snapshot.phaseUsage ?? {};
	const turnUsageMap = snapshot.turnUsage ?? {};
	const turns = snapshot.turns ?? [
		{
			turnId: `trn_${campaign.id}_1`,
			campaignId: campaign.id,
			turnIndex: 1,
			intent: "initial" as const,
			detectedIntent: "change" as const,
			text: campaign.goal,
			baseRevision: 0,
			resultRevision: campaign.revision,
			status:
				campaign.status === "completed"
					? ("completed" as const)
					: campaign.status === "failed"
						? ("failed" as const)
						: campaign.status === "cancelled"
							? ("cancelled" as const)
							: ("running" as const),
			createdAt: campaign.startedAt ?? campaign.createdAt,
			completedAt: campaign.completedAt,
		},
	];
	const latestExecutionTurnId = [...turns]
		.reverse()
		.find((t) => (t.intent === "initial" || t.intent === "change") && t.status !== "awaiting_confirmation")?.turnId;
	const hasActiveOrPendingTurn =
		isRunning || turns.some((t) => t.status === "running" || t.status === "awaiting_confirmation");

	const blockingFindings = snapshot.findings.filter((f) => f.severity === "P0" || f.severity === "P1");
	const p2Findings = snapshot.findings.filter((f) => f.severity === "P2");
	const openBlockingCount = blockingFindings.filter((f) => f.status === "open").length;

	// Strict Session Deliverables: never display untouched old directory HTMLs as this session's output.
	const diffPathSet = new Set(diff.filter((d) => d.status !== "deleted").map((d) => d.path));
	const writeRootSet = new Set(
		snapshot.sectors.flatMap((s) => s.writeRoots.map((w) => w.replace(/\\/g, "/").replace(/^\.\//, "").trim())),
	);
	const sessionDeliverables =
		campaign.source?.kind === "mount"
			? files.filter(
					(f) =>
						f.path !== ".rts-campaign.json" &&
						(diffPathSet.has(f.path) || (campaign.revision > 0 && writeRootSet.has(f.path))),
				)
			: files.filter((f) => f.path !== ".rts-campaign.json");

	const submitFollowUp = async () => {
		const trimmed = followUpText.trim();
		if (!trimmed || sendingFollowUp || hasActiveOrPendingTurn) return;
		setSendingFollowUp(true);
		setFollowUpErr(null);
		try {
			await onSendFollowUp(trimmed);
			setFollowUpText("");
		} catch (err) {
			setFollowUpErr(err instanceof Error ? err.message : String(err));
		} finally {
			setSendingFollowUp(false);
		}
	};

	const renderExecutionTimeline = () => (
		<div className="rts-steps-timeline">
			<div className="rts-steps-card">
				{/* Recon Step Row */}
				<div
					ref={(el) => {
						moduleRefs.current.__hq__ = el;
					}}
					className={`rts-step-row ${selectedTileId === "__hq__" ? "is-selected" : ""} ${pulsedModuleId === "__hq__" ? "is-pulse-highlight" : ""}`}
				>
					<div className="rts-step-main" onClick={() => onSelectTile("__hq__")}>
						<span className="rts-mod-dot is-blue" />
						<span className="rts-step-title">
							侦察规划
							{snapshot.sectors.length > 0 ? ` · ${snapshot.sectors.length} 个模块` : ""}
						</span>
						<span className="rts-step-whisper">{formatCompactCostAndTokens(phaseUsage.recon)}</span>
						{sectorComms.recon && (
							<button
								type="button"
								className="btn-link"
								onClick={(e) => {
									e.stopPropagation();
									setReconOpen((v) => !v);
								}}
							>
								<ChevronIcon size={12} className={reconOpen ? "rot-90" : ""} />
							</button>
						)}
					</div>
					{reconOpen && sectorComms.recon && (
						<div className="rts-step-detail">
							<MarkdownView content={sectorComms.recon} />
						</div>
					)}
				</div>

				{/* Compact Module Rows (1 row per sector, keyboard + map synchronized) */}
				{snapshot.sectors.map((sec, secIndex) => {
					const mod = resolveModuleTelemetry(snapshot, sec);
					const metrics = formatModuleMetrics(mod);
					const rawComms = sectorComms[sec.sectorId];
					const isOpen = Boolean(expandedSectors[sec.sectorId]);
					const isSelected =
						selectedTileId === sec.sectorId ||
						(snapshot?.projectBuildings ?? []).some((b) => {
							if (b.buildingId !== selectedTileId) return false;
							const bPaths = [b.primaryPath, ...b.paths].map((p) =>
								p.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase(),
							);
							return sec.writeRoots.some((root) => {
								const w = root.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase();
								return w !== "." && bPaths.some((bp) => bp === w || bp.startsWith(`${w}/`) || w.startsWith(`${bp}/`));
							});
						});
					const dotCls =
						sec.status === "completed"
							? "is-ok"
							: sec.status === "damaged" || sec.status === "failed"
								? "is-danger"
								: sec.status === "repairing" || sec.status === "verifying"
									? "is-warn"
									: "is-blue";
					const handleModuleRowKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
						if (snapshot.sectors.length === 0) return;
						if (e.key === "ArrowDown" || e.key === "ArrowUp") {
							e.preventDefault();
							const offset = e.key === "ArrowDown" ? 1 : -1;
							const target = snapshot.sectors[(secIndex + offset + snapshot.sectors.length) % snapshot.sectors.length];
							if (target) {
								onSelectTile(target.sectorId);
								moduleRowBtnRefs.current[target.sectorId]?.focus();
							}
						}
					};
					return (
						<div
							key={sec.sectorId}
							ref={(el) => {
								moduleRefs.current[sec.sectorId] = el;
							}}
							className={`rts-step-row ${isSelected ? "is-selected" : ""} ${pulsedModuleId === sec.sectorId ? "is-pulse-highlight" : ""}`}
						>
							<div className="rts-step-main">
								<button
									type="button"
									ref={(el) => {
										moduleRowBtnRefs.current[sec.sectorId] = el;
									}}
									className="rts-step-select-btn"
									data-module-row={sec.sectorId}
									aria-pressed={isSelected}
									onClick={() => onSelectTile(sec.sectorId)}
									onKeyDown={handleModuleRowKeyDown}
								>
									<span className={`rts-mod-dot ${dotCls}`} />
									<span className="rts-step-title">
										{sec.name}
										<span className="rts-step-sub-state"> · {SECTOR_STATUS_ZH[sec.status] ?? sec.status}</span>
									</span>
									{mod.bugsFound > 0 && (
										<span className={`rts-mod-bug-pill ${mod.bugsRepaired < mod.bugsFound ? "is-open" : "is-fixed"}`}>
											缺陷 {mod.bugsFound}/{mod.bugsRepaired} 修
										</span>
									)}
									<span className="rts-step-whisper">{metrics.compactRowMetricText}</span>
								</button>
								<button
									type="button"
									className="btn-link"
									onClick={(e) => {
										e.stopPropagation();
										setExpandedSectors((prev) => ({ ...prev, [sec.sectorId]: !prev[sec.sectorId] }));
									}}
									title="展开模块详情"
								>
									<ChevronIcon size={12} className={isOpen ? "rot-90" : ""} />
								</button>
							</div>
							{sec.lastError && <div className="rts-mod-err">{sec.lastError}</div>}
							{isOpen && (
								<div className="rts-step-detail">
									<div className="muted-sm">
										写入边界：{sec.writeRoots.join(", ") || "-"} · 摘要：{summarizeWorkerComms(rawComms, sec.objective)}
									</div>
									{rawComms && <MarkdownView content={rawComms} />}
								</div>
							)}
						</div>
					);
				})}

				{/* Red-Team Review & Repair Section (only when active or findings exist) */}
				{(campaign.status === "verifying" || blockingFindings.length > 0 || p2Findings.length > 0) && (
					<div
						ref={(el) => {
							moduleRefs.current.__red__ = el;
						}}
						className={`rts-step-row ${selectedTileId === "__red__" ? "is-selected" : ""} ${pulsedModuleId === "__red__" ? "is-pulse-highlight" : ""}`}
					>
						<div className="rts-step-main" onClick={() => onSelectTile("__red__")}>
							<span className={`rts-mod-dot ${openBlockingCount > 0 ? "is-danger" : "is-ok"}`} />
							<span className="rts-step-title">
								红蓝验审
								{blockingFindings.length > 0
									? ` · ${blockingFindings.length} 项重点问题`
									: campaign.status === "verifying"
										? " · 检查中…"
										: " · 已通过"}
							</span>
							<span className="rts-step-whisper">
								{formatCompactCostAndTokens(phaseUsage.red_review)}
							</span>
						</div>

						{blockingFindings.length > 0 && (
							<div className="rts-findings-minimal">
								{blockingFindings.map((f) => {
									const verifiedPass = f.status === "repaired" && campaign.status === "completed" && openBlockingCount === 0;
									return (
										<div key={f.findingId} className={`rts-finding-line is-${f.status}`}>
											<div className="rts-finding-line-top">
												<span className={`rts-sev-tag is-${f.severity.toLowerCase()}`}>{f.severity}</span>
												<code className="rts-p1-loc">
													{f.filePath}
													{f.lineStart ? `:${f.lineStart}` : ""}
												</code>
												<span className="rts-finding-line-summary">
													{f.summary}
													{verifiedPass && f.verifierCmd ? ` (${f.verifierCmd} 通过)` : ""}
												</span>
												<span className={`rts-finding-st is-${f.status}`}>
													{verifiedPass ? `已修 · rev-${campaign.revision} 复检通过` : findingStatusLabel(f.status)}
												</span>
											</div>
											{f.evidence && (
												<details className="rts-p1-evidence">
													<summary>详情</summary>
													<pre>{f.evidence}</pre>
												</details>
											)}
										</div>
									);
								})}
							</div>
						)}

						{p2Findings.length > 0 && (
							<div className="rts-p2-minimal">
								<button type="button" className="btn-link" onClick={() => setExpandedP2((v) => !v)}>
									<ChevronIcon size={11} className={expandedP2 ? "rot-90" : ""} />
									<span>{expandedP2 ? "收起优化建议" : `还有 ${p2Findings.length} 条轻微建议`}</span>
								</button>
								{expandedP2 && (
									<div className="rts-p2-list">
										{p2Findings.map((f) => (
											<div key={f.findingId} className="rts-p2-item">
												<span className="rts-p2-file">
													{f.filePath}
													{f.lineStart ? `:${f.lineStart}` : ""}
												</span>
												<span className="rts-p2-summary">{f.summary}</span>
											</div>
										))}
									</div>
								)}
							</div>
						)}
					</div>
				)}
			</div>

			{/* Whisper 1-Line Collapsible Summary */}
			{usage && usage.steps > 0 && (
				<details className="rts-whisper-metrics">
					<summary>
						<span>
							{usage.steps} 步 · {usage.totalTokens.toLocaleString()} tok · ${usage.totalCostUsd.toFixed(4)} · 缓存{" "}
							{usage.cacheHitPct.toFixed(0)}%
							{usage.wallDurationMs ? ` · ${formatDurationMs(usage.wallDurationMs)}` : ""}
						</span>
					</summary>
					<div className="rts-whisper-detail">
						{phaseUsage.recon && <span>侦察 ${phaseUsage.recon.totalCostUsd.toFixed(4)}</span>}
						{phaseUsage.build && <span>构建 ${phaseUsage.build.totalCostUsd.toFixed(4)}</span>}
						{phaseUsage.red_review && <span>验审 ${phaseUsage.red_review.totalCostUsd.toFixed(4)}</span>}
						{phaseUsage.repair && <span>修复 ${phaseUsage.repair.totalCostUsd.toFixed(4)}</span>}
						{snapshot.fog.turnsMeasured > 0 && (
							<span>
								{snapshot.fog.netSavedEstimatedTokens >= 0
									? `迷雾省流 +${snapshot.fog.netSavedEstimatedTokens.toLocaleString()} tok (${snapshot.fog.netSavingsPct.toFixed(1)}%)`
									: `迷雾净增 +${Math.abs(snapshot.fog.netSavedEstimatedTokens).toLocaleString()} tok`}
							</span>
						)}
					</div>
				</details>
			)}

			{/* Strictly Session-Scoped Deliverables */}
			{sessionDeliverables.length > 0 && (
				<div className="rts-deliverable-minimal">
					<div className="rts-deliverable-min-head">
						<span className="rts-deliv-label">
							本轮交付 · rev-{campaign.revision}
						</span>
						{campaign.source?.kind === "mount" && diff.length > 0 && !isRunning && (
							<button type="button" className="btn-mono-primary btn-xs" onClick={onOpenDiffTab}>
								写回原项目 ({diff.length})
							</button>
						)}
					</div>
					<div className="rts-deliverable-min-list">
						{sessionDeliverables.slice(0, 6).map((f) => {
							const isHtml = /\.(?:html?|svg)$/i.test(f.path);
							const directOk = isDirectOpenAllowed(f.path);
							return (
								<div key={f.path} className="rts-deliv-row">
									<button
										type="button"
										className="rts-deliv-link"
										onClick={() => (isHtml ? onOpenPreviewTab(f.path) : onOpenFilesTab(f.path))}
										title={isHtml ? "点击预览网页效果" : "点击查看源码"}
									>
										<EyeIcon size={13} />
										<span className="rts-deliv-name">{f.path}</span>
										<span className="muted-sm">{(f.size / 1024).toFixed(1)} KB</span>
									</button>
									<div className="rts-deliv-tools">
										{isHtml && (
											<button
												type="button"
												className="icon-btn-tiny"
												onClick={() => onOpenFilesTab(f.path)}
												title="查看源码"
											>
												源码
											</button>
										)}
										{directOk && (
											<button
												type="button"
												className="icon-btn-tiny"
												onClick={() =>
													void desktopApi.openLocalFile({ path: f.path, campaignId: campaign.id })
												}
												title="用系统默认程序打开"
											>
												<ExternalIcon size={12} />
											</button>
										)}
										<button
											type="button"
											className="icon-btn-tiny"
											onClick={() =>
												void desktopApi.revealInExplorer({ path: f.path, campaignId: campaign.id })
											}
											title="在文件夹中定位"
										>
											<FolderIcon size={12} />
										</button>
									</div>
								</div>
							);
						})}
					</div>
				</div>
			)}
		</div>
	);

	return (
		<section className="rts-pane rts-conversation-pane">
			{/* Single Calm Header Line */}
			<header className="rts-conv-head rts-conv-head-min">
				<div className="rts-conv-title-row">
					<span className={`status-dot rts-dot-${campaign.status}`} />
					<h2 className="rts-conv-goal" title={campaign.goal}>
						{workspaces.find(
							(w) =>
								w.workspaceId === (campaign.source?.kind === "mount" ? campaign.source.workspaceId : campaign.workspaceId),
						)?.name ?? "RTS 作战"}
						{" · rev-"}
						{campaign.revision}
					</h2>
					<span className="rts-head-state-muted">{CAMPAIGN_STATUS_ZH[campaign.status]}</span>
				</div>
				<div className="rts-hud-actions">
					{isRunning ? (
						<button type="button" className="btn-danger-ghost btn-xs" onClick={() => void onCancelCampaign()}>
							中止
						</button>
					) : (
						(campaign.status === "draft" || campaign.status === "failed" || campaign.status === "cancelled") && (
							<button type="button" className="btn-mono-primary btn-xs" onClick={() => void onStartCampaign()}>
								{campaign.status === "draft" ? "开始出击" : "重新推进"}
							</button>
						)
					)}
					<div className="rts-more-wrap">
						<button
							type="button"
							className="icon-btn-tiny"
							onClick={() => setMoreMenuOpen((v) => !v)}
							title="更多工具"
						>
							<MoreIcon size={14} />
						</button>
						{moreMenuOpen && (
							<div className="rts-more-popover">
								{!isRunning && snapshot.sectors.length > 0 && (
									<button
										type="button"
										onClick={() => {
											setMoreMenuOpen(false);
											void onVerifyCampaign();
										}}
									>
										红蓝复检
									</button>
								)}
								<button
									type="button"
									onClick={() => {
										setMoreMenuOpen(false);
										onOpenArenaTab();
									}}
								>
									终端与验审日志
								</button>
								<button
									type="button"
									onClick={() => {
										setMoreMenuOpen(false);
										onOpenComparison();
									}}
								>
									对比普通对话
								</button>
								<button
									type="button"
									onClick={() => {
										setMoreMenuOpen(false);
										onOpenBarracks();
									}}
								>
									兵营编队
								</button>
							</div>
						)}
					</div>
				</div>
			</header>

			{campaignStreamStatus &&
				campaignStreamStatus.campaignId === campaign.id &&
				campaignStreamStatus.status !== "live" && (
					<div className="stream-status-banner rts-stream-banner" data-testid="rts-stream-status" role="status" aria-live="polite">
						<span>
							{campaignStreamStatus.status === "reconnecting"
								? `作战事件流已断开，正在重连（第 ${campaignStreamStatus.attempt ?? 1} 次）…`
								: `检测到战役状态游标需重新同步（${campaignStreamStatus.reason ?? "snapshot"}），正在恢复最新快照…`}
						</span>
						{onRefreshCampaignSnapshot && (
							<button
								type="button"
								className="btn-secondary btn-xs"
								onClick={() => void onRefreshCampaignSnapshot()}
							>
								立即同步
							</button>
						)}
					</div>
				)}

			{campaign.status === "failed" && campaign.errorMessage && (
				<div className="rts-error-banner" role="alert">
					<span className="rts-error-banner-text">
						<strong>已暂停：</strong>
						{campaign.errorMessage}
					</span>
					<button type="button" className="btn-secondary btn-xs" onClick={() => void onStartCampaign()}>
						继续 / 重试
					</button>
				</div>
			)}

			<div
				ref={streamRef}
				className="rts-conv-stream"
				onScroll={(e) => {
					const el = e.currentTarget;
					isNearBottomRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 72;
				}}
			>
				{turns.map((turn) => {
					const showFullModules = turn.turnId === latestExecutionTurnId;
					return (
						<div key={turn.turnId} className="rts-turn-block">
							<div className="msg-user-wrap">
								<div className="msg-user-bubble">{turn.text}</div>
							</div>

							{turn.status === "awaiting_confirmation" && (
								<div className="rts-confirm-card">
									<div className="rts-confirm-head">
										<strong>准备按需求修改工作区文件（基于 rev-{turn.baseRevision}）</strong>
									</div>
									<p className="muted-sm">确认后将派遣工兵安全修改并复检；如果只是想询问，可点右侧切换为只读分析。</p>
									<div className="rts-confirm-actions">
										<button
											type="button"
											className="btn-mono-primary btn-sm"
											onClick={() => void onResolveFollowUpTurn(turn.turnId, "confirm_write")}
										>
											确认开始修改
										</button>
										<button
											type="button"
											className="btn-secondary btn-sm"
											onClick={() => void onResolveFollowUpTurn(turn.turnId, "switch_to_question")}
										>
											仅作只读分析
										</button>
										<button
											type="button"
											className="btn-danger-ghost btn-sm"
											onClick={() => void onResolveFollowUpTurn(turn.turnId, "cancel")}
										>
											取消
										</button>
									</div>
								</div>
							)}

							{turn.intent === "question" && turn.status !== "awaiting_confirmation" && (
								<div className="rts-qa-card">
									<div className="rts-qa-head">
										<span className="muted-sm">只读回答 · 基于 rev-{turn.baseRevision}</span>
										{(() => {
											const questionCount = turns.filter((t) => t.intent === "question").length;
											const qaUsage = turnUsageMap[turn.turnId] ?? (questionCount <= 1 ? phaseUsage.qa : undefined);
											return qaUsage ? (
												<span className="rts-mod-metrics">{formatCompactCostAndTokens(qaUsage)}</span>
											) : null;
										})()}
									</div>
									{turn.errorMessage ? (
										<div className="rts-mod-err">{turn.errorMessage}</div>
									) : (
										<MarkdownView
											content={
												turn.assistantResponse ||
												sectorComms[turn.turnId] ||
												(turn.status === "running" ? "正在分析中…" : "暂无正文。")
											}
										/>
									)}
								</div>
							)}

							{(turn.intent === "initial" || turn.intent === "change") &&
								turn.status !== "awaiting_confirmation" && (
									<>
										{showFullModules ? (
											<>
												{turn.assistantResponse && (
													<div className="rts-qa-card">
														<MarkdownView content={turn.assistantResponse} />
													</div>
												)}
												<details
													className="trace-collapse"
													open={isRunning || turn.status === "running"}
												>
													<summary className="trace-summary">
														<span>
															执行细节 · {snapshot.sectors.length} 个模块 · rev-{turn.resultRevision ?? campaign.revision}
														</span>
														<span className="trace-summary-right">
															<span>
																{turn.status === "running"
																	? "运行中"
																	: turn.status === "completed"
																		? "已完成"
																		: turn.status}
															</span>
														</span>
													</summary>
													<div className="trace-body">{renderExecutionTimeline()}</div>
												</details>
											</>
										) : (
											<div className="rts-turn-collapsed-card">
												<span>
													第 {turn.turnIndex} 轮（rev-{turn.resultRevision ?? turn.baseRevision}）：
													{turn.assistantResponse || "已完成前置构建。"}
												</span>
											</div>
										)}
									</>
								)}
						</div>
					);
				})}

				<DecisionGatePanel decisions={snapshot.decisions} onResolve={onResolveDecision} />
			</div>

			<div className="composer-wrap">
				{followUpErr && <div className="composer-warn-banner">{followUpErr}</div>}
				<div className="composer-box">
					<textarea
						rows={2}
						className="composer-textarea"
						placeholder={
							hasActiveOrPendingTurn
								? "等待当前操作或确认完成后可继续输入…"
								: "继续追问或补充修改需求（改文件前会先让你确认）…"
						}
						value={followUpText}
						disabled={hasActiveOrPendingTurn || sendingFollowUp}
						onChange={(e) => setFollowUpText(e.target.value)}
						onKeyDown={(e) => {
							const shouldSend =
								sendKeyMode === "ctrl-enter"
									? (e.ctrlKey || e.metaKey) && e.key === "Enter"
									: e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey;
							if (shouldSend) {
								e.preventDefault();
								void submitFollowUp();
							}
						}}
					/>
					<div className="composer-toolbar">
						<span className="muted-sm">
							{sendKeyMode === "ctrl-enter" ? "Ctrl+Enter 发送" : "Enter 发送"}
						</span>
						<button
							type="button"
							className="btn-send"
							disabled={!followUpText.trim() || hasActiveOrPendingTurn || sendingFollowUp}
							onClick={() => void submitFollowUp()}
							title="发送"
						>
							<SendIcon size={15} />
						</button>
					</div>
				</div>
			</div>
		</section>
	);
}
