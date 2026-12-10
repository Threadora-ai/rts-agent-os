import { useEffect, useMemo, useState } from "react";
import { desktopApi } from "../../api.ts";
import type { CampaignRecord, NormalVsRtsComparison, ThreadRecord, WorkspaceMountRecord } from "../../types.ts";
import { formatDurationMs, formatTokPerSec } from "../../utils/format.ts";

interface ComparisonModalProps {
	open: boolean;
	campaign: CampaignRecord;
	threads: ThreadRecord[];
	workspaces: WorkspaceMountRecord[];
	onClose: () => void;
}

export function ComparisonModal({ open, campaign, threads, workspaces, onClose }: ComparisonModalProps) {
	const sortedThreads = useMemo(() => {
		const targetWsId = campaign.source?.kind === "mount" ? campaign.source.workspaceId : campaign.workspaceId;
		return [...threads].sort((a, b) => {
			const aSame = targetWsId && a.workspaceId === targetWsId ? 0 : 1;
			const bSame = targetWsId && b.workspaceId === targetWsId ? 0 : 1;
			if (aSame !== bSame) return aSame - bSame;
			return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
		});
	}, [threads, campaign]);

	const [selectedThreadId, setSelectedThreadId] = useState("");
	const [data, setData] = useState<NormalVsRtsComparison | null>(null);
	const [errMsg, setErrMsg] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);

	useEffect(() => {
		if (!open) return;
		if (sortedThreads.length === 0) {
			setSelectedThreadId("");
			setData(null);
			return;
		}
		if (!selectedThreadId || !sortedThreads.some((t) => t.threadId === selectedThreadId)) {
			setSelectedThreadId(sortedThreads[0].threadId);
		}
	}, [open, sortedThreads, selectedThreadId]);

	useEffect(() => {
		if (!open || !selectedThreadId) return;
		let alive = true;
		setLoading(true);
		setErrMsg(null);
		void desktopApi
			.compareCampaignWithThread(campaign.id, selectedThreadId)
			.then((res) => {
				if (alive) setData(res);
			})
			.catch((err) => {
				if (alive) setErrMsg(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [open, campaign.id, selectedThreadId]);

	if (!open) return null;

	const wsNameMap = new Map(workspaces.map((w) => [w.workspaceId, w.name]));

	return (
		<div className="rts-modal-backdrop" role="dialog" aria-modal="true" aria-label="普通会话与 RTS 作战公平对比">
			<div className="rts-modal-card rts-cmp-modal">
				<header className="rts-modal-head">
					<div>
						<h3>RTS 作战 vs 正常会话（同口径性能与省流对比）</h3>
						<p className="muted-sm">
							采用完全相同的 KV 缓存分母公式（含写入缓存）和有效吐字速率算法，直接比对两者在速度、花费与上下文隔离上的真实差异。
						</p>
					</div>
					<button type="button" className="btn-mono-primary btn-sm" onClick={onClose}>
						关闭
					</button>
				</header>

				{sortedThreads.length === 0 ? (
					<div className="rts-empty-panel">当前还没有已跑完的正常会话记录。请先切换到「正常会话」跑一轮对话再对比。</div>
				) : (
					<>
						<div className="rts-cmp-picker">
							<label className="field-block" style={{ flex: 1 }}>
								<span>选择用于对照的「正常会话」</span>
								<select value={selectedThreadId} onChange={(e) => setSelectedThreadId(e.target.value)}>
									{sortedThreads.map((t) => {
										const targetWsId = campaign.source?.kind === "mount" ? campaign.source.workspaceId : campaign.workspaceId;
										const same = Boolean(targetWsId && t.workspaceId === targetWsId);
										return (
											<option key={t.threadId} value={t.threadId}>
												{same ? "★ 同项目 · " : `${wsNameMap.get(t.workspaceId) ?? "其它项目"} · `}
												{t.title}（{t.mainModelId} · ${t.usage.totalCostUsd.toFixed(4)}）
											</option>
										);
									})}
								</select>
							</label>
							{data && (
								<span className={`badge-pill ${data.sameWorkspace ? "badge-worktree" : "badge-warn"}`}>
									{data.sameWorkspace ? "同一工作目录基准" : "不同目录参考对比"}
								</span>
							)}
						</div>

						{errMsg && <div className="composer-warn-banner">{errMsg}</div>}
						{loading && <div className="muted-sm">正在计算对比统计…</div>}

						{data && (
							<div className="rts-cmp-grid">
								<div className="rts-cmp-card">
									<div className="rts-cmp-card-title">正常会话 · Normal</div>
									<div className="rts-cmp-sub">
										{data.normal.title} · {data.normal.mainProviderId}/{data.normal.mainModelId} · 策略 {data.normal.strategy}
									</div>
									<dl className="rts-cmp-dl">
										<div>
											<dt>实际耗时</dt>
											<dd>{formatDurationMs(data.normal.wallDurationMs ?? data.normal.usage.totalDurationMs ?? 0)}</dd>
										</div>
										<div>
											<dt>有效吐字均速</dt>
											<dd>{formatTokPerSec(data.normal.usage.avgTokensPerSec ?? 0) || "待采样"}</dd>
										</div>
										<div>
											<dt>KV 缓存命中</dt>
											<dd>
												{data.normal.usage.cacheHitPct.toFixed(1)}%
												{typeof data.normal.cacheEligibleInputTokens === "number"
													? `（基数 ${data.normal.cacheEligibleInputTokens.toLocaleString()}）`
													: ""}
											</dd>
										</div>
										<div>
											<dt>累计 Token / 费用</dt>
											<dd>
												{data.normal.usage.totalTokens.toLocaleString()} · ${data.normal.usage.totalCostUsd.toFixed(4)}
											</dd>
										</div>
									</dl>
								</div>

								<div className="rts-cmp-card is-rts">
									<div className="rts-cmp-card-title">
										RTS 2.5D 作战 · {data.rts.completedSectorCount ?? data.rts.sectorCount}/{data.rts.sectorCount}{" "}
										战区完成
									</div>
									<div className="rts-cmp-sub">
										{data.rts.defaultProviderId}/{data.rts.defaultModelId} · 实证缺陷{" "}
										{data.rts.verifiedDefectsCount ?? data.rts.findingsCount} / 已修{" "}
										{data.rts.repairedDefectsCount ?? 0}
									</div>
									<dl className="rts-cmp-dl">
										<div>
											<dt>墙钟 / 累计耗时</dt>
											<dd>
												{formatDurationMs(data.rts.wallDurationMs ?? data.rts.usage.wallDurationMs ?? data.rts.usage.totalDurationMs)}
												（模型 {formatDurationMs(data.rts.usage.totalDurationMs)}）
											</dd>
										</div>
										<div>
											<dt>有效吐字均速</dt>
											<dd>{formatTokPerSec(data.rts.usage.avgTokensPerSec) || "待采样"}</dd>
										</div>
										<div>
											<dt>KV 缓存命中</dt>
											<dd>
												{data.rts.usage.cacheHitPct.toFixed(1)}%
												{typeof data.rts.cacheEligibleInputTokens === "number"
													? `（基数 ${data.rts.cacheEligibleInputTokens.toLocaleString()}）`
													: ""}
											</dd>
										</div>
										<div>
											<dt>累计 Token / 费用</dt>
											<dd>
												{data.rts.usage.totalTokens.toLocaleString()} · ${data.rts.usage.totalCostUsd.toFixed(4)}
											</dd>
										</div>
									</dl>
								</div>

								<div className="rts-cmp-delta-bar">
									<div>
										<span>墙钟加速比：</span>
										<strong>
											{typeof data.deltas.speedupRatio === "number"
												? `${data.deltas.speedupRatio.toFixed(2)}x`
												: data.deltas.durationDeltaMs <= 0
													? `快 ${formatDurationMs(Math.abs(data.deltas.durationDeltaMs))}`
													: `慢 ${formatDurationMs(data.deltas.durationDeltaMs)}`}
										</strong>
									</div>
									<div>
										<span>迷雾上下文省流：</span>
										<strong>
											{data.deltas.fogSavingsPct.toFixed(1)}%（少喂{" "}
											{data.deltas.fogSavedEstimatedTokens.toLocaleString()} 估算 Tokens）
										</strong>
									</div>
									<div>
										<span>费用差值（RTS − 正常）：</span>
										<strong>
											{data.deltas.costDeltaUsd >= 0 ? "+" : ""}
											${data.deltas.costDeltaUsd.toFixed(4)}
										</strong>
									</div>
									<div>
										<span>缓存命中差：</span>
										<strong>
											{data.deltas.cacheHitDeltaPct >= 0 ? "+" : ""}
											{data.deltas.cacheHitDeltaPct.toFixed(1)}%
										</strong>
									</div>
								</div>
							</div>
						)}
					</>
				)}
			</div>
		</div>
	);
}
