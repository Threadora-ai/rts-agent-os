import { type ReactNode, useEffect, useRef } from "react";
import { isUiMotionEnabled } from "./motion.ts";

interface PaperPlaneSendButtonProps {
	disabled?: boolean;
	title?: string;
	ariaLabel?: string;
	className?: string;
	onSend: () => void;
	children?: ReactNode;
}

/**
 * Expressive paper-plane launch send button adapted from guanmo-ai/ui-moments ("Paper Plane", MIT License).
 * Keeps `.btn-send` bounding box always valid for desktop smoke layout gates.
 */
export function PaperPlaneSendButton({
	disabled = false,
	title,
	ariaLabel = "发送消息",
	className,
	onSend,
	children,
}: PaperPlaneSendButtonProps) {
	const planeRef = useRef<HTMLSpanElement | null>(null);
	const animRef = useRef<Animation | null>(null);

	useEffect(() => {
		return () => {
			try {
				animRef.current?.cancel();
			} catch {
				// Ignore
			}
		};
	}, []);

	const handleClick = () => {
		if (disabled) return;
		const plane = planeRef.current;
		if (plane && isUiMotionEnabled() && typeof plane.animate === "function") {
			try {
				animRef.current?.cancel();
			} catch {
				// Ignore
			}
			const launch = plane.animate(
				[
					{ transform: "none", opacity: 1 },
					{ transform: "translate(-3px, 2px) rotate(8deg)", opacity: 1, offset: 0.2 },
					{ transform: "translate(32px, -24px) rotate(-14deg) scale(0.45)", opacity: 0 },
				],
				{ duration: 360, easing: "cubic-bezier(0.5, 0, 0.75, 0)" },
			);
			animRef.current = launch;
			launch.onfinish = () => {
				if (!plane.isConnected) return;
				animRef.current = plane.animate(
					[
						{ transform: "translate(-24px, 12px) rotate(10deg) scale(0.55)", opacity: 0 },
						{ transform: "none", opacity: 1 },
					],
					{ duration: 340, easing: "cubic-bezier(0.2, 0.8, 0.3, 1.15)" },
				);
			};
		}
		onSend();
	};

	return (
		<button
			type="button"
			disabled={disabled}
			title={title}
			aria-label={ariaLabel}
			onClick={handleClick}
			className={`btn-send um-paper-plane-btn ${className ?? ""}`}
		>
			<span ref={planeRef} className="um-send-plane" aria-hidden="true">
				{children ?? (
					<svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
						<path d="M21 3 10 14" />
						<path d="m21 3-6.5 18-3.8-7.5L3 9.7 21 3Z" />
					</svg>
				)}
			</span>
		</button>
	);
}
