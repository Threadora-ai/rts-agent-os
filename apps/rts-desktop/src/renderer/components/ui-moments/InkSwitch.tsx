import { type ReactNode, useEffect, useRef } from "react";
import { isUiMotionEnabled } from "./motion.ts";

interface InkSwitchProps {
	checked: boolean;
	onToggle: () => void;
	disabled?: boolean;
	label?: string;
	activeLabel?: string;
	icon?: ReactNode;
	testId?: string;
	title?: string;
	className?: string;
	tone?: "accent" | "red";
	ariaLabel?: string;
}

/**
 * Tactile ink-splash toggle switch adapted from guanmo-ai/ui-moments ("Ink Switch", MIT License).
 * Fires radial clip-path fill, knob squash-stretch, and 3 micro-droplet bursts on state change.
 */
export function InkSwitch({
	checked,
	onToggle,
	disabled = false,
	label,
	activeLabel,
	icon,
	testId,
	title,
	className,
	tone = "accent",
	ariaLabel,
}: InkSwitchProps) {
	const trackRef = useRef<HTMLSpanElement | null>(null);
	const fillRef = useRef<HTMLSpanElement | null>(null);
	const knobRef = useRef<HTMLSpanElement | null>(null);
	const prevCheckedRef = useRef<boolean | null>(null);
	const animsRef = useRef<Animation[]>([]);

	useEffect(() => {
		const prev = prevCheckedRef.current;
		prevCheckedRef.current = checked;
		if (prev === null || prev === checked) return;

		for (const a of animsRef.current) {
			try {
				a.cancel();
			} catch {
				// Ignore animation cancel errors
			}
		}
		animsRef.current = [];

		if (!isUiMotionEnabled()) return;
		const knob = knobRef.current;
		const fill = fillRef.current;
		const track = trackRef.current;
		if (!knob || !fill || !track || typeof knob.animate !== "function") return;

		animsRef.current.push(
			knob.animate(
				[
					{ scale: "1 1" },
					{ scale: "1.28 0.84", offset: 0.32 },
					{ scale: "0.94 1.06", offset: 0.68 },
					{ scale: "1 1" },
				],
				{ duration: 480, easing: "cubic-bezier(0.3, 0.7, 0.4, 1)" },
			),
		);

		if (checked) {
			animsRef.current.push(
				fill.animate(
					[
						{ clipPath: "circle(0px at 10px 50%)" },
						{ clipPath: "circle(8px at 10px 50%)", offset: 0.18 },
						{ clipPath: "circle(44px at 10px 50%)" },
					],
					{ duration: 540, easing: "cubic-bezier(0.2, 0.75, 0.25, 1)" },
				),
			);
			const drops = track.querySelectorAll<HTMLElement>(".um-ink-splash i");
			drops.forEach((drop, idx) => {
				const angle = ((-55 + idx * 55) * Math.PI) / 180;
				const x = Math.cos(angle) * (12 + idx * 2.5);
				const y = Math.sin(angle) * 8;
				animsRef.current.push(
					drop.animate(
						[
							{ opacity: 1, transform: "translate(0, 0) scale(1)" },
							{ opacity: 1, transform: `translate(${x}px, ${y}px) scale(0.9)`, offset: 0.55 },
							{ opacity: 0, transform: `translate(${x * 1.25}px, ${y * 1.25}px) scale(0)` },
						],
						{ duration: 420, delay: 30 + idx * 25, easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" },
					),
				);
			});
		} else {
			animsRef.current.push(
				fill.animate(
					[
						{ clipPath: "circle(44px at 26px 50%)" },
						{ clipPath: "circle(10px at 26px 50%)", offset: 0.7 },
						{ clipPath: "circle(0px at 26px 50%)" },
					],
					{ duration: 380, easing: "cubic-bezier(0.5, 0, 0.3, 1)" },
				),
			);
		}
	}, [checked]);

	useEffect(() => {
		return () => {
			for (const a of animsRef.current) {
				try {
					a.cancel();
				} catch {
					// Ignore
				}
			}
			animsRef.current = [];
		};
	}, []);

	const shownLabel = checked && activeLabel ? activeLabel : label;

	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={ariaLabel ?? shownLabel ?? "切换开关"}
			data-testid={testId}
			disabled={disabled}
			title={title}
			onClick={onToggle}
			className={`um-ink-switch tone-${tone} ${checked ? "is-on" : ""} ${className ?? ""}`}
		>
			{icon && <span className="um-ink-icon">{icon}</span>}
			{shownLabel && <span className="um-ink-label">{shownLabel}</span>}
			<span ref={trackRef} className="um-ink-track" aria-hidden="true">
				<span ref={fillRef} className="um-ink-fill" />
				<span className="um-ink-splash">
					<i />
					<i />
					<i />
				</span>
				<span ref={knobRef} className="um-ink-knob" />
			</span>
		</button>
	);
}
