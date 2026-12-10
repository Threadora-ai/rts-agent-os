import { useState } from "react";
import type { DecisionCard } from "../types.ts";

interface DecisionModalProps {
	decision: DecisionCard;
	onResolve: (decision: DecisionCard, optionId: string) => Promise<void>;
}

function kindTitle(kind: DecisionCard["kind"]): string {
	switch (kind) {
		case "blueprint_approval":
			return "蓝图开建审批";
		case "dangerous_shell":
			return "危险命令确认";
		case "breach_escalation":
			return "红队阻塞升级决策";
		case "budget_exhausted":
			return "预算额度已用尽";
	}
}

export function DecisionModal(props: DecisionModalProps) {
	const [busyOption, setBusyOption] = useState<string | null>(null);
	const [errMsg, setErrMsg] = useState<string | null>(null);
	const d = props.decision;

	const pick = async (optionId: string): Promise<void> => {
		setBusyOption(optionId);
		setErrMsg(null);
		try {
			await props.onResolve(d, optionId);
		} catch (err) {
			setErrMsg(err instanceof Error ? err.message : String(err));
		} finally {
			setBusyOption(null);
		}
	};

	return (
		<div className="modal-backdrop">
			<div className="modal-card">
				<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
					<span className="pill pill-warn">{kindTitle(d.kind)}</span>
					<span style={{ fontSize: 11.5, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
						rev {d.expectedRevision} · {d.decisionId}
					</span>
				</div>

				<div>
					<h3 style={{ margin: "0 0 6px", fontSize: 16 }}>{d.title}</h3>
					<p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5 }}>{d.summary}</p>
				</div>

				<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
					{d.options.map((opt) => (
						<button
							key={opt.id}
							type="button"
							className="option-btn"
							disabled={busyOption !== null}
							onClick={() => void pick(opt.id)}
						>
							<div style={{ fontWeight: 600, fontSize: 13 }}>{opt.label}</div>
							<div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 2 }}>{opt.effect}</div>
						</button>
					))}
				</div>

				{errMsg && (
					<div className="pill pill-danger" style={{ borderRadius: 8, padding: "6px 10px" }}>
						{errMsg}
					</div>
				)}
			</div>
		</div>
	);
}
