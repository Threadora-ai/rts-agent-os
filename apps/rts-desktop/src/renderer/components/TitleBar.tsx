import type { AppMode, CampaignRecord, WorkspaceMountRecord } from "../types.ts";
import { LayersIcon, MoonIcon, RtsPrismMark, SunIcon } from "./Icons.tsx";

interface TitleBarProps {
	appMode: AppMode;
	appVersion?: string;
	workspace?: WorkspaceMountRecord;
	campaign?: CampaignRecord;
	theme: "dark" | "light";
	workbenchOpen: boolean;
	canToggleWorkbench?: boolean;
	onToggleWorkbench: () => void;
	onToggleTheme: () => void;
}

export function TitleBar({
	appMode,
	appVersion,
	workspace,
	campaign,
	theme,
	workbenchOpen,
	canToggleWorkbench = false,
	onToggleWorkbench,
	onToggleTheme,
}: TitleBarProps) {
	const projectLabel =
		appMode === "rts"
			? campaign?.source?.kind === "mount"
				? campaign.source.workspaceName
				: workspace && workspace.kind !== "unbound"
					? workspace.name
					: campaign
						? "独立沙盘"
						: undefined
			: workspace && workspace.kind !== "unbound"
				? workspace.name
				: undefined;

	return (
		<header className="titlebar">
			<div className="titlebar-left">
				<div className="brand-mark" aria-hidden="true">
					<RtsPrismMark size={16} className="brand-mark-svg" />
				</div>
				<span className="brand-title">RTS-Agent OS</span>
				{appVersion && (
					<span className="brand-version" data-testid="app-version-badge">
						v{appVersion}
					</span>
				)}
				{projectLabel && (
					<div className="titlebar-crumbs">
						<span className="crumb-sep">/</span>
						<span className="crumb-ws" title={workspace?.rootPath}>
							{projectLabel}
						</span>
					</div>
				)}
			</div>

			<div className="titlebar-right">
				{canToggleWorkbench && (
					<button
						type="button"
						className={`topbar-btn ${workbenchOpen ? "is-active" : ""}`}
						onClick={onToggleWorkbench}
						title={appMode === "rts" ? "打开或收起文件与模块工作台" : "打开或收起文件与证据工作台"}
					>
						{appMode === "rts" && <LayersIcon size={14} />}
						<span>{appMode === "rts" ? "模块与文件" : "工作台"}</span>
					</button>
				)}

				<button
					type="button"
					className="topbar-icon-btn"
					onClick={onToggleTheme}
					title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
				>
					{theme === "dark" ? <SunIcon size={14} /> : <MoonIcon size={14} />}
				</button>
			</div>
		</header>
	);
}
