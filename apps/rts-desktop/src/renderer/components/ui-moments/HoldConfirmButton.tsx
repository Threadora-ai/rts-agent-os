import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { isUiMotionEnabled } from "./motion.ts";

interface HoldConfirmButtonProps {
	label: string;
	holdingLabel?: string;
	doneLabel?: string;
	holdMs?: number;
	disabled?: boolean;
	title?: string;
	className?: string;
	icon?: ReactNode;
	onConfirm: () => void;
}

/**
 * Press-and-hold destructive safety confirmation adapted from guanmo-ai/ui-moments ("Hold to Confirm", MIT License).
 */
export function HoldConfirmButton({
	label,
	holdingLabel,
	doneLabel = "已确认",
	holdMs = 650,
	disabled = false,
	title,
	className,
	icon,
	onConfirm,
}: HoldConfirmButtonProps) {
	const [holding, setHolding] = useState(false);
	const [done, setDone] = useState(false);
	const fillRef = useRef<HTMLSpanElement | null>(null);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const animRef = useRef<Animation | null>(null);

	const clearHold = useCallback(() => {
		if (timerRef.current) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
		setHolding(false);
		try {
			animRef.current?.cancel();
		} catch {
			// Ignore
		}
		animRef.current = null;
		if (fillRef.current) {
			fillRef.current.style.transform = "scaleX(0)";
		}
	}, []);

	useEffect(() => {
		return () => {
			clearHold();
			if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
		};
	}, [clearHold]);

	const startHold = () => {
		if (disabled || holding || done) return;
		setHolding(true);
		const fill = fillRef.current;
		if (fill && isUiMotionEnabled() && typeof fill.animate === "function") {
			try {
				animRef.current?.cancel();
			} catch {
				// Ignore
			}
			animRef.current = fill.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], {
				duration: holdMs,
				easing: "cubic-bezier(0.45, 0, 0.6, 1)",
				fill: "forwards",
			});
		} else if (fill) {
			fill.style.transform = "scaleX(1)";
		}
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			setHolding(false);
			setDone(true);
			onConfirm();
			if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
			resetTimerRef.current = setTimeout(() => {
				setDone(false);
				if (fillRef.current) fillRef.current.style.transform = "scaleX(0)";
			}, 1400);
		}, holdMs);
	};

	return (
		<button
			type="button"
			disabled={disabled}
			title={title ?? "按住不放以确认危险操作"}
			data-holding={holding ? "true" : undefined}
			data-done={done ? "true" : undefined}
			className={`um-hold-btn ${className ?? ""}`}
			onPointerDown={(e) => {
				if (e.button === 0) startHold();
			}}
			onPointerUp={clearHold}
			onPointerLeave={clearHold}
			onPointerCancel={clearHold}
			onBlur={clearHold}
			onKeyDown={(e) => {
				if ((e.key === " " || e.key === "Enter") && !e.repeat) {
					e.preventDefault();
					startHold();
				}
			}}
			onKeyUp={(e) => {
				if (e.key === " " || e.key === "Enter") clearHold();
			}}
		>
			<span ref={fillRef} className="um-hold-fill" aria-hidden="true" />
			<span className="um-hold-label">
				{icon}
				<span>{done ? doneLabel : holding && holdingLabel ? holdingLabel : label}</span>
			</span>
		</button>
	);
}
