import type {
	CampaignStatus,
	ProjectBuildingKind,
	ProjectBuildingRecord,
	SectorBlueprint,
	VerificationFinding,
} from "../../types.ts";

export interface IsoRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface IsoTileNode {
	id: string;
	kind: "hq" | "building" | "red_citadel";
	buildingKind?: ProjectBuildingKind;
	label: string;
	shortLabel: string;
	subtitle: string;
	col: number;
	row: number;
	x: number;
	y: number;
	touchedInSession: boolean;
	topPolygon: string;
	leftPolygon: string;
	rightPolygon: string;
	towerTopPolygon: string;
	towerLeftPolygon: string;
	towerRightPolygon: string;
	towerRoofY: number;
	capTopPolygon?: string;
	capLeftPolygon?: string;
	capRightPolygon?: string;
	capRoofY?: number;
	skylightPolygon?: string;
	labelX: number;
	labelY: number;
	labelWidth: number;
	labelHeight: number;
	labelVisible: boolean;
	building?: ProjectBuildingRecord;
	sector?: SectorBlueprint;
}

export interface IsoSupplyEdge {
	id: string;
	fromId: string;
	toId: string;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	active: boolean;
}

export interface IsoGridLayout {
	nodes: IsoTileNode[];
	edges: IsoSupplyEdge[];
	viewBox: { minX: number; minY: number; width: number; height: number };
	sessionBounds?: { minX: number; minY: number; width: number; height: number };
}

export interface ComputeCampusLayoutInput {
	projectBuildings?: readonly ProjectBuildingRecord[];
	sectors?: readonly SectorBlueprint[];
	findings?: readonly VerificationFinding[];
	campaignStatus?: CampaignStatus;
	selectedTileId?: string;
	hoveredTileId?: string;
	zoom?: number;
}

const STEP_X = 112;
const STEP_Y = 58;
const HALF_W = 54;
const HALF_H = 27;
const PLINTH_DEPTH = 7;

function clipTitle(text: string, maxLen = 14): string {
	return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function estimateLabelWidth(text: string): number {
	let units = 0;
	for (let i = 0; i < text.length; i += 1) {
		units += text.charCodeAt(i) > 127 ? 1.05 : 0.62;
	}
	return Math.round(Math.min(168, Math.max(58, units * 10.5 + 24)));
}

function makeIsoPrism(
	cx: number,
	baseY: number,
	hw: number,
	hh: number,
	height: number,
): {
	topPolygon: string;
	leftPolygon: string;
	rightPolygon: string;
	roofY: number;
} {
	const roofY = baseY - height;
	const topN = `${cx},${roofY - hh}`;
	const topE = `${cx + hw},${roofY}`;
	const topS = `${cx},${roofY + hh}`;
	const topW = `${cx - hw},${roofY}`;

	const botE = `${cx + hw},${baseY}`;
	const botS = `${cx},${baseY + hh}`;
	const botW = `${cx - hw},${baseY}`;

	return {
		topPolygon: `${topN} ${topE} ${topS} ${topW}`,
		leftPolygon: `${topW} ${topS} ${botS} ${botW}`,
		rightPolygon: `${topS} ${topE} ${botE} ${botS}`,
		roofY,
	};
}

function makeDiamond(cx: number, cy: number, hw: number, hh: number): string {
	return `${cx},${cy - hh} ${cx + hw},${cy} ${cx},${cy + hh} ${cx - hw},${cy}`;
}

function inferKindFromSector(sec: SectorBlueprint): ProjectBuildingKind {
	const sample = (sec.writeRoots[0] || sec.sectorId || "").toLowerCase();
	if (/\.(?:html?|htm|tsx|jsx)$/i.test(sample)) return "page";
	if (/\.(?:css|scss|less)$/i.test(sample)) return "style";
	if (/\.(?:svg|png|jpe?g|webp)$/i.test(sample)) return "asset";
	if (/(?:test|spec)/.test(sample)) return "test";
	if (/\.(?:md|txt)$/.test(sample)) return "doc";
	if (/(?:server|api|http|route)/.test(sample)) return "service";
	return "module";
}

function shapeProfile(
	kind: ProjectBuildingKind,
	touched: boolean,
	sector?: SectorBlueprint,
): { hw: number; hh: number; height: number; steppedCap: boolean; skylight: boolean } {
	const bump = sector?.status === "active" || sector?.status === "repairing" ? 4 : touched ? 2 : 0;
	switch (kind) {
		case "page":
			return { hw: 33, hh: 16.5, height: 21 + bump, steppedCap: false, skylight: true };
		case "service":
			return { hw: 28, hh: 14, height: 28 + bump, steppedCap: true, skylight: false };
		case "style":
		case "asset":
			return { hw: 30, hh: 15, height: 14 + bump, steppedCap: false, skylight: false };
		case "test":
		case "doc":
			return { hw: 21, hh: 10.5, height: 32 + bump, steppedCap: false, skylight: false };
		default:
			return { hw: 27, hh: 13.5, height: 24 + bump, steppedCap: true, skylight: false };
	}
}

function projectArchitecture(params: {
	col: number;
	row: number;
	buildingKind?: ProjectBuildingKind;
	nodeKind: IsoTileNode["kind"];
	touched: boolean;
	sector?: SectorBlueprint;
}): {
	x: number;
	y: number;
	topPolygon: string;
	leftPolygon: string;
	rightPolygon: string;
	towerTopPolygon: string;
	towerLeftPolygon: string;
	towerRightPolygon: string;
	towerRoofY: number;
	capTopPolygon?: string;
	capLeftPolygon?: string;
	capRightPolygon?: string;
	capRoofY?: number;
	skylightPolygon?: string;
} {
	const x = Math.round((params.col - params.row) * STEP_X);
	const y = Math.round((params.col + params.row) * STEP_Y);
	const plinth = makeIsoPrism(x, y + PLINTH_DEPTH, HALF_W, HALF_H, PLINTH_DEPTH);

	if (params.nodeKind === "hq") {
		const tower = makeIsoPrism(x, y - 2, 26, 13, 24);
		const cap = makeIsoPrism(x, tower.roofY - 2, 14, 7, 11);
		return {
			x,
			y,
			topPolygon: plinth.topPolygon,
			leftPolygon: plinth.leftPolygon,
			rightPolygon: plinth.rightPolygon,
			towerTopPolygon: tower.topPolygon,
			towerLeftPolygon: tower.leftPolygon,
			towerRightPolygon: tower.rightPolygon,
			towerRoofY: tower.roofY,
			capTopPolygon: cap.topPolygon,
			capLeftPolygon: cap.leftPolygon,
			capRightPolygon: cap.rightPolygon,
			capRoofY: cap.roofY,
		};
	}

	if (params.nodeKind === "red_citadel") {
		const tower = makeIsoPrism(x, y - 2, 24, 12, 34);
		const cap = makeIsoPrism(x, tower.roofY - 1, 13, 6.5, 9);
		return {
			x,
			y,
			topPolygon: plinth.topPolygon,
			leftPolygon: plinth.leftPolygon,
			rightPolygon: plinth.rightPolygon,
			towerTopPolygon: tower.topPolygon,
			towerLeftPolygon: tower.leftPolygon,
			towerRightPolygon: tower.rightPolygon,
			towerRoofY: tower.roofY,
			capTopPolygon: cap.topPolygon,
			capLeftPolygon: cap.leftPolygon,
			capRightPolygon: cap.rightPolygon,
			capRoofY: cap.roofY,
		};
	}

	const spec = shapeProfile(params.buildingKind ?? "module", params.touched, params.sector);
	const tower = makeIsoPrism(x, y - 2, spec.hw, spec.hh, spec.height);
	const cap = spec.steppedCap ? makeIsoPrism(x, tower.roofY - 1, spec.hw * 0.54, spec.hh * 0.54, 10) : undefined;
	const skylightPolygon = spec.skylight ? makeDiamond(x, tower.roofY, spec.hw * 0.52, spec.hh * 0.52) : undefined;

	return {
		x,
		y,
		topPolygon: plinth.topPolygon,
		leftPolygon: plinth.leftPolygon,
		rightPolygon: plinth.rightPolygon,
		towerTopPolygon: tower.topPolygon,
		towerLeftPolygon: tower.leftPolygon,
		towerRightPolygon: tower.rightPolygon,
		towerRoofY: tower.roofY,
		...(cap
			? {
					capTopPolygon: cap.topPolygon,
					capLeftPolygon: cap.leftPolygon,
					capRightPolygon: cap.rightPolygon,
					capRoofY: cap.roofY,
				}
			: {}),
		...(skylightPolygon ? { skylightPolygon } : {}),
	};
}

function sectorMatchesBuilding(sec: SectorBlueprint, b: ProjectBuildingRecord): boolean {
	const normWrite = sec.writeRoots
		.map((r) => r.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase())
		.filter(Boolean);
	const bPaths = [b.primaryPath, ...b.paths].map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase());
	return normWrite.some(
		(w) => w !== "." && bPaths.some((bp) => bp === w || bp.startsWith(`${w}/`) || w.startsWith(`${bp}/`)),
	);
}

function rectsOverlap(a: IsoRect, b: IsoRect, pad = 4): boolean {
	return !(
		a.x + a.width + pad <= b.x ||
		b.x + b.width + pad <= a.x ||
		a.y + a.height + pad <= b.y ||
		b.y + b.height + pad <= a.y
	);
}

export function resolveLabelCollisions(
	nodes: IsoTileNode[],
	options?: { selectedTileId?: string; hoveredTileId?: string; zoom?: number },
): void {
	const zoom = Math.max(0.25, options?.zoom ?? 1);
	const ordered = [...nodes].sort((a, b) => {
		const matchesTile = (n: IsoTileNode, targetId?: string): boolean =>
			Boolean(targetId && (n.id === targetId || (n.sector && n.sector.sectorId === targetId)));
		const score = (n: IsoTileNode): number => {
			if (matchesTile(n, options?.selectedTileId)) return 0;
			if (matchesTile(n, options?.hoveredTileId)) return 1;
			if (n.touchedInSession) return 2;
			if (n.kind === "building") return 3;
			return 4;
		};
		const diff = score(a) - score(b);
		if (diff !== 0) return diff;
		return a.y - b.y || a.x - b.x;
	});

	const placedScreenBoxes: IsoRect[] = [];
	for (const node of ordered) {
		const cx = node.labelX * zoom;
		const cy = node.labelY * zoom;
		const screenBox: IsoRect = {
			x: cx - node.labelWidth / 2,
			y: cy,
			width: node.labelWidth,
			height: node.labelHeight,
		};
		const collides = placedScreenBoxes.some((b) => rectsOverlap(screenBox, b, 6));
		if (!collides) {
			node.labelVisible = true;
			placedScreenBoxes.push(screenBox);
		} else {
			node.labelVisible = false;
		}
	}
}

export function computeIsometricLayout(input: ComputeCampusLayoutInput): IsoGridLayout {
	const projectBuildings = input.projectBuildings ?? [];
	const sectors = input.sectors ?? [];
	const findings = input.findings ?? [];
	const campaignStatus = input.campaignStatus;
	const zoom = input.zoom ?? 1;

	const rawNodes: IsoTileNode[] = [];
	const occupied = new Set<string>();
	const sectorToNodeId = new Map<string, string>();
	const matchedSectorIds = new Set<string>();

	let maxCol = 0;
	for (const b of projectBuildings) {
		const matchedSector = sectors.find((s) => sectorMatchesBuilding(s, b));
		if (matchedSector) {
			matchedSectorIds.add(matchedSector.sectorId);
			if (!sectorToNodeId.has(matchedSector.sectorId)) {
				sectorToNodeId.set(matchedSector.sectorId, b.buildingId);
			}
		}
		occupied.add(`${b.gridCol}:${b.gridRow}`);
		maxCol = Math.max(maxCol, b.gridCol);

		const touched = Boolean(matchedSector);
		const proj = projectArchitecture({
			col: b.gridCol,
			row: b.gridRow,
			buildingKind: b.kind,
			nodeKind: "building",
			touched,
			sector: matchedSector,
		});
		const fileBase = b.primaryPath.split("/").pop() || b.label;
		const shortLabel = clipTitle(fileBase, 22);
		const lw = estimateLabelWidth(shortLabel);
		rawNodes.push({
			id: b.buildingId,
			kind: "building",
			buildingKind: b.kind,
			label: b.label,
			shortLabel,
			subtitle: b.primaryPath,
			col: b.gridCol,
			row: b.gridRow,
			...proj,
			touchedInSession: touched,
			labelX: proj.x,
			labelY: proj.y + HALF_H + PLINTH_DEPTH + 10,
			labelWidth: lw,
			labelHeight: 20,
			labelVisible: true,
			building: b,
			...(matchedSector ? { sector: matchedSector } : {}),
		});
	}

	const nextFreeSlot = (preferredCol: number): { col: number; row: number } => {
		let slot = 0;
		while (true) {
			const c = preferredCol + Math.floor(slot / 3) * 0 + (slot % 3);
			const r = Math.floor(slot / 3);
			if (!occupied.has(`${c}:${r}`)) {
				occupied.add(`${c}:${r}`);
				return { col: c, row: r };
			}
			slot += 1;
		}
	};

	const unmatchedSectors = sectors.filter((s) => !matchedSectorIds.has(s.sectorId));
	for (const sec of unmatchedSectors) {
		const { col, row } = nextFreeSlot(0);
		maxCol = Math.max(maxCol, col);
		const bKind = inferKindFromSector(sec);
		const proj = projectArchitecture({
			col,
			row,
			buildingKind: bKind,
			nodeKind: "building",
			touched: true,
			sector: sec,
		});
		const shortLabel = clipTitle(sec.name, 14);
		const lw = estimateLabelWidth(shortLabel);
		sectorToNodeId.set(sec.sectorId, sec.sectorId);
		rawNodes.push({
			id: sec.sectorId,
			kind: "building",
			buildingKind: bKind,
			label: sec.name,
			shortLabel,
			subtitle: sec.writeRoots[0] || sec.sectorId,
			col,
			row,
			...proj,
			touchedInSession: true,
			labelX: proj.x,
			labelY: proj.y + HALF_H + PLINTH_DEPTH + 10,
			labelWidth: lw,
			labelHeight: 20,
			labelVisible: true,
			sector: sec,
		});
	}

	const isRunningSession =
		campaignStatus === "scouting" ||
		campaignStatus === "running" ||
		campaignStatus === "verifying";
	const hasOpenBlocking = findings.some((f) => f.status === "open" && f.severity !== "P2");

	if (rawNodes.length === 0 || isRunningSession) {
		const hqProj = projectArchitecture({
			col: -1,
			row: 0,
			nodeKind: "hq",
			touched: campaignStatus === "scouting",
		});
		const shortLabel = "指挥所 HQ";
		rawNodes.push({
			id: "__hq__",
			kind: "hq",
			label: "指挥所 HQ",
			shortLabel,
			subtitle: campaignStatus === "scouting" ? "侦察中" : "调度中枢",
			col: -1,
			row: 0,
			...hqProj,
			touchedInSession: campaignStatus === "scouting",
			labelX: hqProj.x,
			labelY: hqProj.y + HALF_H + PLINTH_DEPTH + 10,
			labelWidth: estimateLabelWidth(shortLabel),
			labelHeight: 20,
			labelVisible: true,
		});
	}

	if (campaignStatus === "verifying" || hasOpenBlocking) {
		const redCol = Math.max(1, maxCol + 1);
		const redProj = projectArchitecture({
			col: redCol,
			row: 0,
			nodeKind: "red_citadel",
			touched: campaignStatus === "verifying" || hasOpenBlocking,
		});
		const shortLabel = "红军验审";
		rawNodes.push({
			id: "__red__",
			kind: "red_citadel",
			label: "红军验审",
			shortLabel,
			subtitle: campaignStatus === "verifying" ? "对抗验审中" : "存在未修复缺陷",
			col: redCol,
			row: 0,
			...redProj,
			touchedInSession: true,
			labelX: redProj.x,
			labelY: redProj.y + HALF_H + PLINTH_DEPTH + 10,
			labelWidth: estimateLabelWidth(shortLabel),
			labelHeight: 20,
			labelVisible: true,
		});
	}

	// Build supply & dependency edges only between nodes present on the canvas.
	const nodeById = new Map(rawNodes.map((n) => [n.id, n]));
	const edges: IsoSupplyEdge[] = [];
	const hqNode = nodeById.get("__hq__");
	for (const sec of sectors) {
		const targetId = sectorToNodeId.get(sec.sectorId);
		const targetNode = targetId ? nodeById.get(targetId) : undefined;
		if (!targetNode) continue;

		if (sec.dependsOn.length === 0 && hqNode) {
			edges.push({
				id: `hq->${targetNode.id}`,
				fromId: hqNode.id,
				toId: targetNode.id,
				x1: hqNode.x,
				y1: hqNode.y,
				x2: targetNode.x,
				y2: targetNode.y,
				active: sec.status === "active" || sec.status === "ready" || sec.status === "repairing",
			});
		} else {
			for (const dep of sec.dependsOn) {
				const depTargetId = sectorToNodeId.get(dep);
				const parentNode = depTargetId ? nodeById.get(depTargetId) : undefined;
				if (parentNode && parentNode.id !== targetNode.id) {
					edges.push({
						id: `${parentNode.id}->${targetNode.id}`,
						fromId: parentNode.id,
						toId: targetNode.id,
						x1: parentNode.x,
						y1: parentNode.y,
						x2: targetNode.x,
						y2: targetNode.y,
						active:
							parentNode.sector?.status === "completed" &&
							(sec.status === "ready" || sec.status === "active" || sec.status === "repairing"),
					});
				}
			}
		}
	}

	resolveLabelCollisions(rawNodes, {
		selectedTileId: input.selectedTileId,
		hoveredTileId: input.hoveredTileId,
		zoom,
	});

	const xs = rawNodes.map((n) => n.x);
	const ys = rawNodes.map((n) => n.y);
	const minX = Math.min(...xs) - HALF_W - 44;
	const maxX = Math.max(...xs) + HALF_W + 44;
	const minY = Math.min(...rawNodes.map((n) => (n.capRoofY ?? n.towerRoofY) - 20)) - 26;
	const maxY = Math.max(...ys) + HALF_H + PLINTH_DEPTH + 44;

	const touchedNodes = rawNodes.filter((n) => n.touchedInSession);
	const sessionBounds =
		touchedNodes.length > 0
			? (() => {
					const sMinX = Math.min(...touchedNodes.map((n) => n.x)) - HALF_W - 48;
					const sMaxX = Math.max(...touchedNodes.map((n) => n.x)) + HALF_W + 48;
					const sMinY = Math.min(...touchedNodes.map((n) => (n.capRoofY ?? n.towerRoofY) - 18)) - 24;
					const sMaxY = Math.max(...touchedNodes.map((n) => n.y)) + HALF_H + PLINTH_DEPTH + 44;
					return {
						minX: sMinX,
						minY: sMinY,
						width: Math.max(280, sMaxX - sMinX),
						height: Math.max(200, sMaxY - sMinY),
					};
				})()
			: undefined;

	return {
		nodes: rawNodes,
		edges,
		viewBox: {
			minX,
			minY,
			width: Math.max(380, maxX - minX),
			height: Math.max(240, maxY - minY),
		},
		...(sessionBounds ? { sessionBounds } : {}),
	};
}
