import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { isUiMotionEnabled } from "./motion.ts";

export interface LeafTabItem<T extends string = string> {
	id: T;
	label: string;
	icon?: ReactNode;
	count?: number;
	testId?: string;
}

interface LeafTabsProps<T extends string> {
	items: readonly LeafTabItem<T>[];
	activeId: T;
	onSelect: (id: T) => void;
	variant?: "bar" | "pills";
	ariaLabel: string;
	className?: string;
	trailing?: ReactNode;
}

/**
 * Fluid leaf-spring tabs adapted from guanmo-ai/ui-moments ("Leaf Tabs", MIT License).
 * Measures active tab geometry via ResizeObserver and slides a spring-eased indicator thumb.
 */
export function LeafTabs<T extends string>({
	items,
	activeId,
	onSelect,
	variant = "bar",
	ariaLabel,
	className,
	trailing,
}: LeafTabsProps<T>) {
	const listRef = useRef<HTMLDivElement | null>(null);
	const thumbRef = useRef<HTMLSpanElement | null>(null);
	const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
	const prevPosRef = useRef<{ left: number; width: number; index: number } | null>(null);
	const animRef = useRef<Animation | null>(null);

	const measureThumb = useCallback(
		(animateFlip: boolean) => {
			const listEl = listRef.current;
			const thumbEl = thumbRef.current;
			const btnEl = tabRefs.current[activeId];
			if (!listEl || !thumbEl || !btnEl) return;

			const left = btnEl.offsetLeft;
			const top = btnEl.offsetTop;
			const width = btnEl.offsetWidth;
			const height = btnEl.offsetHeight;
			if (width <= 0 || height <= 0) return;

			thumbEl.style.width = `${width}px`;
			thumbEl.style.height = `${height}px`;
			thumbEl.style.transform = `translate3d(${left}px, ${top}px, 0)`;
			thumbEl.style.opacity = "1";

			const nextIdx = items.findIndex((item) => item.id === activeId);
			const prev = prevPosRef.current;
			prevPosRef.current = { left, width, index: nextIdx };

			if (
				animateFlip &&
				prev &&
				prev.index !== nextIdx &&
				isUiMotionEnabled() &&
				typeof thumbEl.animate === "function"
			) {
				try {
					animRef.current?.cancel();
				} catch {
					// Ignore
				}
				const goingRight = nextIdx > prev.index;
				const midLeft = (prev.left + left) / 2;
				const midWidth = (prev.width + width) / 2;
				const rot = goingRight ? -18 : 18;
				animRef.current = thumbEl.animate(
					[
						{
							transform: `translate3d(${prev.left}px, ${top}px, 0) scaleY(1)`,
							width: `${prev.width}px`,
						},
						{
							transform: `translate3d(${midLeft}px, ${top}px, 10px) rotateY(${rot}deg) scaleY(1.06)`,
							width: `${midWidth}px`,
							offset: 0.45,
						},
						{
							transform: `translate3d(${left}px, ${top}px, 0) rotateY(0deg) scaleY(1)`,
							width: `${width}px`,
						},
					],
					{ duration: 360, easing: "cubic-bezier(0.22, 1.12, 0.36, 1)" },
				);
			}
		},
		[activeId, items],
	);

	useLayoutEffect(() => {
		measureThumb(true);
	}, [measureThumb]);

	useEffect(() => {
		const listEl = listRef.current;
		if (!listEl || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => measureThumb(false));
		ro.observe(listEl);
		return () => {
			ro.disconnect();
			try {
				animRef.current?.cancel();
			} catch {
				// Ignore
			}
		};
	}, [measureThumb]);

	return (
		<div className={`um-leaf-tabs-wrap var-${variant} ${className ?? ""}`}>
			<div ref={listRef} className="um-leaf-tabs-list" role="tablist" aria-label={ariaLabel}>
				<span ref={thumbRef} className="um-leaf-thumb" aria-hidden="true" />
				{items.map((item) => {
					const active = item.id === activeId;
					return (
						<button
							key={item.id}
							ref={(el) => {
								tabRefs.current[item.id] = el;
							}}
							type="button"
							role="tab"
							aria-selected={active}
							data-testid={item.testId}
							className={`um-leaf-tab ${active ? "is-active" : ""}`}
							onClick={() => onSelect(item.id)}
						>
							{item.icon}
							<span>{item.label}</span>
							{typeof item.count === "number" && <span className="um-leaf-count">{item.count}</span>}
						</button>
					);
				})}
			</div>
			{trailing}
		</div>
	);
}
