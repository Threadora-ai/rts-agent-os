import { useEffect, useMemo, useState } from "react";
import { desktopApi } from "../api.ts";
import type { RuntimeVisualEvidence } from "../utils/runtime-evidence.ts";
import { EyeIcon, XIcon } from "./Icons.tsx";

interface EvidenceTile {
	id: string;
	title: string;
	badge: string;
	badgeTone: "ok" | "warn" | "danger" | "neutral";
	imagePath: string;
}

interface RuntimeEvidenceGalleryProps {
	evidence: RuntimeVisualEvidence;
	compact?: boolean;
	onInspectEntry?: (entryPath: string) => void;
}

/**
 * Renders verified Chromium viewport screenshots and dual-frame motion captures inline inside
 * delivery cards and the Red-Blue review stage, with a clean click-to-zoom comparison modal.
 */
export function RuntimeEvidenceGallery({
	evidence,
	compact = false,
	onInspectEntry,
}: RuntimeEvidenceGalleryProps) {
	const tiles = useMemo<EvidenceTile[]>(() => {
		const list: EvidenceTile[] = [];
		for (const vp of evidence.viewports) {
			const hasProblem = vp.blankFrame || vp.horizontalOverflowPx > 2 || vp.occludedTargetCount > 0;
			let badge = "渲染正常";
			let badgeTone: EvidenceTile["badgeTone"] = "ok";
			if (vp.blankFrame) {
				badge = "白屏异常";
				badgeTone = "danger";
			} else if (vp.horizontalOverflowPx > 2) {
				badge = `横向溢出 ${Math.round(vp.horizontalOverflowPx)}px`;
				badgeTone = "warn";
			} else if (vp.occludedTargetCount > 0) {
				badge = `遮挡 ${vp.occludedTargetCount} 处`;
				badgeTone = "warn";
			}
			list.push({
				id: `vp-${vp.name}`,
				title: vp.label,
				badge: hasProblem ? badge : "渲染清晰",
				badgeTone,
				imagePath: vp.screenshotPath,
			});
		}
		if (evidence.motion?.checked && evidence.motion.frame0Path && evidence.motion.frame1Path) {
			const spin = evidence.motion.stationarySpinDetected;
			const disp = Math.round(evidence.motion.maxTranslationPx);
			list.push({
				id: "motion-t0",
				title: "动效 · 初始帧 t0",
				badge: spin ? "原地打转告警" : evidence.motion.primaryTargetDisplaced ? `位移 ${disp}px` : "静态对照",
				badgeTone: spin ? "warn" : evidence.motion.primaryTargetDisplaced ? "ok" : "neutral",
				imagePath: evidence.motion.frame0Path,
			});
			list.push({
				id: "motion-t1",
				title: `动效 · +${evidence.motion.delayMs}ms 帧 t1`,
				badge: spin ? `位移 ${disp}px` : "实时采帧",
				badgeTone: spin ? "warn" : "neutral",
				imagePath: evidence.motion.frame1Path,
			});
		}
		return list;
	}, [evidence]);

	const [dataUrls, setDataUrls] = useState<Record<string, string>>({});
	const [lightboxTile, setLightboxTile] = useState<EvidenceTile | null>(null);

	useEffect(() => {
		let cancelled = false;
		const uniquePaths = Array.from(new Set(tiles.map((t) => t.imagePath).filter(Boolean)));
		if (uniquePaths.length === 0) return;

		void Promise.all(
			uniquePaths.map(async (imgPath) => {
				try {
					const res = await desktopApi.readEvidenceImage(imgPath);
					return res.ok && res.dataUrl ? ([imgPath, res.dataUrl] as const) : null;
				} catch {
					return null;
				}
			}),
		).then((loaded) => {
			if (cancelled) return;
			const nextMap: Record<string, string> = {};
			for (const pair of loaded) {
				if (pair) nextMap[pair[0]] = pair[1];
			}
			setDataUrls(nextMap);
		});

		return () => {
			cancelled = true;
		};
	}, [tiles]);

	useEffect(() => {
		if (!lightboxTile) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setLightboxTile(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [lightboxTile]);

	if (tiles.length === 0) return null;

	const isPassed = evidence.status === "passed";
	const dotToneClass = isPassed ? "is-ok" : evidence.status === "partial" ? "is-partial" : "is-warn";
	const totalErrors = evidence.pageErrorCount + evidence.consoleErrorCount + evidence.failedRequestCount;
	const skippedControls = evidence.interactionCoverage?.skipped ?? [];
	const skippedSummaryTitle = skippedControls
		.map((s) => `${s.label || s.selector}: ${s.reason}`)
		.join("；");

	return (
		<div
			className={`um-evidence-panel ${compact ? "is-compact" : ""}`}
			data-testid="runtime-evidence-gallery"
		>
			<div className="um-evidence-head">
				<div className="um-evidence-title-wrap">
					<span className={`um-evidence-dot ${dotToneClass}`} aria-hidden="true" />
					<strong className="um-evidence-title">
						{evidence.sourceKind === "browser_verify" ? "首交自检真机截图" : "Chromium 真机实测证据"}
					</strong>
					<span className="um-evidence-entry">{evidence.entryPath}</span>
				</div>
				<div className="um-evidence-metrics">
					{evidence.verificationStatus === "partial" && (
						<span className="um-ev-chip is-warn">部分验证完成</span>
					)}
					{evidence.timeoutPhase && (
						<span className="um-ev-chip is-warn">阶段超时: {evidence.timeoutPhase}</span>
					)}
					{evidence.interactionTotal > 0 && (
						<span className={`um-ev-chip ${evidence.interactionNoOp > 0 ? "is-warn" : "is-ok"}`}>
							交互点击 {evidence.interactionTotal - evidence.interactionNoOp}/{evidence.interactionTotal} 生效
						</span>
					)}
					{skippedControls.length > 0 && (
						<span className="um-ev-chip is-warn" title={skippedSummaryTitle}>
							跳过 {skippedControls.length} 项高风险控件
						</span>
					)}
					<span className={`um-ev-chip ${totalErrors > 0 ? "is-danger" : "is-ok"}`}>
						{totalErrors > 0 ? `${totalErrors} 项运行报错` : "0 控制台报错"}
					</span>
					{evidence.reused && <span className="um-ev-chip">缓存复用</span>}
					{onInspectEntry && (
						<button
							type="button"
							className="btn-link um-ev-preview-btn"
							onClick={() => onInspectEntry(evidence.entryPath)}
							title="在工作台实时预览中打开此页面"
						>
							<EyeIcon size={12} />
							<span>打开实时预览</span>
						</button>
					)}
				</div>
			</div>

			<div className="um-evidence-grid">
				{tiles.map((tile) => {
					const src = dataUrls[tile.imagePath];
					return (
						<button
							key={tile.id}
							type="button"
							className="um-evidence-card"
							onClick={() => src && setLightboxTile(tile)}
							disabled={!src}
							title={src ? `点击放大查看：${tile.title}` : "正在读取实景截图…"}
						>
							<div className="um-evidence-thumb-wrap">
								{src ? (
									<img src={src} alt={tile.title} className="um-evidence-thumb" />
								) : (
									<div className="um-evidence-skeleton" aria-hidden="true" />
								)}
								<span className={`um-evidence-badge tone-${tile.badgeTone}`}>{tile.badge}</span>
							</div>
							<div className="um-evidence-caption">{tile.title}</div>
						</button>
					);
				})}
			</div>

			{lightboxTile && dataUrls[lightboxTile.imagePath] && (
				<div
					className="um-evidence-lightbox"
					role="dialog"
					aria-modal="true"
					aria-label={lightboxTile.title}
					onClick={() => setLightboxTile(null)}
				>
					<div className="um-evidence-lightbox-card" onClick={(e) => e.stopPropagation()}>
						<div className="um-evidence-lightbox-head">
							<div className="um-evidence-lightbox-meta">
								<strong>{lightboxTile.title}</strong>
								<span className={`um-evidence-badge tone-${lightboxTile.badgeTone}`}>{lightboxTile.badge}</span>
								<span className="um-evidence-entry">{evidence.entryPath}</span>
							</div>
							<button
								type="button"
								className="btn-icon-subtle"
								onClick={() => setLightboxTile(null)}
								aria-label="关闭大图对比"
							>
								<XIcon size={14} />
							</button>
						</div>
						<div className="um-evidence-lightbox-stage">
							<img src={dataUrls[lightboxTile.imagePath]} alt={lightboxTile.title} />
						</div>
						<div className="um-evidence-lightbox-strip">
							{tiles.map((t) => (
								<button
									key={t.id}
									type="button"
									className={`um-ev-switch-pill ${t.id === lightboxTile.id ? "is-active" : ""}`}
									onClick={() => dataUrls[t.imagePath] && setLightboxTile(t)}
								>
									{t.title}
								</button>
							))}
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
