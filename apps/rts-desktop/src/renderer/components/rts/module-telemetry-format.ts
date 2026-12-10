import type { CampaignSnapshot, ModuleTelemetry, SectorBlueprint } from "../../types.ts";
import { formatDurationMs } from "../../utils/format.ts";

export interface FormattedModuleMetrics {
	elapsedText: string;
	usageAvailable: boolean;
	tokensText: string;
	tokensDetailText: string;
	cacheHitText: string;
	costText: string;
	compactRowMetricText: string;
	bugsText: string;
}

export function resolveModuleTelemetry(
	snapshot: CampaignSnapshot | null | undefined,
	sector: SectorBlueprint,
): ModuleTelemetry {
	const existing = snapshot?.modules?.find((m) => m.moduleId === sector.sectorId);
	if (existing) {
		return existing;
	}
	const fallbackUsage = snapshot?.sectorUsage?.[sector.sectorId];
	const findings = (snapshot?.findings ?? []).filter((f) => f.sectorId === sector.sectorId);
	const uniqueFindings = new Map(findings.map((f) => [f.fingerprint || f.findingId, f]));
	const deduped = [...uniqueFindings.values()];
	const hasUsage = Boolean(
		fallbackUsage &&
			(fallbackUsage.steps > 0 ||
				fallbackUsage.totalTokens > 0 ||
				fallbackUsage.inputTokens > 0 ||
				fallbackUsage.outputTokens > 0),
	);
	const inputTokens = hasUsage ? (fallbackUsage?.inputTokens ?? 0) : null;
	const outputTokens = hasUsage ? (fallbackUsage?.outputTokens ?? 0) : null;
	const cachedInputTokens = hasUsage ? (fallbackUsage?.cacheReadTokens ?? 0) : null;
	const cacheEligibleInputTokens =
		hasUsage && fallbackUsage
			? fallbackUsage.inputTokens + fallbackUsage.cacheReadTokens + fallbackUsage.cacheWriteTokens
			: null;
	const costUsd = hasUsage ? (fallbackUsage?.totalCostUsd ?? 0) : null;
	const cacheHitPct =
		hasUsage && fallbackUsage && fallbackUsage.cacheHitPct !== undefined ? fallbackUsage.cacheHitPct : null;

	return {
		campaignId: snapshot?.campaign.id ?? "",
		moduleId: sector.sectorId,
		status: sector.status,
		elapsedMs: fallbackUsage?.totalDurationMs ?? 0,
		inputTokens,
		outputTokens,
		cachedInputTokens,
		cacheEligibleInputTokens,
		cacheHitPct,
		costUsd,
		bugsFound: deduped.filter((f) => f.severity === "P0" || f.severity === "P1").length,
		bugsRepaired: deduped.filter((f) => f.status === "repaired").length,
		changedFiles: [],
	};
}

export function formatModuleMetrics(mod: ModuleTelemetry): FormattedModuleMetrics {
	const elapsedText = mod.elapsedMs > 0 ? formatDurationMs(mod.elapsedMs) : "0ms";
	const usageAvailable = mod.inputTokens !== null || mod.outputTokens !== null;
	const totalInput =
		mod.cacheEligibleInputTokens !== null
			? mod.cacheEligibleInputTokens
			: (mod.inputTokens ?? 0) + (mod.cachedInputTokens ?? 0);
	const output = mod.outputTokens ?? 0;
	const totalTokens = usageAvailable ? totalInput + output : 0;
	const tokensText = usageAvailable ? totalTokens.toLocaleString() : "用量不可用";
	const tokensDetailText = usageAvailable
		? `输入 ${totalInput.toLocaleString()} / 输出 ${output.toLocaleString()}`
		: "用量不可用";
	const cacheHitText =
		typeof mod.cacheHitPct === "number"
			? `${mod.cacheHitPct.toFixed(1)}%`
			: mod.cachedInputTokens !== null &&
				  mod.cacheEligibleInputTokens !== null &&
				  mod.cacheEligibleInputTokens > 0
				? `${((mod.cachedInputTokens / mod.cacheEligibleInputTokens) * 100).toFixed(1)}%`
				: "不可用";
	const costText = mod.costUsd !== null ? `$${mod.costUsd.toFixed(4)}` : "不可用";
	const compactTok =
		totalTokens >= 1000 ? `${(totalTokens / 1000).toFixed(1)}K` : `${totalTokens}`;
	const compactRowMetricText = usageAvailable
		? mod.costUsd !== null
			? `${elapsedText} · ${compactTok} · ${costText}`
			: `${elapsedText} · ${compactTok}`
		: `${elapsedText} · 用量不可用`;
	const bugsText = `发现 ${mod.bugsFound} · 已修 ${mod.bugsRepaired}`;

	return {
		elapsedText,
		usageAvailable,
		tokensText,
		tokensDetailText,
		cacheHitText,
		costText,
		compactRowMetricText,
		bugsText,
	};
}
