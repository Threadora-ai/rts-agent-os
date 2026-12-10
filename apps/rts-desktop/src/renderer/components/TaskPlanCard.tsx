import { useState } from "react";
import type { ThreadPlanState, ThreadPlanStep } from "../types.ts";
import { CheckIcon, ChevronIcon } from "./Icons.tsx";
import { SmoothCollapse } from "./SmoothCollapse.tsx";

interface TaskPlanCardProps {
	plan: ThreadPlanState;
	mode: "live" | "completed";
}

function StepStatusMark({ status }: { status: ThreadPlanStep["status"] }) {
	if (status === "done") {
		return (
			<span className="plan-step-mark st-done plan-check-draw" aria-label="已完成">
				<CheckIcon size={10} />
			</span>
		);
	}
	if (status === "in_progress") {
		return (
			<span className="plan-step-mark st-in_progress" aria-label="进行中">
				<span className="plan-step-core" />
			</span>
		);
	}
	if (status === "skipped") {
		return (
			<span className="plan-step-mark st-skipped" aria-label="已跳过">
				<span className="plan-step-dash" />
			</span>
		);
	}
	return <span className="plan-step-mark st-pending" aria-label="待开始" />;
}

export function TaskPlanCard({ plan, mode }: TaskPlanCardProps) {
	const [expanded, setExpanded] = useState(mode === "live");
	const totalSteps = plan.steps.length;
	if (totalSteps === 0) return null;

	const doneCount = plan.steps.filter((s) => s.status === "done").length;
	const skippedCount = plan.steps.filter((s) => s.status === "skipped").length;
	const inProgressStep = plan.steps.find((s) => s.status === "in_progress");
	const progressPct = Math.min(100, Math.round(((doneCount + skippedCount * 0.5) / totalSteps) * 100));
	const titleText = plan.title?.trim() || (mode === "live" ? "推进节奏" : "本次推进清单");

	const summaryText =
		mode === "live"
			? inProgressStep
				? `正处理：${inProgressStep.title}`
				: `${doneCount}/${totalSteps} 步已完成`
			: skippedCount > 0
				? `${doneCount}/${totalSteps} 步已完成（${skippedCount} 步跳过）`
				: `${doneCount}/${totalSteps} 步已完成`;

	return (
		<section
			className={`task-plan-card is-${mode} ${expanded ? "is-open" : ""}`}
			data-testid="task-plan-card"
			data-plan-mode={mode}
			aria-label="任务计划步骤"
		>
			{mode === "live" && (
				<div className="task-plan-progress-track" aria-hidden="true">
					<div className="task-plan-progress-fill" style={{ width: `${Math.max(8, progressPct)}%` }} />
				</div>
			)}

			<button
				type="button"
				className="task-plan-header"
				onClick={() => setExpanded((prev) => !prev)}
				aria-expanded={expanded}
			>
				<div className="task-plan-header-left">
					<span className={`task-plan-glyph ${mode === "live" ? "is-live" : "is-done"}`} aria-hidden="true">
						{mode === "completed" ? <CheckIcon size={11} /> : <span className="task-plan-pulse" />}
					</span>
					<span className="task-plan-title">{titleText}</span>
					<span className="task-plan-meta">{summaryText}</span>
				</div>
				<span className={`task-plan-chevron ${expanded ? "is-open" : ""}`}>
					<ChevronIcon size={12} />
				</span>
			</button>

			<SmoothCollapse open={expanded}>
				<div className="task-plan-body">
					{plan.note && <div className="task-plan-note">{plan.note}</div>}
					<ol className="task-plan-steps">
						{plan.steps.map((step) => (
							<li key={step.id} className={`task-plan-step st-${step.status}`}>
								<StepStatusMark status={step.status} />
								<div className="task-plan-step-copy">
									<span className="task-plan-step-title">{step.title}</span>
									{step.detail && <span className="task-plan-step-detail">{step.detail}</span>}
								</div>
							</li>
						))}
					</ol>
				</div>
			</SmoothCollapse>
		</section>
	);
}
