import { useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "../../api.ts";
import type {
	BattlefieldUnitState,
	CampaignApplyConflict,
	CampaignApplyResult,
	CampaignMountRevisionRecord,
	CampaignRecord,
	CampaignRollbackPreview,
	CampaignRollbackReceipt,
	CampaignSnapshot,
	PendingCampaignMountConflictRecord,
	PreviewState,
	ProjectBuildingRecord,
	SectorBlueprint,
	ThreadDiffFile,
} from "../../types.ts";
import { formatDurationMs, isDirectOpenAllowed } from "../../utils/format.ts";
import { CodeIcon, DiffIcon, ExternalIcon, EyeIcon, FolderIcon, LayersIcon, TerminalIcon } from "../Icons.tsx";
import { highlightCodeNodes } from "../MarkdownView.tsx";
import { formatModuleMetrics, resolveModuleTelemetry } from "./module-telemetry-format.ts";

export type RtsWorkbenchTab = "battlefield" | "diff" | "files" | "preview" | "arena";

interface RtsWorkbenchProps {
	workspaceName?: string;
	projectBuildings?: ProjectBuildingRecord[];
	campaign?: CampaignRecord;
	snapshot?: CampaignSnapshot | null;
	selectedTileId?: string;
	focusedFileRequest?: { path: string; nonce: number } | null;
	diff: ThreadDiffFile[];
	files: Array<{ path: string; size: number }>;
	sectorComms: Record<string, string>;
	preview?: PreviewState;
	activeTab: RtsWorkbenchTab;
	expandedCanvas?: boolean;
	applyState: {
		busy?: boolean;
		error?: string | null;
		conflicts?: CampaignApplyConflict[];
		appliedResult?: CampaignApplyResult | null;
	};
	mountRevisions?: CampaignMountRevisionRecord[];
	pendingMountConflicts?: PendingCampaignMountConflictRecord[];
	onToggleExpandedCanvas?: () => void;
	onSelectTile: (tileId: string) => void;
	onFocusTimelineModule: (moduleId: string) => void;
	onSelectTab: (tab: RtsWorkbenchTab) => void;
	onCloseDrawer?: () => void;
	onApply: (force: boolean, selectedPaths?: string[]) => Promise<void>;
	onPreviewRollback?: (firstRevisionId: string | number) => Promise<CampaignRollbackPreview>;
	onConfirmRollback?: (previewId: string) => Promise<CampaignRollbackReceipt>;
	onResolveMountConflict?: (opId: string) => Promise<void>;
	onRefreshFiles: () => Promise<void>;
	onStartPreview: (entryPath?: string) => Promise<void>;
	onStopPreview: () => Promise<void>;
}

const ROLLBACK_BLOCK_REASON_ZH: Record<string, string> = {
	external_edit: "目标文件在写回后被外部修改，已阻止回退覆盖",
	stale_head: "工作区回退基线已发生变化，请重新生成预览",
	pending_conflict: "存在未解决的挂载恢复冲突，需先处理锁定状态",
	missing_coverage: "历史版本缺少完整回退前置基线，无法自动安全逆转",
	unsafe_path: "目标路径越界或命中使用中的受保护目录",
	campaign_busy: "战役仍在执行或验审中，请等待结束后再回退",
	not_found: "未找到对应的写回版本记录",
};

const ROLLBACK_ACTION_ZH: Record<string, string> = {
	restore: "恢复写回前原内容",
	delete: "删除本版本新建文件",
	recreate: "重建曾被删除的文件",
};

const CONFLICT_REASON_ZH: Record<CampaignApplyConflict["reason"], string> = {
	modified_externally: "目标项目中的该文件在战役期间已被外部修改",
	deleted_externally: "目标项目中的该文件已被外部删除",
	created_externally: "目标项目中已存在同名外部新建文件",
	skipped_source_path: "不可强制覆盖：此路径属于种子阶段跳过的大体积二进制或忽略目录",
	type_collision: "不可强制覆盖：文件与目录类型冲突",
	symlink_blocked: "不可强制覆盖：检测到符号链接越界风险",
};

function sectorMatchesBuilding(sec: SectorBlueprint, b: ProjectBuildingRecord): boolean {
	const normWrite = sec.writeRoots
		.map((r) => r.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase())
		.filter(Boolean);
	const bPaths = [b.primaryPath, ...b.paths].map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase());
	return normWrite.some(
		(w) => w !== "." && bPaths.some((bp) => bp === w || bp.startsWith(`${w}/`) || w.startsWith(`${bp}/`)),
	);
}

export function RtsWorkbench({
	workspaceName,
	projectBuildings = [],
	campaign,
	snapshot,
	selectedTileId,
	focusedFileRequest,
	diff,
	files,
	preview,
	activeTab,
	expandedCanvas = false,
	applyState,
	mountRevisions = [],
	pendingMountConflicts = [],
	onToggleExpandedCanvas,
	onSelectTile,
	onFocusTimelineModule,
	onSelectTab,
	onCloseDrawer,
	onApply,
	onPreviewRollback,
	onConfirmRollback,
	onResolveMountConflict,
	onRefreshFiles,
	onStartPreview,
	onStopPreview,
}: RtsWorkbenchProps) {
	const [selectedApplyPaths, setSelectedApplyPaths] = useState<Record<string, boolean>>({});
	const [selectedFilePath, setSelectedFilePath] = useState<string>("");
	const [filesScope, setFilesScope] = useState<"session" | "all">("session");
	const [fileContent, setFileContent] = useState<string>("");
	const [fileLoading, setFileLoading] = useState(false);
	const [selectedStreamId, setSelectedStreamId] = useState<string>("");
	const [selectedPreviewPath, setSelectedPreviewPath] = useState<string>("");
	const [logText, setLogText] = useState<string>("");
	const [rollbackDialog, setRollbackDialog] = useState<{
		applyId: string;
		loading: boolean;
		executing: boolean;
		preview: CampaignRollbackPreview | null;
		error: string | null;
	} | null>(null);
	const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);
	const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null);

	const buildings = snapshot?.projectBuildings ?? projectBuildings;
	const sectors = snapshot?.sectors ?? [];

	const visibleAllFiles = useMemo(() => files.filter((f) => f.path !== ".rts-campaign.json"), [files]);

	const sessionFileSet = useMemo(() => {
		const set = new Set<string>();
		for (const d of diff) {
			if (d.status !== "deleted") set.add(d.path);
		}
		if (campaign && (campaign.source?.kind !== "mount" || campaign.revision > 0)) {
			for (const sec of sectors) {
				for (const wr of sec.writeRoots) {
					const clean = wr.replace(/\\/g, "/").replace(/^\.\//, "").trim();
					if (clean && clean !== ".") set.add(clean);
				}
			}
		}
		return set;
	}, [diff, sectors, campaign]);

	const sessionFiles = useMemo(
		() => visibleAllFiles.filter((f) => sessionFileSet.has(f.path)),
		[visibleAllFiles, sessionFileSet],
	);

	const displayedFiles =
		campaign?.source?.kind === "mount" && filesScope === "session" ? sessionFiles : visibleAllFiles;

	useEffect(() => {
		setSelectedFilePath("");
		setFileContent("");
		setSelectedPreviewPath("");
		setFilesScope("session");
		setRollbackDialog(null);
		setRollbackNotice(null);
	}, [campaign?.id]);

	useEffect(() => {
		const next: Record<string, boolean> = {};
		for (const d of diff) {
			next[d.path] = true;
		}
		setSelectedApplyPaths(next);
	}, [diff]);

	const appliedFocusNonceRef = useRef<number | null>(null);
	useEffect(() => {
		if (!focusedFileRequest) return;
		if (appliedFocusNonceRef.current === focusedFileRequest.nonce) return;
		if (visibleAllFiles.some((f) => f.path === focusedFileRequest.path)) {
			appliedFocusNonceRef.current = focusedFileRequest.nonce;
			if (!sessionFileSet.has(focusedFileRequest.path)) {
				setFilesScope("all");
			}
			setSelectedFilePath(focusedFileRequest.path);
		}
	}, [focusedFileRequest, visibleAllFiles, sessionFileSet]);

	useEffect(() => {
		if (!campaign || displayedFiles.length === 0) {
			setSelectedFilePath("");
			setFileContent("");
			return;
		}
		setSelectedFilePath((current) => {
			if (current && displayedFiles.some((f) => f.path === current)) {
				return current;
			}
			// Auto-select only from this session's deliverables, never untouched baseline HTMLs.
			if (sessionFiles.length > 0) {
				return sessionFiles.find((f) => /\.html?$/i.test(f.path))?.path ?? sessionFiles[0].path;
			}
			return "";
		});
	}, [campaign?.id, displayedFiles, sessionFiles]);

	useEffect(() => {
		if (!campaign || !selectedFilePath) return;
		let alive = true;
		setFileLoading(true);
		void desktopApi
			.readCampaignFile(campaign.id, selectedFilePath)
			.then((res) => {
				if (alive) setFileContent(res.content);
			})
			.catch((err) => {
				if (alive) setFileContent(`无法读取文件: ${err instanceof Error ? err.message : String(err)}`);
			})
			.finally(() => {
				if (alive) setFileLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [campaign?.id, selectedFilePath]);

	const streamIds = snapshot?.streamIds ?? [];
	useEffect(() => {
		if (streamIds.length === 0) {
			setSelectedStreamId("");
			setLogText("");
			return;
		}
		if (!selectedStreamId || !streamIds.includes(selectedStreamId)) {
			setSelectedStreamId(streamIds[streamIds.length - 1]);
		}
	}, [streamIds, selectedStreamId]);

	useEffect(() => {
		if (!campaign || !selectedStreamId || activeTab !== "arena") return;
		let alive = true;
		void desktopApi
			.readCampaignLogs(campaign.id, selectedStreamId, 0, 131_072)
			.then((chunk) => {
				if (alive) setLogText(chunk.text);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [campaign?.id, selectedStreamId, activeTab, snapshot?.lastSeq]);

	// Standalone project campus view when opened before/without an active campaign
	const selectedBuilding = useMemo(
		() => buildings.find((b) => b.buildingId === selectedTileId),
		[buildings, selectedTileId],
	);

	if (!campaign || !snapshot) {
		return (
			<aside className="workbench">
				<div className="wb-tabs">
					<div className="wb-tab is-active">
						<LayersIcon size={13} />
						<span>{workspaceName ? `${workspaceName} · 模块与文件` : "模块与文件"}</span>
					</div>
					{onCloseDrawer && (
						<button type="button" className="btn-link wb-drawer-close" onClick={onCloseDrawer}>
							收起
						</button>
					)}
				</div>
				<div className="wb-body">
					<div className="wb-battlefield-tab">
						<div className="wb-module-directory">
							<div className="wb-module-directory-head">
								<strong>已记录项目模块</strong>
								<span>{buildings.length} 项</span>
							</div>
							{buildings.length === 0 ? (
								<div className="wb-empty-state">当前工作区尚未记录模块文件。</div>
							) : (
								<div className="wb-module-list">
									{buildings.map((b) => (
										<button
											key={b.buildingId}
											type="button"
											className={`wb-module-row ${selectedTileId === b.buildingId ? "is-selected" : ""}`}
											onClick={() => onSelectTile(b.buildingId)}
										>
											<span className="wb-module-title">{b.label}</span>
											<code className="wb-module-path">{b.primaryPath}</code>
											<span className="wb-module-meta">rev-{b.lastRevision}</span>
										</button>
									))}
								</div>
							)}
						</div>
						{selectedBuilding && (
							<div className="wb-inspector-card">
								<div className="wb-sector-head">
									<div>
										<div className="wb-sector-title">{selectedBuilding.label}</div>
										<div className="wb-sector-id">
											{selectedBuilding.primaryPath} · 累计 {selectedBuilding.revisionHistory.length} 次会话修订
										</div>
									</div>
								</div>
								<div className="wb-sector-stats">
									<span>类型 {selectedBuilding.kind}</span>
									<span>最近版次 rev-{selectedBuilding.lastRevision}</span>
								</div>
							</div>
						)}
					</div>
				</div>
			</aside>
		);
	}

	const matchedBuildingSector = selectedBuilding
		? sectors.find((s) => sectorMatchesBuilding(s, selectedBuilding))
		: undefined;
	const selectedSector =
		sectors.find((s) => s.sectorId === selectedTileId) ??
		matchedBuildingSector ??
		(selectedTileId !== "__red__" && selectedTileId !== "__hq__" && !selectedBuilding ? sectors[0] : undefined);
	const selectedModuleTelemetry = selectedSector ? resolveModuleTelemetry(snapshot, selectedSector) : undefined;
	const selectedModuleMetrics = selectedModuleTelemetry ? formatModuleMetrics(selectedModuleTelemetry) : undefined;
	const phaseUsage = snapshot.phaseUsage ?? {};
	void expandedCanvas;
	void onToggleExpandedCanvas;
	const unitsCount = snapshot.units?.length ?? 0;

	const sessionHtmlFiles = sessionFiles.filter((f) => /\.(?:html?|svg)$/i.test(f.path)).map((f) => f.path);
	const allHtmlFiles = visibleAllFiles.filter((f) => /\.(?:html?|svg)$/i.test(f.path)).map((f) => f.path);
	const previewEntry =
		preview?.entryPath ??
		(selectedPreviewPath && allHtmlFiles.includes(selectedPreviewPath) ? selectedPreviewPath : undefined) ??
		sessionHtmlFiles[0] ??
		"";
	const previewIsSessionOwned = Boolean(previewEntry && sessionFileSet.has(previewEntry));

	const chosenPaths = diff.filter((d) => selectedApplyPaths[d.path]).map((d) => d.path);
	const canApplyMount =
		campaign.source?.kind === "mount" &&
		chosenPaths.length > 0 &&
		!["scouting", "awaiting_blueprint", "running", "verifying"].includes(campaign.status);
	const allConflictsForceable = Boolean(
		applyState.conflicts && applyState.conflicts.length > 0 && applyState.conflicts.every((c) => c.forceable),
	);

	const inspectedFindings = snapshot.findings.filter((f) =>
		selectedSector ? f.sectorId === selectedSector.sectorId : selectedTileId === "__red__" ? true : false,
	);
	const inspectedOpenBugs = inspectedFindings.filter((f) => f.status === "open").length;
	const inspectedRepaired = inspectedFindings.filter((f) => f.status === "repaired").length;

	const showInspector = Boolean(
		selectedSector || selectedBuilding || selectedTileId === "__red__" || selectedTileId === "__hq__",
	);

	const openRollbackModal = async (applyId: string) => {
		if (!onPreviewRollback) return;
		setRollbackNotice(null);
		setRollbackDialog({ applyId, loading: true, executing: false, preview: null, error: null });
		try {
			const previewRes = await onPreviewRollback(applyId);
			setRollbackDialog((cur) =>
				cur && cur.applyId === applyId ? { ...cur, loading: false, preview: previewRes } : cur,
			);
		} catch (err) {
			setRollbackDialog((cur) =>
				cur && cur.applyId === applyId
					? { ...cur, loading: false, error: err instanceof Error ? err.message : String(err) }
					: cur,
			);
		}
	};

	const executeRollback = async () => {
		if (!rollbackDialog || !onConfirmRollback || rollbackDialog.preview?.kind !== "ready") return;
		const previewId = rollbackDialog.preview.previewId;
		setRollbackDialog((cur) => (cur ? { ...cur, executing: true, error: null } : cur));
		try {
			const receipt = await onConfirmRollback(previewId);
			setRollbackDialog(null);
			setRollbackNotice(
				`已安全回退 ${receipt.rolledBackRevisionIds.length} 次写回修订（恢复 ${receipt.restoredPaths.length} 个文件）。`,
			);
		} catch (err) {
			setRollbackDialog((cur) =>
				cur ? { ...cur, executing: false, error: err instanceof Error ? err.message : String(err) } : cur,
			);
		}
	};

	return (
		<aside className="workbench">
			<div className="wb-tabs" role="tablist">
				<button
					type="button"
					className={`wb-tab ${activeTab === "battlefield" ? "is-active" : ""}`}
					onClick={() => onSelectTab("battlefield")}
				>
					<LayersIcon size={13} />
					<span>模块与文件</span>
				</button>
				<button
					type="button"
					className={`wb-tab ${activeTab === "diff" ? "is-active" : ""}`}
					onClick={() => onSelectTab("diff")}
				>
					<DiffIcon size={13} />
					<span>变更</span>
					{diff.length > 0 && <span className="wb-count">{diff.length}</span>}
				</button>
				<button
					type="button"
					className={`wb-tab ${activeTab === "files" ? "is-active" : ""}`}
					onClick={() => onSelectTab("files")}
				>
					<CodeIcon size={13} />
					<span>文件</span>
				</button>
				<button
					type="button"
					className={`wb-tab ${activeTab === "preview" ? "is-active" : ""}`}
					onClick={() => onSelectTab("preview")}
				>
					<EyeIcon size={13} />
					<span>预览</span>
				</button>
				<button
					type="button"
					className={`wb-tab ${activeTab === "arena" ? "is-active" : ""}`}
					onClick={() => onSelectTab("arena")}
					title="终端日志与完整红蓝明细"
				>
					<TerminalIcon size={13} />
					<span>日志</span>
				</button>
				{onCloseDrawer && (
					<button type="button" className="btn-link wb-drawer-close" onClick={onCloseDrawer}>
						收起
					</button>
				)}
			</div>

			<div className="wb-body">
				{activeTab === "battlefield" && (
					<div className="wb-battlefield-tab">
						<div className="wb-module-directory">
							<div className="wb-module-directory-head">
								<strong>战场模块列表（{sectors.length}）</strong>
								<span>活跃单位 {unitsCount}</span>
							</div>
							<div className="wb-module-list">
								{sectors.map((sec) => (
									<button
										key={sec.sectorId}
										type="button"
										className={`wb-module-row ${selectedSector?.sectorId === sec.sectorId ? "is-selected" : ""}`}
										onClick={() => onSelectTile(sec.sectorId)}
									>
										<span className="wb-module-title">{sec.name}</span>
										<code className="wb-module-path">{sec.writeRoots.join(", ") || sec.sectorId}</code>
										<span className="wb-module-meta">
											{sec.status} · HP {sec.hp}/{sec.maxHp}
										</span>
									</button>
								))}
							</div>
						</div>

						{showInspector && (
							<div className="wb-inspector-card" data-testid="rts-module-inspector">
								{selectedSector && selectedModuleTelemetry && selectedModuleMetrics ? (
									<>
										<div className="wb-sector-head">
											<div>
												<div className="wb-sector-title">{selectedBuilding?.label ?? selectedSector.name}</div>
												<div className="wb-sector-id">
													{selectedSector.sectorId} · 状态 {selectedModuleTelemetry.status}
													{selectedBuilding ? ` · 累计 ${selectedBuilding.revisionHistory.length} 次会话修订` : ""}
												</div>
											</div>
											<div className="wb-inspector-actions">
												{(selectedModuleTelemetry.changedFiles[0] || selectedSector.writeRoots[0]) && (
													<button
														type="button"
														className="btn-secondary btn-xs"
														onClick={() => {
															const target =
																selectedModuleTelemetry.changedFiles[0] ?? selectedSector.writeRoots[0];
															if (target) setSelectedFilePath(target);
															onSelectTab("files");
														}}
													>
														源码
													</button>
												)}
												<button
													type="button"
													className="btn-secondary btn-xs"
													onClick={() => onFocusTimelineModule(selectedSector.sectorId)}
												>
													对话中定位
												</button>
											</div>
										</div>
										<dl className="rts-inspector-grid">
											<div>
												<dt>耗时</dt>
												<dd data-testid="inspector-elapsed">{selectedModuleMetrics.elapsedText}</dd>
											</div>
											<div>
												<dt>Token 用量</dt>
												<dd data-testid="inspector-tokens">{selectedModuleMetrics.tokensDetailText}</dd>
											</div>
											<div>
												<dt>KV 缓存命中</dt>
												<dd data-testid="inspector-cache">{selectedModuleMetrics.cacheHitText}</dd>
											</div>
											<div>
												<dt>费用</dt>
												<dd data-testid="inspector-cost">{selectedModuleMetrics.costText}</dd>
											</div>
											<div>
												<dt>实证缺陷</dt>
												<dd data-testid="inspector-bugs">{selectedModuleMetrics.bugsText}</dd>
											</div>
										</dl>
										<div className="rts-inspector-files" data-testid="inspector-changed-files">
											<span className="rts-inspector-files-label">变更文件：</span>
											{selectedModuleTelemetry.changedFiles.length === 0 ? (
												<span className="muted-sm">暂无变更文件</span>
											) : (
												<div className="rts-inspector-file-chips">
													{selectedModuleTelemetry.changedFiles.map((filePath) => (
														<button
															key={filePath}
															type="button"
															className="btn-chip-action"
															onClick={() => {
																setFilesScope("all");
																setSelectedFilePath(filePath);
																onSelectTab("files");
															}}
														>
															{filePath}
														</button>
													))}
												</div>
											)}
										</div>
										{selectedSector.lastError && (
											<div className="composer-warn-banner">{selectedSector.lastError}</div>
										)}
									</>
								) : selectedBuilding ? (
									<>
										<div className="wb-sector-head">
											<div>
												<div className="wb-sector-title">{selectedBuilding.label}</div>
												<div className="wb-sector-id">
													{selectedBuilding.primaryPath} · 来自项目既有建筑（共 {selectedBuilding.revisionHistory.length} 次修订）
												</div>
											</div>
											<button
												type="button"
												className="btn-secondary btn-xs"
												onClick={() => {
													setFilesScope("all");
													setSelectedFilePath(selectedBuilding.primaryPath);
													onSelectTab("files");
												}}
											>
												查看文件
											</button>
										</div>
										<div className="wb-sector-stats">
											<span>类型 {selectedBuilding.kind}</span>
											<span>最近版本 rev-{selectedBuilding.lastRevision}</span>
											<span>来源 {selectedBuilding.lastSessionKind === "normal" ? "普通对话" : "RTS 战役"}</span>
										</div>
									</>
								) : selectedTileId === "__red__" ? (
									<>
										<div className="wb-sector-head">
											<div>
												<div className="wb-sector-title">红蓝验审记录</div>
												<div className="wb-sector-id">
													待修 {inspectedOpenBugs} · 已修 {inspectedRepaired}
												</div>
											</div>
											<button
												type="button"
												className="btn-secondary btn-xs"
												onClick={() => onFocusTimelineModule("__red__")}
											>
												对话中定位
											</button>
										</div>
									</>
								) : (
									<>
										<div className="wb-sector-head">
											<div>
												<div className="wb-sector-title">指挥所 HQ</div>
												<div className="wb-sector-id">
													侦察 {phaseUsage.recon ? `${phaseUsage.recon.totalTokens.toLocaleString()} tok · $${phaseUsage.recon.totalCostUsd.toFixed(4)}` : "待命"}
												</div>
											</div>
											<button
												type="button"
												className="btn-secondary btn-xs"
												onClick={() => onFocusTimelineModule("__hq__")}
											>
												对话中定位
											</button>
										</div>
									</>
								)}
							</div>
						)}
					</div>
				)}

				{activeTab === "diff" && (
					<div className="wb-diff-view">
						<div className="wb-apply-bar">
							<div className="wb-apply-meta">
								{campaign.source?.kind === "mount" ? (
									<span>
										目标目录：{campaign.source.workspaceName}（rev-{campaign.revision}，已选 {chosenPaths.length}/
										{diff.length}）
									</span>
								) : (
									<span>独立沙盘战役（未绑定本地项目目录）</span>
								)}
							</div>
							{campaign.source?.kind === "mount" && diff.length > 0 && (
								<button
									type="button"
									className="btn-mono-primary btn-sm"
									disabled={!canApplyMount || applyState.busy}
									onClick={() => void onApply(false, chosenPaths)}
								>
									{applyState.busy ? "正在应用…" : "写回原项目"}
								</button>
							)}
						</div>

						{applyState.appliedResult && (
							<div className="composer-info-banner">
								已写回 {applyState.appliedResult.appliedPaths.length} 个文件（rev-
								{applyState.appliedResult.revision}）。
							</div>
						)}

						{rollbackNotice && <div className="composer-info-banner" data-testid="campaign-rollback-notice">{rollbackNotice}</div>}

						{pendingMountConflicts.length > 0 && (
							<div className="rewind-conflict-banner" data-testid="campaign-mount-conflict-banner" role="alert">
								<div className="rewind-conflict-copy">
									<strong>存在未解决的工作区恢复锁定：</strong>
									<span>
										{pendingMountConflicts.map((c) => `${c.opId} (${c.conflictPaths.join(", ") || "无路径"})`).join("；")}
									</span>
								</div>
								{onResolveMountConflict && (
									<button
										type="button"
										className="btn-secondary btn-xs"
										disabled={resolvingConflictId !== null}
										onClick={() => {
											const opId = pendingMountConflicts[0].opId;
											setResolvingConflictId(opId);
											void onResolveMountConflict(opId).finally(() => setResolvingConflictId(null));
										}}
									>
										{resolvingConflictId ? "处理中…" : "解除恢复锁定"}
									</button>
								)}
							</div>
						)}

						{campaign.source?.kind === "mount" && mountRevisions.length > 0 && (
							<div className="rts-mount-revisions" data-testid="campaign-mount-revisions">
								<div className="rts-mount-rev-head">
									<span>写回版本记录（{mountRevisions.length}）</span>
								</div>
								<div className="rts-mount-rev-list">
									{mountRevisions.map((rev) => (
										<div key={rev.applyId} className="rts-mount-rev-row">
											<div className="rts-mount-rev-info">
												<strong>rev-{rev.campaignRevision}</strong>
												<span className={`eco-trust-badge ${rev.state === "active" ? "is-ok" : "is-muted"}`}>
													{rev.state === "active" ? "已应用" : "已回退"}
												</span>
												<span className="muted-sm">{rev.appliedPaths.length} 个文件</span>
											</div>
											{rev.state === "active" && onPreviewRollback && (
												<button
													type="button"
													className="btn-secondary btn-xs"
													data-testid="campaign-rollback-btn"
													data-apply-id={rev.applyId}
													onClick={() => void openRollbackModal(rev.applyId)}
												>
													回退此版本
												</button>
											)}
										</div>
									))}
								</div>
							</div>
						)}

						{applyState.error && (
							<div className="wb-apply-err">
								<div>{applyState.error}</div>
								{applyState.conflicts && applyState.conflicts.length > 0 && (
									<ul className="wb-conflict-list">
										{applyState.conflicts.map((c) => (
											<li key={`${c.path}:${c.reason}`}>
												<code>{c.path}</code> — {CONFLICT_REASON_ZH[c.reason] ?? c.reason}
											</li>
										))}
									</ul>
								)}
								{allConflictsForceable && (
									<button
										type="button"
										className="btn-danger-ghost btn-sm"
										disabled={applyState.busy}
										onClick={() => void onApply(true, chosenPaths)}
									>
										确认强制覆盖冲突
									</button>
								)}
							</div>
						)}

						{diff.length === 0 ? (
							<div className="wb-empty">本轮相对初始基线暂无文件变更。</div>
						) : (
							diff.map((file) => (
								<div key={file.path} className="diff-file-card">
									<div className="diff-file-head">
										<label className="wb-diff-check">
											<input
												type="checkbox"
												checked={Boolean(selectedApplyPaths[file.path])}
												onChange={(e) =>
													setSelectedApplyPaths((prev) => ({
														...prev,
														[file.path]: e.target.checked,
													}))
												}
											/>
											<span className="diff-file-path">{file.path}</span>
										</label>
										<span className="diff-file-stats">
											<span className="diff-stat-add">+{file.additions}</span>{" "}
											<span className="diff-stat-del">-{file.deletions}</span>
										</span>
									</div>
									<pre className="diff-patch-code">
										{file.patch.split("\n").map((line, i) => {
											const cls =
												line.startsWith("+") && !line.startsWith("+++")
													? "diff-line diff-add"
													: line.startsWith("-") && !line.startsWith("---")
														? "diff-line diff-del"
														: line.startsWith("@@")
															? "diff-line diff-hunk"
															: "diff-line";
											return (
												<div key={i} className={cls}>
													{line}
												</div>
											);
										})}
									</pre>
								</div>
							))
						)}
					</div>
				)}

				{activeTab === "files" && (
					<div className="wb-files-split">
						<div className="wb-file-tree">
							<div className="wb-tree-head">
								{campaign.source?.kind === "mount" ? (
									<div className="wb-file-scope-tabs">
										<button
											type="button"
											className={`btn-xs ${filesScope === "session" ? "is-active" : ""}`}
											onClick={() => setFilesScope("session")}
										>
											本轮 ({sessionFiles.length})
										</button>
										<button
											type="button"
											className={`btn-xs ${filesScope === "all" ? "is-active" : ""}`}
											onClick={() => setFilesScope("all")}
										>
											项目文件 ({visibleAllFiles.length})
										</button>
									</div>
								) : (
									<span>文件 ({visibleAllFiles.length})</span>
								)}
								<button type="button" className="btn-link" onClick={() => void onRefreshFiles()}>
									刷新
								</button>
							</div>
							<div className="wb-tree-list">
								{displayedFiles.length === 0 ? (
									<div className="wb-empty-inline">
										<span>本轮暂无新文件</span>
										{visibleAllFiles.length > 0 && filesScope === "session" && (
											<button type="button" className="btn-link" onClick={() => setFilesScope("all")}>
												查看项目既有文件
											</button>
										)}
									</div>
								) : (
									displayedFiles.map((f) => (
										<button
											key={f.path}
											type="button"
											className={`wb-tree-item ${selectedFilePath === f.path ? "is-selected" : ""}`}
											onClick={() => setSelectedFilePath(f.path)}
										>
											<span className="wb-tree-name">{f.path}</span>
										</button>
									))
								)}
							</div>
						</div>
						<div className="wb-code-viewer">
							{selectedFilePath ? (
								<>
									<div className="wb-code-path-bar">
										<span className="wb-code-path">{selectedFilePath}</span>
										<div className="wb-code-path-actions">
											{isDirectOpenAllowed(selectedFilePath) && (
												<button
													type="button"
													className="btn-chip-action"
													onClick={() =>
														void desktopApi.openLocalFile({
															path: selectedFilePath,
															campaignId: campaign.id,
														})
													}
													title="用系统默认程序打开"
												>
													<ExternalIcon size={12} />
													<span>打开</span>
												</button>
											)}
											<button
												type="button"
												className="btn-chip-action"
												onClick={() =>
													void desktopApi.revealInExplorer({
														path: selectedFilePath,
														campaignId: campaign.id,
													})
												}
												title="在资源管理器中定位"
											>
												<FolderIcon size={12} />
												<span>文件夹</span>
											</button>
										</div>
									</div>
									<pre className="wb-code-pre">
										{fileLoading ? (
											"加载中…"
										) : (
											<code>
												{highlightCodeNodes(fileContent, selectedFilePath.split(".").pop())}
											</code>
										)}
									</pre>
								</>
							) : (
								<div className="wb-empty">选择左侧文件查看源码。</div>
							)}
						</div>
					</div>
				)}

				{activeTab === "preview" && (
					<div className="wb-preview-pane">
						<div className="wb-preview-bar">
							<div className="wb-preview-select">
								<select
									value={previewEntry}
									onChange={(e) => setSelectedPreviewPath(e.target.value)}
									title="选择预览文件"
								>
									{allHtmlFiles.length === 0 ? (
										<option value="">本战役暂无 HTML / SVG 文件</option>
									) : (
										<>
											{!previewEntry && <option value="">本轮尚无新生成网页（可手动选旧文件）</option>}
											{allHtmlFiles.map((p) => (
												<option key={p} value={p}>
													{sessionFileSet.has(p) ? `本轮产物 · ${p}` : `项目既有文件 · ${p}`}
												</option>
											))}
										</>
									)}
								</select>
								{previewEntry && (
									<span className="muted-sm">
										{previewIsSessionOwned ? "来源：本轮交付" : "来源：项目既有基线"}
									</span>
								)}
							</div>
							<div className="wb-preview-actions">
								{previewEntry && isDirectOpenAllowed(previewEntry) && (
									<button
										type="button"
										className="btn-chip-action"
										onClick={() =>
											void desktopApi.openLocalFile({
												path: previewEntry,
												campaignId: campaign.id,
											})
										}
									>
										<ExternalIcon size={12} />
										<span>打开</span>
									</button>
								)}
								{preview?.running ? (
									<button type="button" className="btn-danger-ghost btn-sm" onClick={() => void onStopPreview()}>
										停止预览
									</button>
								) : (
									<button
										type="button"
										className="btn-mono-primary btn-sm"
										disabled={!previewEntry}
										onClick={() => void onStartPreview(previewEntry)}
									>
										启动预览
									</button>
								)}
							</div>
						</div>
						{preview?.running && preview.url ? (
							<iframe title="RTS Deliverable Preview" className="wb-preview-iframe" src={preview.url} />
						) : (
							<div className="wb-empty">
								{previewEntry
									? "点击右上角「启动预览」查看效果。"
									: "本轮尚未产生网页产物；如有需要可从下拉菜单选择项目既有 HTML。"}
							</div>
						)}
					</div>
				)}

				{activeTab === "arena" && (
					<div className="wb-arena-pane">
						<div className="wb-findings-list">
							<div className="wb-block-label">红蓝对抗验审明细</div>
							{snapshot.findings.length === 0 ? (
								<div className="muted-sm">暂无红军告警记录。</div>
							) : (
								snapshot.findings.map((f) => (
									<div key={f.findingId} className="wb-finding-card">
										<div className="wb-finding-head">
											<span className={`wb-sev-pill is-${f.severity.toLowerCase()}`}>{f.severity}</span>
											<span className="wb-finding-file">
												{f.filePath}
												{f.lineStart ? `:${f.lineStart}` : ""}
											</span>
											<span className="wb-finding-status">{f.status}</span>
										</div>
										<div className="wb-finding-summary">{f.summary}</div>
									</div>
								))
							)}
						</div>

						<div className="wb-terminal-section">
							<div className="wb-terminal-head">
								<span>工兵终端输出</span>
								{streamIds.length > 0 && (
									<select
										value={selectedStreamId}
										onChange={(e) => setSelectedStreamId(e.target.value)}
										className="wb-stream-select"
									>
										{streamIds.map((sid) => (
											<option key={sid} value={sid}>
												{sid}
											</option>
										))}
									</select>
								)}
							</div>
							<pre className="wb-sector-log">{logText || "暂无终端日志。"}</pre>
						</div>
					</div>
				)}
			</div>

			{rollbackDialog && (
				<div
					className="rewind-dialog-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label="战役写回版本安全回退预览"
					data-testid="campaign-rollback-modal"
				>
					<div className="rewind-dialog-panel">
						<div className="rewind-dialog-head">
							<h3>安全回退写回版本</h3>
							<button
								type="button"
								className="btn-link"
								disabled={rollbackDialog.executing}
								onClick={() => setRollbackDialog(null)}
							>
								关闭
							</button>
						</div>

						{rollbackDialog.loading ? (
							<div className="rewind-dialog-status">正在校验工作区文件基线与外部修改状态…</div>
						) : rollbackDialog.preview?.kind === "blocked" ? (
							<div className="rewind-dialog-warn" role="alert">
								<strong>已阻止回退：</strong>
								<span>
									{ROLLBACK_BLOCK_REASON_ZH[rollbackDialog.preview.reason] ?? rollbackDialog.preview.reason}
									{rollbackDialog.preview.detail ? `（${rollbackDialog.preview.detail}）` : ""}
								</span>
								{rollbackDialog.preview.paths.length > 0 && (
									<ul className="rewind-conflict-list">
										{rollbackDialog.preview.paths.map((p) => (
											<li key={p}>
												<code>{p}</code>
											</li>
										))}
									</ul>
								)}
							</div>
						) : rollbackDialog.preview?.kind === "ready" ? (
							<div className="rewind-dialog-body">
								<div className="rewind-meta-row">
									<span>涉及写回次数：{rollbackDialog.preview.revisionIds.length} 次</span>
									<span>涉及文件：{rollbackDialog.preview.paths.length} 项</span>
								</div>
								{rollbackDialog.preview.paths.length > 0 ? (
									<ul className="rewind-file-list">
										{rollbackDialog.preview.paths.map((item) => (
											<li key={item.relPath} className="rewind-file-item">
												<code className="rewind-file-path">{item.relPath}</code>
												<span className={`rewind-file-action act-${item.action}`}>
													{ROLLBACK_ACTION_ZH[item.action] ?? item.action}
												</span>
											</li>
										))}
									</ul>
								) : (
									<div className="rewind-dialog-empty">该写回版本未包含需要恢复的文件内容。</div>
								)}
							</div>
						) : null}

						{rollbackDialog.error && (
							<div className="rewind-dialog-warn" role="alert">
								<strong>回退失败：</strong>
								<span>{rollbackDialog.error}</span>
							</div>
						)}

						<div className="rewind-dialog-actions">
							<button
								type="button"
								className="btn-secondary btn-sm"
								disabled={rollbackDialog.executing}
								onClick={() => setRollbackDialog(null)}
							>
								取消
							</button>
							<button
								type="button"
								className="btn-mono-primary btn-sm"
								data-testid="campaign-rollback-confirm"
								disabled={
									rollbackDialog.loading ||
									rollbackDialog.executing ||
									rollbackDialog.preview?.kind !== "ready"
								}
								onClick={() => void executeRollback()}
							>
								{rollbackDialog.executing ? "正在回退…" : "确认回退"}
							</button>
						</div>
					</div>
				</div>
			)}
		</aside>
	);
}
