/**
 * Runtime motion guard honoring both OS `prefers-reduced-motion` and the in-app Reduced Motion setting.
 */
export function isUiMotionEnabled(): boolean {
	if (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "true") {
		return false;
	}
	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		try {
			if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
				return false;
			}
		} catch {
			// Ignore matchMedia errors in headless environments
		}
	}
	return true;
}
