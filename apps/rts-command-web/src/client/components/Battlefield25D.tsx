import { useEffect, useRef } from "react";
import type { FxMode, MineLease, SectorBlueprint, SectorStatus, ThemePreset } from "../types.ts";

interface Battlefield25DProps {
	sectors: SectorBlueprint[];
	leases: MineLease[];
	selectedSectorId?: string;
	onSelectSector: (sectorId: string) => void;
	theme: ThemePreset;
	fxMode: FxMode;
	campaignStatus: string;
}

interface ProjectedBuilding {
	sectorId: string;
	sx: number;
	sy: number;
	hitRadius: number;
}

function getThemeColors(theme: ThemePreset) {
	if (theme === "claude-light") {
		return {
			bgTop: "#faf9f5",
			bgBottom: "#f1eee6",
			grid: "rgba(28, 25, 23, 0.065)",
			radar: "rgba(37, 99, 235, 0.09)",
			hqTop: "#3b82f6",
			hqLeft: "#2563eb",
			hqRight: "#1e40af",
			cardBg: "rgba(255, 255, 255, 0.94)",
			cardBorder: "#dfd9ce",
			textMain: "#1c1917",
			textSub: "#78716c",
			fogFill: "rgba(229, 226, 217, 0.85)",
			fogEdge: "rgba(120, 113, 108, 0.35)",
		};
	}
	if (theme === "tactical-slate") {
		return {
			bgTop: "#0a1324",
			bgBottom: "#060a14",
			grid: "rgba(56, 189, 248, 0.1)",
			radar: "rgba(56, 189, 248, 0.12)",
			hqTop: "#38bdf8",
			hqLeft: "#0284c7",
			hqRight: "#075985",
			cardBg: "rgba(11, 18, 34, 0.9)",
			cardBorder: "rgba(56, 189, 248, 0.28)",
			textMain: "#f1f5f9",
			textSub: "#94a3b8",
			fogFill: "rgba(15, 23, 42, 0.86)",
			fogEdge: "rgba(148, 163, 184, 0.3)",
		};
	}
	// codex-dark
	return {
		bgTop: "#13161d",
		bgBottom: "#0d0f13",
		grid: "rgba(255, 255, 255, 0.045)",
		radar: "rgba(59, 130, 246, 0.1)",
		hqTop: "#60a5fa",
		hqLeft: "#3b82f6",
		hqRight: "#1d4ed8",
		cardBg: "rgba(20, 24, 31, 0.92)",
		cardBorder: "#2a313e",
		textMain: "#eceff4",
		textSub: "#7b8494",
		fogFill: "rgba(25, 29, 36, 0.88)",
		fogEdge: "rgba(123, 132, 148, 0.3)",
	};
}

function statusPalette(status: SectorStatus): { label: string; top: string; left: string; right: string; glow: string } {
	switch (status) {
		case "completed":
			return { label: "已完工", top: "#34d399", left: "#10b981", right: "#047857", glow: "#10b981" };
		case "active":
			return { label: "建造中", top: "#60a5fa", left: "#3b82f6", right: "#1d4ed8", glow: "#3b82f6" };
		case "verifying":
			return { label: "验核中", top: "#fbbf24", left: "#f59e0b", right: "#b45309", glow: "#f59e0b" };
		case "damaged":
			return { label: "红队告警", top: "#fb7185", left: "#f43f5e", right: "#9f1239", glow: "#f43f5e" };
		case "repairing":
			return { label: "修复中", top: "#4ade80", left: "#22c55e", right: "#15803d", glow: "#22c55e" };
		case "failed":
		case "blocked":
			return { label: "已阻塞", top: "#f87171", left: "#dc2626", right: "#7f1d1d", glow: "#ef4444" };
		case "ready":
			return { label: "待命", top: "#93c5fd", left: "#3b82f6", right: "#1e40af", glow: "#60a5fa" };
		default:
			return { label: "迷雾待命", top: "#64748b", left: "#475569", right: "#334155", glow: "#64748b" };
	}
}

function drawIsoPrism(
	ctx: CanvasRenderingContext2D,
	cx: number,
	cy: number,
	rx: number,
	ry: number,
	height: number,
	colors: { top: string; left: string; right: string },
	strokeColor: string,
): void {
	const topY = cy - height;
	ctx.beginPath();
	ctx.moveTo(cx, topY - ry);
	ctx.lineTo(cx + rx, topY);
	ctx.lineTo(cx, topY + ry);
	ctx.lineTo(cx - rx, topY);
	ctx.closePath();
	ctx.fillStyle = colors.top;
	ctx.fill();
	ctx.strokeStyle = strokeColor;
	ctx.lineWidth = 1;
	ctx.stroke();

	ctx.beginPath();
	ctx.moveTo(cx - rx, topY);
	ctx.lineTo(cx, topY + ry);
	ctx.lineTo(cx, cy + ry);
	ctx.lineTo(cx - rx, cy);
	ctx.closePath();
	ctx.fillStyle = colors.left;
	ctx.fill();
	ctx.stroke();

	ctx.beginPath();
	ctx.moveTo(cx, topY + ry);
	ctx.lineTo(cx + rx, topY);
	ctx.lineTo(cx + rx, cy);
	ctx.lineTo(cx, cy + ry);
	ctx.closePath();
	ctx.fillStyle = colors.right;
	ctx.fill();
	ctx.stroke();
}

export function Battlefield25D(props: Battlefield25DProps) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const propsRef = useRef(props);
	propsRef.current = props;
	const hitTargetsRef = useRef<ProjectedBuilding[]>([]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		let rafId = 0;

		const renderFrame = (timeMs: number): void => {
			const { sectors, leases, selectedSectorId, theme, fxMode, campaignStatus } = propsRef.current;
			const rect = canvas.getBoundingClientRect();
			const width = Math.max(300, Math.floor(rect.width));
			const height = Math.max(240, Math.floor(rect.height));
			const dpr = Math.min(2, window.devicePixelRatio || 1);

			if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
				canvas.width = Math.floor(width * dpr);
				canvas.height = Math.floor(height * dpr);
			}

			const ctx = canvas.getContext("2d");
			if (!ctx) return;
			ctx.save();
			ctx.scale(dpr, dpr);

			const pal = getThemeColors(theme);
			const t = timeMs * 0.001;
			const fxScale = fxMode === "calm" ? 0.3 : 1;

			const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
			bgGrad.addColorStop(0, pal.bgTop);
			bgGrad.addColorStop(1, pal.bgBottom);
			ctx.fillStyle = bgGrad;
			ctx.fillRect(0, 0, width, height);

			const originX = width * 0.5;
			const originY = height * 0.56;
			const isoStep = Math.min(width * 0.09, height * 0.095);

			const toIso = (gx: number, gy: number) => ({
				x: originX + (gx - gy) * isoStep,
				y: originY + (gx + gy) * (isoStep * 0.52),
			});

			// Clean architectural schematic grid
			ctx.strokeStyle = pal.grid;
			ctx.lineWidth = 1;
			for (let g = -5; g <= 5; g += 1) {
				const a = toIso(g, -5);
				const b = toIso(g, 5);
				ctx.beginPath();
				ctx.moveTo(a.x, a.y);
				ctx.lineTo(b.x, b.y);
				ctx.stroke();

				const c = toIso(-5, g);
				const d = toIso(5, g);
				ctx.beginPath();
				ctx.moveTo(c.x, c.y);
				ctx.lineTo(d.x, d.y);
				ctx.stroke();
			}

			// Quiet radar sweep cone
			const radarAngle = t * 0.45 * fxScale;
			ctx.save();
			ctx.translate(originX, originY);
			ctx.scale(1, 0.52);
			ctx.beginPath();
			ctx.arc(0, 0, isoStep * 4, 0, Math.PI * 2);
			ctx.strokeStyle = pal.grid;
			ctx.stroke();

			if (fxMode === "full") {
				const coneGrad = ctx.createRadialGradient(0, 0, 12, 0, 0, isoStep * 4);
				coneGrad.addColorStop(0, pal.radar);
				coneGrad.addColorStop(1, "transparent");
				ctx.beginPath();
				ctx.moveTo(0, 0);
				ctx.arc(0, 0, isoStep * 4, radarAngle, radarAngle + 0.45);
				ctx.closePath();
				ctx.fillStyle = coneGrad;
				ctx.fill();
			}
			ctx.restore();

			const layoutPositions = new Map<string, { gx: number; gy: number; px: number; py: number }>();
			const count = sectors.length;
			sectors.forEach((sec, idx) => {
				const angle = count === 1 ? Math.PI * 0.14 : (idx / Math.max(1, count)) * Math.PI * 2 - Math.PI * 0.7;
				const radiusGrid = count <= 2 ? 2.25 : 2.5;
				const gx = Math.cos(angle) * radiusGrid;
				const gy = Math.sin(angle) * radiusGrid;
				const pt = toIso(gx, gy);
				layoutPositions.set(sec.sectorId, { gx, gy, px: pt.x, py: pt.y });
			});

			// Dependency & HQ conduits
			for (const sec of sectors) {
				const targetPos = layoutPositions.get(sec.sectorId);
				if (!targetPos) continue;
				const sources = sec.dependsOn.length > 0 ? sec.dependsOn : ["__hq__"];
				for (const depId of sources) {
					const srcPt = depId === "__hq__" ? { px: originX, py: originY } : layoutPositions.get(depId);
					if (!srcPt) continue;
					ctx.beginPath();
					ctx.moveTo(srcPt.px, srcPt.py);
					ctx.lineTo(targetPos.px, targetPos.py);
					ctx.strokeStyle = sec.status === "pending" ? pal.grid : pal.radar;
					ctx.lineWidth = 1.6;
					ctx.stroke();

					if (sec.status !== "pending") {
						const prog = (t * 0.48 * fxScale) % 1;
						const kx = srcPt.px + (targetPos.px - srcPt.px) * prog;
						const ky = srcPt.py + (targetPos.py - srcPt.py) * prog;
						ctx.beginPath();
						ctx.arc(kx, ky, 2.8, 0, Math.PI * 2);
						ctx.fillStyle = pal.hqTop;
						ctx.fill();
					}
				}
			}

			type RenderNode =
				| { kind: "hq"; sortY: number }
				| { kind: "sector"; sortY: number; sector: SectorBlueprint; pos: { gx: number; gy: number; px: number; py: number } };
			const nodes: RenderNode[] = [{ kind: "hq", sortY: originY }];
			for (const sec of sectors) {
				const pos = layoutPositions.get(sec.sectorId);
				if (pos) nodes.push({ kind: "sector", sortY: pos.py, sector: sec, pos });
			}
			nodes.sort((a, b) => a.sortY - b.sortY);

			const nextHits: ProjectedBuilding[] = [];
			const activeLeaseBySector = new Map(leases.map((l) => [l.sectorId, l]));

			for (const node of nodes) {
				if (node.kind === "hq") {
					drawIsoPrism(
						ctx,
						originX,
						originY,
						28,
						15,
						24,
						{ top: pal.hqTop, left: pal.hqLeft, right: pal.hqRight },
						"rgba(255,255,255,0.18)",
					);
					drawIsoPrism(
						ctx,
						originX,
						originY - 24,
						13,
						7,
						13,
						{ top: "#ffffff", left: pal.hqTop, right: pal.hqLeft },
						"rgba(255,255,255,0.28)",
					);
					ctx.font = "600 11px var(--font-sans)";
					ctx.fillStyle = pal.textSub;
					ctx.textAlign = "center";
					ctx.fillText("指挥总基地", originX, originY + 30);
					continue;
				}

				const { sector, pos } = node;
				const sp = statusPalette(sector.status);
				const isSelected = sector.sectorId === selectedSectorId;
				const lease = activeLeaseBySector.get(sector.sectorId);

				nextHits.push({
					sectorId: sector.sectorId,
					sx: pos.px,
					sy: pos.py - 18,
					hitRadius: 50,
				});

				if (lease || isSelected || sector.status === "active" || sector.status === "repairing") {
					ctx.save();
					ctx.translate(pos.px, pos.py + 5);
					ctx.scale(1, 0.54);
					ctx.beginPath();
					ctx.arc(0, 0, 40, 0, Math.PI * 2);
					ctx.strokeStyle = isSelected ? pal.textMain : sp.glow;
					ctx.lineWidth = isSelected ? 2 : 1.4;
					ctx.setLineDash(lease ? [6, 5] : []);
					ctx.lineDashOffset = -t * 14 * fxScale;
					ctx.stroke();
					ctx.restore();
				}

				const bHeight =
					sector.status === "pending" ? 15 : 22 + Math.round((sector.hp / Math.max(1, sector.maxHp)) * 16);
				drawIsoPrism(
					ctx,
					pos.px,
					pos.py,
					25,
					13,
					bHeight,
					{ top: sp.top, left: sp.left, right: sp.right },
					isSelected ? pal.textMain : "rgba(255,255,255,0.16)",
				);

				// Subtle operational beam
				if (sector.status === "active") {
					ctx.beginPath();
					ctx.moveTo(originX, originY - 35);
					ctx.quadraticCurveTo((originX + pos.px) * 0.5, pos.py - 90, pos.px, pos.py - bHeight - 4);
					ctx.strokeStyle = "rgba(59, 130, 246, 0.65)";
					ctx.lineWidth = 1.8;
					ctx.stroke();
				} else if (sector.status === "damaged") {
					const pulse = 0.55 + Math.sin(t * 6 * fxScale) * 0.3;
					ctx.beginPath();
					ctx.moveTo(pos.px + 34, 24);
					ctx.lineTo(pos.px, pos.py - bHeight * 0.7);
					ctx.strokeStyle = `rgba(244, 63, 94, ${pulse})`;
					ctx.lineWidth = 2.4;
					ctx.stroke();
				} else if (sector.status === "repairing") {
					ctx.beginPath();
					ctx.moveTo(originX, originY - 35);
					ctx.lineTo(pos.px, pos.py - bHeight);
					ctx.strokeStyle = "rgba(34, 197, 94, 0.72)";
					ctx.lineWidth = 2.2;
					ctx.stroke();
				}

				// Soft Fog-of-War veil over pending sectors
				if (sector.status === "pending") {
					for (let k = 0; k < 3; k += 1) {
						const ox = Math.cos(t * 0.5 + k * 2) * 8 * fxScale + (k - 1) * 11;
						const oy = Math.sin(t * 0.4 + k * 1.5) * 4 * fxScale - 16;
						ctx.beginPath();
						ctx.ellipse(pos.px + ox, pos.py + oy, 22, 13, 0, 0, Math.PI * 2);
						ctx.fillStyle = pal.fogFill;
						ctx.fill();
						ctx.strokeStyle = pal.fogEdge;
						ctx.lineWidth = 1;
						ctx.stroke();
					}
				}

				// Crisp clamped titleplate
				const cardW = 144;
				const cardH = 36;
				const cardX = Math.max(8, Math.min(width - cardW - 8, pos.px - cardW / 2));
				const cardY = Math.max(44, Math.min(height - cardH - 12, pos.py - bHeight - 50));
				ctx.fillStyle = pal.cardBg;
				ctx.strokeStyle = isSelected ? sp.glow : pal.cardBorder;
				ctx.lineWidth = isSelected ? 1.6 : 1;
				ctx.beginPath();
				ctx.roundRect(cardX, cardY, cardW, cardH, 8);
				ctx.fill();
				ctx.stroke();

				ctx.font = "600 11px var(--font-sans)";
				ctx.fillStyle = pal.textMain;
				ctx.textAlign = "left";
				const titleLabel = sector.name.length > 10 ? `${sector.name.slice(0, 9)}…` : sector.name;
				ctx.fillText(titleLabel, cardX + 8, cardY + 14);

				ctx.font = "600 10px var(--font-sans)";
				ctx.fillStyle = sp.glow;
				ctx.textAlign = "right";
				ctx.fillText(sp.label, cardX + cardW - 8, cardY + 14);

				const barX = cardX + 8;
				const barY = cardY + 23;
				const barW = cardW - 16;
				const hpPct = Math.max(0, Math.min(1, sector.hp / Math.max(1, sector.maxHp)));
				ctx.fillStyle = "rgba(148,163,184,0.22)";
				ctx.fillRect(barX, barY, barW, 4);
				ctx.fillStyle = hpPct < 0.6 ? "#f43f5e" : hpPct < 0.9 ? "#f59e0b" : "#10b981";
				ctx.fillRect(barX, barY, barW * hpPct, 4);
			}

			if (sectors.length === 0) {
				ctx.font = "500 13px var(--font-sans)";
				ctx.fillStyle = pal.textSub;
				ctx.textAlign = "center";
				ctx.fillText(
					campaignStatus === "scouting"
						? "侦察兵正在分析任务并划分互不冲突的工作扇区..."
						: "在下方输入需求发起任务，或从左侧记录中打开历史战役查看详细源码与红蓝验证记录",
					width / 2,
					originY + 64,
				);
			}

			// Quiet bottom-left minimap
			const miniW = 96;
			const miniH = 66;
			const miniX = 14;
			const miniY = height - miniH - 14;
			ctx.fillStyle = pal.cardBg;
			ctx.strokeStyle = pal.cardBorder;
			ctx.beginPath();
			ctx.roundRect(miniX, miniY, miniW, miniH, 8);
			ctx.fill();
			ctx.stroke();

			ctx.beginPath();
			ctx.arc(miniX + miniW / 2, miniY + miniH / 2, 3.5, 0, Math.PI * 2);
			ctx.fillStyle = pal.hqTop;
			ctx.fill();

			for (const sec of sectors) {
				const pos = layoutPositions.get(sec.sectorId);
				if (!pos) continue;
				const mx = miniX + miniW / 2 + pos.gx * 9;
				const my = miniY + miniH / 2 + pos.gy * 7;
				ctx.beginPath();
				ctx.arc(mx, my, sec.sectorId === selectedSectorId ? 4 : 3, 0, Math.PI * 2);
				ctx.fillStyle = statusPalette(sec.status).glow;
				ctx.fill();
			}

			hitTargetsRef.current = nextHits;
			ctx.restore();
			rafId = requestAnimationFrame(renderFrame);
		};

		rafId = requestAnimationFrame(renderFrame);
		return () => cancelAnimationFrame(rafId);
	}, []);

	const handleClick = (evt: React.MouseEvent<HTMLCanvasElement>): void => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const rect = canvas.getBoundingClientRect();
		const x = evt.clientX - rect.left;
		const y = evt.clientY - rect.top;
		for (let i = hitTargetsRef.current.length - 1; i >= 0; i -= 1) {
			const h = hitTargetsRef.current[i];
			if (Math.hypot(x - h.sx, y - h.sy) <= h.hitRadius) {
				props.onSelectSector(h.sectorId);
				return;
			}
		}
	};

	return <canvas ref={canvasRef} className="canvas-mount" onClick={handleClick} />;
}
