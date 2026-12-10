interface BreathOrbLoaderProps {
	variant?: "orb" | "signal";
	size?: number;
	tone?: "accent" | "red" | "ok";
	className?: string;
}

/**
 * Ambient activity indicators adapted from guanmo-ai/ui-moments ("Breath Orb" & "Signal Return", MIT License).
 */
export function BreathOrbLoader({
	variant = "orb",
	size = 16,
	tone = "accent",
	className,
}: BreathOrbLoaderProps) {
	if (variant === "signal") {
		return (
			<span
				className={`um-signal-return tone-${tone} ${className ?? ""}`}
				style={{ width: Math.round(size * 1.45), height: size }}
				aria-hidden="true"
			>
				<span className="um-signal-rail is-out" />
				<span className="um-signal-rail is-back" />
				<span className="um-signal-dot" />
			</span>
		);
	}

	return (
		<span
			className={`um-breath-orb tone-${tone} ${className ?? ""}`}
			style={{ width: size, height: size }}
			aria-hidden="true"
		>
			<span className="um-orb-ring is-outer" />
			<span className="um-orb-ring" />
			<span className="um-orb-core" />
		</span>
	);
}
