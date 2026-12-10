import type {
	CampaignSnapshot,
	InspectorTab,
	LiveFeedEntry,
	PreviewState,
	SectorBlueprint,
	VerificationFinding,
} from "../types.ts";
import { IconDiff, IconDownload, IconEye, IconFile, IconShield, IconTerminal } from "./Icons.tsx";

interface InspectorPanelProps {
	tab: InspectorTab;
	onSelectTab: (tab: InspectorTab) => void;
	snapshot?: CampaignSnapshot;
	selectedSector?: SectorBlueprint;
	logs: LiveFeedEntry[];
	files: Array<{ path: string; size: number }>;
	selectedFilePath?: string;
	selectedFileContent?: string;
	onSelectFile: (path: string) => void;
	diffText: string;
	onRefreshDiff: () => void;
	findings: VerificationFinding[];
	onManualVerify: () => void;
	verifyingManual: boolean;
	previewState?: PreviewState;
	onStartPreview: () => void;
	onStopPreview: () => void;
	onExportComplianceReport: () => void;
}

export function InspectorPanel(props: InspectorPanelProps) {
	const sector = props.selectedSector;

	return (
		<aside className="inspector-drawer">
			<div className="inspector-tabs">
				<button
					type="button"
					className={`tab-btn ${props.tab === "live" ? "active" : ""}`}
					onClick={() => props.onSelectTab("live")}
				>
					<IconTerminal size={13} />
					<span>实况</span>
				</button>
				<button
					type="button"
					className={`tab-btn ${props.tab === "files" ? "active" : ""}`}
					onClick={() => props.onSelectTab("files")}
				>
					<IconFile size={13} />
					<span>文件 ({props.files.length})</span>
				</button>
				<button
					type="button"
					className={`tab-btn ${props.tab === "diff" ? "active" : ""}`}
					onClick={() => props.onSelectTab("diff")}
				>
					<IconDiff size={13} />
					<span>对比</span>
				</button>
				<button
					type="button"
					className={`tab-btn ${props.tab === "findings" ? "active" : ""}`}
					onClick={() => props.onSelectTab("findings")}
				>
					<IconShield size={13} />
					<span>红蓝 ({props.findings.length})</span>
				</button>
				<button
					type="button"
					className={`tab-btn ${props.tab === "preview" ? "active" : ""}`}
					onClick={() => props.onSelectTab("preview")}
				>
					<IconEye size={13} />
					<span>预览</span>
				</button>
			</div>

			<div className="inspector-body">
				{sector && (
					<div className="sector-detail-card">
						<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
							<strong>{sector.name}</strong>
							<span className="pill">
								HP {sector.hp}/{sector.maxHp}
							</span>
						</div>
						<div style={{ color: "var(--text-secondary)" }}>{sector.objective}</div>
						<div style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-muted)" }}>
							写范围：{sector.writeRoots.join(", ") || "(只读侦察)"}
						</div>
					</div>
				)}

				{props.tab === "live" && (
					<div className="feed-list">
						{props.logs.length === 0 && (
							<div style={{ fontSize: 12, color: "var(--text-muted)" }}>
								等待运行事件流。历史任务可切换上方「文件 / 对比 / 红蓝 / 预览」查看交付产物。
							</div>
						)}
						{props.logs.map((entry) => (
							<div key={entry.id} className={`feed-item ${entry.tone ?? ""}`}>
								<div style={{ fontSize: 10.5, color: "var(--text-muted)", marginBottom: 2 }}>
									{entry.at} · {entry.sectorId ?? "全局"}
								</div>
								<div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{entry.text}</div>
							</div>
						))}
					</div>
				)}

				{props.tab === "files" && (
					<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
						<div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
							{props.files.map((f) => (
								<button
									key={f.path}
									type="button"
									className={`history-item ${props.selectedFilePath === f.path ? "active" : ""}`}
									onClick={() => props.onSelectFile(f.path)}
								>
									<div className="history-row">
										<span style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>{f.path}</span>
										<span className="history-meta">{f.size} B</span>
									</div>
								</button>
							))}
						</div>
						{props.selectedFilePath && (
							<pre className="code-viewer">{props.selectedFileContent ?? "读取文件中..."}</pre>
						)}
					</div>
				)}

				{props.tab === "diff" && (
					<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
						<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
							<span style={{ fontSize: 12, color: "var(--text-secondary)" }}>版本 Git 变更对比</span>
							<button type="button" className="btn btn-sm" onClick={props.onRefreshDiff}>
								刷新
							</button>
						</div>
						<pre className="code-viewer">
							{(props.diffText || "暂无代码变更。").split("\n").map((line, i) => {
								const cls =
									line.startsWith("+") && !line.startsWith("+++")
										? "diff-add"
										: line.startsWith("-") && !line.startsWith("---")
											? "diff-del"
											: "";
								return (
									<div key={`${i}-${line.slice(0, 12)}`} className={cls}>
										{line}
									</div>
								);
							})}
						</pre>
					</div>
				)}

				{props.tab === "findings" && (
					<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
						{props.snapshot && (
							<div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
								<button
									type="button"
									className="btn btn-sm"
									disabled={props.verifyingManual}
									onClick={props.onManualVerify}
								>
									{props.verifyingManual ? "三波审计中..." : "运行红队三波审计"}
								</button>
								<button type="button" className="btn btn-sm" onClick={props.onExportComplianceReport}>
									<IconDownload size={12} />
									<span>导出合规报告</span>
								</button>
							</div>
						)}
						{props.findings.length === 0 && (
							<div className="feed-item heal">红蓝三波检验未发现阻塞性问题。</div>
						)}
						{props.findings.map((f) => (
							<div
								key={f.findingId}
								className={`feed-item ${f.status === "repaired" ? "heal" : f.severity === "P0" ? "red" : "warn"}`}
							>
								<div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, marginBottom: 4 }}>
									<span>
										Wave {f.wave} · {f.severity}
									</span>
									<span>{f.status === "repaired" ? "已修复" : f.status === "escalated" ? "已上报" : "待处理"}</span>
								</div>
								<div style={{ fontWeight: 600 }}>{f.summary}</div>
								<div style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-secondary)", marginTop: 4 }}>
									{f.filePath}
									{f.lineStart ? `:${f.lineStart}` : ""}
								</div>
							</div>
						))}
					</div>
				)}

				{props.tab === "preview" && (
					<div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1 }}>
						<div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
							{props.previewState?.running ? (
								<>
									<button type="button" className="btn btn-sm btn-danger" onClick={props.onStopPreview}>
										停止预览端口
									</button>
									{props.previewState.url && (
										<a
											className="btn btn-sm"
											href={props.previewState.url}
											target="_blank"
											rel="noreferrer"
											style={{ textDecoration: "none" }}
										>
											新窗口打开 ↗
										</a>
									)}
								</>
							) : (
								<button
									type="button"
									className="btn btn-sm btn-primary"
									disabled={!props.snapshot}
									onClick={props.onStartPreview}
								>
									启动隔离端口预览
								</button>
							)}
						</div>
						{props.previewState?.running && props.previewState.url ? (
							<iframe title="产物隔离预览" className="preview-frame" src={props.previewState.url} />
						) : (
							<div className="feed-item">点击上方按钮将在本机隔离端口托管渲染产物 HTML 页面。</div>
						)}
					</div>
				)}
			</div>
		</aside>
	);
}
