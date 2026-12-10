import { useState } from "react";
import type { ThreadQuestionAnswerInput, ThreadQuestionCard } from "../types.ts";
import { CheckIcon, MessageCircleIcon } from "./Icons.tsx";

interface AskUserCardProps {
	question: ThreadQuestionCard;
	onAnswer: (questionId: string, input: ThreadQuestionAnswerInput) => Promise<void>;
}

export function AskUserCard({ question, onAnswer }: AskUserCardProps) {
	const defaultIds = question.options.filter((o) => o.recommended).map((o) => o.id);
	const [selectedIds, setSelectedIds] = useState<string[]>(defaultIds.slice(0, question.multiSelect ? 5 : 1));
	const [customText, setCustomText] = useState("");
	const [submitting, setSubmitting] = useState(false);

	const toggleOption = (id: string) => {
		if (submitting) return;
		if (question.multiSelect) {
			setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
		} else {
			setSelectedIds((prev) => (prev[0] === id ? [] : [id]));
		}
	};

	const canSubmit = (selectedIds.length > 0 || customText.trim().length > 0) && !submitting;

	const handleSubmit = async () => {
		if (!canSubmit) return;
		setSubmitting(true);
		try {
			await onAnswer(question.questionId, {
				...(selectedIds.length > 0 ? { selectedOptionIds: selectedIds } : {}),
				...(customText.trim() ? { customText: customText.trim() } : {}),
			});
		} finally {
			setSubmitting(false);
		}
	};

	const handleDismiss = async () => {
		if (submitting) return;
		setSubmitting(true);
		try {
			await onAnswer(question.questionId, { dismissed: true });
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<section
			className="ask-user-card"
			data-testid="ask-user-card"
			data-question-id={question.questionId}
			aria-label="需要你拿个主意"
		>
			<div className="ask-user-head">
				<span className="ask-user-icon" aria-hidden="true">
					<MessageCircleIcon size={14} />
				</span>
				<span className="ask-user-kicker">{question.multiSelect ? "可多选 · 想听听你的想法" : "先跟你对齐一下"}</span>
			</div>

			<div className="ask-user-prompt">{question.prompt}</div>
			{question.context && <p className="ask-user-context">{question.context}</p>}

			<div className="ask-user-options" role={question.multiSelect ? "group" : "radiogroup"}>
				{question.options.map((opt) => {
					const isSelected = selectedIds.includes(opt.id);
					return (
						<button
							key={opt.id}
							type="button"
							className={`ask-user-option ${isSelected ? "is-selected" : ""}`}
							data-testid="ask-user-option"
							data-option-id={opt.id}
							aria-pressed={isSelected}
							disabled={submitting}
							onClick={() => toggleOption(opt.id)}
						>
							<span className={`ask-user-check ${question.multiSelect ? "is-multi" : ""}`} aria-hidden="true">
								{isSelected && <CheckIcon size={10} />}
							</span>
							<div className="ask-user-option-copy">
								<div className="ask-user-option-title">
									<span>{opt.label}</span>
									{opt.recommended && <span className="ask-user-rec-badge">建议</span>}
								</div>
								{opt.description && <span className="ask-user-option-desc">{opt.description}</span>}
							</div>
						</button>
					);
				})}
			</div>

			{question.allowCustomText !== false && (
				<input
					type="text"
					className="ask-user-custom-input"
					data-testid="ask-user-custom-input"
					placeholder="或者自己补充一句（可选）…"
					value={customText}
					disabled={submitting}
					onChange={(e) => setCustomText(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey && canSubmit) {
							e.preventDefault();
							void handleSubmit();
						}
					}}
				/>
			)}

			<div className="ask-user-actions">
				<button
					type="button"
					className="btn-primary btn-sm"
					data-testid="ask-user-submit"
					disabled={!canSubmit}
					onClick={() => void handleSubmit()}
				>
					{submitting ? "正在继续…" : "确认并继续"}
				</button>
				<button
					type="button"
					className="btn-link btn-sm"
					data-testid="ask-user-dismiss"
					disabled={submitting}
					onClick={() => void handleDismiss()}
				>
					先按你的判断来
				</button>
			</div>
		</section>
	);
}
