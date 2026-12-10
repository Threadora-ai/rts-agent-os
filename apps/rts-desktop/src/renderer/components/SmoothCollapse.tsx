import type { ReactNode } from "react";

interface SmoothCollapseProps {
	open: boolean;
	className?: string;
	innerClassName?: string;
	children: ReactNode;
}

/**
 * GPU-friendly height and opacity disclosure powered by CSS grid row interpolation.
 */
export function SmoothCollapse({ open, className = "", innerClassName = "", children }: SmoothCollapseProps) {
	return (
		<div
			className={`smooth-collapse ${open ? "is-open" : ""} ${className}`.trim()}
			aria-hidden={!open}
		>
			<div className={`smooth-collapse-inner ${innerClassName}`.trim()}>{children}</div>
		</div>
	);
}
