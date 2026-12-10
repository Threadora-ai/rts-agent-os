import type { ApprovalMode, CampaignSnapshot } from "../types.ts";
import { IconSidebar } from "./Icons.tsx";

interface TopHudProps {
	snapshot?: CampaignSnapshot;
	approvalMode: ApprovalMode;
	showFogHud: boolean;
	inspectorOpen: boolean;
	onToggleInspector: () => void;
	onOpenSettings: () => void;
}

function campaignStatusText(status?: CampaignSnapshot["campaign"]["status"]): { text: string; cls: string } {
	switch (status) {
		case "completed":
			return { text: "已交付", cls: "pill-success" };
		case "running":
			return { text: "构建中", cls: "pill-accent" };
		case "verifying":
			return { text: "红蓝验核中", cls: "pill-warn" };
		case "awaiting_blueprint":
			return { text: "待审批蓝图", cls: "pill-warn" };
		case "scouting":
			return { text: "侦察拆解中", cls: "pill-accent" };
		case "failed":
		case "cancelled":
			return { text: status === "failed" ? "已中止" : "已取消", cls: "pill-danger" };
		default:
			return { text: "就绪", cls: "" };
	}
}

function approvalBadgeText(mode: ApprovalMode): string {
	if (mode === "plan") return "审批：蓝图先审";
	if (mode === "strict") return "审批：严格把关";
	return "审批：自动托管";
}

export function TopHud(props: TopHudProps) {
	const snap = props.snapshot;
	const badge = campaignStatusText(snap?.campaign.status);
	const budget = snap?.budget;
	const fog = snap?.fog;

	return (
		<header className="top-hud">
			<div className="hud-cluster">
				<span className={`pill ${badge.cls}`}>{badge.text}</span>
				{snap ? (
					<>
						<span className="pill" style={{ fontFamily: "var(--font-mono)" }}>
							{snap.campaign.id} · rev {snap.campaign.revision}
						</span>
						<span className="pill" title="已消耗算力与花费">
							矿石 {budget?.committedTokens.toLocaleString() ?? 0} / {budget?.maxTokens.toLocaleString() ?? 0} · $
							{(budget?.committedCostUsd ?? 0).toFixed(4)}
						</span>
						<span className={`pill ${budget?.lowPower ? "pill-danger" : ""}`} title="并发工作路数">
							电力 {budget?.activePowerSlots ?? 0}/{budget?.maxPowerSlots ?? 3}
						</span>
						{props.showFogHud && (
							<span className="pill pill-accent" title="战争迷雾上下文隔离省下的 Token 比例">
								迷雾省算力 {fog?.netSavingsPct ?? 0}%
							</span>
						)}
					</>
				) : (
					<span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
						新建任务或选择左侧历史任务查看工程扇区地图
					</span>
				)}
			</div>

			<div className="hud-cluster">
				<button type="button" className="pill" onClick={props.onOpenSettings} style={{ cursor: "pointer" }}>
					{approvalBadgeText(props.approvalMode)}
				</button>
				<button type="button" className="btn btn-sm" onClick={props.onToggleInspector}>
					<IconSidebar size={13} />
					<span>{props.inspectorOpen ? "隐藏检查器" : "展开检查器"}</span>
				</button>
			</div>
		</header>
	);
}
