import { useCallback, useEffect, useMemo, useState } from "react";
import { desktopApi } from "../api.ts";
import type {
	DesktopPreferences,
	EcosystemClientFormat,
	EcosystemHookEntry,
	EcosystemManifest,
	EcosystemMcpServerEntry,
	EcosystemTrustGrantRecord,
	EcosystemTrustStatus,
	WorkspaceMountRecord,
} from "../types.ts";
import { FolderIcon, PlusIcon, ShieldIcon, TrashIcon } from "./Icons.tsx";

const BUILTIN_CLEAN_SKILLS = [
	{ id: "deep-thinking-harness", title: "深度思考约束", desc: "先分解问题与边界，再分步落实执行清单" },
	{ id: "deepseek-vision-bridge", title: "DeepSeek 看图协同", desc: "需要读图或核验 UI 截图时主动调 analyze_image" },
	{ id: "frontend-craft-aesthetic", title: "交互界面质感指南", desc: "拒绝模板堆砌，注重留白、真实动效与排版节奏" },
	{ id: "systematic-debugging", title: "系统化根因排错", desc: "复现现象 -> 采集证据 -> 精准最小修复" },
	{ id: "verification-before-delivery", title: "交付前实证验收", desc: "严禁未跑实测就汇报完成，保留真实结果" },
] as const;

const VISION_MCP_RECIPE = `{
  "mcpServers": {
    "vision-mcp": {
      "command": "npx",
      "args": ["-y", "@guorui99/vision-mcp"],
      "env": {
        "VISION_API_KEY": "\${VISION_API_KEY}",
        "VISION_BASE_URL": "https://open.bigmodel.cn/api/paas/v4",
        "VISION_MODEL": "glm-4.6v-flash"
      }
    }
  }
}`;

interface EcosystemTabProps {
	workspaces: WorkspaceMountRecord[];
	activeWorkspaceId?: string;
	preferences?: DesktopPreferences;
	onSavePreferences?: (patch: Partial<DesktopPreferences>) => Promise<void>;
	onStatusMsg: (msg: { kind: "ok" | "err"; text: string } | null) => void;
}

type ConfirmModalTarget =
	| { kind: "mcp_server"; entry: EcosystemMcpServerEntry }
	| { kind: "hook"; entry: EcosystemHookEntry };

const FORMAT_LABELS: Record<EcosystemClientFormat, string> = {
	"claude-plugin": "Claude 插件",
	"claude-user": "Claude 本机",
	codex: "Codex",
	cursor: "Cursor",
	"gemini-antigravity": "Gemini / Antigravity",
	"rts-native": "RTS 原生",
	"imported-bundle": "导入插件包",
};

const SCOPE_LABELS: Record<string, string> = {
	settings: "设置",
	project: "项目级",
	bundle: "插件包",
	user: "本机用户",
};

function trustLabel(status: EcosystemTrustStatus): { text: string; tone: "ok" | "warn" | "err" | "muted" } {
	switch (status) {
		case "trusted":
			return { text: "已二次确认", tone: "ok" };
		case "auto_safe":
			return { text: "纯文本已就绪", tone: "ok" };
		case "requires_secondary_confirmation":
			return { text: "待二次确认", tone: "warn" };
		case "digest_changed_reconfirm_required":
			return { text: "指纹变化 · 需重确认", tone: "err" };
		case "unsupported":
			return { text: "已禁用（不支持执行）", tone: "err" };
		case "disabled_by_user":
			return { text: "用户已关闭", tone: "muted" };
		case "invalid":
			return { text: "配置无效", tone: "err" };
	}
}

export function EcosystemTab({
	workspaces,
	activeWorkspaceId,
	preferences,
	onSavePreferences,
	onStatusMsg,
}: EcosystemTabProps) {
	const [selectedWsId, setSelectedWsId] = useState<string>("");
	const [manifest, setManifest] = useState<EcosystemManifest | null>(null);
	const [trustGrants, setTrustGrants] = useState<EcosystemTrustGrantRecord[]>([]);
	const [loading, setLoading] = useState(false);
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [armedRemoveBundleId, setArmedRemoveBundleId] = useState<string | null>(null);
	const [manualBundlePath, setManualBundlePath] = useState<string>("");
	const [importError, setImportError] = useState<string | null>(null);
	const [copiedVisionRecipe, setCopiedVisionRecipe] = useState(false);

	const [confirmTarget, setConfirmTarget] = useState<ConfirmModalTarget | null>(null);
	const [selectedEnvKeys, setSelectedEnvKeys] = useState<string[]>([]);
	const [explicitAckChecked, setExplicitAckChecked] = useState(false);

	useEffect(() => {
		const validActive =
			activeWorkspaceId && workspaces.some((w) => w.workspaceId === activeWorkspaceId)
				? activeWorkspaceId
				: undefined;
		const fallback = validActive || workspaces[0]?.workspaceId || "";
		if (!selectedWsId || !workspaces.some((w) => w.workspaceId === selectedWsId)) {
			if (selectedWsId !== fallback) {
				setSelectedWsId(fallback);
			}
		}
	}, [workspaces, activeWorkspaceId, selectedWsId]);

	const loadEcosystem = useCallback(
		async (wsId: string) => {
			if (!wsId) {
				setManifest(null);
				setTrustGrants([]);
				setImportError(null);
				return;
			}
			setLoading(true);
			setImportError(null);
			try {
				const res = await desktopApi.getWorkspaceEcosystem(wsId);
				setManifest(res.manifest);
				setTrustGrants(res.trustGrants ?? []);
			} catch (err) {
				onStatusMsg({
					kind: "err",
					text: `加载插件与生态清单失败：${err instanceof Error ? err.message : String(err)}`,
				});
			} finally {
				setLoading(false);
			}
		},
		[onStatusMsg],
	);

	useEffect(() => {
		void loadEcosystem(selectedWsId);
	}, [selectedWsId, loadEcosystem]);

	const grantMap = useMemo(() => {
		const map = new Map<string, EcosystemTrustGrantRecord>();
		for (const g of trustGrants) {
			if (!g.revokedAt) {
				map.set(g.resourceId, g);
			}
		}
		return map;
	}, [trustGrants]);

	const openConfirmModal = (target: ConfirmModalTarget) => {
		setConfirmTarget(target);
		setSelectedEnvKeys([]);
		setExplicitAckChecked(false);
	};

	const closeConfirmModal = () => {
		if (busyAction === "confirm") return;
		setConfirmTarget(null);
		setSelectedEnvKeys([]);
		setExplicitAckChecked(false);
	};

	const importBundleFromPath = async (sourcePath: string, sourceType: "local_dir" | "zip_import") => {
		const trimmed = sourcePath.trim();
		if (!selectedWsId || !trimmed) return;
		setImportError(null);
		setBusyAction(`import:${sourceType}`);
		try {
			const res = await desktopApi.importEcosystemBundle(selectedWsId, {
				sourcePath: trimmed,
				sourceType,
			});
			setManifest(res.manifest);
			setTrustGrants(res.trustGrants ?? []);
			setManualBundlePath("");
			onStatusMsg({
				kind: "ok",
				text: `已导入插件「${res.bundle.name}」，涉及 MCP 需下方二次确认后才可启用`,
			});
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			const msg = `导入插件包失败（${sourceType === "zip_import" ? "ZIP 压缩包" : "本地目录"}）：${detail}`;
			setImportError(msg);
			onStatusMsg({ kind: "err", text: msg });
		} finally {
			setBusyAction(null);
		}
	};

	const handleImportBundle = async (mode: "dir" | "zip") => {
		if (!selectedWsId) return;
		try {
			const picked = await desktopApi.pickPluginBundle(mode);
			if (picked.canceled || !picked.path) return;
			await importBundleFromPath(picked.path, mode === "zip" ? "zip_import" : "local_dir");
		} catch (err) {
			const msg = `打开选择框失败：${err instanceof Error ? err.message : String(err)}`;
			setImportError(msg);
			onStatusMsg({ kind: "err", text: msg });
		}
	};

	const handleToggleOverride = async (
		resourceId: string,
		patch: { enabled?: boolean; exposure?: "deferred" | "direct" | "hidden" },
		successText: string,
	) => {
		if (!selectedWsId) return;
		setBusyAction(`ov:${resourceId}`);
		try {
			const res = await desktopApi.setEcosystemOverride(selectedWsId, { resourceId, ...patch });
			setManifest(res.manifest);
			setTrustGrants(res.trustGrants ?? []);
			onStatusMsg({ kind: "ok", text: successText });
		} catch (err) {
			onStatusMsg({
				kind: "err",
				text: `更新设置失败：${err instanceof Error ? err.message : String(err)}`,
			});
		} finally {
			setBusyAction(null);
		}
	};

	const handleRemoveBundle = async (bundleId: string, bundleName: string) => {
		if (!selectedWsId) return;
		setBusyAction(`del:${bundleId}`);
		try {
			const res = await desktopApi.deleteEcosystemBundle(selectedWsId, bundleId);
			setManifest(res.manifest);
			setTrustGrants(res.trustGrants ?? []);
			setArmedRemoveBundleId(null);
			onStatusMsg({ kind: "ok", text: `已移除插件包「${bundleName}」并刷新工作区配置` });
		} catch (err) {
			onStatusMsg({
				kind: "err",
				text: `移除插件包失败：${err instanceof Error ? err.message : String(err)}`,
			});
		} finally {
			setBusyAction(null);
		}
	};

	const handleRevokeTrust = async (resourceKind: "mcp_server" | "hook", resourceId: string, name: string) => {
		if (!selectedWsId) return;
		setBusyAction(`revoke:${resourceId}`);
		try {
			const res = await desktopApi.revokeEcosystemTrust(selectedWsId, resourceKind, resourceId);
			setManifest(res.manifest);
			setTrustGrants(res.trustGrants ?? []);
			onStatusMsg({ kind: "ok", text: `已撤销「${name}」的二次确认放行并关闭空闲连接` });
		} catch (err) {
			onStatusMsg({
				kind: "err",
				text: `撤销失败：${err instanceof Error ? err.message : String(err)}`,
			});
		} finally {
			setBusyAction(null);
		}
	};

	const handleSubmitSecondaryConfirmation = async () => {
		if (!selectedWsId || !confirmTarget || !explicitAckChecked) return;
		setBusyAction("confirm");
		try {
			if (confirmTarget.kind === "mcp_server") {
				const srv = confirmTarget.entry;
				const endpointText =
					srv.transport === "http"
						? `HTTP ${srv.url ?? ""}`
						: `stdio ${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim();
				const res = await desktopApi.confirmEcosystemTrust(selectedWsId, {
					confirmed: true,
					resourceKind: "mcp_server",
					resourceId: srv.id,
					launchSpecDigest: srv.launchSpecDigest,
					...(srv.bundleRevision ? { bundleRevision: srv.bundleRevision } : {}),
					allowedEnvKeys: selectedEnvKeys,
					confirmedSummary: `允许在工作区启用 ${srv.name} (${endpointText})，透传变量：[${selectedEnvKeys.join(", ") || "无"}]`,
				});
				setManifest(res.manifest);
				setTrustGrants(res.trustGrants ?? []);
				onStatusMsg({ kind: "ok", text: `已完成二次确认并启用 MCP 服务「${srv.name}」` });
			} else {
				const hk = confirmTarget.entry;
				const res = await desktopApi.confirmEcosystemTrust(selectedWsId, {
					confirmed: true,
					resourceKind: "hook",
					resourceId: hk.id,
					launchSpecDigest: hk.contentDigest,
					confirmedSummary: `允许启用只读静态钩子 ${hk.qualifiedName} (${hk.event})`,
				});
				setManifest(res.manifest);
				setTrustGrants(res.trustGrants ?? []);
				onStatusMsg({ kind: "ok", text: `已确认启用静态通知钩子「${hk.qualifiedName}」` });
			}
			setConfirmTarget(null);
			setSelectedEnvKeys([]);
			setExplicitAckChecked(false);
		} catch (err) {
			onStatusMsg({
				kind: "err",
				text: `二次确认失败：${err instanceof Error ? err.message : String(err)}`,
			});
		} finally {
			setBusyAction(null);
		}
	};

	const confirmDigest =
		confirmTarget?.kind === "mcp_server"
			? confirmTarget.entry.launchSpecDigest
			: confirmTarget?.entry.contentDigest;

	return (
		<>
			<div className="setting-group eco-privacy-card">
				<div className="setting-row">
					<div className="setting-row-copy">
						<strong>隐私隔离 · 本机外部工具生态扫描</strong>
						<span>公开分发版默认仅启用仓库内置的纯净技能，绝不携带或自动扫描本机 ~/.claude / ~/.codex 中的私人插件、习惯配置或环境变量。</span>
					</div>
					<label className="rts-checkbox-row">
						<input
							type="checkbox"
							data-testid="eco-local-scan-toggle"
							checked={Boolean(preferences?.includeUserLocalEcosystem)}
							disabled={!onSavePreferences || busyAction === "privacy"}
							onChange={(e) => {
								if (!onSavePreferences) return;
								const nextVal = e.target.checked;
								setBusyAction("privacy");
								void onSavePreferences({ includeUserLocalEcosystem: nextVal })
									.then(async () => {
										if (selectedWsId) await loadEcosystem(selectedWsId);
										onStatusMsg({
											kind: "ok",
											text: nextVal
												? "已开启本机 Claude / Codex 外部生态扫描"
												: "已关闭外部生态扫描，仅保留当前项目与内置纯净技能",
										});
									})
									.catch((err) => {
										onStatusMsg({
											kind: "err",
											text: `更新隐私选项失败：${err instanceof Error ? err.message : String(err)}`,
										});
									})
									.finally(() => setBusyAction(null));
							}}
						/>
						<span>{preferences?.includeUserLocalEcosystem ? "已开启本机扫描" : "严格隔离（默认关闭）"}</span>
					</label>
				</div>
			</div>

			<div className="setting-group">
				<div className="setting-group-head-row">
					<div className="setting-row-copy">
						<strong>随包内置纯净开源技能 &amp; DeepSeek 视觉插件配方</strong>
						<span>零敏感密钥、零个人残留的开箱能力；此外已在设置内置原生 analyze_image 桥接，也可复制社区热门 @guorui99/vision-mcp 配方接入。</span>
					</div>
					<button
						type="button"
						className="btn-secondary btn-xs"
						onClick={() => {
							void navigator.clipboard?.writeText(VISION_MCP_RECIPE).catch(() => {});
							setCopiedVisionRecipe(true);
							setTimeout(() => setCopiedVisionRecipe(false), 1800);
							onStatusMsg({ kind: "ok", text: "已复制 @guorui99/vision-mcp 纯净示例配置（需自行填入 VISION_API_KEY）" });
						}}
					>
						{copiedVisionRecipe ? "已复制 MCP 配方" : "复制 vision-mcp 配方"}
					</button>
				</div>
				<div className="eco-builtin-grid">
					{BUILTIN_CLEAN_SKILLS.map((sk) => (
						<div key={sk.id} className="eco-builtin-chip">
							<strong>{sk.title}</strong>
							<span>{sk.desc}</span>
						</div>
					))}
				</div>
				<pre className="eco-mcp-snippet">{VISION_MCP_RECIPE}</pre>
			</div>

			<div className="setting-group">
				<div className="setting-group-head-row">
					<div className="setting-row-copy">
						<strong>作用域工作区与社区包导入</strong>
						<span>自动兼容 Claude Code / Codex / Cursor / Gemini 插件、Skills、Rules 与斜杠命令；高危项严格按工作区隔离授权。</span>
					</div>
					<div className="eco-head-actions">
						<select
							className="setting-select setting-select-sm"
							value={selectedWsId}
							onChange={(e) => setSelectedWsId(e.target.value)}
							disabled={workspaces.length === 0}
						>
							{workspaces.length === 0 ? (
								<option value="">请先挂载项目</option>
							) : (
								workspaces.map((ws) => (
									<option key={ws.workspaceId} value={ws.workspaceId}>
										{ws.name}
									</option>
								))
							)}
						</select>
						<button
							type="button"
							className="btn-secondary btn-xs"
							data-testid="eco-rescan-btn"
							disabled={!selectedWsId || loading}
							onClick={() => void loadEcosystem(selectedWsId)}
						>
							{loading ? "扫描中…" : "重新扫描"}
						</button>
						<button
							type="button"
							className="btn-secondary btn-xs"
							disabled={!selectedWsId || busyAction !== null}
							onClick={() => void handleImportBundle("dir")}
						>
							<FolderIcon size={12} />
							<span>导入插件目录</span>
						</button>
						<button
							type="button"
							className="btn-mono-primary btn-xs"
							disabled={!selectedWsId || busyAction !== null}
							onClick={() => void handleImportBundle("zip")}
						>
							<PlusIcon size={12} />
							<span>导入 ZIP 包</span>
						</button>
					</div>
				</div>

				{selectedWsId && (
					<div className="eco-path-import-row">
						<input
							type="text"
							className="setting-input eco-path-input"
							data-testid="eco-path-import-input"
							placeholder="或直接粘贴插件目录 / .zip 压缩包完整路径导入…"
							value={manualBundlePath}
							onChange={(e) => setManualBundlePath(e.target.value)}
							disabled={busyAction !== null}
						/>
						<button
							type="button"
							className="btn-secondary btn-xs"
							data-testid="eco-path-import-submit"
							disabled={!manualBundlePath.trim() || busyAction !== null}
							onClick={() => {
								const clean = manualBundlePath.trim();
								const isZip = clean.toLowerCase().endsWith(".zip");
								void importBundleFromPath(clean, isZip ? "zip_import" : "local_dir");
							}}
						>
							按路径导入
						</button>
					</div>
				)}

				{importError && (
					<div className="composer-warn-banner eco-import-error" data-testid="eco-import-error" role="alert">
						<span>{importError}</span>
						<button type="button" className="btn-link" onClick={() => setImportError(null)}>
							关闭
						</button>
					</div>
				)}

				{manifest && (
					<div className="eco-summary-pills">
						<span className="eco-stat-chip">插件包 {manifest.bundles.length}</span>
						<span className="eco-stat-chip">
							MCP 服务 {manifest.mcpServers.filter((m) => m.enabled && m.trustStatus === "trusted").length}/
							{manifest.mcpServers.length}
						</span>
						<span className="eco-stat-chip">Skills {manifest.skills.length}</span>
						<span className="eco-stat-chip">Rules {manifest.rules.length}</span>
						<span className="eco-stat-chip">命令 {manifest.commands.length}</span>
						<span className="eco-stat-chip">Hooks {manifest.hooks.length}</span>
						<span className="eco-stat-chip">诊断 {manifest.diagnostics.length}</span>
					</div>
				)}
			</div>

			{!selectedWsId ? (
				<div className="settings-empty-box">请先在左侧挂载一个本地工作区项目，再查看或导入该工作区的社区生态扩展。</div>
			) : !manifest ? (
				<div className="settings-empty-box">{loading ? "正在扫描工作区与社区配置…" : "暂无生态清单数据。"}</div>
			) : (
				<>
					{/* 1. MCP Servers with Secondary Confirmation */}
					<div className="setting-group">
						<div className="setting-group-head">
							<div className="setting-group-title">MCP 服务与高危二次确认（{manifest.mcpServers.length}）</div>
							<span className="muted-sm">默认未确认前绝不启动；子进程强制剥离宿主敏感 Key</span>
						</div>

						{manifest.mcpServers.length === 0 ? (
							<div className="settings-empty-box">
								未发现 MCP 配置（支持 `.mcp.json`、`.cursor/mcp.json`、`~/.codex/config.toml`、`~/.claude.json` 及导入插件包）。
							</div>
						) : (
							<div className="eco-item-list">
								{manifest.mcpServers.map((srv) => {
									const badge = trustLabel(srv.trustStatus);
									const activeGrant = grantMap.get(srv.id);
									const needsConfirm =
										srv.trustStatus === "requires_secondary_confirmation" ||
										srv.trustStatus === "digest_changed_reconfirm_required";
									const endpointLine =
										srv.transport === "http"
											? `HTTP: ${srv.url ?? "(未提供 URL)"}`
											: `stdio: ${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim();
									return (
										<div key={srv.id} className="eco-item-card" data-testid={`eco-mcp-card-${srv.name}`}>
											<div className="eco-item-head">
												<div className="eco-item-title-row">
													<strong>{srv.name}</strong>
													<span className="eco-tag">{FORMAT_LABELS[srv.format]}</span>
													<span className="eco-tag">{SCOPE_LABELS[srv.scope] ?? srv.scope}</span>
													<span className={`eco-trust-badge is-${badge.tone}`}>{badge.text}</span>
													<span className={`eco-risk-badge is-${srv.riskLevel}`}>
														{srv.riskLevel === "high" ? "高风险" : srv.riskLevel === "medium" ? "中风险" : "低风险"}
													</span>
												</div>
												<div className="eco-item-actions">
													{srv.shadowedBy ? (
														<span className="muted-sm">已被 {srv.shadowedBy} 覆盖</span>
													) : needsConfirm ? (
														<button
															type="button"
															className="btn-warn-outline btn-xs"
															data-testid={`eco-confirm-trigger-${srv.name}`}
															disabled={busyAction !== null}
															onClick={() => openConfirmModal({ kind: "mcp_server", entry: srv })}
														>
															<ShieldIcon size={12} />
															<span>
																{srv.trustStatus === "digest_changed_reconfirm_required"
																	? "配置已变 · 重新确认"
																	: "二次确认并启用"}
															</span>
														</button>
													) : srv.trustStatus === "trusted" ? (
														<>
															<select
																className="setting-select setting-select-sm"
																value={srv.exposure}
																disabled={busyAction !== null}
																onChange={(e) =>
																	void handleToggleOverride(
																		srv.id,
																		{ exposure: e.target.value as "deferred" | "direct" | "hidden" },
																		`已更新 ${srv.name} 工具暴露模式`,
																	)
																}
															>
																<option value="deferred">按需检索 (deferred)</option>
																<option value="direct">直连声明 (direct)</option>
																<option value="hidden">隐藏 (hidden)</option>
															</select>
															<button
																type="button"
																role="switch"
																aria-checked={srv.enabled}
																className={`toggle-switch ${srv.enabled ? "is-on" : ""}`}
																disabled={busyAction !== null}
																onClick={() =>
																	void handleToggleOverride(
																		srv.id,
																		{ enabled: !srv.enabled },
																		`${srv.enabled ? "已暂停" : "已开启"} MCP 服务 ${srv.name}`,
																	)
																}
																title={srv.enabled ? "暂停此 MCP" : "启用此 MCP"}
															>
																<span className="toggle-thumb" />
															</button>
															<button
																type="button"
																className="btn-danger-ghost btn-xs"
																disabled={busyAction !== null}
																onClick={() => void handleRevokeTrust("mcp_server", srv.id, srv.name)}
															>
																撤销信任
															</button>
														</>
													) : null}
												</div>
											</div>

											<div className="eco-item-mono">{endpointLine}</div>
											<div className="eco-item-meta">
												<span>来源：{srv.sourcePath}</span>
												<span>摘要：{srv.launchSpecDigest.slice(0, 12)}</span>
												{srv.envKeys.length > 0 && <span>声明变量：{srv.envKeys.join(", ")}</span>}
												{activeGrant && (
													<span>
														已放行变量：{activeGrant.allowedEnvKeys.length > 0 ? activeGrant.allowedEnvKeys.join(", ") : "无"}
													</span>
												)}
											</div>
											{srv.riskReasons.length > 0 && (
												<div className="eco-risk-list">{srv.riskReasons.join(" · ")}</div>
											)}
										</div>
									);
								})}
							</div>
						)}
					</div>

					{/* 2. Imported Plugin Bundles */}
					<div className="setting-group">
						<div className="setting-group-head">
							<div className="setting-group-title">已导入社区插件包（{manifest.bundles.length}）</div>
						</div>
						{manifest.bundles.length === 0 ? (
							<div className="settings-empty-box">暂无导入插件包，可点击上方「导入插件目录」或「导入 ZIP 包」。</div>
						) : (
							<div className="eco-item-list">
								{manifest.bundles.map((b) => {
									const armed = armedRemoveBundleId === b.bundleId;
									return (
										<div key={b.bundleId} className="eco-item-card">
											<div className="eco-item-head">
												<div className="eco-item-title-row">
													<strong>{b.name}</strong>
													{b.version && <span className="eco-tag">v{b.version}</span>}
													<span className="eco-tag">{FORMAT_LABELS[b.format]}</span>
													<span className="muted-sm">
														Skills {b.componentCounts.skills} · Rules {b.componentCounts.rules} · 命令{" "}
														{b.componentCounts.commands} · MCP {b.componentCounts.mcpServers} · Hooks{" "}
														{b.componentCounts.hooks}
													</span>
												</div>
												<div className="eco-item-actions">
													<button
														type="button"
														role="switch"
														aria-checked={b.enabled}
														className={`toggle-switch ${b.enabled ? "is-on" : ""}`}
														disabled={busyAction !== null}
														onClick={() =>
															void handleToggleOverride(
																`plugin:${b.bundleId}`,
																{ enabled: !b.enabled },
																`${b.enabled ? "已停用" : "已启用"}插件「${b.name}」`,
															)
														}
													>
														<span className="toggle-thumb" />
													</button>
													<button
														type="button"
														className={`btn-danger-ghost btn-xs ${armed ? "is-armed" : ""}`}
														disabled={busyAction !== null}
														onClick={() => {
															if (armed) {
																void handleRemoveBundle(b.bundleId, b.name);
															} else {
																setArmedRemoveBundleId(b.bundleId);
															}
														}}
													>
														<TrashIcon size={12} />
														<span>{armed ? "确认卸载?" : "卸载"}</span>
													</button>
												</div>
											</div>
											{b.description && <div className="eco-item-desc">{b.description}</div>}
											<div className="eco-item-meta">
												<span>源位置：{b.sourceLocation}</span>
												<span>版本指纹：{b.revision.slice(0, 12)}</span>
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>

					{/* 3. Rules, Skills, Commands & Hooks */}
					<div className="setting-group">
						<div className="setting-group-head">
							<div className="setting-group-title">
								Rules ({manifest.rules.length}) · Skills ({manifest.skills.length}) · 命令 ({manifest.commands.length})
							</div>
						</div>
						{manifest.rules.length === 0 && manifest.skills.length === 0 && manifest.commands.length === 0 ? (
							<div className="settings-empty-box">未发现规则、Skills 或斜杠命令模板。</div>
						) : (
							<div className="eco-item-list">
								{manifest.rules.map((r) => (
									<div key={r.id} className="eco-compact-row">
										<div className="eco-item-title-row">
											<span className="eco-kind-pill">Rule</span>
											<strong>{r.qualifiedName}</strong>
											<span className="eco-tag">{FORMAT_LABELS[r.format]}</span>
											<span className="muted-sm">
												{r.oversized
													? "超过 32 KiB 上限已跳过"
													: r.alwaysApply
														? "始终注入"
														: r.globs.length > 0
															? `路径匹配：${r.globs.join(", ")}`
															: "仅按声明匹配"}
											</span>
										</div>
										<button
											type="button"
											role="switch"
											aria-checked={r.enabled}
											className={`toggle-switch ${r.enabled ? "is-on" : ""}`}
											disabled={r.oversized || busyAction !== null}
											onClick={() =>
												void handleToggleOverride(
													r.id,
													{ enabled: !r.enabled },
													`${r.enabled ? "已禁用" : "已启用"}规则 ${r.qualifiedName}`,
												)
											}
										>
											<span className="toggle-thumb" />
										</button>
									</div>
								))}

								{manifest.skills.map((s) => (
									<div key={s.id} className="eco-compact-row">
										<div className="eco-item-title-row">
											<span className="eco-kind-pill">Skill</span>
											<strong>{s.name}</strong>
											<span className="eco-tag">{FORMAT_LABELS[s.format]}</span>
											<span className="muted-sm">{s.description}</span>
										</div>
										<button
											type="button"
											role="switch"
											aria-checked={s.enabled}
											className={`toggle-switch ${s.enabled ? "is-on" : ""}`}
											disabled={busyAction !== null}
											onClick={() =>
												void handleToggleOverride(
													s.id,
													{ enabled: !s.enabled },
													`${s.enabled ? "已禁用" : "已启用"} Skill ${s.name}`,
												)
											}
										>
											<span className="toggle-thumb" />
										</button>
									</div>
								))}

								{manifest.commands.map((c) => (
									<div key={c.id} className="eco-compact-row">
										<div className="eco-item-title-row">
											<span className="eco-kind-pill">命令</span>
											<strong>/{c.shortAlias ?? c.qualifiedName}</strong>
											{c.shortAlias && <span className="muted-sm">(/{c.qualifiedName})</span>}
											<span className="eco-tag">{FORMAT_LABELS[c.format]}</span>
											{c.executableRisk ? (
												<span className="eco-trust-badge is-err">含 Shell 模板已强制拦截</span>
											) : (
												<span className="muted-sm">{c.description ?? "纯文本斜杠命令"}</span>
											)}
										</div>
										<button
											type="button"
											role="switch"
											aria-checked={c.enabled}
											className={`toggle-switch ${c.enabled ? "is-on" : ""}`}
											disabled={c.executableRisk || busyAction !== null}
											onClick={() =>
												void handleToggleOverride(
													c.id,
													{ enabled: !c.enabled },
													`${c.enabled ? "已禁用" : "已启用"}命令 /${c.qualifiedName}`,
												)
											}
										>
											<span className="toggle-thumb" />
										</button>
									</div>
								))}
							</div>
						)}
					</div>

					{/* 4. Hooks */}
					{manifest.hooks.length > 0 && (
						<div className="setting-group">
							<div className="setting-group-head">
								<div className="setting-group-title">生命周期 Hooks（{manifest.hooks.length}）</div>
								<span className="muted-sm">外部命令与 Webhook Hook 已按高危策略强制禁用</span>
							</div>
							<div className="eco-item-list">
								{manifest.hooks.map((h) => {
									const badge = trustLabel(h.trustStatus);
									return (
										<div key={h.id} className="eco-compact-row">
											<div className="eco-item-title-row">
												<span className="eco-kind-pill">{h.event}</span>
												<strong>{h.qualifiedName}</strong>
												<span className={`eco-trust-badge is-${badge.tone}`}>{badge.text}</span>
												{h.staticText && <span className="muted-sm">「{h.staticText.slice(0, 80)}」</span>}
											</div>
											<div className="eco-item-actions">
												{h.trustStatus === "requires_secondary_confirmation" ? (
													<button
														type="button"
														className="btn-warn-outline btn-xs"
														disabled={busyAction !== null}
														onClick={() => openConfirmModal({ kind: "hook", entry: h })}
													>
														<ShieldIcon size={12} />
														<span>二次确认</span>
													</button>
												) : h.trustStatus === "trusted" ? (
													<>
														<button
															type="button"
															role="switch"
															aria-checked={h.enabled}
															className={`toggle-switch ${h.enabled ? "is-on" : ""}`}
															disabled={busyAction !== null}
															onClick={() =>
																void handleToggleOverride(
																	h.id,
																	{ enabled: !h.enabled },
																	`${h.enabled ? "已禁用" : "已启用"} Hook`,
																)
															}
														>
															<span className="toggle-thumb" />
														</button>
														<button
															type="button"
															className="btn-danger-ghost btn-xs"
															disabled={busyAction !== null}
															onClick={() => void handleRevokeTrust("hook", h.id, h.qualifiedName)}
														>
															撤销
														</button>
													</>
												) : null}
											</div>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{/* 5. Diagnostics */}
					{manifest.diagnostics.length > 0 && (
						<div className="setting-group">
							<div className="setting-group-title">解析与兼容性诊断（{manifest.diagnostics.length}）</div>
							<div className="eco-diag-list">
								{manifest.diagnostics.map((d, idx) => (
									<div key={`${d.code}-${idx}`} className={`eco-diag-row is-${d.severity}`}>
										<span className="eco-diag-code">{d.code}</span>
										<span className="eco-diag-msg">{d.message}</span>
										<span className="eco-diag-src">
											{d.sourcePath}
											{d.line !== undefined ? `:${d.line}` : ""}
										</span>
									</div>
								))}
							</div>
						</div>
					)}
				</>
			)}

			{/* Secondary Explicit High-Risk Confirmation Modal */}
			{confirmTarget && (
				<div
					className="rts-modal-backdrop"
					role="dialog"
					aria-modal="true"
					aria-labelledby="eco-confirm-title"
				>
					<div className="rts-modal-card eco-confirm-modal">
						<div className="rts-modal-head">
							<div>
								<h3 id="eco-confirm-title">高危社区扩展二次显式确认</h3>
								<p className="muted-sm">
									即将为当前工作区授权外部组件；若后续命令、参数、端点或包指纹发生任何变化，系统会自动收回授权并要求重新确认。
								</p>
							</div>
							<button type="button" className="btn-secondary btn-xs" onClick={closeConfirmModal}>
								关闭
							</button>
						</div>

						<div className="eco-confirm-body">
							<div className="eco-confirm-box">
								<div className="eco-confirm-kv">
									<span>资源 ID</span>
									<code>{confirmTarget.entry.id}</code>
								</div>
								<div className="eco-confirm-kv">
									<span>来源路径</span>
									<code>{confirmTarget.entry.sourcePath}</code>
								</div>
								<div className="eco-confirm-kv">
									<span>校验指纹</span>
									<code>{confirmDigest}</code>
								</div>

								{confirmTarget.kind === "mcp_server" ? (
									<>
										<div className="eco-confirm-kv">
											<span>执行端点</span>
											<code>
												{confirmTarget.entry.transport === "http"
													? `HTTP ${confirmTarget.entry.url ?? ""}`
													: `${confirmTarget.entry.command ?? ""} ${(confirmTarget.entry.args ?? []).join(" ")}`.trim()}
											</code>
										</div>
										{confirmTarget.entry.cwd && (
											<div className="eco-confirm-kv">
												<span>工作目录</span>
												<code>{confirmTarget.entry.cwd}</code>
											</div>
										)}
										{confirmTarget.entry.riskReasons.length > 0 && (
											<div className="eco-confirm-kv">
												<span>风险提示</span>
												<span className="eco-risk-list">{confirmTarget.entry.riskReasons.join("；")}</span>
											</div>
										)}
									</>
								) : (
									<div className="eco-confirm-kv">
										<span>静态内容</span>
										<code>{confirmTarget.entry.staticText ?? ""}</code>
									</div>
								)}
							</div>

							{confirmTarget.kind === "mcp_server" && confirmTarget.entry.envKeys.length > 0 && (
								<div className="eco-confirm-env-box">
									<div className="setting-group-title">环境变量白名单透传（默认全不选）</div>
									<p className="muted-sm">
										系统已阻断 OPENAI_API_KEY / DEEPSEEK_API_KEY 等宿主凭据自动继承；仅你显式勾选的变量会注入该服务：
									</p>
									<div className="eco-env-checks">
										{confirmTarget.entry.envKeys.map((envKey) => {
											const checked = selectedEnvKeys.includes(envKey);
											return (
												<label key={envKey} className="eco-env-check-item">
													<input
														type="checkbox"
														checked={checked}
														onChange={(e) => {
															if (e.target.checked) {
																setSelectedEnvKeys((prev) => [...prev, envKey]);
															} else {
																setSelectedEnvKeys((prev) => prev.filter((k) => k !== envKey));
															}
														}}
													/>
													<code>{envKey}</code>
												</label>
											);
										})}
									</div>
								</div>
							)}

							<label className="eco-confirm-ack">
								<input
									type="checkbox"
									data-testid="eco-confirm-ack"
									checked={explicitAckChecked}
									onChange={(e) => setExplicitAckChecked(e.target.checked)}
								/>
								<span>我已核对以上启动命令、URL/工作目录及环境变量范围，确认仅在本工作区显式放行启用</span>
							</label>
						</div>

						<div className="eco-confirm-footer">
							<button type="button" className="btn-secondary btn-sm" onClick={closeConfirmModal}>
								取消
							</button>
							<button
								type="button"
								className="btn-mono-primary btn-sm"
								data-testid="eco-confirm-submit"
								disabled={!explicitAckChecked || busyAction === "confirm"}
								onClick={() => void handleSubmitSecondaryConfirmation()}
							>
								{busyAction === "confirm" ? "正在写入授权…" : "二次确认并启用"}
							</button>
						</div>
					</div>
				</div>
			)}
		</>
	);
}
