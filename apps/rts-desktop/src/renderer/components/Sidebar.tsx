import { useMemo, useState } from "react";
import { desktopApi } from "../api.ts";
import {
	type AppMode,
	type CampaignRecord,
	type DesktopPreferences,
	type PreferenceMutationOp,
	type SessionType,
	type SettingsTabId,
	type ThreadRecord,
	type ThreadTrashRecord,
	UNBOUND_WORKSPACE_ID,
	type WorkspaceMetaEntry,
	type WorkspaceMountRecord,
	type WorkspaceTempArtifactsResult,
} from "../types.ts";
import { formatRelativeTime } from "../utils/format.ts";
import {
	ChevronIcon,
	EditIcon,
	FolderIcon,
	LayersIcon,
	MoreIcon,
	PinIcon,
	PlusIcon,
	RefreshIcon,
	SearchIcon,
	SettingsIcon,
	TrashIcon,
} from "./Icons.tsx";

interface SidebarProps {
	appMode: AppMode;
	workspaces: WorkspaceMountRecord[];
	threads: ThreadRecord[];
	campaigns: CampaignRecord[];
	activeWorkspaceId?: string;
	activeThreadId?: string;
	activeCampaignId?: string;
	pendingSessionType: SessionType;
	preferences: DesktopPreferences;
	onMutatePreferences: (operation: PreferenceMutationOp) => Promise<void>;
	onSelectAppMode: (mode: AppMode) => void;
	onSelectSessionType: (t: SessionType) => void;
	onPickWorkspace: () => void;
	onSelectWorkspace: (workspaceId: string) => void;
	onSelectThread: (threadId: string) => void;
	onCreateThread: (workspaceId?: string) => void;
	onDeleteThread: (threadId: string) => void;
	onArchiveThread?: (threadId: string) => void;
	onUnarchiveThread?: (threadId: string) => Promise<void> | void;
	onRestoreTrashThread?: (threadId: string) => Promise<void> | void;
	onRenameThread: (threadId: string, nextTitle: string) => Promise<void>;
	onSelectCampaign: (campaignId: string) => void;
	onNewCampaignDraft: (workspaceId?: string) => void;
	onDeleteCampaign: (campaignId: string) => void;
	onDeleteWorkspace: (workspaceId: string) => Promise<void>;
	onOpenSettings: (tab?: SettingsTabId) => void;
	collapsed?: boolean;
	onToggleCollapsed?: () => void;
}

function campaignStatusDotClass(status: CampaignRecord["status"]): string {
	switch (status) {
		case "scouting":
		case "running":
		case "verifying":
			return "dot-running";
		case "awaiting_blueprint":
			return "dot-approval";
		case "failed":
			return "dot-error";
		case "cancelled":
		case "interrupted":
			return "dot-interrupted";
		default:
			return "dot-idle";
	}
}

function statusDotClass(status: ThreadRecord["status"]): string {
	switch (status) {
		case "running":
			return "dot-running";
		case "waiting_approval":
			return "dot-approval";
		case "error":
			return "dot-error";
		case "interrupted":
			return "dot-interrupted";
		default:
			return "dot-idle";
	}
}

export function resolveWorkspaceCategory(ws: WorkspaceMountRecord, meta?: WorkspaceMetaEntry): string {
	const explicit = meta?.category?.trim();
	if (explicit) return explicit;
	return ws.kind === "git" ? "代码仓库" : "本地目录";
}

export function Sidebar({
	appMode,
	workspaces,
	threads,
	campaigns,
	activeWorkspaceId,
	activeThreadId,
	activeCampaignId,
	pendingSessionType,
	preferences,
	onMutatePreferences,
	onSelectAppMode,
	onSelectSessionType,
	onPickWorkspace,
	onSelectWorkspace,
	onSelectThread,
	onCreateThread,
	onDeleteThread,
	onArchiveThread,
	onUnarchiveThread,
	onRestoreTrashThread,
	onRenameThread,
	onSelectCampaign,
	onNewCampaignDraft,
	onDeleteCampaign,
	onDeleteWorkspace,
	onOpenSettings,
	collapsed = false,
	onToggleCollapsed,
}: SidebarProps) {
	const [query, setQuery] = useState("");
	const [catFilter, setCatFilter] = useState<string>("__all__");
	const [menuOpenWsId, setMenuOpenWsId] = useState<string | null>(null);
	const [confirmRemoveWsId, setConfirmRemoveWsId] = useState<string | null>(null);
	const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
	const [renameText, setRenameText] = useState("");
	const [expandedAllWs, setExpandedAllWs] = useState<Record<string, boolean>>({});
	const [actionErr, setActionErr] = useState<string | null>(null);
	const [storageOpen, setStorageOpen] = useState(false);
	const [storageTab, setStorageTab] = useState<"archived" | "trash">("archived");
	const [storageLoading, setStorageLoading] = useState(false);
	const [archivedThreads, setArchivedThreads] = useState<ThreadRecord[]>([]);
	const [trashThreads, setTrashThreads] = useState<ThreadTrashRecord[]>([]);
	const [storageErr, setStorageErr] = useState<string | null>(null);
	const [tempStateByWs, setTempStateByWs] = useState<
		Record<
			string,
			{
				loading?: boolean;
				cleaning?: boolean;
				scan?: WorkspaceTempArtifactsResult;
				message?: string;
				error?: string;
			}
		>
	>({});

	const loadStorageData = async () => {
		setStorageLoading(true);
		setStorageErr(null);
		try {
			const [allRes, trashRes] = await Promise.all([
				desktopApi.listThreads(undefined, { includeArchived: true }),
				desktopApi.listThreadTrash(),
			]);
			setArchivedThreads(allRes.threads.filter((t) => Boolean(t.archivedAt)));
			setTrashThreads(trashRes.threads);
		} catch (err) {
			setStorageErr(err instanceof Error ? err.message : String(err));
		} finally {
			setStorageLoading(false);
		}
	};

	const formatTempBytes = (bytes: number) => {
		if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
		if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
		return `${bytes} B`;
	};

	const handleScanTemps = async (workspaceId: string) => {
		setTempStateByWs((prev) => ({
			...prev,
			[workspaceId]: { loading: true },
		}));
		try {
			const scan = await desktopApi.listWorkspaceTempArtifacts(workspaceId);
			setTempStateByWs((prev) => ({
				...prev,
				[workspaceId]: {
					scan,
					...(scan.artifacts.length === 0 ? { message: "目录很干净，没有临时缓存" } : {}),
				},
			}));
		} catch (err) {
			setTempStateByWs((prev) => ({
				...prev,
				[workspaceId]: { error: err instanceof Error ? err.message : String(err) },
			}));
		}
	};

	const handleCleanTemps = async (workspaceId: string, paths: string[]) => {
		setTempStateByWs((prev) => ({
			...prev,
			[workspaceId]: { ...prev[workspaceId], cleaning: true, error: undefined },
		}));
		try {
			const res = await desktopApi.cleanWorkspaceTempArtifacts(workspaceId, { paths, dryRun: false });
			setTempStateByWs((prev) => ({
				...prev,
				[workspaceId]: {
					message: res.executed
						? `已清理 ${res.artifacts.length} 项（释放 ${formatTempBytes(res.totalBytes)}）`
						: "没有可清理项目",
				},
			}));
		} catch (err) {
			setTempStateByWs((prev) => ({
				...prev,
				[workspaceId]: { ...prev[workspaceId], cleaning: false, error: err instanceof Error ? err.message : String(err) },
			}));
		}
	};

	const { threadsByWs, unboundThreads } = useMemo(() => {
		const map = new Map<string, ThreadRecord[]>();
		const unbound: ThreadRecord[] = [];
		for (const t of threads) {
			if (t.workspaceId === UNBOUND_WORKSPACE_ID) {
				unbound.push(t);
				continue;
			}
			const list = map.get(t.workspaceId) ?? [];
			list.push(t);
			map.set(t.workspaceId, list);
		}
		return { threadsByWs: map, unboundThreads: unbound };
	}, [threads]);

	const campaignsByWs = useMemo(() => {
		const validWsIds = new Set(workspaces.map((w) => w.workspaceId));
		const map = new Map<string, CampaignRecord[]>();
		const sandbox: CampaignRecord[] = [];
		for (const c of campaigns) {
			const wsId = c.source?.kind === "mount" ? c.source.workspaceId : c.workspaceId;
			if (wsId && validWsIds.has(wsId)) {
				const list = map.get(wsId) ?? [];
				list.push(c);
				map.set(wsId, list);
			} else {
				sandbox.push(c);
			}
		}
		return { map, sandbox };
	}, [campaigns, workspaces]);

	const metaMap = preferences.workspaceMeta ?? {};
	const hasAnyPinned = workspaces.some((ws) => Boolean(metaMap[ws.workspaceId]?.pinned));

	const activeCategoryTabs = useMemo(() => {
		const seen = new Set<string>();
		const present = new Set<string>();
		for (const ws of workspaces) {
			present.add(resolveWorkspaceCategory(ws, metaMap[ws.workspaceId]));
		}
		const ordered: string[] = [];
		for (const c of preferences.projectCategories) {
			if (present.has(c) && !seen.has(c)) {
				seen.add(c);
				ordered.push(c);
			}
		}
		for (const c of present) {
			if (!seen.has(c)) {
				seen.add(c);
				ordered.push(c);
			}
		}
		return ordered;
	}, [workspaces, metaMap, preferences.projectCategories]);

	const categoryChoices = useMemo(() => {
		const merged = new Set<string>(preferences.projectCategories);
		for (const c of activeCategoryTabs) merged.add(c);
		if (merged.size === 0) {
			merged.add("代码仓库");
			merged.add("本地目录");
		}
		return Array.from(merged);
	}, [preferences.projectCategories, activeCategoryTabs]);

	const trimmedQuery = query.trim().toLowerCase();

	const filteredWorkspaces = useMemo(() => {
		return workspaces.filter((ws) => {
			const meta = metaMap[ws.workspaceId];
			const cat = resolveWorkspaceCategory(ws, meta);
			if (catFilter === "__pinned__" && !meta?.pinned) return false;
			if (catFilter !== "__all__" && catFilter !== "__pinned__" && cat !== catFilter) return false;

			if (!trimmedQuery) return true;
			const wsMatches =
				ws.name.toLowerCase().includes(trimmedQuery) ||
				ws.rootPath.toLowerCase().includes(trimmedQuery) ||
				cat.toLowerCase().includes(trimmedQuery);
			if (wsMatches) return true;
			const list = threadsByWs.get(ws.workspaceId) ?? [];
			return list.some(
				(t) =>
					t.title.toLowerCase().includes(trimmedQuery) ||
					t.mainModelId.toLowerCase().includes(trimmedQuery),
			);
		});
	}, [workspaces, metaMap, catFilter, trimmedQuery, threadsByWs]);

	const groupedSections = useMemo(() => {
		if (catFilter === "__pinned__") {
			return filteredWorkspaces.length > 0 ? [{ key: "__pinned__", label: "★ 置顶项目", items: filteredWorkspaces }] : [];
		}
		if (catFilter !== "__all__") {
			return filteredWorkspaces.length > 0 ? [{ key: catFilter, label: catFilter, items: filteredWorkspaces }] : [];
		}

		const sections: Array<{ key: string; label: string; items: WorkspaceMountRecord[] }> = [];
		const pinned = filteredWorkspaces.filter((ws) => Boolean(metaMap[ws.workspaceId]?.pinned));
		if (pinned.length > 0) {
			sections.push({ key: "__pinned__", label: "★ 置顶项目", items: pinned });
		}

		const byCat = new Map<string, WorkspaceMountRecord[]>();
		for (const ws of filteredWorkspaces) {
			if (metaMap[ws.workspaceId]?.pinned) continue;
			const cat = resolveWorkspaceCategory(ws, metaMap[ws.workspaceId]);
			const list = byCat.get(cat) ?? [];
			list.push(ws);
			byCat.set(cat, list);
		}

		for (const cat of preferences.projectCategories) {
			const items = byCat.get(cat);
			if (items && items.length > 0) {
				sections.push({ key: `cat:${cat}`, label: cat, items });
				byCat.delete(cat);
			}
		}
		for (const [cat, items] of byCat.entries()) {
			sections.push({ key: `cat:${cat}`, label: cat, items });
		}
		return sections;
	}, [filteredWorkspaces, catFilter, metaMap, preferences.projectCategories]);

	const updateWsMeta = (workspaceId: string, patch: { category?: string | null; pinned?: boolean; collapsed?: boolean }) => {
		void onMutatePreferences({ op: "patchWorkspaceMeta", workspaceId, patch }).catch((err) => {
			setActionErr(err instanceof Error ? err.message : String(err));
		});
	};

	const commitRename = async (thr: ThreadRecord) => {
		const next = renameText.trim();
		setRenamingThreadId(null);
		if (!next || next === thr.title) return;
		await onRenameThread(thr.threadId, next);
	};

	const canNewThread = true;
	const showCategoryHeadings =
		catFilter === "__all__" &&
		(groupedSections.length > 1 || (groupedSections.length === 1 && groupedSections[0].key === "__pinned__"));

	const matchingUnboundThreads = useMemo(() => {
		if (catFilter !== "__all__") return [];
		if (!trimmedQuery) return unboundThreads;
		return unboundThreads.filter(
			(t) => t.title.toLowerCase().includes(trimmedQuery) || t.mainModelId.toLowerCase().includes(trimmedQuery),
		);
	}, [catFilter, trimmedQuery, unboundThreads]);

	const renderThreadItem = (thr: ThreadRecord) => {
		const isSelected = thr.threadId === activeThreadId;
		const isRenaming = renamingThreadId === thr.threadId;
		return (
			<div
				key={thr.threadId}
				className={`thread-item ${isSelected ? "is-selected" : ""}`}
				data-thread-id={thr.threadId}
				onClick={() => {
					if (!isRenaming) onSelectThread(thr.threadId);
				}}
			>
				<span className={`status-dot ${statusDotClass(thr.status)}`} />
				<div className="thread-meta">
					{isRenaming ? (
						<input
							type="text"
							className="thread-rename-input"
							value={renameText}
							autoFocus
							onClick={(e) => e.stopPropagation()}
							onChange={(e) => setRenameText(e.target.value)}
							onBlur={() => void commitRename(thr)}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									void commitRename(thr);
								} else if (e.key === "Escape") {
									e.preventDefault();
									setRenamingThreadId(null);
								}
							}}
						/>
					) : (
						<div
							className="thread-title"
							title={`${thr.title}（双击可重命名）`}
							onDoubleClick={(e) => {
								e.stopPropagation();
								setRenamingThreadId(thr.threadId);
								setRenameText(thr.title);
							}}
						>
							{thr.title}
						</div>
					)}
					<div className="thread-sub">
						<span>{thr.mainModelId}</span>
						{thr.usage.turns > 0 && <span>· {thr.usage.cacheHitPct.toFixed(0)}%</span>}
						<span className="thread-time">· {formatRelativeTime(thr.updatedAt)}</span>
					</div>
				</div>

				<div className="thread-hover-actions">
					<button
						type="button"
						className="thread-action-btn"
						onClick={(e) => {
							e.stopPropagation();
							setRenamingThreadId(thr.threadId);
							setRenameText(thr.title);
						}}
						title="重命名会话"
					>
						<EditIcon size={12} />
					</button>
					{onArchiveThread && (
						<button
							type="button"
							className="thread-action-btn"
							data-testid={`thread-archive-${thr.threadId}`}
							onClick={(e) => {
								e.stopPropagation();
								onArchiveThread(thr.threadId);
								if (storageOpen) {
									setTimeout(() => void loadStorageData(), 150);
								}
							}}
							title="归档会话（从列表收起，随时可还原）"
						>
							<LayersIcon size={12} />
						</button>
					)}
					<button
						type="button"
						className="thread-delete-btn"
						onClick={(e) => {
							e.stopPropagation();
							onDeleteThread(thr.threadId);
							if (storageOpen) {
								setTimeout(() => void loadStorageData(), 150);
							}
						}}
						title="移入回收站（14 天内可恢复）"
					>
						<TrashIcon size={12} />
					</button>
				</div>
			</div>
		);
	};

	if (collapsed) {
		return (
			<aside className="sidebar is-collapsed" data-testid="sidebar-collapsed-rail">
				<div className="sidebar-rail-actions">
					{onToggleCollapsed && (
						<button
							type="button"
							className="rail-icon-btn"
							onClick={onToggleCollapsed}
							title="展开侧边栏"
							aria-label="展开侧边栏"
						>
							<ChevronIcon size={14} />
						</button>
					)}
					<button
						type="button"
						className="rail-icon-btn"
						disabled={!canNewThread}
						onClick={() => {
							if (appMode === "rts") {
								onNewCampaignDraft(activeWorkspaceId ?? workspaces[0]?.workspaceId);
								return;
							}
							onCreateThread(activeWorkspaceId ?? workspaces[0]?.workspaceId);
						}}
						title={appMode === "rts" ? "发起战役" : "新建对话"}
						aria-label={appMode === "rts" ? "发起战役" : "新建对话"}
					>
						<PlusIcon size={14} />
					</button>
					<button
						type="button"
						className="rail-icon-btn"
						onClick={onPickWorkspace}
						title="打开项目文件夹"
						aria-label="打开项目文件夹"
					>
						<FolderIcon size={14} />
					</button>
				</div>
				<div className="sidebar-rail-footer">
					<button
						type="button"
						className="rail-icon-btn"
						onClick={() => onOpenSettings("general")}
						title="设置"
						aria-label="设置"
					>
						<SettingsIcon size={14} />
					</button>
				</div>
			</aside>
		);
	}

	return (
		<aside className="sidebar">
			<div className="sidebar-actions">
				<div className="sidebar-action-row">
					<button
						type="button"
						className="btn-mono-primary"
						disabled={!canNewThread}
						onClick={() => {
							const targetWs = activeWorkspaceId ?? workspaces[0]?.workspaceId;
							onCreateThread(targetWs);
						}}
					>
						<PlusIcon size={14} />
						<span>新建对话</span>
					</button>
					<button
						type="button"
						className="btn-secondary btn-icon-label"
						onClick={onPickWorkspace}
						title="挂载电脑里的本地项目文件夹"
					>
						<FolderIcon size={14} />
						<span>打开项目</span>
					</button>
				</div>

				{(workspaces.length > 1 || threads.length > 5) && (
					<>
						<div className="sidebar-search-row">
							<SearchIcon size={13} className="sidebar-search-icon" />
							<input
								type="text"
								className="sidebar-search-input"
								placeholder="搜索项目或会话…"
								value={query}
								onChange={(e) => setQuery(e.target.value)}
							/>
							{query && (
								<button
									type="button"
									className="sidebar-search-clear"
									onClick={() => setQuery("")}
									title="清空搜索"
								>
									×
								</button>
							)}
						</div>

						{(activeCategoryTabs.length > 1 || hasAnyPinned) && (
							<div className="sidebar-cat-pills" aria-label="项目分类筛选">
								<button
									type="button"
									className={`cat-pill ${catFilter === "__all__" ? "is-active" : ""}`}
									onClick={() => setCatFilter("__all__")}
								>
									全部 ({workspaces.length})
								</button>
								{hasAnyPinned && (
									<button
										type="button"
										className={`cat-pill ${catFilter === "__pinned__" ? "is-active" : ""}`}
										onClick={() => setCatFilter("__pinned__")}
									>
										★ 置顶
									</button>
								)}
								{activeCategoryTabs.map((cat) => (
									<button
										key={cat}
										type="button"
										className={`cat-pill ${catFilter === cat ? "is-active" : ""}`}
										onClick={() => setCatFilter(cat)}
									>
										{cat}
									</button>
								))}
							</div>
						)}
					</>
				)}
			</div>

			{actionErr && <div className="sidebar-err-banner">{actionErr}</div>}

			<div className="sidebar-scroll">
				{appMode !== "rts" && matchingUnboundThreads.length > 0 && (
					<div className="ws-category-block">
						<section className="ws-group">
							<div className="ws-header" title="未绑定具体项目目录的自由对话">
								<span className="ws-header-toggle is-static">
									<span className="ws-name">自由对话</span>
									<span className="ws-count">{matchingUnboundThreads.length}</span>
								</span>
								<div className="ws-header-actions">
									<button
										type="button"
										className="icon-btn-tiny"
										onClick={() => onCreateThread(undefined)}
										title="新建自由对话（免选项目）"
									>
										<PlusIcon size={13} />
									</button>
								</div>
							</div>
							<div className="thread-list">{matchingUnboundThreads.map((thr) => renderThreadItem(thr))}</div>
						</section>
					</div>
				)}

				{workspaces.length === 0 ? (
					matchingUnboundThreads.length === 0 ? (
						<div className="sidebar-empty">
							<p>可以直接在右侧开始问答；</p>
							<p className="muted-sm">需要读写代码时，点上方「打开项目」绑定文件夹。</p>
						</div>
					) : null
				) : groupedSections.length === 0 ? (
					<div className="sidebar-empty">
						<p>没有匹配「{query || catFilter}」的项目或会话。</p>
						<button
							type="button"
							className="btn-secondary btn-sm"
							onClick={() => {
								setQuery("");
								setCatFilter("__all__");
							}}
						>
							显示全部项目
						</button>
					</div>
				) : (
					groupedSections.map((section) => (
						<div key={section.key} className="ws-category-block">
							{showCategoryHeadings && <div className="ws-category-label">{section.label}</div>}
							{section.items.map((ws) => {
								const meta = metaMap[ws.workspaceId];
								const wsCat = resolveWorkspaceCategory(ws, meta);
								const allWsThreads = threadsByWs.get(ws.workspaceId) ?? [];
								const allWsCampaigns = campaignsByWs.map.get(ws.workspaceId) ?? [];
								const wsNameMatches =
									!trimmedQuery ||
									ws.name.toLowerCase().includes(trimmedQuery) ||
									ws.rootPath.toLowerCase().includes(trimmedQuery) ||
									wsCat.toLowerCase().includes(trimmedQuery);
								const matchingThreads =
									trimmedQuery && !wsNameMatches
										? allWsThreads.filter(
												(t) =>
													t.title.toLowerCase().includes(trimmedQuery) ||
													t.mainModelId.toLowerCase().includes(trimmedQuery),
											)
										: allWsThreads;
								const matchingCampaigns =
									trimmedQuery && !wsNameMatches
										? allWsCampaigns.filter(
												(c) =>
													c.goal.toLowerCase().includes(trimmedQuery) ||
													c.defaultModelId.toLowerCase().includes(trimmedQuery),
											)
										: allWsCampaigns;
								const isCollapsed = Boolean(meta?.collapsed) && !trimmedQuery;
								const isActiveWs = ws.workspaceId === activeWorkspaceId;
								const menuOpen = menuOpenWsId === ws.workspaceId;
								const showAll = Boolean(expandedAllWs[ws.workspaceId]) || Boolean(trimmedQuery);
								const visibleThreads = showAll ? matchingThreads : matchingThreads.slice(0, 5);
								const visibleCampaigns = showAll ? matchingCampaigns : matchingCampaigns.slice(0, 5);
								const hiddenCount =
									appMode === "rts"
										? matchingCampaigns.length - visibleCampaigns.length
										: matchingThreads.length - visibleThreads.length;

								return (
									<section key={ws.workspaceId} className="ws-group">
										<div className={`ws-header ${isActiveWs ? "is-active" : ""}`} title={ws.rootPath}>
											<button
												type="button"
												className="ws-collapse-btn"
												onClick={(e) => {
													e.stopPropagation();
													updateWsMeta(ws.workspaceId, { collapsed: !meta?.collapsed });
												}}
												title={isCollapsed ? "展开项目会话" : "折叠项目会话"}
											>
												<span className={`chevron ${!isCollapsed ? "is-open" : ""}`}>
													<ChevronIcon size={11} />
												</span>
											</button>
											<button
												type="button"
												className="ws-header-toggle"
												onClick={() => onSelectWorkspace(ws.workspaceId)}
												title={`切换到项目「${ws.name}」并清空上一项目视图`}
											>
												<FolderIcon size={13} />
												<span className="ws-name">{ws.name}</span>
												{meta?.pinned && <PinIcon size={11} className="ws-pin-mark" />}
												<span className="ws-count">
													{appMode === "rts" ? allWsCampaigns.length : allWsThreads.length}
												</span>
											</button>

											<div className="ws-header-actions">
												<button
													type="button"
													className="icon-btn-tiny"
													onClick={() =>
														appMode === "rts"
															? onNewCampaignDraft(ws.workspaceId)
															: onCreateThread(ws.workspaceId)
													}
													title={appMode === "rts" ? `在 ${ws.name} 发起 RTS 战役` : `在 ${ws.name} 新建对话`}
												>
													<PlusIcon size={13} />
												</button>
												<button
													type="button"
													className={`icon-btn-tiny ${menuOpen ? "is-active" : ""}`}
													onClick={() => {
														setActionErr(null);
														setConfirmRemoveWsId(null);
														setMenuOpenWsId(menuOpen ? null : ws.workspaceId);
													}}
													title="项目分类与管理"
												>
													<MoreIcon size={13} />
												</button>
											</div>
										</div>

										{menuOpen && (
											<div className="ws-inline-menu">
												<div className="ws-inline-cat-row">
													<span className="ws-inline-label">分类</span>
													<div className="ws-inline-cat-chips">
														{categoryChoices.map((cat) => (
															<button
																key={cat}
																type="button"
																className={`cat-chip-mini ${wsCat === cat ? "is-active" : ""}`}
																onClick={() => updateWsMeta(ws.workspaceId, { category: cat })}
															>
																{cat}
															</button>
														))}
														<button
															type="button"
															className="cat-chip-mini is-link"
															onClick={() => {
																setMenuOpenWsId(null);
																onOpenSettings("projects");
															}}
														>
															管理…
														</button>
													</div>
												</div>

												<div className="ws-inline-btn-row">
													<button
														type="button"
														className="btn-secondary btn-xs"
														onClick={() => updateWsMeta(ws.workspaceId, { pinned: !meta?.pinned })}
													>
														<PinIcon size={11} />
														<span>{meta?.pinned ? "取消置顶" : "置顶"}</span>
													</button>
													<button
														type="button"
														className="btn-secondary btn-xs"
														onClick={() => {
															setActionErr(null);
															void desktopApi
																.openFolder({ kind: "workspace", workspaceId: ws.workspaceId })
																.catch((e) => setActionErr(e instanceof Error ? e.message : String(e)));
														}}
													>
														<FolderIcon size={11} />
														<span>打开目录</span>
													</button>
													<button
														type="button"
														className="btn-secondary btn-xs"
														data-testid={`ws-scan-temps-${ws.workspaceId}`}
														disabled={Boolean(tempStateByWs[ws.workspaceId]?.loading)}
														onClick={() => void handleScanTemps(ws.workspaceId)}
													>
														<span>{tempStateByWs[ws.workspaceId]?.loading ? "扫描中…" : "清理缓存"}</span>
													</button>
													<button
														type="button"
														className={`btn-danger-ghost btn-xs ${confirmRemoveWsId === ws.workspaceId ? "is-armed" : ""}`}
														onClick={() => {
															if (confirmRemoveWsId === ws.workspaceId) {
																setConfirmRemoveWsId(null);
																setMenuOpenWsId(null);
																void onDeleteWorkspace(ws.workspaceId);
															} else {
																setConfirmRemoveWsId(ws.workspaceId);
															}
														}}
													>
														<span>{confirmRemoveWsId === ws.workspaceId ? "确认移除?" : "移除"}</span>
													</button>
												</div>
												{tempStateByWs[ws.workspaceId] && !tempStateByWs[ws.workspaceId].loading && (
													<div className="ws-temp-clean-box">
														{tempStateByWs[ws.workspaceId].error ? (
															<span className="ws-temp-msg is-err">{tempStateByWs[ws.workspaceId].error}</span>
														) : tempStateByWs[ws.workspaceId].message ? (
															<span className="ws-temp-msg">{tempStateByWs[ws.workspaceId].message}</span>
														) : tempStateByWs[ws.workspaceId].scan && tempStateByWs[ws.workspaceId].scan!.artifacts.length > 0 ? (
															<>
																<span className="ws-temp-msg">
																	检测到 {tempStateByWs[ws.workspaceId].scan!.artifacts.length} 项临时缓存（
																	{formatTempBytes(tempStateByWs[ws.workspaceId].scan!.totalBytes)}）
																</span>
																<div className="ws-temp-actions">
																	<button
																		type="button"
																		className="btn-mono-primary btn-xs"
																		disabled={Boolean(tempStateByWs[ws.workspaceId].cleaning)}
																		onClick={() =>
																			void handleCleanTemps(
																				ws.workspaceId,
																				tempStateByWs[ws.workspaceId].scan!.artifacts.map((a) => a.path),
																			)
																		}
																	>
																		{tempStateByWs[ws.workspaceId].cleaning ? "清理中…" : "确认清理"}
																	</button>
																	<button
																		type="button"
																		className="btn-secondary btn-xs"
																		onClick={() =>
																			setTempStateByWs((prev) => {
																				const next = { ...prev };
																				delete next[ws.workspaceId];
																				return next;
																			})
																		}
																	>
																		取消
																	</button>
																</div>
															</>
														) : null}
													</div>
												)}
											</div>
										)}

										{!isCollapsed && (
											<div className="thread-list">
												{appMode === "rts" ? (
													visibleCampaigns.length === 0 ? (
														<div className="thread-empty-hint">暂无 RTS 战役</div>
													) : (
														visibleCampaigns.map((cmp) => {
															const isSelected = cmp.id === activeCampaignId;
															const isRunningCmp = ["scouting", "awaiting_blueprint", "running", "verifying"].includes(
																cmp.status,
															);
															return (
																<div
																	key={cmp.id}
																	className={`thread-item ${isSelected ? "is-selected" : ""}`}
																	onClick={() => onSelectCampaign(cmp.id)}
																>
																	<span className={`status-dot ${campaignStatusDotClass(cmp.status)}`} />
																	<div className="thread-meta">
																		<div className="thread-title" title={cmp.goal}>
																			{cmp.goal}
																		</div>
																		<div className="thread-sub">
																			<span>{cmp.defaultModelId}</span>
																			<span>· rev-{cmp.revision}</span>
																			<span className="thread-time">· {formatRelativeTime(cmp.updatedAt)}</span>
																		</div>
																	</div>
																	{!isRunningCmp && (
																		<div className="thread-hover-actions">
																			<button
																				type="button"
																				className="thread-delete-btn"
																				onClick={(e) => {
																					e.stopPropagation();
																					onDeleteCampaign(cmp.id);
																				}}
																				title="删除此 RTS 战役与隔离工作区"
																			>
																				<TrashIcon size={12} />
																			</button>
																		</div>
																	)}
																</div>
															);
														})
													)
												) : visibleThreads.length === 0 ? (
													<div className="thread-empty-hint">暂无会话</div>
												) : (
													visibleThreads.map((thr) => renderThreadItem(thr))
												)}

												{hiddenCount > 0 && (
													<button
														type="button"
														className="thread-more-btn"
														onClick={() =>
															setExpandedAllWs((prev) => ({ ...prev, [ws.workspaceId]: true }))
														}
													>
														展开其余 {hiddenCount} 个会话
													</button>
												)}
											</div>
										)}
									</section>
								);
							})}
						</div>
					))
				)}

				{appMode === "rts" && campaignsByWs.sandbox.length > 0 && (
					<div className="ws-category-block">
						<div className="ws-category-label">独立沙盘 / 历史战役</div>
						<div className="thread-list">
							{campaignsByWs.sandbox.map((cmp) => {
								const isSelected = cmp.id === activeCampaignId;
								const isRunningCmp = ["scouting", "awaiting_blueprint", "running", "verifying"].includes(cmp.status);
								return (
									<div
										key={cmp.id}
										className={`thread-item ${isSelected ? "is-selected" : ""}`}
										onClick={() => onSelectCampaign(cmp.id)}
									>
										<span className={`status-dot ${campaignStatusDotClass(cmp.status)}`} />
										<div className="thread-meta">
											<div className="thread-title" title={cmp.goal}>
												{cmp.goal}
											</div>
											<div className="thread-sub">
												<span>沙盘</span>
												<span>· rev-{cmp.revision}</span>
												<span className="thread-time">· {formatRelativeTime(cmp.updatedAt)}</span>
											</div>
										</div>
										{!isRunningCmp && (
											<div className="thread-hover-actions">
												<button
													type="button"
													className="thread-delete-btn"
													onClick={(e) => {
														e.stopPropagation();
														onDeleteCampaign(cmp.id);
													}}
													title="清理沙盘战役"
												>
													<TrashIcon size={12} />
												</button>
											</div>
										)}
									</div>
								);
							})}
						</div>
					</div>
				)}
			</div>

			{storageOpen && (
				<div className="sidebar-storage-drawer" data-testid="sidebar-storage-drawer">
					<div className="storage-drawer-head">
						<div className="storage-tabs" role="tablist">
							<button
								type="button"
								className={`storage-tab-btn ${storageTab === "archived" ? "is-active" : ""}`}
								onClick={() => setStorageTab("archived")}
							>
								已归档 ({archivedThreads.length})
							</button>
							<button
								type="button"
								className={`storage-tab-btn ${storageTab === "trash" ? "is-active" : ""}`}
								onClick={() => setStorageTab("trash")}
							>
								回收站 ({trashThreads.length})
							</button>
						</div>
						<button
							type="button"
							className="icon-btn-tiny"
							onClick={() => void loadStorageData()}
							title="刷新收纳箱"
							disabled={storageLoading}
						>
							<RefreshIcon size={12} />
						</button>
					</div>
					{storageErr && <div className="sidebar-err-banner">{storageErr}</div>}
					<div className="storage-list">
						{storageLoading ? (
							<div className="storage-empty">读取中…</div>
						) : storageTab === "archived" ? (
							archivedThreads.length === 0 ? (
								<div className="storage-empty">没有已归档会话</div>
							) : (
								archivedThreads.map((thr) => (
									<div key={thr.threadId} className="storage-item">
										<div className="storage-item-meta">
											<div className="storage-item-title" title={thr.title}>
												{thr.title}
											</div>
											<div className="storage-item-sub">{formatRelativeTime(thr.updatedAt)}</div>
										</div>
										<div className="storage-item-actions">
											{onUnarchiveThread && (
												<button
													type="button"
													className="btn-secondary btn-xs"
													onClick={() =>
														void Promise.resolve(onUnarchiveThread(thr.threadId)).then(() => loadStorageData())
													}
												>
													还原
												</button>
											)}
										</div>
									</div>
								))
							)
						) : trashThreads.length === 0 ? (
							<div className="storage-empty">回收站为空</div>
						) : (
							trashThreads.map((item) => (
								<div key={item.threadId} className="storage-item">
									<div className="storage-item-meta">
										<div className="storage-item-title" title={item.title}>
											{item.title}
										</div>
										<div className="storage-item-sub">删除于 {formatRelativeTime(item.deletedAt)}</div>
									</div>
									<div className="storage-item-actions">
										{onRestoreTrashThread && (
											<button
												type="button"
												className="btn-secondary btn-xs"
												onClick={() =>
													void Promise.resolve(onRestoreTrashThread(item.threadId)).then(() => loadStorageData())
												}
											>
												恢复
											</button>
										)}
									</div>
								</div>
							))
						)}
					</div>
				</div>
			)}

			<footer className="sidebar-footer">
				<button
					type="button"
					className={`footer-btn ${storageOpen ? "is-active" : ""}`}
					data-testid="sidebar-storage-btn"
					title="查看已归档会话和 14 天回收站"
					onClick={() => {
						const next = !storageOpen;
						setStorageOpen(next);
						if (next) void loadStorageData();
					}}
				>
					<LayersIcon size={14} />
					<span>收纳箱</span>
				</button>
				<button type="button" className="footer-btn" title="设置" onClick={() => onOpenSettings("general")}>
					<SettingsIcon size={14} />
					<span>设置</span>
				</button>
			</footer>
		</aside>
	);
}
