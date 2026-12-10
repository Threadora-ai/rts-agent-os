import type { CampaignRecord, NavTab, ThemePreset } from "../types.ts";
import { IconMap, IconPalette, IconPlus, IconShield, IconSidebar, IconSliders } from "./Icons.tsx";

interface SidebarProps {
	collapsed: boolean;
	onToggleCollapse: () => void;
	activeNav: NavTab;
	onSelectNav: (nav: NavTab) => void;
	campaigns: CampaignRecord[];
	activeCampaignId?: string;
	onSelectCampaign: (campaignId: string) => void;
	onNewCampaign: () => void;
	kernelOnline: boolean;
	theme: ThemePreset;
	onCycleTheme: () => void;
}

function statusDotClass(status: CampaignRecord["status"]): string {
	if (status === "completed") return "dot-green";
	if (status === "failed" || status === "cancelled") return "dot-red";
	if (status === "awaiting_blueprint" || status === "verifying") return "dot-amber";
	return "dot-blue";
}

function themeLabel(theme: ThemePreset): string {
	if (theme === "claude-light") return "Claude 暖白";
	if (theme === "tactical-slate") return "冷灰蓝图";
	return "Codex 深炭";
}

export function Sidebar(props: SidebarProps) {
	return (
		<aside className="sidebar">
			<div className="sidebar-header">
				<div className="brand-lockup">
					<div className="brand-emblem">RTS</div>
					{!props.collapsed && (
						<div>
							<div className="brand-title">RTS-Agent OS</div>
							<div className="brand-sub">工程调度工作台</div>
						</div>
					)}
				</div>
				<button
					type="button"
					className="btn btn-sm btn-ghost"
					onClick={props.onToggleCollapse}
					title={props.collapsed ? "展开侧边栏" : "收起侧边栏"}
				>
					<IconSidebar />
				</button>
			</div>

			<div className="sidebar-actions">
				<button
					type="button"
					className="btn btn-primary"
					style={{ width: "100%" }}
					onClick={props.onNewCampaign}
					title="新建作战战役"
				>
					<IconPlus size={14} />
					{!props.collapsed && <span>新建任务</span>}
				</button>
			</div>

			<nav className="nav-group">
				<button
					type="button"
					className={`nav-btn ${props.activeNav === "command" ? "active" : ""}`}
					onClick={() => props.onSelectNav("command")}
				>
					<IconMap />
					{!props.collapsed && <span>作战台</span>}
				</button>
				<button
					type="button"
					className={`nav-btn ${props.activeNav === "barracks" ? "active" : ""}`}
					onClick={() => props.onSelectNav("barracks")}
				>
					<IconShield />
					{!props.collapsed && <span>兵营与工具</span>}
				</button>
				<button
					type="button"
					className={`nav-btn ${props.activeNav === "settings" ? "active" : ""}`}
					onClick={() => props.onSelectNav("settings")}
				>
					<IconSliders />
					{!props.collapsed && <span>设置</span>}
				</button>
			</nav>

			{!props.collapsed && (
				<>
					<div className="sidebar-section-label">
						<span>最近任务</span>
						<span>{props.campaigns.length}</span>
					</div>
					<div className="campaign-history">
						{props.campaigns.length === 0 && (
							<div style={{ fontSize: 12, color: "var(--text-muted)", padding: "8px 10px" }}>
								还没有运行记录，在下方输入一句需求即可开工。
							</div>
						)}
						{props.campaigns.map((cmp) => (
							<button
								key={cmp.id}
								type="button"
								className={`history-item ${cmp.id === props.activeCampaignId ? "active" : ""}`}
								onClick={() => props.onSelectCampaign(cmp.id)}
							>
								<div className="history-row">
									<span className={`dot ${statusDotClass(cmp.status)}`} />
									<span className="history-goal" style={{ flex: 1 }}>
										{cmp.goal}
									</span>
								</div>
								<div className="history-row history-meta">
									<span>{cmp.id}</span>
									<span>rev {cmp.revision}</span>
								</div>
							</button>
						))}
					</div>
				</>
			)}

			<div className="sidebar-footer">
				<span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
					<span className={`dot ${props.kernelOnline ? "dot-green" : "dot-red"}`} />
					{!props.collapsed && <span>{props.kernelOnline ? "本地内核就绪" : "未连接"}</span>}
				</span>
				{!props.collapsed && (
					<button type="button" className="btn btn-sm" onClick={props.onCycleTheme} title="切换主题外观">
						<IconPalette />
						<span>{themeLabel(props.theme)}</span>
					</button>
				)}
			</div>
		</aside>
	);
}
