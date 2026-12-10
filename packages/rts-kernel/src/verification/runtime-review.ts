import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { CommandEvidenceRef, RedBlueCheckRun } from "../contracts/types.ts";
import { PreviewManager } from "../preview/preview-manager.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import {
	type ProbeIssue,
	probeViewports,
	type RuntimeBrowserProbe,
	type RuntimeBrowserProbeResult,
	type RuntimeScreenshot,
	runtimeIssues,
} from "./runtime-browser-probe.ts";

interface RuntimeObservation {
	run: RedBlueCheckRun;
	issues: ProbeIssue[];
	screenshots: RuntimeScreenshot[];
	criticSummary?: string;
	loaded: boolean;
	reused: boolean;
}
export async function inspectBrowserEntry(params: {
	probe?: RuntimeBrowserProbe;
	store: SqliteStore;
	directory: string;
	entryPath: string;
	artifactHash: string;
	goal: string;
	conversationId: string;
	revision: number;
	round: number;
	reviewRunId: string;
	openRuleIds: readonly string[];
	signal: AbortSignal;
	onStart: (run: RedBlueCheckRun) => void;
}): Promise<RuntimeObservation> {
	const { probe, entryPath, artifactHash, signal, store, conversationId, revision, round, reviewRunId } = params;
	const started = Date.now();
	const checkRunId = "chk_" + randomUUID();
	params.onStart({
		checkRunId,
		conversationId,
		revision,
		round,
		reviewRunId,
		source: "wave1",
		checkKey: "wave1:runtime-browser",
		title: "Chromium 运行时验收 · " + entryPath,
		status: "running",
		summary: "正在核对浏览器证据",
		startedAt: new Date(started).toISOString(),
		findingIds: [],
	});
	const version = probe?.probeVersion ?? "unavailable";
	const cacheKey = JSON.stringify([revision, artifactHash, entryPath, version, probeViewports, true, true]);
	let result: RuntimeBrowserProbeResult | undefined;
	let reused = false;
	let reason = "未连接桌面浏览器探针";
	if (probe && !signal.aborted) {
		const cached = store.getRuntimeProbeReceipt(conversationId, cacheKey);
		if (cached) {
			const prior: RuntimeBrowserProbeResult = JSON.parse(cached);
			const cachedRules = new Set(runtimeIssues(prior, params.goal).map((issue) => issue.ruleId));
			if (
				prior.viewports.every((v) => !v.screenshotPath || existsSync(v.screenshotPath)) &&
				params.openRuleIds.every((rule) => cachedRules.has(rule))
			) {
				result = prior;
				reused = true;
			}
		}
		if (!result) {
			const preview = new PreviewManager(store);
			try {
				const state = await preview.startDirectoryPreview(checkRunId, params.directory, entryPath, false, true);
				signal.throwIfAborted();
				const url = new URL(entryPath.split("/").map(encodeURIComponent).join("/"), state.url).href;
				const observed = await probe.probe(
					{ url, viewports: probeViewports, probeInteractions: true, probeMotion: true, timeoutMs: 10000 },
					signal,
				);
				signal.throwIfAborted();
				if (observed.probeVersion !== version || observed.url !== url) throw new Error("探针版本或入口不匹配");
				if (
					observed.loadStatus === "loaded" &&
					(!observed.ok ||
						!probeViewports.every((v) =>
							observed.viewports.some((r) => r.width === v.width && r.height === v.height && r.name === v.name),
						))
				)
					throw new Error("探针未完成两个要求的视口");
				result = observed;
				if (result.loadStatus !== "not_run" && result.loadStatus !== "timed_out")
					store.saveRuntimeProbeReceipt(conversationId, cacheKey, JSON.stringify(result));
			} catch (error) {
				reason = signal.aborted ? "审查已取消" : error instanceof Error ? error.message : String(error);
			} finally {
				await preview.stopPreview(checkRunId, false);
			}
		}
	}
	const issues = result && !signal.aborted ? runtimeIssues(result, params.goal) : [];
	const loaded = !signal.aborted && result?.loadStatus === "loaded";
	const screenshots = (result?.viewports ?? []).flatMap((v) =>
		v.screenshotPath && v.screenshotSha256 ? [{ path: v.screenshotPath, sha256: v.screenshotSha256 }] : [],
	);
	const excerpt = result
		? JSON.stringify({
				loadStatus: result.loadStatus,
				loadError: result.loadError,
				viewports: result.viewports,
				motion: result.motion,
				interactions: result.interactions,
				pageErrors: result.pageErrors,
				consoleErrors: result.consoleErrors,
				failedLocalRequests: result.failedLocalRequests,
			})
		: reason;
	const ref: CommandEvidenceRef = {
		kind: "command",
		command: "electron-runtime-probe",
		args: [entryPath],
		cwdLabel: "staging-verify",
		checkRunId,
		exitCode: null,
		excerpt,
		logRef: screenshots[0]?.path,
	};
	const criticSummary =
		loaded && result
			? JSON.stringify({
					entryPath,
					viewports: result.viewports.map((v) => ({
						name: v.name,
						width: v.width,
						height: v.height,
						visibleElementCount: v.visibleElementCount,
						monochromeRatio: v.monochromeRatio,
						horizontalOverflowPx: v.horizontalOverflowPx,
						clippedInteractiveCount: v.clippedInteractiveCount,
						occludedInteractiveCount: v.occludedInteractiveCount,
						screenshotPath: v.screenshotPath,
						screenshotSha256: v.screenshotSha256,
					})),
					motion: result.motion,
					controlsChecked: result.interactions.length,
					pageErrors: result.pageErrors.length,
				})
			: undefined;
	return {
		issues,
		loaded,
		screenshots,
		criticSummary,
		reused,
		run: {
			checkRunId,
			conversationId,
			reviewRunId,
			revision,
			round,
			source: "wave1",
			checkKey: "wave1:runtime-browser",
			title: "Chromium 运行时验收 · " + entryPath,
			status: signal.aborted ? "cancelled" : issues.length ? "failed" : loaded ? "passed" : "not_applicable",
			summary:
				(reused ? "复用运行时收据 · " : "") +
				(issues.length
					? issues.map((i) => i.summary).join("；")
					: loaded
						? "桌面与窄屏运行时检查通过"
						: "not_run · " + (result?.loadError ?? reason)),
			runtimeEvidence: { entryPath, artifactHash, probeVersion: version, reused, evidenceRefs: [ref] },
			outputExcerpt: excerpt,
			startedAt: new Date(started).toISOString(),
			completedAt: new Date().toISOString(),
			durationMs: Date.now() - started,
			findingIds: [],
		},
	};
}
