import { useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "../api.ts";
import type {
	EvidenceFocusRequest,
	PreviewState,
	RedBlueCheckRun,
	StreamingDraft,
	ThreadArtifactScope,
	ThreadDiffFile,
	ThreadMessageRecord,
	ThreadRecord,
	ThreadToolCallRecord,
	TurnDeliveryFileRecord,
} from "../types.ts";
import {
	buildPreviewCandidateGroups,
	extractLatestTurnArtifacts,
	extractSessionArtifacts,
	normalizeRelArtifactPath,
	partitionWorkbenchFiles,
} from "../utils/artifact-scope.ts";
import { isDirectOpenAllowed } from "../utils/format.ts";
import { CodeIcon, DiffIcon, ExternalIcon, EyeIcon, FolderIcon, TerminalIcon, XIcon } from "./Icons.tsx";
import { highlightCodeNodes } from "./MarkdownView.tsx";

export type WorkbenchTab = "diff" | "files" | "preview" | "terminal";

interface WorkbenchProps {
	thread?: ThreadRecord;
	diff: ThreadDiffFile[];
	files: Array<{ path: string; size: number }>;
	filesTruncated?: boolean;
	sessionArtifacts?: TurnDeliveryFileRecord[];
	messages: ThreadMessageRecord[];
	streamingDraft?: StreamingDraft;
	preview?: PreviewState;
	activeTab: WorkbenchTab;
	focusArtifact?: { path: string; mode: "preview" | "files"; nonce: number } | null;
	focusEvidence?: EvidenceFocusRequest | null;
	redBlueCheckRuns?: RedBlueCheckRun[];
	applyError?: { message: string; conflictingPaths?: string[] } | null;
	onSelectTab: (tab: WorkbenchTab) => void;
	onCloseDrawer?: () => void;
	onApplyDiff: () => Promise<void>;
	onDiscardDiff: () => Promise<void>;
	onRefreshFiles: () => Promise<void>;
	onStartPreview: (entryPath?: string) => Promise<void>;
	onStopPreview: () => Promise<void>;
}

interface ParsedDiffRow {
	kind: "hunk" | "add" | "del" | "ctx";
	oldLn?: number;
	newLn?: number;
	text: string;
}

function parseUnifiedDiffRows(patch: string): ParsedDiffRow[] {
	const rows: ParsedDiffRow[] = [];
	let oldLine = 0;
	let newLine = 0;
	let seenHunk = false;

	for (const rawLine of patch.split(/\r?\n/)) {
		if (
			rawLine.startsWith("Index:") ||
			rawLine.startsWith("===") ||
			rawLine.startsWith("--- ") ||
			rawLine.startsWith("+++ ") ||
			rawLine.startsWith("\\ No newline")
		) {
			continue;
		}
		const hunkMatch = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
		if (hunkMatch) {
			seenHunk = true;
			oldLine = Number(hunkMatch[1]);
			newLine = Number(hunkMatch[2]);
			rows.push({ kind: "hunk", text: rawLine });
			continue;
		}
		if (!seenHunk) {
			rows.push({ kind: "ctx", text: rawLine });
			continue;
		}
		if (rawLine.startsWith("+")) {
			rows.push({ kind: "add", newLn: newLine, text: rawLine });
			newLine += 1;
		} else if (rawLine.startsWith("-")) {
			rows.push({ kind: "del", oldLn: oldLine, text: rawLine });
			oldLine += 1;
		} else {
			rows.push({ kind: "ctx", oldLn: oldLine, newLn: newLine, text: rawLine || " " });
			oldLine += 1;
			newLine += 1;
		}
	}
	return rows;
}

function guessLanguage(filePath: string): string | undefined {
	const ext = filePath.split(".").pop()?.toLowerCase();
	switch (ext) {
		case "ts":
		case "tsx":
			return "typescript";
		case "js":
		case "jsx":
		case "mjs":
		case "cjs":
			return "javascript";
		case "json":
			return "json";
		case "css":
			return "css";
		case "html":
		case "svg":
		case "xml":
			return "xml";
		case "md":
			return "markdown";
		case "py":
			return "python";
		default:
			return undefined;
	}
}

export function Workbench({
	thread,
	diff,
	files,
	filesTruncated = false,
	sessionArtifacts,
	messages,
	streamingDraft,
	preview,
	activeTab,
	focusArtifact,
	focusEvidence,
	redBlueCheckRuns = [],
	applyError,
	onSelectTab,
	onCloseDrawer,
	onApplyDiff,
	onDiscardDiff,
	onRefreshFiles,
	onStartPreview,
	onStopPreview,
}: WorkbenchProps) {
	const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
	const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
	const [fileContent, setFileContent] = useState<string>("");
	const [fileLoading, setFileLoading] = useState(false);
	const [fileFilter, setFileFilter] = useState("");
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	const [busyAction, setBusyAction] = useState(false);
	const highlightedLineRef = useRef<HTMLDivElement | null>(null);
	const highlightedCheckRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		setSelectedDiffPath((prev) => {
			if (prev && diff.some((d) => d.path === prev)) return prev;
			return diff[0]?.path ?? null;
		});
	}, [diff]);

	useEffect(() => {
		if (!thread || !selectedFilePath) {
			setFileContent("");
			return;
		}
		let cancelled = false;
		setFileLoading(true);
		void desktopApi
			.readThreadFile(thread.threadId, selectedFilePath)
			.then((res) => {
				if (!cancelled) setFileContent(res.content);
			})
			.catch((err) => {
				if (!cancelled) setFileContent(`// 无法读取文件：${err instanceof Error ? err.message : String(err)}`);
			})
			.finally(() => {
				if (!cancelled) setFileLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [thread?.threadId, selectedFilePath]);

	const activeDiff = useMemo(
		() => diff.find((d) => d.path === selectedDiffPath) ?? diff[0],
		[diff, selectedDiffPath],
	);

	const totalAdditions = diff.reduce((sum, d) => sum + d.additions, 0);
	const totalDeletions = diff.reduce((sum, d) => sum + d.deletions, 0);

	const turnArtifacts = useMemo(
		() => extractLatestTurnArtifacts(messages, thread?.workingDir),
		[messages, thread?.workingDir],
	);
	const derivedSessionArtifacts = useMemo(
		() =>
			extractSessionArtifacts({
				snapshotSessionArtifacts: sessionArtifacts,
				messages,
				workingDir: thread?.workingDir,
			}),
		[sessionArtifacts, messages, thread?.workingDir],
	);

	const [fileScope, setFileScope] = useState<ThreadArtifactScope>(() =>
		derivedSessionArtifacts.length > 0 ? "session" : "project",
	);

	const partitionedFiles = useMemo(
		() =>
			partitionWorkbenchFiles({
				turnArtifacts,
				sessionArtifacts: derivedSessionArtifacts,
				projectFiles: files,
				scope: fileScope,
				filter: fileFilter,
			}),
		[turnArtifacts, derivedSessionArtifacts, files, fileScope, fileFilter],
	);

	const previewGroups = useMemo(
		() =>
			buildPreviewCandidateGroups({
				turnArtifacts,
				sessionArtifacts: derivedSessionArtifacts,
				projectFiles: files,
			}),
		[turnArtifacts, derivedSessionArtifacts, files],
	);
	const [previewEntry, setPreviewEntry] = useState<string>("");
	const [previewViewport, setPreviewViewport] = useState<"fluid" | "desktop" | "mobile">("fluid");
	const [previewReloadNonce, setPreviewReloadNonce] = useState(0);

	useEffect(() => {
		setSelectedFilePath(null);
		setSelectedDiffPath(null);
		setFileContent("");
		setPreviewEntry("");
		setFileScope(derivedSessionArtifacts.length > 0 ? "session" : "project");
	}, [thread?.threadId]);

	useEffect(() => {
		if (!preview?.running) return;
		if (thread?.status === "running" || thread?.status === "waiting_approval") return;
		setPreviewReloadNonce((n) => n + 1);
	}, [preview?.running, preview?.url, thread?.revision, thread?.status, diff.length, focusArtifact?.nonce]);

	useEffect(() => {
		if (previewEntry && !previewGroups.allPaths.includes(previewEntry)) {
			setPreviewEntry("");
		}
		if (!previewEntry && previewGroups.recommendedAutoEntry) {
			setPreviewEntry(previewGroups.recommendedAutoEntry);
		}
	}, [previewGroups, previewEntry]);

	useEffect(() => {
		if (!focusArtifact) return;
		const targetPath = normalizeRelArtifactPath(focusArtifact.path, thread?.workingDir);
		if (focusArtifact.mode === "files") {
			setSelectedFilePath(targetPath || focusArtifact.path);
			const lower = (targetPath || focusArtifact.path).toLowerCase();
			if (turnArtifacts.some((f) => f.path.toLowerCase() === lower)) {
				setFileScope("turn");
			} else if (derivedSessionArtifacts.some((f) => f.path.toLowerCase() === lower)) {
				setFileScope("session");
			} else {
				setFileScope("project");
			}
			void onRefreshFiles();
		} else if (focusArtifact.mode === "preview") {
			setPreviewEntry(targetPath || focusArtifact.path);
			void onRefreshFiles();
		}
	}, [focusArtifact?.nonce]);

	useEffect(() => {
		if (!focusEvidence) return;
		if (focusEvidence.kind === "code" && focusEvidence.relPath) {
			const norm = normalizeRelArtifactPath(focusEvidence.relPath, thread?.workingDir);
			setSelectedFilePath(norm || focusEvidence.relPath);
			const lower = (norm || focusEvidence.relPath).toLowerCase();
			if (turnArtifacts.some((f) => f.path.toLowerCase() === lower)) {
				setFileScope("turn");
			} else if (derivedSessionArtifacts.some((f) => f.path.toLowerCase() === lower)) {
				setFileScope("session");
			} else {
				setFileScope("project");
			}
			onSelectTab("files");
			void onRefreshFiles();
		} else if (focusEvidence.kind === "diff" && focusEvidence.relPath) {
			setSelectedDiffPath(focusEvidence.relPath);
			onSelectTab("diff");
		} else if (focusEvidence.kind === "command") {
			onSelectTab("terminal");
		}
	}, [focusEvidence?.nonce]);

	useEffect(() => {
		if (focusEvidence?.kind === "code" && activeTab === "files" && highlightedLineRef.current) {
			highlightedLineRef.current.scrollIntoView({ block: "center", behavior: "auto" });
		} else if (focusEvidence?.kind === "command" && activeTab === "terminal" && highlightedCheckRef.current) {
			highlightedCheckRef.current.scrollIntoView({ block: "center", behavior: "auto" });
		}
	}, [focusEvidence?.nonce, activeTab, fileContent, redBlueCheckRuns.length]);

	const terminalEntries = useMemo(() => {
		const list: ThreadToolCallRecord[] = [];
		for (const m of messages) {
			if (m.toolCalls) {
				for (const tc of m.toolCalls) {
					list.push(tc);
				}
			}
		}
		if (streamingDraft) {
			for (const tc of streamingDraft.toolCalls) {
				list.push(tc);
			}
		}
		return list;
	}, [messages, streamingDraft]);

	const highlightedFileLines = useMemo(() => {
		if (!selectedFilePath || !fileContent) return [];
		const lines = fileContent.split(/\r?\n/);
		return lines.slice(0, 1500);
	}, [selectedFilePath, fileContent]);

	const isBusyThread = thread?.status === "running" || thread?.status === "waiting_approval";

	if (!thread) {
		return (
			<aside className="workbench workbench-empty">
				<div className="muted-sm">选择或新建对话后，右侧会显示实时文件树、红绿 Diff 对比、本地预览和终端记录。</div>
			</aside>
		);
	}

	return (
		<aside className="workbench">
			<div className="wb-tabs">
				<button
					type="button"
					className={`wb-tab ${activeTab === "diff" ? "is-active" : ""}`}
					onClick={() => onSelectTab("diff")}
				>
					<DiffIcon size={14} />
					<span>变更 Diff</span>
					{diff.length > 0 && <span className="wb-count">{diff.length}</span>}
				</button>
				<button
					type="button"
					className={`wb-tab ${activeTab === "files" ? "is-active" : ""}`}
					onClick={() => {
						onSelectTab("files");
						void onRefreshFiles();
					}}
				>
					<CodeIcon size={14} />
					<span>文件代码</span>
				</button>
				<button
					type="button"
					className={`wb-tab ${activeTab === "preview" ? "is-active" : ""}`}
					onClick={() => {
						onSelectTab("preview");
						void onRefreshFiles();
					}}
				>
					<EyeIcon size={14} />
					<span>预览</span>
				</button>
				<button
					type="button"
					className={`wb-tab ${activeTab === "terminal" ? "is-active" : ""}`}
					onClick={() => onSelectTab("terminal")}
				>
					<TerminalIcon size={14} />
					<span>终端与检查</span>
				</button>
				{onCloseDrawer && (
					<button
						type="button"
						className="btn-link wb-drawer-close"
						data-testid="workbench-drawer-close"
						onClick={onCloseDrawer}
						title="按 Esc 关闭抽屉"
					>
						<XIcon size={13} />
						<span>收起</span>
					</button>
				)}
			</div>

			{activeTab === "diff" && (
				<div className="wb-body wb-diff-layout">
					<div className="wb-diff-toolbar">
						<div className="wb-diff-stats">
							<span>{diff.length} 个改动文件</span>
							<span className="diff-plus">+{totalAdditions}</span>
							<span className="diff-minus">-{totalDeletions}</span>
							{thread.sandboxMode !== "worktree" && (
								<span className="wb-diff-mode-hint">原地写入 · 仅展示本会话变更</span>
							)}
						</div>
						<div className="wb-diff-actions">
							{thread.sandboxMode === "worktree" && (
								<>
									{confirmDiscard ? (
										<>
											<button
												type="button"
												className="btn-danger btn-sm"
												disabled={busyAction || isBusyThread}
												onClick={() => {
													setBusyAction(true);
													setConfirmDiscard(false);
													void onDiscardDiff().finally(() => setBusyAction(false));
												}}
											>
												确定撤销
											</button>
											<button
												type="button"
												className="btn-secondary btn-sm"
												onClick={() => setConfirmDiscard(false)}
											>
												取消
											</button>
										</>
									) : (
										<button
											type="button"
											className="btn-danger-ghost btn-sm"
											disabled={diff.length === 0 || busyAction || isBusyThread}
											onClick={() => setConfirmDiscard(true)}
										>
											撤销修改
										</button>
									)}
									<button
										type="button"
										className="btn-primary btn-sm"
										disabled={diff.length === 0 || busyAction || isBusyThread}
										onClick={() => {
											setBusyAction(true);
											void onApplyDiff().finally(() => setBusyAction(false));
										}}
									>
										应用到原项目
									</button>
								</>
							)}
						</div>
					</div>

					{applyError && (
						<div className="wb-conflict-banner">
							<strong>合并冲突拦截：</strong>
							<span>{applyError.message}</span>
							{applyError.conflictingPaths && applyError.conflictingPaths.length > 0 && (
								<div className="conflict-paths">{applyError.conflictingPaths.join(", ")}</div>
							)}
						</div>
					)}

					{diff.length === 0 ? (
						<div className="wb-empty-state">当前会话还没有相对于起点的新文件改动。</div>
					) : (
						<>
							<div className="wb-diff-file-strip">
								{diff.map((file) => (
									<button
										key={file.path}
										type="button"
										className={`diff-file-chip ${activeDiff?.path === file.path ? "is-selected" : ""}`}
										onClick={() => setSelectedDiffPath(file.path)}
									>
										<span className={`diff-tag tag-${file.status}`}>
											{file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M"}
										</span>
										<span className="diff-chip-path">{file.path}</span>
										<span className="diff-plus">+{file.additions}</span>
										<span className="diff-minus">-{file.deletions}</span>
									</button>
								))}
							</div>

							{activeDiff && (
								<div className="wb-diff-viewer" tabIndex={0} aria-label="代码变更对比区域">
									{parseUnifiedDiffRows(activeDiff.patch).map((row, idx) => {
										const cls =
											row.kind === "add"
												? "diff-line diff-add"
												: row.kind === "del"
													? "diff-line diff-del"
													: row.kind === "hunk"
														? "diff-line diff-hunk"
														: "diff-line";
										return (
											<div key={`${activeDiff.path}-${idx}`} className={cls}>
												<span className="diff-ln">{row.oldLn ?? ""}</span>
												<span className="diff-ln">{row.newLn ?? ""}</span>
												<span className="diff-txt">{row.text}</span>
											</div>
										);
									})}
								</div>
							)}
						</>
					)}
				</div>
			)}

			{activeTab === "files" && (
				<div className="wb-body wb-files-layout">
					<div className="wb-file-sidebar">
						<div className="wb-scope-pills" role="tablist" aria-label="文件视图范围">
							{(
								[
									{ id: "turn" as const, label: "本轮", count: partitionedFiles.counts.turn },
									{ id: "session" as const, label: "本会话", count: partitionedFiles.counts.session },
									{ id: "project" as const, label: "项目文件", count: partitionedFiles.counts.project },
								]
							).map((tab) => (
								<button
									key={tab.id}
									type="button"
									role="tab"
									aria-selected={fileScope === tab.id}
									className={`wb-scope-pill ${fileScope === tab.id ? "is-active" : ""}`}
									onClick={() => setFileScope(tab.id)}
								>
									<span>{tab.label}</span>
									<span className="wb-scope-count">{tab.count}</span>
								</button>
							))}
						</div>
						<div className="wb-file-filter">
							<input
								placeholder="筛选路径…"
								value={fileFilter}
								onChange={(e) => setFileFilter(e.target.value)}
							/>
						</div>
						<div className="wb-file-list">
							{partitionedFiles.items.length === 0 ? (
								<div className="wb-file-empty">
									{fileScope === "turn"
										? "本轮还没有产出新文件，可切换「项目文件」查看目录存量。"
										: fileScope === "session"
											? "本会话暂无新写入，可切换「项目文件」查看目录存量。"
											: "没有匹配的工作区文件。"}
								</div>
							) : (
								partitionedFiles.items.map((f) => (
									<button
										key={`${f.scope}:${f.path}`}
										type="button"
										className={`wb-file-item ${selectedFilePath === f.path ? "is-selected" : ""}`}
										onClick={() => setSelectedFilePath(f.path)}
										title={f.path}
									>
										<span className="wb-file-item-path">{f.path}</span>
										{f.action && (
											<span className={`wb-file-item-badge act-${f.action}`}>
												{f.action === "added" ? "新建" : f.action === "deleted" ? "删" : "改"}
											</span>
										)}
									</button>
								))
							)}
							{fileScope === "project" && filesTruncated && (
								<div className="wb-file-truncated-note">
									目录文件较多，仅显示前 500 项，可用上方筛选框定位。
								</div>
							)}
						</div>
					</div>
					<div className="wb-code-viewer">
						{!selectedFilePath ? (
							<div className="wb-empty-state">点击左侧文件查看源代码</div>
						) : fileLoading ? (
							<div className="wb-empty-state">正在读取文件…</div>
						) : (
							<div className="wb-code-lines">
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
														threadId: thread.threadId,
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
													threadId: thread.threadId,
												})
											}
											title="在资源管理器中定位"
										>
											<FolderIcon size={12} />
											<span>文件夹</span>
										</button>
									</div>
								</div>
								<div className="wb-code-lines-scroll">
									{highlightedFileLines.map((lineText, idx) => {
										const ln = idx + 1;
										const isTargeted =
											focusEvidence?.kind === "code" &&
											focusEvidence.relPath === selectedFilePath &&
											focusEvidence.lineStart !== undefined &&
											ln >= focusEvidence.lineStart &&
											ln <= (focusEvidence.lineEnd ?? focusEvidence.lineStart);
										const isFirstHighlighted =
											isTargeted && ln === focusEvidence?.lineStart;
										return (
											<div
												key={ln}
												ref={isFirstHighlighted ? highlightedLineRef : undefined}
												className={`wb-code-line ${isTargeted ? "is-highlighted" : ""}`}
												data-line-number={ln}
												data-highlighted={isTargeted ? "true" : undefined}
											>
												<span className="wb-code-ln">{ln}</span>
												<code className="wb-code-text hljs">
													{highlightCodeNodes(lineText || " ", guessLanguage(selectedFilePath))}
												</code>
											</div>
										);
									})}
								</div>
							</div>
						)}
					</div>
				</div>
			)}

			{activeTab === "preview" && (
				<div className="wb-body wb-preview-layout">
					<div className="wb-diff-toolbar">
						<div className="wb-preview-select">
							<select value={previewEntry} onChange={(e) => setPreviewEntry(e.target.value)}>
								{previewGroups.allPaths.length === 0 ? (
									<option value="">目录内暂无 HTML / SVG 文件</option>
								) : (
									<>
										<option value="">选择要预览的文件（默认不自动打开旧产物）</option>
										{previewGroups.turnPaths.length > 0 && (
											<optgroup label="本轮新产物">
												{previewGroups.turnPaths.map((p) => (
													<option key={`turn:${p}`} value={p}>
														{`本轮 · ${p}`}
													</option>
												))}
											</optgroup>
										)}
										{previewGroups.sessionPaths.length > 0 && (
											<optgroup label="本会话产物">
												{previewGroups.sessionPaths.map((p) => (
													<option key={`session:${p}`} value={p}>
														{`本会话 · ${p}`}
													</option>
												))}
											</optgroup>
										)}
										{previewGroups.projectPaths.length > 0 && (
											<optgroup label="项目存量文件（历史）">
												{previewGroups.projectPaths.map((p) => (
													<option key={`project:${p}`} value={p}>
														{`项目文件 · ${p}`}
													</option>
												))}
											</optgroup>
										)}
									</>
								)}
							</select>
						</div>
						<div className="wb-diff-actions">
							{previewEntry && (
								<>
									{isDirectOpenAllowed(previewEntry) && (
										<button
											type="button"
											className="btn-chip-action"
											onClick={() =>
												void desktopApi.openLocalFile({ path: previewEntry, threadId: thread.threadId })
											}
											title="在系统默认浏览器中打开"
										>
											<ExternalIcon size={12} />
											<span>浏览器打开</span>
										</button>
									)}
									<button
										type="button"
										className="btn-chip-action"
										onClick={() =>
											void desktopApi.revealInExplorer({ path: previewEntry, threadId: thread.threadId })
										}
										title="打开所在文件夹"
									>
										<FolderIcon size={12} />
									</button>
								</>
							)}
							{preview?.running ? (
								<>
									<div className="wb-preview-viewport-group" role="group" aria-label="预览视口宽度">
										{(
											[
												{ id: "fluid", label: "自适应" },
												{ id: "desktop", label: "桌面 1280" },
												{ id: "mobile", label: "窄屏 390" },
											] as const
										).map((vp) => (
											<button
												key={vp.id}
												type="button"
												className={`wb-vp-btn ${previewViewport === vp.id ? "is-active" : ""}`}
												onClick={() => setPreviewViewport(vp.id)}
											>
												{vp.label}
											</button>
										))}
									</div>
									<button
										type="button"
										className="btn-chip-action"
										onClick={() => setPreviewReloadNonce((n) => n + 1)}
										title="重新加载预览画面"
									>
										刷新
									</button>
									<button type="button" className="btn-danger-ghost btn-sm" onClick={() => void onStopPreview()}>
										停止预览
									</button>
								</>
							) : (
								<button
									type="button"
									className="btn-primary btn-sm"
									disabled={!previewEntry}
									onClick={() => void onStartPreview(previewEntry || undefined)}
								>
									启动本地预览
								</button>
							)}
						</div>
					</div>
					{preview?.running && preview.url ? (
						<div className={`wb-preview-stage vp-${previewViewport}`} data-testid="wb-preview-stage">
							<iframe
								key={`${preview.url}::${previewReloadNonce}`}
								className="wb-preview-frame"
								src={`${preview.url}${preview.url.includes("?") ? "&" : "?"}_r=${previewReloadNonce}`}
								title="隔离本地预览"
								sandbox="allow-scripts"
							/>
						</div>
					) : (
						<div className="wb-empty-state">
							在顶部下拉选一个 HTML/SVG 文件并点「启动本地预览」，即可在沙箱环回端口中查看渲染效果。
						</div>
					)}
				</div>
			)}

			{activeTab === "terminal" && (
				<div className="wb-body wb-terminal-layout">
					{redBlueCheckRuns.length === 0 && terminalEntries.length === 0 ? (
						<div className="wb-empty-state">当前会话还没有工具或红蓝检查命令记录。</div>
					) : (
						<div className="wb-terminal-list">
							{redBlueCheckRuns.map((run) => {
								const isTargeted =
									focusEvidence?.kind === "command" && focusEvidence.checkRunId === run.checkRunId;
								return (
									<div
										key={run.checkRunId}
										ref={isTargeted ? highlightedCheckRef : undefined}
										className={`wb-term-item ${isTargeted ? "is-highlighted" : ""}`}
										data-check-run-id={run.checkRunId}
										data-highlighted={isTargeted ? "true" : undefined}
									>
										<div className="wb-term-head">
											<span className="tool-name">{run.title}</span>
											<span className={`tool-status st-${run.status}`}>{run.status}</span>
											{typeof run.durationMs === "number" && (
												<span className="tool-dur">{run.durationMs}ms</span>
											)}
										</div>
										<div className="wb-term-summary">{run.summary}</div>
										{(run.runtimeEvidence || run.staging) && (
											<div className="red-check-meta-chips">
												{run.runtimeEvidence && (
													<>
														<span className="red-check-meta-chip">
															入口: {run.runtimeEvidence.entryPath}
														</span>
														<span className="red-check-meta-chip">
															{run.runtimeEvidence.reused ? "缓存复用" : "Chromium 实测"}
														</span>
													</>
												)}
												{run.staging && (
													<span className="red-check-meta-chip">
														{run.staging.mode === "scoped" ? "增量隔离" : "完整隔离"}{" "}
														{run.staging.copiedFiles}/{run.staging.inventoryFiles} 文件
													</span>
												)}
											</div>
										)}
										{run.command && (
											<pre className="wb-term-args">{[run.command, ...(run.args ?? [])].join(" ")}</pre>
										)}
										{run.outputExcerpt && <pre className="wb-term-out">{run.outputExcerpt}</pre>}
									</div>
								);
							})}
							{terminalEntries.map((tc) => (
								<div key={tc.toolCallId} className="wb-term-item">
									<div className="wb-term-head">
										<span className="tool-name">{tc.toolName}</span>
										<span className={`tool-status st-${tc.status}`}>{tc.status}</span>
										{typeof tc.durationMs === "number" && (
											<span className="tool-dur">{tc.durationMs}ms</span>
										)}
									</div>
									<pre className="wb-term-args">{JSON.stringify(tc.args)}</pre>
									{tc.outputText && <pre className="wb-term-out">{tc.outputText}</pre>}
								</div>
							))}
						</div>
					)}
				</div>
			)}
		</aside>
	);
}
