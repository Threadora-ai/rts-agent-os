import { useEffect, useState } from "react";
import { isUiMotionEnabled } from "./motion.ts";

interface OdometerNumberProps {
	value: string;
	className?: string;
}

/**
 * Rolling numeric digit counter adapted from guanmo-ai/ui-moments ("Odometer Stepper", MIT License).
 * Keeps plain text strictly intact via hidden accessible value + CSS generated digit strips so `innerText` stays clean.
 */
export function OdometerNumber({ value, className }: OdometerNumberProps) {
	const [animated, setAnimated] = useState<boolean>(() => isUiMotionEnabled());

	useEffect(() => {
		setAnimated(isUiMotionEnabled());
	}, [value]);

	if (!animated) {
		return <span className={`um-odometer is-static ${className ?? ""}`}>{value}</span>;
	}

	return (
		<span className={`um-odometer ${className ?? ""}`}>
			{Array.from(value).map((ch, idx) => {
				if (ch >= "0" && ch <= "9") {
					const digit = Number(ch);
					return (
						<span key={`d-${idx}`} className="um-odometer-reel">
							<span className="um-odometer-value">{ch}</span>
							<span
								className="um-odometer-strip"
								aria-hidden="true"
								style={{ transform: `translateY(${-digit * 1.35}em)` }}
							/>
						</span>
					);
				}
				return (
					<span key={`c-${idx}`} className="um-odometer-char">
						{ch}
					</span>
				);
			})}
		</span>
	);
}
