import { useCallback, useEffect, useMemo, useState } from "react";
import {
	cancelCampaign,
	connectCampaignEvents,
	createCampaign,
	getDiff,
	getFileContent,
	getFiles,
	getHealth,
	getRegistry,
	getSnapshot,
	listCampaigns,
	startCampaign,
	startPreview,
	stopPreview,
	submitDecision,
	triggerManualVerify,
} from "./api.ts";
import { BarracksPage } from "./components/BarracksPage.tsx";
import { Battlefield25D } from "./components/Battlefield25D.tsx";
import { DecisionModal } from "./components/DecisionModal.tsx";
import { InspectorPanel } from "./components/InspectorPanel.tsx";
import { SettingsPage } from "./components/SettingsPage.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { TopHud } from "./components/TopHud.tsx";
import { WishComposer } from "./components/WishComposer.tsx";
import {
	type AppSettings,
	type BattlefieldEventEnvelope,
	type CampaignRecord,
	type CampaignSnapshot,
	DEFAULT_APP_SETTINGS,
	type DecisionCard,
	type InspectorTab,
	type LiveFeedEntry,
	type NavTab,
	type RegistryResponse,
	type ThemePreset,
} from "./types.ts";

const SETTINGS_STORAGE_KEY = "rts-agent-os-ui-settings-v2";

function loadStoredSettings(): AppSettings {
	try {
		const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
		if (!raw) return DEFAULT_APP_SETTINGS;
		return { ...DEFAULT_APP_SETTINGS, ...(JSON.parse(raw) as Partial<AppSettings>) };
	} catch {
		return DEFAULT_APP_SETTINGS;
	}
}

export function App() {
	const [settings, setSettings] = useState<AppSettings>(() => loadStoredSettings());
	const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
	const [inspectorOpen, setInspectorOpen] = useState(true);
	const [activeNav, setActiveNav] = useState<NavTab>("command");
	const [inspectorTab, setInspectorTab] = useState<InspectorTab>("live");

	const [kernelOnline, setKernelOnline] = useState(false);
	const [registry, setRegistry] = useState<RegistryResponse | undefined>(undefined);
	const [campaigns, setCampaigns] = useState<CampaignRecord[]>([]);
	const [activeCampaignId, setActiveCampaignId] = useState<string | undefined>(undefined);
	const [liveSnapshot, setLiveSnapshot] = useState<CampaignSnapshot | undefined>(undefined);
	const [selectedSectorId, setSelectedSectorId] = useState<string | undefined>(undefined);
	const [liveLogs, setLiveLogs] = useState<LiveFeedEntry[]>([]);
	const [liveFiles, setLiveFiles] = useState<Array<{ path: string; size: number }>>([]);
	const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>(undefined);
	const [selectedFileContent, setSelectedFileContent] = useState<string | undefined>(undefined);
	const [diffText, setDiffText] = useState<string>("");
	const [verifyingManual, setVerifyingManual] = useState(false);

	const [goalInput, setGoalInput] = useState(
		"Draw a detailed, expressive pelican riding a bicycle in pure inline SVG inside a single standalone HTML file (index.html). Include proper viewBox framing, realistic pelican anatomy, complete bicycle geometry, scenic background, responsive centering, smooth subtle animation, and a footer attribution.",
	);
	const [submittingCampaign, setSubmittingCampaign] = useState(false);
	const [toast, setToast] = useState<string | null>(null);

	const notify = useCallback((msg: string) => {
		setToast(msg);
	}, []);

	useEffect(() => {
		if (!toast) return;
		const timer = setTimeout(() => setToast(null), 4000);
		return () => clearTimeout(timer);
	}, [toast]);

	useEffect(() => {
		document.documentElement.setAttribute("data-theme", settings.theme);
		document.documentElement.setAttribute("data-fx", settings.fxMode);
		try {
			localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
		} catch {
			// Ignore storage errors
		}
	}, [settings]);

	const refreshRegistry = useCallback(async () => {
		try {
			const reg = await getRegistry();
			setRegistry(reg);
		} catch {
			// Ignore transient boot error
		}
	}, []);

	const refreshCampaignList = useCallback(async (): Promise<CampaignRecord[]> => {
		try {
			const res = await listCampaigns();
			setCampaigns(res.campaigns);
			return res.campaigns;
		} catch {
			return [];
		}
	}, []);

	const loadCampaignDetails = useCallback(
		async (campaignId: string) => {
			try {
				const [snap, filesRes, diffRes] = await Promise.all([
					getSnapshot(campaignId),
					getFiles(campaignId),
					getDiff(campaignId, 0),
				]);
				setLiveSnapshot(snap);
				setLiveFiles(filesRes.files);
				setDiffText(diffRes.diff);
				const defaultFile =
					filesRes.files.find((f) => f.path.endsWith(".html"))?.path ??
					filesRes.files.find((f) => !f.path.startsWith(".rts"))?.path ??
					filesRes.files[0]?.path;
				if (defaultFile) {
					setSelectedFilePath(defaultFile);
					const contentRes = await getFileContent(campaignId, defaultFile);
					setSelectedFileContent(contentRes.content);
				} else {
					setSelectedFilePath(undefined);
					setSelectedFileContent(undefined);
				}
			} catch (err) {
				notify(`加载任务详情失败：${err instanceof Error ? err.message : String(err)}`);
			}
		},
		[notify],
	);

	// Initial bootstrap: auto-load most recent real campaign if present
	useEffect(() => {
		void (async () => {
			try {
				await getHealth();
				setKernelOnline(true);
				const [, list] = await Promise.all([refreshRegistry(), refreshCampaignList()]);
				if (list.length > 0) {
					setActiveCampaignId(list[0].id);
					void loadCampaignDetails(list[0].id);
				}
			} catch {
				setKernelOnline(false);
			}
		})();
	}, [loadCampaignDetails, refreshCampaignList, refreshRegistry]);

	// Real-time WebSocket streaming for selected campaign
	useEffect(() => {
		if (!activeCampaignId) return;
		const pushLog = (text: string, kind: string, sectorId?: string, tone?: LiveFeedEntry["tone"]) => {
			setLiveLogs((prev) => [
				...prev.slice(-140),
				{
					id: `${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
					at: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
					kind,
					sectorId,
					text,
					tone,
				},
			]);
		};

		let refreshQueued = false;
		const queueSnapshotRefresh = (): void => {
			if (refreshQueued) return;
			refreshQueued = true;
			setTimeout(() => {
				refreshQueued = false;
				void getSnapshot(activeCampaignId).then(setLiveSnapshot).catch(() => {});
			}, 120);
		};

		const closeWs = connectCampaignEvents({
			campaignId: activeCampaignId,
			initialAfterSeq: 0,
			onConnectionState: () => {},
			onEvent: (evt: BattlefieldEventEnvelope) => {
				if (evt.kind === "campaign.state") {
					const data = evt.data as { status?: string };
					pushLog(`任务状态 → ${data.status}`, evt.kind, undefined, "info");
					queueSnapshotRefresh();
					void refreshCampaignList();
					if (data.status === "completed" || data.status === "failed") {
						void loadCampaignDetails(activeCampaignId);
					}
				} else if (evt.kind === "sector.state") {
					const data = evt.data as { sector?: { sectorId: string; status: string; name: string } };
					if (data.sector) {
						pushLog(
							`扇区 [${data.sector.name}] 状态 → ${data.sector.status}`,
							evt.kind,
							data.sector.sectorId,
							data.sector.status === "damaged" ? "red" : data.sector.status === "completed" ? "heal" : "blue",
						);
					}
					queueSnapshotRefresh();
				} else if (evt.kind === "worker.tool") {
					const data = evt.data as { phase?: string; sectorId?: string; toolName?: string; isError?: boolean };
					if (data.phase === "start") {
						pushLog(`调用工具 ${data.toolName}`, evt.kind, data.sectorId, "info");
					} else if (data.phase === "end" && data.isError) {
						pushLog(`工具 ${data.toolName} 执行报错`, evt.kind, data.sectorId, "warn");
					}
				} else if (evt.kind === "finding.changed") {
					const data = evt.data as { finding?: { severity: string; summary: string; status: string; sectorId: string } };
					if (data.finding) {
						pushLog(
							`[${data.finding.severity}] ${data.finding.summary}`,
							evt.kind,
							data.finding.sectorId,
							data.finding.status === "repaired" ? "heal" : "red",
						);
					}
					queueSnapshotRefresh();
				} else if (evt.kind === "decision.changed") {
					queueSnapshotRefresh();
				} else if (evt.kind === "revision.published") {
					pushLog(`版本发布 rev ${evt.revision}`, evt.kind, undefined, "heal");
					void loadCampaignDetails(activeCampaignId);
				} else if (evt.kind === "fog.measured" || evt.kind === "budget.changed" || evt.kind === "preview.changed") {
					queueSnapshotRefresh();
				}
			},
		});

		return closeWs;
	}, [activeCampaignId, loadCampaignDetails, refreshCampaignList]);

	const pendingDecision: DecisionCard | undefined = useMemo(() => {
		const list = liveSnapshot?.decisions ?? [];
		return list.find((d) => d.status === "pending");
	}, [liveSnapshot]);

	const selectedSector = useMemo(() => {
		const list = liveSnapshot?.sectors ?? [];
		if (selectedSectorId) {
			const exact = list.find((s) => s.sectorId === selectedSectorId);
			if (exact) return exact;
		}
		return (
			list.find((s) => s.status === "damaged") ??
			list.find((s) => s.status === "repairing") ??
			list.find((s) => s.status === "active") ??
			list[0]
		);
	}, [liveSnapshot, selectedSectorId]);

	const handleSelectCampaign = (campaignId: string): void => {
		setActiveCampaignId(campaignId);
		setSelectedSectorId(undefined);
		setActiveNav("command");
		setLiveLogs([]);
		void loadCampaignDetails(campaignId);
	};

	const handleLaunchCampaign = async (): Promise<void> => {
		if (!goalInput.trim()) return;
		setSubmittingCampaign(true);
		try {
			const requireBlueprintApproval = settings.approvalMode !== "auto";
			const maxRepairRounds =
				settings.approvalMode === "strict" ? Math.min(1, settings.maxRepairRounds) : settings.maxRepairRounds;
			const created = await createCampaign({
				goal: goalInput.trim(),
				maxTokens: settings.maxTokens,
				maxCostUsd: settings.maxCostUsd,
				maxConcurrency: settings.maxConcurrency,
				defaultProviderId: settings.defaultProviderId,
				defaultModelId: settings.defaultModelId,
				requireBlueprintApproval,
				maxRepairRounds,
				enableLlmRedCritic: settings.enableLlmRedCritic,
			});
			setActiveCampaignId(created.campaign.id);
			setLiveSnapshot(created.snapshot);
			setLiveLogs([]);
			setSelectedSectorId(undefined);
			await startCampaign(created.campaign.id);
			await refreshCampaignList();
			notify(`任务 ${created.campaign.id} 已启动`);
		} catch (err) {
			notify(`启动失败（请检查「设置」中的模型密钥）：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setSubmittingCampaign(false);
		}
	};

	const handleCancelCampaign = async (): Promise<void> => {
		if (!activeCampaignId) return;
		try {
			await cancelCampaign(activeCampaignId);
			await loadCampaignDetails(activeCampaignId);
			notify("已中止当前任务");
		} catch (err) {
			notify(`中止失败：${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const handleSelectFile = async (path: string): Promise<void> => {
		setSelectedFilePath(path);
		if (!activeCampaignId) return;
		try {
			const res = await getFileContent(activeCampaignId, path);
			setSelectedFileContent(res.content);
		} catch (err) {
			notify(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const handleResolveDecision = async (decision: DecisionCard, optionId: string): Promise<void> => {
		if (!activeCampaignId) return;
		await submitDecision({
			campaignId: activeCampaignId,
			decisionId: decision.decisionId,
			expectedRevision: decision.expectedRevision,
			chosenOptionId: optionId,
			idempotencyKey: `ui-${decision.decisionId}-${optionId}`,
		});
		await loadCampaignDetails(activeCampaignId);
		notify("审批决策已生效");
	};

	const handleExportComplianceReport = (): void => {
		if (!liveSnapshot) return;
		const report = {
			generatedAt: new Date().toISOString(),
			platform: "RTS-Agent OS (Competition Compliance & Audit Manifest)",
			aiDisclosure: "Generated and verified with AI-assisted coding agents.",
			campaign: liveSnapshot.campaign,
			budget: liveSnapshot.budget,
			fogOfWar: liveSnapshot.fog,
			sectors: liveSnapshot.sectors,
			findings: liveSnapshot.findings,
			decisions: liveSnapshot.decisions,
			files: liveFiles,
		};
		const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement("a");
		anchor.href = url;
		anchor.download = `rts-compliance-${liveSnapshot.campaign.id}.json`;
		anchor.click();
		URL.revokeObjectURL(url);
		notify("已导出合规审计报告 JSON");
	};

	const cycleTheme = (): void => {
		const order: ThemePreset[] = ["codex-dark", "claude-light", "tactical-slate"];
		const next = order[(order.indexOf(settings.theme) + 1) % order.length];
		setSettings({ ...settings, theme: next });
	};

	const isLiveRunning = Boolean(
		liveSnapshot && ["scouting", "awaiting_blueprint", "running", "verifying"].includes(liveSnapshot.campaign.status),
	);

	return (
		<div className={`app-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
			<Sidebar
				collapsed={sidebarCollapsed}
				onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
				activeNav={activeNav}
				onSelectNav={setActiveNav}
				campaigns={campaigns}
				activeCampaignId={activeCampaignId}
				onSelectCampaign={handleSelectCampaign}
				onNewCampaign={() => {
					setActiveNav("command");
					setActiveCampaignId(undefined);
					setLiveSnapshot(undefined);
					setSelectedSectorId(undefined);
					setLiveLogs([]);
					setLiveFiles([]);
					setSelectedFilePath(undefined);
					setSelectedFileContent(undefined);
					setDiffText("");
				}}
				kernelOnline={kernelOnline}
				theme={settings.theme}
				onCycleTheme={cycleTheme}
			/>

			<main className="main-workspace">
				{activeNav === "command" && (
					<>
						<TopHud
							snapshot={liveSnapshot}
							approvalMode={settings.approvalMode}
							showFogHud={settings.showFogHud}
							inspectorOpen={inspectorOpen}
							onToggleInspector={() => setInspectorOpen((v) => !v)}
							onOpenSettings={() => setActiveNav("settings")}
						/>

						<div className={`command-body ${inspectorOpen ? "" : "inspector-closed"}`}>
							<div className="battle-stage-wrap">
								<div className="canvas-card">
									<div className="canvas-card-header">
										<span className="canvas-badge">2.5D 工程扇区态势图</span>
										<span className="canvas-badge">战争迷雾 · 矿区租约 · 红蓝对抗</span>
									</div>
									<Battlefield25D
										sectors={liveSnapshot?.sectors ?? []}
										leases={liveSnapshot?.leases ?? []}
										selectedSectorId={selectedSector?.sectorId}
										onSelectSector={(id) => {
											setSelectedSectorId(id);
											setInspectorOpen(true);
										}}
										theme={settings.theme}
										fxMode={settings.fxMode}
										campaignStatus={liveSnapshot?.campaign.status ?? "draft"}
									/>
								</div>

								<WishComposer
									goal={goalInput}
									onChangeGoal={setGoalInput}
									approvalMode={settings.approvalMode}
									onChangeApprovalMode={(mode) => setSettings({ ...settings, approvalMode: mode })}
									maxCostUsd={settings.maxCostUsd}
									onChangeMaxCostUsd={(usd) => setSettings({ ...settings, maxCostUsd: usd })}
									maxConcurrency={settings.maxConcurrency}
									onChangeMaxConcurrency={(n) => setSettings({ ...settings, maxConcurrency: n })}
									enableLlmRedCritic={settings.enableLlmRedCritic}
									onToggleRedCritic={(v) => setSettings({ ...settings, enableLlmRedCritic: v })}
									isRunning={isLiveRunning}
									submitting={submittingCampaign}
									onLaunch={() => void handleLaunchCampaign()}
									onCancel={() => void handleCancelCampaign()}
								/>
							</div>

							{inspectorOpen && (
								<InspectorPanel
									tab={inspectorTab}
									onSelectTab={setInspectorTab}
									snapshot={liveSnapshot}
									selectedSector={selectedSector}
									logs={liveLogs}
									files={liveFiles}
									selectedFilePath={selectedFilePath}
									selectedFileContent={selectedFileContent}
									onSelectFile={(p) => void handleSelectFile(p)}
									diffText={diffText}
									onRefreshDiff={() => {
										if (activeCampaignId) {
											void getDiff(activeCampaignId, 0).then((r) => setDiffText(r.diff));
										}
									}}
									findings={liveSnapshot?.findings ?? []}
									onManualVerify={() => {
										if (!activeCampaignId) return;
										setVerifyingManual(true);
										void triggerManualVerify(activeCampaignId)
											.then(() => loadCampaignDetails(activeCampaignId))
											.catch((e) => notify(`审计失败：${e instanceof Error ? e.message : String(e)}`))
											.finally(() => setVerifyingManual(false));
									}}
									verifyingManual={verifyingManual}
									previewState={liveSnapshot?.preview}
									onStartPreview={() => {
										if (!activeCampaignId) return;
										void startPreview(activeCampaignId)
											.then(() => loadCampaignDetails(activeCampaignId))
											.catch((e) => notify(`预览启动失败：${e instanceof Error ? e.message : String(e)}`));
									}}
									onStopPreview={() => {
										if (!activeCampaignId) return;
										void stopPreview(activeCampaignId)
											.then(() => loadCampaignDetails(activeCampaignId))
											.catch(() => {});
									}}
									onExportComplianceReport={handleExportComplianceReport}
								/>
							)}
						</div>
					</>
				)}

				{activeNav === "barracks" && (
					<BarracksPage registry={registry} onRefreshRegistry={refreshRegistry} onNotify={notify} />
				)}

				{activeNav === "settings" && (
					<SettingsPage
						settings={settings}
						onUpdateSettings={setSettings}
						registry={registry}
						onRefreshRegistry={refreshRegistry}
						onNotify={notify}
					/>
				)}
			</main>

			{pendingDecision && <DecisionModal decision={pendingDecision} onResolve={handleResolveDecision} />}

			{toast && <div className="toast-banner">{toast}</div>}
		</div>
	);
}
