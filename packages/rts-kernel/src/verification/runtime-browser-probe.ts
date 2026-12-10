import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

const strings = Type.Array(Type.String());
const viewport = Type.Object({ name: Type.String(), width: Type.Number(), height: Type.Number() });
const metrics = Type.Object({
	...viewport.properties,
	screenshotPath: Type.Optional(Type.String()),
	screenshotSha256: Type.Optional(Type.String()),
	blankFrame: Type.Boolean(),
	rootHidden: Type.Boolean(),
	monochromeRatio: Type.Number(),
	visibleElementCount: Type.Number(),
	horizontalOverflowPx: Type.Number(),
	clippedInteractiveCount: Type.Number(),
	occludedInteractiveCount: Type.Number(),
	occludedSamples: Type.Optional(strings),
	rootRect: Type.Optional(
		Type.Object({ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() }),
	),
});
const phase = Type.Union([
	Type.Literal("navigate"),
	Type.Literal("viewports"),
	Type.Literal("motion"),
	Type.Literal("interactions"),
]);
const stageStatus = Type.Union([
	Type.Literal("ok"),
	Type.Literal("timed_out"),
	Type.Literal("skipped"),
	Type.Literal("failed"),
]);
const stageMetric = Type.Object({
	status: stageStatus,
	durationMs: Type.Number(),
	deadlineRemainingMs: Type.Optional(Type.Number()),
	error: Type.Optional(Type.String()),
});
const coverage = Type.Object({
	candidateCount: Type.Number(),
	clickedCount: Type.Number(),
	skipped: Type.Array(Type.Object({ selector: Type.String(), label: Type.String(), reason: Type.String() })),
});
export type ProbeStageStatus = Static<typeof stageStatus>;
export type ProbeStageMetric = Static<typeof stageMetric>;
export type ProbeInteractionCoverage = Static<typeof coverage>;
const resultSchema = Type.Object({
	stages: Type.Optional(
		Type.Object({
			navigate: Type.Optional(stageMetric),
			viewports: Type.Optional(stageMetric),
			motion: Type.Optional(stageMetric),
			interactions: Type.Optional(stageMetric),
		}),
	),
	timeoutPhase: Type.Optional(phase),
	interactionCoverage: Type.Optional(coverage),
	ok: Type.Boolean(),
	probeRunId: Type.Optional(Type.String()),
	url: Type.String(),
	probeVersion: Type.String(),
	loadStatus: Type.Union([
		Type.Literal("loaded"),
		Type.Literal("failed"),
		Type.Literal("timed_out"),
		Type.Literal("not_run"),
	]),
	loadError: Type.Optional(Type.String()),
	outputDir: Type.Optional(Type.String()),
	title: Type.Optional(Type.String()),
	blockedExternalRequests: strings,
	consoleErrors: strings,
	pageErrors: strings,
	failedLocalRequests: strings,
	viewports: Type.Array(metrics),
	interactions: Type.Array(
		Type.Object({
			selector: Type.String(),
			label: Type.String(),
			clicked: Type.Boolean(),
			domMutated: Type.Boolean(),
			stateChanged: Type.Boolean(),
			consoleErrorsAdded: Type.Number(),
			pageErrorsAdded: Type.Number(),
			noOp: Type.Boolean(),
		}),
	),
	motion: Type.Object({
		checked: Type.Boolean(),
		animatedElementCount: Type.Number(),
		delayMs: Type.Number(),
		framePixelDiffRatio: Type.Number(),
		maxTranslationPx: Type.Number(),
		maxRotationDeg: Type.Number(),
		primaryTargetDisplaced: Type.Boolean(),
		stationarySpinDetected: Type.Boolean(),
		frame0Path: Type.Optional(Type.String()),
		frame1Path: Type.Optional(Type.String()),
	}),
	durationMs: Type.Number(),
});
export type RuntimeBrowserProbeResult = Static<typeof resultSchema>;
export interface RuntimeBrowserProbeInput {
	url: string;
	outputDir?: string;
	viewports?: Static<typeof viewport>[];
	probeInteractions?: boolean;
	probeMotion?: boolean;
	motionDelayMs?: number;
	timeoutMs?: number;
}
export interface RuntimeBrowserProbe {
	readonly probeVersion: string;
	probe(input: RuntimeBrowserProbeInput, signal: AbortSignal): Promise<RuntimeBrowserProbeResult>;
}
export const probeViewports = [
	{ name: "desktop", width: 1280, height: 800 },
	{ name: "mobile", width: 390, height: 844 },
];
function assertLoopback(value: string) {
	const url = new URL(value);
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password)
		throw new Error("Runtime probe requires a loopback HTTP endpoint");
}
export function createHttpRuntimeBrowserProbe(
	url = process.env.RTS_RUNTIME_PROBE_URL,
	token = process.env.RTS_RUNTIME_PROBE_TOKEN,
): RuntimeBrowserProbe | undefined {
	if (!url || !token) return undefined;
	assertLoopback(url);
	return {
		probeVersion: "electron-probe-v1",
		async probe(input, signal) {
			signal.throwIfAborted();
			assertLoopback(input.url);
			const response = await fetch(url, {
				method: "POST",
				redirect: "error",
				headers: {
					Authorization: "Bearer " + token,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(input),
				signal: AbortSignal.any([signal, AbortSignal.timeout((input.timeoutMs ?? 10000) + 5000)]),
			});
			if (!response.ok) throw new Error("Probe service returned HTTP " + response.status);
			const result: unknown = await response.json();
			if (!Check(resultSchema, result) || result.url !== input.url || result.probeVersion !== this.probeVersion)
				throw new Error("Invalid runtime probe response");
			return result;
		},
	};
}
export interface ProbeIssue {
	ruleId: string;
	severity: "P0" | "P1";
	summary: string;
	evidence: string;
}
export function runtimeIssues(result: RuntimeBrowserProbeResult, goal: string): ProbeIssue[] {
	const issues: ProbeIssue[] = [];
	function add(ruleId: string, severity: "P0" | "P1", summary: string, evidence: string) {
		issues.push({ ruleId: "runtime-" + ruleId, severity, summary, evidence });
	}
	if (result.loadStatus === "not_run") return issues;
	if (
		result.loadStatus !== "loaded" &&
		(result.timeoutPhase === "navigate" || (!result.stages && !result.viewports.length))
	)
		add(
			"load-failed",
			"P0",
			"页面或本地资源加载失败",
			[result.loadStatus, result.loadError, ...result.failedLocalRequests].filter(Boolean).join(" "),
		);
	if (result.failedLocalRequests.length)
		add("resource-failed", "P0", "本地资源加载失败", result.failedLocalRequests.join(" "));
	if (result.timeoutPhase === "interactions" || result.stages?.interactions?.status === "timed_out")
		add("interactions-incomplete", "P1", "页面的点击检查未完成", result.loadError ?? "interactions timed out");
	else if (result.loadStatus !== "loaded" && !issues.length)
		add("probe-incomplete", "P1", "部分运行时检查未完成", result.loadError ?? result.loadStatus);
	for (const vp of result.viewports) {
		if (vp.rootHidden || vp.visibleElementCount === 0 || vp.blankFrame)
			add("blank-page", "P0", vp.name + " 视口没有可见交付内容", JSON.stringify(vp));
		if (
			vp.width === 390 &&
			(vp.horizontalOverflowPx > 8 || vp.clippedInteractiveCount > 0 || vp.occludedInteractiveCount > 0)
		)
			add("mobile-overflow", "P1", "窄屏下内容溢出或控件不可见", JSON.stringify(vp));
	}
	const fatal = result.consoleErrors.filter((s) =>
		/uncaught|unhandled|(?:type|reference|syntax|range)error|fatal|failed to (?:load|fetch)/i.test(s),
	);
	if (result.pageErrors.length || fatal.length)
		add("page-error", "P0", "浏览器执行页面脚本时出错", [...result.pageErrors, ...fatal].join("\n"));
	for (const click of result.interactions) {
		if (!click.clicked) continue;
		if (
			click.pageErrorsAdded + click.consoleErrorsAdded ||
			(click.noOp && !/纯装饰|仅供展示|decorative|display.only/i.test(click.label))
		)
			add(
				"dead-control",
				"P1",
				"点击“" + (click.label || click.selector) + "”后报错或无响应",
				JSON.stringify(click),
			);
	}
	if (
		result.motion.checked &&
		result.motion.stationarySpinDetected &&
		!result.motion.primaryTargetDisplaced &&
		/骑车前行|前进|向前|前行|位移|行驶|游动|飞行|行走|\b(?:moving|ride across|walk|drive|fly|swim|translate)\b/i.test(
			goal,
		) &&
		!/静物|原地训练|固定单车|静态图标|无需位移|不要求位移|stationary trainer|static icon|dashboard/i.test(goal)
	)
		add("motion-stationary", "P1", "任务要求主体移动，两帧之间却只有部件旋转", JSON.stringify(result.motion));
	return issues;
}
export interface RuntimeScreenshot {
	path: string;
	sha256: string;
}
export function screenshotImages(shots: readonly RuntimeScreenshot[]): ImageContent[] {
	const images: ImageContent[] = [];
	for (const shot of shots.slice(0, 4)) {
		if (!existsSync(shot.path)) continue;
		const data = readFileSync(shot.path);
		if (createHash("sha256").update(data).digest("hex") === shot.sha256)
			images.push({ type: "image", mimeType: "image/png", data: data.toString("base64") });
	}
	return images;
}
