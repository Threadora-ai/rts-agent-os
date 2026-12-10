import type { RedBlueCheckRun, RedBlueCheckStatus, ThreadToolCallRecord, TurnDeliverySummary } from "../types.ts";

export interface RuntimeViewportVisual {
	name: string;
	label: string;
	width: number;
	height: number;
	screenshotPath: string;
	blankFrame: boolean;
	horizontalOverflowPx: number;
	occludedTargetCount: number;
}

export interface RuntimeMotionVisual {
	checked: boolean;
	animatedElementCount: number;
	delayMs: number;
	framePixelDiffRatio: number;
	maxTranslationPx: number;
	maxRotationDeg: number;
	primaryTargetDisplaced: boolean;
	stationarySpinDetected: boolean;
	frame0Path?: string;
	frame1Path?: string;
}

export interface RuntimeVisualEvidence {
	sourceKind: "redblue" | "browser_verify";
	entryPath: string;
	status: RedBlueCheckStatus | "passed" | "failed";
	reused: boolean;
	durationMs?: number;
	loadStatus: string;
	viewports: RuntimeViewportVisual[];
	motion?: RuntimeMotionVisual;
	interactionTotal: number;
	interactionNoOp: number;
	pageErrorCount: number;
	consoleErrorCount: number;
	failedRequestCount: number;
}

interface ParsedProbePayload {
	loadStatus?: unknown;
	viewports?: unknown;
	motion?: unknown;
	interactions?: unknown;
	pageErrors?: unknown;
	consoleErrors?: unknown;
	failedLocalRequests?: unknown;
}

function tryParseJson(raw?: string): Record<string, unknown> | null {
	if (!raw || typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(trimmed);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function normalizeViewports(rawViewports: unknown): RuntimeViewportVisual[] {
	if (!Array.isArray(rawViewports)) return [];
	const out: RuntimeViewportVisual[] = [];
	for (const item of rawViewports) {
		if (!item || typeof item !== "object") continue;
		const v = item as Record<string, unknown>;
		const screenshotPath = typeof v.screenshotPath === "string" ? v.screenshotPath.trim() : "";
		if (!screenshotPath) continue;
		const name = typeof v.name === "string" && v.name.trim() ? v.name.trim() : "desktop";
		const width = typeof v.width === "number" ? v.width : name === "mobile" ? 390 : 1280;
		const height = typeof v.height === "number" ? v.height : name === "mobile" ? 844 : 800;
		out.push({
			name,
			label: name === "mobile" ? `窄屏 ${width}×${height}` : `桌面 ${width}×${height}`,
			width,
			height,
			screenshotPath,
			blankFrame: Boolean(v.blankFrame),
			horizontalOverflowPx: typeof v.horizontalOverflowPx === "number" ? v.horizontalOverflowPx : 0,
			occludedTargetCount: typeof v.occludedTargetCount === "number" ? v.occludedTargetCount : 0,
		});
	}
	return out;
}

function normalizeMotion(rawMotion: unknown): RuntimeMotionVisual | undefined {
	if (!rawMotion || typeof rawMotion !== "object") return undefined;
	const m = rawMotion as Record<string, unknown>;
	return {
		checked: Boolean(m.checked),
		animatedElementCount: typeof m.animatedElementCount === "number" ? m.animatedElementCount : 0,
		delayMs: typeof m.delayMs === "number" ? m.delayMs : 0,
		framePixelDiffRatio: typeof m.framePixelDiffRatio === "number" ? m.framePixelDiffRatio : 0,
		maxTranslationPx: typeof m.maxTranslationPx === "number" ? m.maxTranslationPx : 0,
		maxRotationDeg: typeof m.maxRotationDeg === "number" ? m.maxRotationDeg : 0,
		primaryTargetDisplaced: Boolean(m.primaryTargetDisplaced),
		stationarySpinDetected: Boolean(m.stationarySpinDetected),
		...(typeof m.frame0Path === "string" && m.frame0Path.trim() ? { frame0Path: m.frame0Path.trim() } : {}),
		...(typeof m.frame1Path === "string" && m.frame1Path.trim() ? { frame1Path: m.frame1Path.trim() } : {}),
	};
}

/**
 * Extracts structured Chromium screenshot, motion, and click-probe evidence from Red-Blue check runs.
 */
export function extractRuntimeVisualEvidence(checkRuns?: readonly RedBlueCheckRun[]): RuntimeVisualEvidence | null {
	if (!checkRuns || checkRuns.length === 0) return null;
	const sorted = [...checkRuns]
		.filter((r) => Boolean(r.runtimeEvidence) || r.checkKey === "wave1:runtime-browser")
		.sort((a, b) => (a.round === b.round ? b.startedAt.localeCompare(a.startedAt) : b.round - a.round));

	for (const run of sorted) {
		const cmdRef = run.runtimeEvidence?.evidenceRefs?.find((ref) => ref.kind === "command");
		const parsed =
			(tryParseJson(run.outputExcerpt) as ParsedProbePayload | null) ??
			(cmdRef && cmdRef.kind === "command" ? (tryParseJson(cmdRef.excerpt) as ParsedProbePayload | null) : null);
		if (!parsed) continue;

		const viewports = normalizeViewports(parsed.viewports);
		const motion = normalizeMotion(parsed.motion);
		if (viewports.length === 0 && !motion?.frame0Path && !motion?.frame1Path) continue;

		const interactions = Array.isArray(parsed.interactions) ? parsed.interactions : [];
		const noOpCount = interactions.filter(
			(it) => it && typeof it === "object" && (it as { noOp?: unknown }).noOp === true,
		).length;

		return {
			sourceKind: "redblue",
			entryPath: run.runtimeEvidence?.entryPath || "index.html",
			status: run.status,
			reused: Boolean(run.runtimeEvidence?.reused),
			durationMs: run.durationMs,
			loadStatus: typeof parsed.loadStatus === "string" ? parsed.loadStatus : "loaded",
			viewports,
			motion,
			interactionTotal: interactions.length,
			interactionNoOp: noOpCount,
			pageErrorCount: Array.isArray(parsed.pageErrors) ? parsed.pageErrors.length : 0,
			consoleErrorCount: Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors.length : 0,
			failedRequestCount: Array.isArray(parsed.failedLocalRequests) ? parsed.failedLocalRequests.length : 0,
		};
	}
	return null;
}

function normalizeBrowserVerifyPayload(
	parsed: Record<string, unknown> | null | undefined,
): RuntimeVisualEvidence | null {
	if (!parsed || parsed.unavailable === true) return null;

	const viewports = normalizeViewports(parsed.viewports);
	if (viewports.length === 0) {
		if (typeof parsed.desktopScreenshotPath === "string" && parsed.desktopScreenshotPath.trim()) {
			viewports.push({
				name: "desktop",
				label: "桌面 1280×800",
				width: 1280,
				height: 800,
				screenshotPath: parsed.desktopScreenshotPath.trim(),
				blankFrame: false,
				horizontalOverflowPx: 0,
				occludedTargetCount: 0,
			});
		}
		if (typeof parsed.mobileScreenshotPath === "string" && parsed.mobileScreenshotPath.trim()) {
			viewports.push({
				name: "mobile",
				label: "窄屏 390×844",
				width: 390,
				height: 844,
				screenshotPath: parsed.mobileScreenshotPath.trim(),
				blankFrame: false,
				horizontalOverflowPx: 0,
				occludedTargetCount: 0,
			});
		}
	}

	let motion = normalizeMotion(parsed.motion);
	if (!motion && (typeof parsed.motionFrame0Path === "string" || typeof parsed.motionFrame1Path === "string")) {
		motion = {
			checked: true,
			animatedElementCount: 1,
			delayMs: 320,
			framePixelDiffRatio: 0,
			maxTranslationPx: 0,
			maxRotationDeg: 0,
			primaryTargetDisplaced: false,
			stationarySpinDetected: false,
			...(typeof parsed.motionFrame0Path === "string" && parsed.motionFrame0Path.trim()
				? { frame0Path: parsed.motionFrame0Path.trim() }
				: {}),
			...(typeof parsed.motionFrame1Path === "string" && parsed.motionFrame1Path.trim()
				? { frame1Path: parsed.motionFrame1Path.trim() }
				: {}),
		};
	}

	if (viewports.length === 0 && !motion?.frame0Path && !motion?.frame1Path) return null;
	const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
	const interactions = Array.isArray(parsed.interactions) ? parsed.interactions : [];
	const noOpCount = interactions.filter(
		(it) => it && typeof it === "object" && (it as { noOp?: unknown }).noOp === true,
	).length;

	return {
		sourceKind: "browser_verify",
		entryPath: typeof parsed.entryPath === "string" && parsed.entryPath.trim() ? parsed.entryPath.trim() : "index.html",
		status: issues.length === 0 ? "passed" : "failed",
		reused: Boolean(parsed.reused),
		loadStatus: typeof parsed.loadStatus === "string" ? parsed.loadStatus : "loaded",
		viewports,
		motion,
		interactionTotal: interactions.length,
		interactionNoOp: noOpCount,
		pageErrorCount: Array.isArray(parsed.pageErrors) ? parsed.pageErrors.length : 0,
		consoleErrorCount: Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors.length : 0,
		failedRequestCount: Array.isArray(parsed.failedLocalRequests) ? parsed.failedLocalRequests.length : 0,
	};
}

/**
 * Extracts Chromium probe screenshots returned by the main model's `browser_verify` tool calls.
 */
export function extractBrowserVerifyToolEvidence(toolCalls?: readonly ThreadToolCallRecord[]): RuntimeVisualEvidence | null {
	if (!toolCalls || toolCalls.length === 0) return null;
	for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
		const tc = toolCalls[i];
		if (tc.toolName !== "browser_verify" || tc.isError) continue;
		const normalized = normalizeBrowserVerifyPayload(tryParseJson(tc.outputText));
		if (normalized) return normalized;
	}
	return null;
}

/**
 * Extracts Chromium screenshot evidence from zero-LLM turn preflight attached to `delivery.browserVerify`.
 */
export function extractDeliveryBrowserVerifyEvidence(
	delivery?: TurnDeliverySummary | null,
): RuntimeVisualEvidence | null {
	const raw = delivery?.browserVerify;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	return normalizeBrowserVerifyPayload(raw as Record<string, unknown>);
}
