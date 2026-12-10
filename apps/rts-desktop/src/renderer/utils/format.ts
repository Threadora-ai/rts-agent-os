/**
 * Human-friendly formatting helpers for turn elapsed time, token generation throughput, and timestamps.
 */

export function computeCacheHitPct(inputTokens: number, cacheReadTokens: number, cacheWriteTokens = 0): number {
	const cleanIn = Math.max(0, inputTokens);
	const cleanRead = Math.max(0, cacheReadTokens);
	const cleanWrite = Math.max(0, cacheWriteTokens);
	const totalPrompt = cleanIn + cleanRead + cleanWrite;
	return totalPrompt > 0 ? Number(((cleanRead / totalPrompt) * 100).toFixed(1)) : 0;
}

export function computeTokensPerSec(timedOutputTokens: number, generationMs: number, minWindowMs = 100): number {
	if (!Number.isFinite(timedOutputTokens) || !Number.isFinite(generationMs)) return 0;
	if (timedOutputTokens <= 0 || generationMs < minWindowMs) return 0;
	return Number(((timedOutputTokens * 1000) / generationMs).toFixed(1));
}

const SAFE_DIRECT_OPEN_EXT_PATTERN =
	/\.(?:html?|svg|png|jpe?g|webp|gif|pdf|md|txt|json|csv|css|xml|ya?ml|toml|log)$/i;

export function isDirectOpenAllowed(filePath: string): boolean {
	return SAFE_DIRECT_OPEN_EXT_PATTERN.test(filePath.trim());
}

export function formatDurationMs(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
	if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const totalSec = Math.round(ms / 1000);
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	return `${mins}m ${secs}s`;
}

export function formatTokPerSec(tps: number): string {
	if (!Number.isFinite(tps) || tps <= 0) return "";
	return `${tps.toFixed(1)} tok/s`;
}

export function formatCostWithCny(
	costUsd: number,
	cnyRate = 7.2,
	opts?: { hasTokens?: boolean; costStatus?: "priced" | "partial" | "unknown" },
): string {
	if (opts?.costStatus === "unknown") return "费率未知";
	if (!Number.isFinite(costUsd) || costUsd <= 0) {
		if (!opts?.hasTokens) return "";
		if (opts?.costStatus === "priced") return "免费 (¥0)";
		if (opts?.costStatus === "partial") return "¥0 · 含未知费率";
		return "费率未知";
	}
	const cny = costUsd * cnyRate;
	const cnyLabel = cny < 0.01 ? `≈¥${cny.toFixed(4)}` : `≈¥${cny.toFixed(2)}`;
	const usdLabel = costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(3)}`;
	const base = `${cnyLabel} (${usdLabel})`;
	return opts?.costStatus === "partial" ? `${base} · 含未知费率` : base;
}

export function formatRelativeTime(iso: string): string {
	const ts = Date.parse(iso);
	if (!Number.isFinite(ts)) return "";
	const diffMs = Date.now() - ts;
	if (diffMs < 60_000) return "刚刚";
	const mins = Math.floor(diffMs / 60_000);
	if (mins < 60) return `${mins}分钟前`;

	const d = new Date(ts);
	const now = new Date();
	if (
		d.getFullYear() === now.getFullYear() &&
		d.getMonth() === now.getMonth() &&
		d.getDate() === now.getDate()
	) {
		const hh = String(d.getHours()).padStart(2, "0");
		const mm = String(d.getMinutes()).padStart(2, "0");
		return `${hh}:${mm}`;
	}
	return `${d.getMonth() + 1}/${d.getDate()}`;
}
