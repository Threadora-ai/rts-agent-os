import { useState } from "react";
import { setProviderKey } from "../api.ts";
import {
	type AppSettings,
	type ApprovalMode,
	DEFAULT_APP_SETTINGS,
	type FxMode,
	type RegistryResponse,
	type ThemePreset,
} from "../types.ts";

interface SettingsPageProps {
	settings: AppSettings;
	onUpdateSettings: (next: AppSettings) => void;
	registry?: RegistryResponse;
	onRefreshRegistry: () => Promise<void>;
	onNotify: (msg: string) => void;
}

type SettingsTab = "models" | "safety" | "rts" | "appearance";

export function SettingsPage(props: SettingsPageProps) {
	const [tab, setTab] = useState<SettingsTab>("models");
	const [deepseekKey, setDeepseekKey] = useState("");
	const [arkKey, setArkKey] = useState("");
	const [customId, setCustomId] = useState("custom-openai");
	const [customUrl, setCustomUrl] = useState("https://api.openai.com/v1");
	const [customModel, setCustomModel] = useState("gpt-4o-mini");
	const [customKey, setCustomKey] = useState("");
	const [savingKey, setSavingKey] = useState(false);

	const authStatus = props.registry?.providerAuthStatus ?? [];
	const presets = props.registry?.providerPresets ?? [];

	const statusOf = (providerId: string) => authStatus.find((p) => p.providerId === providerId);

	const saveBuiltinKey = async (providerId: string, apiKey: string, clearFn: () => void): Promise<void> => {
		if (!apiKey.trim()) return;
		setSavingKey(true);
		try {
			await setProviderKey({ providerId, apiKey: apiKey.trim() });
			await props.onRefreshRegistry();
			clearFn();
			props.onNotify(`${providerId} 密钥已载入本机运行内存`);
		} catch (err) {
			props.onNotify(`密钥校验失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setSavingKey(false);
		}
	};

	const saveCustomProvider = async (): Promise<void> => {
		setSavingKey(true);
		try {
			await setProviderKey({
				providerId: customId.trim(),
				name: customId.trim(),
				baseUrl: customUrl.trim(),
				modelId: customModel.trim(),
				apiKey: customKey.trim() || undefined,
			});
			await props.onRefreshRegistry();
			setCustomKey("");
			props.onUpdateSettings({
				...props.settings,
				defaultProviderId: customId.trim(),
				defaultModelId: customModel.trim(),
			});
			props.onNotify(`自定义接口 ${customId} 已注册并设为默认`);
		} catch (err) {
			props.onNotify(`保存失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setSavingKey(false);
		}
	};

	return (
		<div className="page-scroll">
			<div>
				<h1 className="page-title">设置</h1>
				<p className="page-desc">
					集中配置模型接口、审批与沙箱边界、RTS 资源调度规则以及界面外观。
				</p>
			</div>

			<div className="settings-layout">
				<div className="settings-nav">
					<button
						type="button"
						className={`nav-btn ${tab === "models" ? "active" : ""}`}
						onClick={() => setTab("models")}
					>
						模型与密钥
					</button>
					<button
						type="button"
						className={`nav-btn ${tab === "safety" ? "active" : ""}`}
						onClick={() => setTab("safety")}
					>
						权限与审批
					</button>
					<button
						type="button"
						className={`nav-btn ${tab === "rts" ? "active" : ""}`}
						onClick={() => setTab("rts")}
					>
						RTS 调度规则
					</button>
					<button
						type="button"
						className={`nav-btn ${tab === "appearance" ? "active" : ""}`}
						onClick={() => setTab("appearance")}
					>
						界面外观
					</button>
				</div>

				<div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
					{tab === "models" && (
						<>
							<div className="panel-card">
								<h3 style={{ margin: 0, fontSize: 15 }}>默认出战模型</h3>
								<div className="form-grid">
									<div className="field">
										<label>默认供应商</label>
										<select
											value={props.settings.defaultProviderId}
											onChange={(e) => {
												const pid = e.target.value;
												const found = presets.find((p) => p.id === pid);
												props.onUpdateSettings({
													...props.settings,
													defaultProviderId: pid,
													defaultModelId: found?.models[0]?.id ?? props.settings.defaultModelId,
												});
											}}
										>
											<option value="deepseek">DeepSeek 官方</option>
											<option value="volcano-ark">火山方舟（豆包大模型）</option>
											{customId && <option value={customId}>{customId}（自定义）</option>}
										</select>
									</div>
									<div className="field">
										<label>默认模型 ID</label>
										<input
											value={props.settings.defaultModelId}
											onChange={(e) => props.onUpdateSettings({ ...props.settings, defaultModelId: e.target.value })}
										/>
									</div>
								</div>
							</div>

							<div className="panel-card">
								<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
									<h3 style={{ margin: 0, fontSize: 15 }}>DeepSeek API 密钥</h3>
									<span className={`pill ${statusOf("deepseek")?.configured ? "pill-success" : ""}`}>
										{statusOf("deepseek")?.configured ? `已就绪 (${statusOf("deepseek")?.source})` : "未填入"}
									</span>
								</div>
								<div style={{ display: "flex", gap: 8 }}>
									<input
										type="password"
										value={deepseekKey}
										onChange={(e) => setDeepseekKey(e.target.value)}
										placeholder="粘贴 sk-... 密钥（仅驻留运行内存，不写硬盘）"
										style={{ flex: 1, minWidth: 0, background: "var(--bg-app)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)", borderRadius: 8, padding: "8px 10px" }}
									/>
									<button
										type="button"
										className="btn btn-primary"
										disabled={savingKey || !deepseekKey.trim()}
										onClick={() => void saveBuiltinKey("deepseek", deepseekKey, () => setDeepseekKey(""))}
									>
										载入密钥
									</button>
								</div>
							</div>

							<div className="panel-card">
								<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
									<h3 style={{ margin: 0, fontSize: 15 }}>火山方舟（豆包）API 密钥</h3>
									<span className={`pill ${statusOf("volcano-ark")?.configured ? "pill-success" : ""}`}>
										{statusOf("volcano-ark")?.configured ? `已就绪 (${statusOf("volcano-ark")?.source})` : "未填入"}
									</span>
								</div>
								<div style={{ display: "flex", gap: 8 }}>
									<input
										type="password"
										value={arkKey}
										onChange={(e) => setArkKey(e.target.value)}
										placeholder="粘贴火山方舟 ARK_API_KEY"
										style={{ flex: 1, minWidth: 0, background: "var(--bg-app)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)", borderRadius: 8, padding: "8px 10px" }}
									/>
									<button
										type="button"
										className="btn btn-primary"
										disabled={savingKey || !arkKey.trim()}
										onClick={() => void saveBuiltinKey("volcano-ark", arkKey, () => setArkKey(""))}
									>
										载入密钥
									</button>
								</div>
							</div>

							<div className="panel-card">
								<h3 style={{ margin: 0, fontSize: 15 }}>自定义兼容 OpenAI 接口</h3>
								<div className="form-grid">
									<div className="field">
										<label>代号 ID</label>
										<input value={customId} onChange={(e) => setCustomId(e.target.value)} />
									</div>
									<div className="field">
										<label>Base URL</label>
										<input value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} />
									</div>
									<div className="field">
										<label>模型名称</label>
										<input value={customModel} onChange={(e) => setCustomModel(e.target.value)} />
									</div>
									<div className="field">
										<label>API Key</label>
										<input type="password" value={customKey} onChange={(e) => setCustomKey(e.target.value)} />
									</div>
								</div>
								<div>
									<button type="button" className="btn" disabled={savingKey} onClick={() => void saveCustomProvider()}>
										注册并使用
									</button>
								</div>
							</div>
						</>
					)}

					{tab === "safety" && (
						<div className="panel-card">
							<h3 style={{ margin: 0, fontSize: 15 }}>审批模式（参照 Codex / Claude 权限分级）</h3>
							<div className="mode-grid">
								{(
									[
										{
											mode: "auto" as ApprovalMode,
											title: "自动托管 (Auto)",
											desc: "蓝图划分后直接开建，仅在危险外网/装包命令、预算耗尽或修复耗尽时弹卡请示。",
										},
										{
											mode: "plan" as ApprovalMode,
											title: "蓝图先审 (Plan)",
											desc: "侦察拆完扇区后先暂停，让你确认目录分工和依赖关系再放行构建。",
										},
										{
											mode: "strict" as ApprovalMode,
											title: "严格把关 (Strict)",
											desc: "蓝图必审，且红队打伤扇区只允许自动抢修 1 轮，未过立刻交由你最终拍板。",
										},
									] as const
								).map((opt) => (
									<button
										key={opt.mode}
										type="button"
										className={`mode-option ${props.settings.approvalMode === opt.mode ? "active" : ""}`}
										onClick={() => props.onUpdateSettings({ ...props.settings, approvalMode: opt.mode })}
									>
										<strong style={{ fontSize: 13 }}>{opt.title}</strong>
										<span style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}>{opt.desc}</span>
									</button>
								))}
							</div>

							<div className="feed-item">
								<strong>矿区目录租约（Always On）</strong>
								<div style={{ color: "var(--text-secondary)", marginTop: 4 }}>
									每个智能体只在自己独立的目录副本与授权写路径里工作；越界写入或未授权符号链接会在合入阶段被强制拦截。
								</div>
							</div>
							<div className="feed-item">
								<strong>终端命令分级隔离（Always On）</strong>
								<div style={{ color: "var(--text-secondary)", marginTop: 4 }}>
									本地检查/测试自动放行；curl/npm install 等联网或安装动作弹决策卡；越出工作目录与破坏性系统命令一律硬拦截。
								</div>
							</div>
						</div>
					)}

					{tab === "rts" && (
						<div className="panel-card">
							<h3 style={{ margin: 0, fontSize: 15 }}>资源调度与红蓝对抗参数</h3>
							<div className="form-grid">
								<div className="field">
									<label>单场最大 Token 矿石</label>
									<input
										type="number"
										min={10_000}
										step={10_000}
										value={props.settings.maxTokens}
										onChange={(e) =>
											props.onUpdateSettings({ ...props.settings, maxTokens: Number(e.target.value) || 200_000 })
										}
									/>
								</div>
								<div className="field">
									<label>预算封顶 (USD)</label>
									<input
										type="number"
										min={0.05}
										step={0.05}
										value={props.settings.maxCostUsd}
										onChange={(e) =>
											props.onUpdateSettings({ ...props.settings, maxCostUsd: Number(e.target.value) || 0.5 })
										}
									/>
								</div>
								<div className="field">
									<label>电力并发槽位</label>
									<select
										value={props.settings.maxConcurrency}
										onChange={(e) =>
											props.onUpdateSettings({ ...props.settings, maxConcurrency: Number(e.target.value) })
										}
									>
										<option value={1}>1 路</option>
										<option value={2}>2 路</option>
										<option value={3}>3 路</option>
										<option value={4}>4 路</option>
									</select>
								</div>
								<div className="field">
									<label>自动修复上限轮次</label>
									<input
										type="number"
										min={0}
										max={5}
										value={props.settings.maxRepairRounds}
										onChange={(e) =>
											props.onUpdateSettings({
												...props.settings,
												maxRepairRounds: Math.max(0, Number(e.target.value)),
											})
										}
									/>
								</div>
							</div>

							<div className="switch-row">
								<div>
									<div style={{ fontWeight: 600 }}>启用红队双引擎（静态规则 + AI 对抗挑刺）</div>
									<div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
										除运行真实编译测试与安全扫描外，额外派遣大模型红队审视结构、逻辑与视觉质量。
									</div>
								</div>
								<input
									type="checkbox"
									checked={props.settings.enableLlmRedCritic}
									onChange={(e) =>
										props.onUpdateSettings({ ...props.settings, enableLlmRedCritic: e.target.checked })
									}
								/>
							</div>

							<div className="switch-row">
								<div>
									<div style={{ fontWeight: 600 }}>顶部显示战争迷雾省算力比例</div>
									<div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
										统计上下文分区裁剪相对全量投喂节省的估算 Token 比例。
									</div>
								</div>
								<input
									type="checkbox"
									checked={props.settings.showFogHud}
									onChange={(e) => props.onUpdateSettings({ ...props.settings, showFogHud: e.target.checked })}
								/>
							</div>
						</div>
					)}

					{tab === "appearance" && (
						<div className="panel-card">
							<h3 style={{ margin: 0, fontSize: 15 }}>界面皮肤与动效</h3>
							<div className="form-grid">
								<div className="field">
									<label>工作台配色风格</label>
									<select
										value={props.settings.theme}
										onChange={(e) =>
											props.onUpdateSettings({ ...props.settings, theme: e.target.value as ThemePreset })
										}
									>
										<option value="codex-dark">Codex 深炭（程序员极简默认）</option>
										<option value="claude-light">Claude 暖白（文档阅读质感）</option>
										<option value="tactical-slate">冷灰蓝图（答辩深蓝）</option>
									</select>
								</div>
								<div className="field">
									<label>画布动效模式</label>
									<select
										value={props.settings.fxMode}
										onChange={(e) => props.onUpdateSettings({ ...props.settings, fxMode: e.target.value as FxMode })}
									>
										<option value="full">标准（含雷达扫频与能量流）</option>
										<option value="calm">极简省电模式</option>
									</select>
								</div>
							</div>

							<div>
								<button
									type="button"
									className="btn"
									onClick={() => {
										props.onUpdateSettings(DEFAULT_APP_SETTINGS);
										props.onNotify("已恢复默认设置");
									}}
								>
									恢复默认设置
								</button>
							</div>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
