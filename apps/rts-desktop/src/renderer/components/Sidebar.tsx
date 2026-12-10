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
	UNBOUND_WORKSPACE_ID,
	type WorkspaceMetaEntry,
	type WorkspaceMountRecord,
} from "../types.ts";
import { formatRelativeTime } from "../utils/format.ts";
import {
	ChevronIcon,
	EditIcon,
	FolderIcon,
	MoreIcon,
	PinIcon,
	PlusIcon,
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
					<button
						type="button"
						className="thread-delete-btn"
						onClick={(e) => {
							e.stopPropagation();
							onDeleteThread(thr.threadId);
						}}
						title="删除会话与工作副本"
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

			<footer className="sidebar-footer">
				<button type="button" className="footer-btn" title="设置" onClick={() => onOpenSettings("general")}>
					<SettingsIcon size={14} />
					<span>设置</span>
				</button>
			</footer>
		</aside>
	);
}
