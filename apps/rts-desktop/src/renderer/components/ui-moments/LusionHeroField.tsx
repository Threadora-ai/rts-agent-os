import { type MouseEvent as ReactMouseEvent, type ReactNode, useEffect, useRef } from "react";
import { isUiMotionEnabled } from "./motion.ts";

interface DotNode {
	ox: number;
	oy: number;
	x: number;
	y: number;
	vx: number;
	vy: number;
	glow: number;
}

/**
 * Interactive Lusion-inspired obsidian atmosphere canvas combining guanmo-ai/ui-moments
 * ("Magnet Grid", MIT License) spring dot physics with warm terracotta cursor illumination.
 * Automatically pauses when hidden or when reduced motion is active.
 */
export function LusionHeroField({ className }: { className?: string }) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const host = canvas.parentElement;
		const ctx = canvas.getContext("2d");
		if (!host || !ctx) return;

		let raf = 0;
		let width = 0;
		let height = 0;
		let dpr = 1;
		let dots: DotNode[] = [];
		const pointer = { x: -9999, y: -9999, active: false };

		const buildGrid = () => {
			width = host.clientWidth;
			height = host.clientHeight;
			dpr = Math.min(window.devicePixelRatio || 1, 2);
			canvas.width = Math.max(1, Math.round(width * dpr));
			canvas.height = Math.max(1, Math.round(height * dpr));

			const gap = 42;
			const cols = Math.max(4, Math.floor(width / gap));
			const rows = Math.max(4, Math.floor(height / gap));
			const offX = (width - (cols - 1) * gap) / 2;
			const offY = (height - (rows - 1) * gap) / 2;
			const next: DotNode[] = [];
			for (let r = 0; r < rows; r += 1) {
				for (let c = 0; c < cols; c += 1) {
					const ox = offX + c * gap;
					const oy = offY + r * gap;
					next.push({ ox, oy, x: ox, y: oy, vx: 0, vy: 0, glow: 0 });
				}
			}
			dots = next;
		};

		const drawFrame = () => {
			if (!width || !height) return;
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			ctx.clearRect(0, 0, width, height);

			const isDark = document.documentElement.dataset.theme !== "light";
			const motionOk = isUiMotionEnabled() && !document.hidden;

			if (pointer.active && pointer.x > -100) {
				const grad = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, 240);
				grad.addColorStop(0, isDark ? "rgba(224, 131, 99, 0.14)" : "rgba(201, 100, 66, 0.11)");
				grad.addColorStop(0.55, isDark ? "rgba(235, 179, 84, 0.045)" : "rgba(217, 155, 78, 0.04)");
				grad.addColorStop(1, "rgba(0, 0, 0, 0)");
				ctx.fillStyle = grad;
				ctx.fillRect(0, 0, width, height);
			}

			const radius = 150;
			let hasEnergy = false;
			for (const dot of dots) {
				let targetX = dot.ox;
				let targetY = dot.oy;
				let targetGlow = 0;
				if (pointer.active && motionOk) {
					const dx = pointer.x - dot.ox;
					const dy = pointer.y - dot.oy;
					const dist = Math.hypot(dx, dy);
					if (dist < radius) {
						const pull = 1 - dist / radius;
						const mag = pull * pull * 14;
						targetX = dot.ox + (dx / (dist || 1)) * mag;
						targetY = dot.oy + (dy / (dist || 1)) * mag;
						targetGlow = pull;
					}
				}
				if (motionOk) {
					dot.vx = (dot.vx + (targetX - dot.x) * 0.16) * 0.72;
					dot.vy = (dot.vy + (targetY - dot.y) * 0.16) * 0.72;
					dot.x += dot.vx;
					dot.y += dot.vy;
					dot.glow += (targetGlow - dot.glow) * 0.2;
					if (
						Math.abs(dot.vx) > 0.02 ||
						Math.abs(dot.vy) > 0.02 ||
						Math.abs(targetX - dot.x) > 0.05 ||
						Math.abs(dot.glow) > 0.01
					) {
						hasEnergy = true;
					}
				} else {
					dot.x = dot.ox;
					dot.y = dot.oy;
					dot.glow = 0;
				}

				const baseAlpha = isDark ? 0.12 : 0.11;
				const alpha = Math.min(0.88, baseAlpha + dot.glow * 0.62);
				const size = 1.2 + dot.glow * 1.9;
				ctx.beginPath();
				ctx.arc(dot.x, dot.y, size, 0, Math.PI * 2);
				ctx.fillStyle =
					dot.glow > 0.08
						? isDark
							? `rgba(234, 150, 120, ${alpha.toFixed(3)})`
							: `rgba(201, 100, 66, ${alpha.toFixed(3)})`
						: isDark
							? `rgba(242, 239, 233, ${alpha.toFixed(3)})`
							: `rgba(31, 29, 26, ${alpha.toFixed(3)})`;
				ctx.fill();
			}

			if (hasEnergy && motionOk) {
				raf = requestAnimationFrame(drawFrame);
			} else {
				raf = 0;
			}
		};

		const scheduleDraw = () => {
			if (!raf) raf = requestAnimationFrame(drawFrame);
		};

		const onPointerMove = (e: PointerEvent) => {
			const rect = host.getBoundingClientRect();
			pointer.x = e.clientX - rect.left;
			pointer.y = e.clientY - rect.top;
			pointer.active = true;
			scheduleDraw();
		};
		const onPointerLeave = () => {
			pointer.active = false;
			scheduleDraw();
		};

		buildGrid();
		drawFrame();

		const ro =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver(() => {
						buildGrid();
						drawFrame();
					})
				: null;
		ro?.observe(host);

		const mo = new MutationObserver(() => drawFrame());
		mo.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme", "data-reduced-motion"],
		});

		host.addEventListener("pointermove", onPointerMove, { passive: true });
		host.addEventListener("pointerleave", onPointerLeave);
		document.addEventListener("visibilitychange", scheduleDraw);

		return () => {
			cancelAnimationFrame(raf);
			ro?.disconnect();
			mo.disconnect();
			host.removeEventListener("pointermove", onPointerMove);
			host.removeEventListener("pointerleave", onPointerLeave);
			document.removeEventListener("visibilitychange", scheduleDraw);
		};
	}, []);

	return <canvas ref={canvasRef} className={`lusion-hero-canvas ${className ?? ""}`} aria-hidden="true" />;
}

/**
 * Specular magnetic card with subtle CSS variable-driven tilt + spotlight rim lighting (zero React re-renders).
 */
export function MagneticDemoCard({
	children,
	onClick,
	className,
	title,
}: {
	children: ReactNode;
	onClick: () => void;
	className?: string;
	title?: string;
}) {
	const handleMove = (e: ReactMouseEvent<HTMLButtonElement>) => {
		const el = e.currentTarget;
		const rect = el.getBoundingClientRect();
		const x = e.clientX - rect.left;
		const y = e.clientY - rect.top;
		el.style.setProperty("--spot-x", `${Math.round(x)}px`);
		el.style.setProperty("--spot-y", `${Math.round(y)}px`);
		if (isUiMotionEnabled() && rect.width > 0 && rect.height > 0) {
			const nx = (x / rect.width - 0.5) * 2;
			const ny = (y / rect.height - 0.5) * 2;
			el.style.setProperty("--tilt-x", `${(-ny * 3.5).toFixed(2)}deg`);
			el.style.setProperty("--tilt-y", `${(nx * 4).toFixed(2)}deg`);
		}
	};

	const handleLeave = (e: ReactMouseEvent<HTMLButtonElement>) => {
		e.currentTarget.style.setProperty("--tilt-x", "0deg");
		e.currentTarget.style.setProperty("--tilt-y", "0deg");
	};

	return (
		<button
			type="button"
			className={`lusion-demo-card spotlight-surface ${className ?? ""}`}
			title={title}
			onMouseMove={handleMove}
			onMouseLeave={handleLeave}
			onClick={onClick}
		>
			{children}
		</button>
	);
}
