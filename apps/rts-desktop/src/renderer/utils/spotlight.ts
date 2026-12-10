import type { MouseEvent as ReactMouseEvent } from "react";

/**
 * Updates --spot-x / --spot-y directly on the hovered surface without triggering React re-renders.
 */
export function handleSpotlightMove(e: ReactMouseEvent<HTMLElement>): void {
	const rect = e.currentTarget.getBoundingClientRect();
	e.currentTarget.style.setProperty("--spot-x", `${Math.round(e.clientX - rect.left)}px`);
	e.currentTarget.style.setProperty("--spot-y", `${Math.round(e.clientY - rect.top)}px`);
}
