import { useState } from "react";
import type { DecisionCard } from "../../types.ts";

interface DecisionGatePanelProps {
	decisions: DecisionCard[];
	onResolve: (decision: DecisionCard, optionId: string) => Promise<void>;
}

const DECISION_KIND_BADGE: Record<DecisionCard["kind"], string> = {
	blueprint_approval: "作战蓝图审批",
	dangerous_shell: "终端命令确认",
	breach_escalation: "红方攻破防线",
	budget_exhausted: "矿脉预算告警",
};

export function DecisionGatePanel({ decisions, onResolve }: DecisionGatePanelProps) {
	const [busyId, setBusyId] = useState<string | null>(null);
	const [errorMsg, setErrorMsg] = useState<string | null>(null);

	const pending = decisions.filter((d) => d.status === "pending");
	if (pending.length === 0) return null;

	return (
		<section className="rts-decision-gate" aria-label="指挥官待决事件闸门">
			{errorMsg && <div className="composer-warn-banner">{errorMsg}</div>}
			{pending.map((card) => {
				const isBusy = busyId === card.decisionId;
				return (
					<div key={card.decisionId} className="rts-decision-card">
						<div className="rts-decision-head">
							<span className="rts-decision-kind">{DECISION_KIND_BADGE[card.kind] ?? card.kind}</span>
							{card.sectorId && <span className="badge-pill badge-branch">战区 {card.sectorId}</span>}
							<span className="rts-decision-title">{card.title}</span>
						</div>
						<p className="rts-decision-summary">{card.summary}</p>
						<div className="rts-decision-actions">
							{card.options.map((opt) => (
								<button
									key={opt.id}
									type="button"
									disabled={isBusy}
									className={
										opt.id.includes("abort") || opt.id.includes("reject") || opt.id.includes("deny")
											? "btn-secondary btn-sm"
											: "btn-mono-primary btn-sm"
									}
									title={opt.effect}
									onClick={async () => {
										setErrorMsg(null);
										setBusyId(card.decisionId);
										try {
											await onResolve(card, opt.id);
										} catch (err) {
											setErrorMsg(err instanceof Error ? err.message : String(err));
										} finally {
											setBusyId(null);
										}
									}}
								>
									{isBusy ? "处理中…" : opt.label}
								</button>
							))}
						</div>
					</div>
				);
			})}
		</section>
	);
}
