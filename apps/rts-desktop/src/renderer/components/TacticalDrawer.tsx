import type { SubagentActivity, ThreadDiffFile, ThreadRecord } from "../types.ts";
import { formatDurationMs, formatTokPerSec } from "../utils/format.ts";

interface TacticalDrawerProps {
	open: boolean;
	thread?: ThreadRecord;
	subagents: SubagentActivity[];
	diff: ThreadDiffFile[];
}

const STRATEGY_LABEL: Record<string, string> = {
	auto: "Auto 智能判断",
	only: "Only 主模直出",
	ultra: "Ultra 多代并行",
};

const PERM_LABEL: Record<string, string> = {
	none: "不许读",
	"read-only": "只读",
	"write-only": "只写",
	"read-write": "可读写",
	"full-access": "全权接管",
};

export function TacticalDrawer({ open, thread, subagents, diff }: TacticalDrawerProps) {
	if (!open || !thread) return null;

	const totalPrompt = thread.usage.inputTokens + thread.usage.cacheReadTokens;
	const hitPct = thread.usage.cacheHitPct;
	const totalDurationMs = thread.usage.totalDurationMs ?? 0;
	const avgTps = thread.usage.avgTokensPerSec ?? 0;

	return (
		<section className="tactical-drawer" aria-label="协同状态与缓存监视抽屉">
			<div className="tactical-grid">
				<div className="tac-card">
					<div className="tac-label">主模型单位（Master）</div>
					<div className="tac-value">
						{thread.mainProviderId} / {thread.mainModelId}
					</div>
					<div className="tac-sub">
						推进：{STRATEGY_LABEL[thread.strategy] ?? thread.strategy} · 权限：{PERM_LABEL[thread.permissionLevel]}
					</div>
				</div>

				<div className="tac-card">
					<div className="tac-label">子代理单位（Subagent）</div>
					<div className="tac-value">
						{thread.subProviderId} / {thread.subModelId}
					</div>
					<div className="tac-sub">
						{subagents.length === 0
							? "当前尚未派遣子代理"
							: `最近 ${subagents.slice(-2).map((s) => `${s.role}(${s.status === "running" ? "执行中" : "完成"})`).join(" / ")}`}
					</div>
				</div>

				<div className="tac-card">
					<div className="tac-label">KV 缓存与生成速率</div>
					<div className="tac-value">
						{hitPct.toFixed(1)}%{" "}
						<span className="tac-inline-muted">
							（读缓存 {thread.usage.cacheReadTokens.toLocaleString()} / 输入 {totalPrompt.toLocaleString()}）
						</span>
					</div>
					<div className="tac-sub">
						{avgTps > 0 ? `均速 ${formatTokPerSec(avgTps)}` : "等待吞吐采样"}
						{totalDurationMs > 0 ? ` · 累计耗时 ${formatDurationMs(totalDurationMs)}` : ""}
					</div>
					<div className="tac-bar-track">
						<div className="tac-bar-fill" style={{ width: `${Math.min(100, Math.max(0, hitPct))}%` }} />
					</div>
				</div>

				<div className="tac-card">
					<div className="tac-label">沙箱隔离区</div>
					<div className="tac-value">
						{thread.sandboxMode === "worktree" ? "影分身安全副本" : "原地直接修改"}
					</div>
					<div className="tac-sub">
						待确认改动文件：{diff.length} 个 · 累计花费 ${thread.usage.totalCostUsd.toFixed(4)}
					</div>
				</div>
			</div>
			<div className="tac-footer-note">
				阶段 2 将把此抽屉扩展为可点击的 2.5D 多兵种战术地图与红蓝对抗监视面板。
			</div>
		</section>
	);
}
