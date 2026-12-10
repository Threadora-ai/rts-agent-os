import { useEffect, useMemo, useRef, useState } from "react";
import type {
	BattlefieldUnitState,
	CampaignStatus,
	ProjectBuildingRecord,
	SectorBlueprint,
	VerificationFinding,
} from "../../types.ts";
import { computeIsometricLayout, type IsoTileNode } from "./isometric-layout.ts";

interface IsometricGridMapProps {
	projectBuildings?: ProjectBuildingRecord[];
	sectors: SectorBlueprint[];
	units: BattlefieldUnitState[];
	campaignStatus?: CampaignStatus;
	selectedTileId?: string;
	findings?: VerificationFinding[];
	expandedCanvas?: boolean;
	onToggleExpandedCanvas?: () => void;
	onSelectTile: (tileId: string) => void;
}

function statusDotTone(node: IsoTileNode, findings: VerificationFinding[]): "idle" | "active" | "done" | "warn" | "danger" {
	const sec = node.sector;
	if (sec) {
		const openBlocking = findings.some(
			(f) => f.sectorId === sec.sectorId && f.status === "open" && (f.severity === "P0" || f.severity === "P1"),
		);
		if (openBlocking || sec.status === "damaged" || sec.status === "failed") return "danger";
		if (sec.status === "active" || sec.status === "repairing" || sec.status === "ready") return "active";
		if (sec.status === "verifying") return "warn";
		if (sec.status === "completed") return "done";
		return "active";
	}
	if (node.kind === "red_citadel") return "danger";
	if (node.kind === "hq") return "active";
	return "idle";
}

export function IsometricGridMap({
	projectBuildings = [],
	sectors,
	units,
	campaignStatus,
	selectedTileId,
	findings = [],
	expandedCanvas = false,
	onToggleExpandedCanvas,
	onSelectTile,
}: IsometricGridMapProps) {
	const [zoom, setZoom] = useState(1);
	const [pan, setPan] = useState({ x: 0, y: 0 });
	const [hoveredId, setHoveredId] = useState<string | undefined>(undefined);
	const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
	const tileRefs = useRef<Record<string, SVGGElement | null>>({});

	const layout = useMemo(
		() =>
			computeIsometricLayout({
				projectBuildings,
				sectors,
				findings,
				campaignStatus,
				selectedTileId,
				hoveredTileId: hoveredId,
				zoom,
			}),
		[projectBuildings, sectors, findings, campaignStatus, selectedTileId, hoveredId, zoom],
	);

	useEffect(() => {
		setZoom(1);
		setPan({ x: 0, y: 0 });
	}, [projectBuildings.length, sectors.length]);

	const activeUnitsByNode = useMemo(() => {
		const map = new Map<string, BattlefieldUnitState[]>();
		for (const u of units) {
			if (u.status !== "active") continue;
			const targetId =
				u.phase === "recon" || u.phase === "qa"
					? "__hq__"
					: u.phase === "red_review"
						? "__red__"
						: u.sectorId || "__hq__";
			const matchedNode = layout.nodes.find((n) => n.id === targetId || n.sector?.sectorId === targetId);
			const nodeId = matchedNode?.id ?? targetId;
			const list = map.get(nodeId) ?? [];
			list.push(u);
			map.set(nodeId, list);
		}
		return map;
	}, [units, layout.nodes]);

	const { viewBox, sessionBounds } = layout;
	const effW = viewBox.width / zoom;
	const effH = viewBox.height / zoom;
	const vbX = viewBox.minX + (viewBox.width - effW) / 2 - pan.x;
	const vbY = viewBox.minY + (viewBox.height - effH) / 2 - pan.y;

	const hasStableExisting = layout.nodes.some((n) => n.kind === "building" && !n.touchedInSession);
	const hasCompletedTouched = layout.nodes.some(
		(n) => n.kind === "building" && n.touchedInSession && n.sector?.status === "completed",
	);
	const hasActiveTouched = layout.nodes.some(
		(n) =>
			n.kind === "building" &&
			n.touchedInSession &&
			n.sector?.status !== "completed" &&
			n.sector?.status !== "damaged" &&
			n.sector?.status !== "failed",
	);
	const hasOpenAlert = findings.some((f) => f.status === "open" && (f.severity === "P0" || f.severity === "P1"));
	const showMinimap = layout.nodes.length > 6;

	const focusSessionBounds = () => {
		if (!sessionBounds) return;
		const ratioX = viewBox.width / sessionBounds.width;
		const ratioY = viewBox.height / sessionBounds.height;
		const nextZoom = Math.min(2.2, Math.max(0.9, Number(Math.min(ratioX, ratioY).toFixed(2))));
		const targetCx = sessionBounds.minX + sessionBounds.width / 2;
		const targetCy = sessionBounds.minY + sessionBounds.height / 2;
		const fullCx = viewBox.minX + viewBox.width / 2;
		const fullCy = viewBox.minY + viewBox.height / 2;
		setZoom(nextZoom);
		setPan({ x: fullCx - targetCx, y: fullCy - targetCy });
	};

	const selectionIdForNode = (node: IsoTileNode): string => (node.sector ? node.sector.sectorId : node.id);

	const focusAndSelectNode = (node: IsoTileNode) => {
		onSelectTile(selectionIdForNode(node));
		const el = tileRefs.current[node.id];
		if (el) {
			el.focus();
		}
	};

	const handleTileKeyDown = (e: React.KeyboardEvent, idx: number, node: IsoTileNode) => {
		if (e.key === "Enter" || e.key === " ") {
			e.preventDefault();
			onSelectTile(selectionIdForNode(node));
			return;
		}
		if (e.key === "ArrowRight" || e.key === "ArrowDown") {
			e.preventDefault();
			const next = layout.nodes[(idx + 1) % layout.nodes.length];
			if (next) focusAndSelectNode(next);
		} else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
			e.preventDefault();
			const prev = layout.nodes[(idx - 1 + layout.nodes.length) % layout.nodes.length];
			if (prev) focusAndSelectNode(prev);
		}
	};

	const minimapBounds = useMemo(() => {
		const xs = layout.nodes.map((n) => n.x);
		const ys = layout.nodes.map((n) => n.y);
		const minX = Math.min(...xs) - 30;
		const maxX = Math.max(...xs) + 30;
		const minY = Math.min(...ys) - 30;
		const maxY = Math.max(...ys) + 30;
		return { minX, minY, spanX: Math.max(1, maxX - minX), spanY: Math.max(1, maxY - minY) };
	}, [layout.nodes]);

	return (
		<div className="iso-map-shell">
			<div className="iso-map-toolbar">
				<div className="iso-legend">
					{hasStableExisting && (
						<span className="iso-legend-item">
							<span className="iso-swatch is-stable" />
							项目既有建筑
						</span>
					)}
					{hasActiveTouched && (
						<span className="iso-legend-item">
							<span className="iso-swatch is-session" />
							本轮执行中
						</span>
					)}
					{hasCompletedTouched && (
						<span className="iso-legend-item">
							<span className="iso-swatch is-ok" />
							本轮已完工
						</span>
					)}
					{hasOpenAlert && (
						<span className="iso-legend-item">
							<span className="iso-swatch is-red" />
							待修复告警
						</span>
					)}
				</div>

				<div className="iso-zoom-group">
					<button
						type="button"
						className="btn-secondary btn-xs"
						onClick={() => setZoom((z) => Math.max(0.55, Number((z - 0.15).toFixed(2))))}
						title="缩小视角"
					>
						−
					</button>
					<button
						type="button"
						className="btn-secondary btn-xs"
						onClick={() => {
							setZoom(1);
							setPan({ x: 0, y: 0 });
						}}
						title="适应整个项目建筑群"
					>
						适应全部
					</button>
					{sessionBounds && hasStableExisting && (
						<button
							type="button"
							className="btn-secondary btn-xs"
							onClick={focusSessionBounds}
							title="聚焦当前会话新建或修改的建筑"
						>
							定位本轮
						</button>
					)}
					<button
						type="button"
						className="btn-secondary btn-xs"
						onClick={() => setZoom((z) => Math.min(2.4, Number((z + 0.15).toFixed(2))))}
						title="放大视角"
					>
						+
					</button>
					{onToggleExpandedCanvas && (
						<button
							type="button"
							className="btn-secondary btn-xs"
							onClick={onToggleExpandedCanvas}
							title={expandedCanvas ? "收回右侧分屏" : "用完整画布查看项目建筑"}
						>
							{expandedCanvas ? "收回" : "放大画布"}
						</button>
					)}
				</div>
			</div>

			<div className="iso-canvas-frame">
				<svg
					className="iso-svg-board"
					viewBox={`${vbX} ${vbY} ${effW} ${effH}`}
					role="img"
					aria-label="项目 2.5D 建筑架构图"
					onMouseDown={(e) => {
						if ((e.target as HTMLElement).closest(".iso-tile-group")) return;
						dragRef.current = {
							startX: e.clientX,
							startY: e.clientY,
							origX: pan.x,
							origY: pan.y,
						};
					}}
					onMouseMove={(e) => {
						if (!dragRef.current) return;
						const dx = e.clientX - dragRef.current.startX;
						const dy = e.clientY - dragRef.current.startY;
						setPan({
							x: dragRef.current.origX + dx / zoom,
							y: dragRef.current.origY + dy / zoom,
						});
					}}
					onMouseUp={() => {
						dragRef.current = null;
					}}
					onMouseLeave={() => {
						dragRef.current = null;
					}}
				>
					<defs>
						<pattern id="rtsIsoGridPattern" width="44" height="22" patternUnits="userSpaceOnUse">
							<path
								d="M 22 0 L 44 11 L 22 22 L 0 11 Z"
								fill="none"
								className="iso-bg-grid-stroke"
								strokeWidth="0.6"
							/>
						</pattern>
					</defs>

					<rect
						x={vbX - 240}
						y={vbY - 240}
						width={effW + 480}
						height={effH + 480}
						fill="url(#rtsIsoGridPattern)"
					/>

					<g className="iso-edges-layer">
						{layout.edges.map((edge) => (
							<line
								key={edge.id}
								x1={edge.x1}
								y1={edge.y1}
								x2={edge.x2}
								y2={edge.y2}
								className={`iso-supply-edge ${edge.active ? "is-active" : ""}`}
							/>
						))}
					</g>

					<g className="iso-tiles-layer">
						{layout.nodes.map((node, idx) => {
							const tone = statusDotTone(node, findings);
							const isSelected =
								selectedTileId === node.id || Boolean(node.sector && selectedTileId === node.sector.sectorId);
							const isHovered = hoveredId === node.id;
							const activeUnits = activeUnitsByNode.get(node.id) ?? [];
							const isTouched = node.touchedInSession;

							const nodeClass =
								node.kind === "hq"
									? "is-hq"
									: node.kind === "red_citadel"
										? "is-red-idle"
										: isTouched
											? node.sector?.status === "damaged" || node.sector?.status === "failed"
												? "is-damaged"
												: node.sector?.status === "completed"
													? "is-completed"
													: "is-active"
											: "is-persistent";

							const showLabel = node.labelVisible || isSelected || isHovered;

							return (
								<g
									key={node.id}
									ref={(el) => {
										tileRefs.current[node.id] = el;
									}}
									className={`iso-tile-group ${nodeClass} ${isSelected ? "is-selected" : ""} ${isTouched ? "is-session-touched" : ""}`}
									tabIndex={0}
									role="button"
									aria-pressed={isSelected}
									aria-label={`${node.label} (${node.subtitle})`}
									data-tile-id={node.id}
									data-sector-id={node.sector?.sectorId ?? ""}
									onMouseEnter={() => setHoveredId(node.id)}
									onMouseLeave={() => setHoveredId((cur) => (cur === node.id ? undefined : cur))}
									onClick={() => onSelectTile(selectionIdForNode(node))}
									onKeyDown={(e) => handleTileKeyDown(e, idx, node)}
								>
									{activeUnits.length > 0 && (
										<ellipse cx={node.x} cy={node.y} rx={44} ry={22} className="iso-tower-ring" />
									)}
									{isSelected && (
										<ellipse cx={node.x} cy={node.y} rx={47} ry={24} className="iso-select-ring" />
									)}

									<polygon points={node.leftPolygon} className="iso-wall-left" />
									<polygon points={node.rightPolygon} className="iso-wall-right" />
									<polygon points={node.topPolygon} className="iso-top-backing" />
									<polygon points={node.topPolygon} className="iso-top-face" />

									<polygon points={node.towerLeftPolygon} className="iso-tower-left" />
									<polygon points={node.towerRightPolygon} className="iso-tower-right" />
									<polygon points={node.towerTopPolygon} className="iso-tower-top" />

									{node.skylightPolygon && <polygon points={node.skylightPolygon} className="iso-skylight" />}

									{node.capTopPolygon && node.capLeftPolygon && node.capRightPolygon && (
										<>
											<polygon points={node.capLeftPolygon} className="iso-tower-left" />
											<polygon points={node.capRightPolygon} className="iso-tower-right" />
											<polygon points={node.capTopPolygon} className="iso-tower-top" />
										</>
									)}

									{showLabel && (
										<g
											transform={`translate(${node.labelX - node.labelWidth / 2}, ${node.labelY})`}
											className="iso-calm-label"
										>
											<rect
												x={0}
												y={0}
												width={node.labelWidth}
												height={node.labelHeight}
												rx={10}
												className="iso-calm-label-bg"
											/>
											<circle cx={10} cy={10} r={3} className={`iso-label-dot is-${tone}`} />
											<text x={18} y={13.5} className="iso-calm-label-text">
												{node.shortLabel}
											</text>
										</g>
									)}
								</g>
							);
						})}
					</g>
				</svg>

				{showMinimap && (
					<div className="iso-minimap" aria-hidden="true">
						<svg viewBox="0 0 88 48" width={88} height={48}>
							{layout.nodes.map((n) => {
								const mx = 10 + ((n.x - minimapBounds.minX) / minimapBounds.spanX) * 68;
								const my = 8 + ((n.y - minimapBounds.minY) / minimapBounds.spanY) * 32;
								const cls = n.kind === "red_citadel" ? "is-red" : n.touchedInSession ? "is-ok" : "is-blue";
								const isSel = selectedTileId === n.id;
								return (
									<circle
										key={`mm-${n.id}`}
										cx={mx}
										cy={my}
										r={isSel ? 4.2 : 2.8}
										className={`iso-mm-dot ${cls} ${isSel ? "is-sel" : ""}`}
									/>
								);
							})}
						</svg>
					</div>
				)}
			</div>
		</div>
	);
}
