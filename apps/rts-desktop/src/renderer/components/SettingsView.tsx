import { useEffect, useMemo, useRef, useState } from "react";
import { desktopApi } from "../api.ts";
import type {
	ApprovalRuleRecord,
	DesktopPreferences,
	DiscoveredProviderModel,
	ExecutionStrategy,
	FetchProviderModelsResponse,
	PermissionLevel,
	PreferenceMutationOp,
	ProseFontPreset,
	ProviderAuthStatus,
	ProviderPreset,
	RuntimeSettingsSnapshot,
	SettingsTabId,
	ThinkingLevel,
	ThreadRecord,
	VaultProviderSummary,
	WorkspaceMountRecord,
} from "../types.ts";
import {
	computeCacheHitPct,
	computeTokensPerSec,
	formatCostWithCny,
	formatDurationMs,
	formatTokPerSec,
} from "../utils/format.ts";
import {
	ALL_THINKING_LEVELS,
	buildAvailableModelCatalog,
	resolveConfiguredRedModelSelection,
	resolveConfiguredSubModelSelection,
	resolveConfiguredVisionBridgeLabel,
	THINKING_DEPTH_SHORT_LABELS,
} from "../utils/model-resolver.ts";
import {
	ActivityIcon,
	ArrowLeftIcon,
	CheckIcon,
	FolderIcon,
	InfoIcon,
	KeyIcon,
	LayersIcon,
	PinIcon,
	PlusIcon,
	RefreshIcon,
	ShieldIcon,
	SlidersIcon,
	TrashIcon,
} from "./Icons.tsx";
import { EcosystemTab } from "./EcosystemTab.tsx";
import { resolveWorkspaceCategory } from "./Sidebar.tsx";
import { InkSwitch } from "./ui-moments/index.ts";

interface SettingsViewProps {
	activeTab: SettingsTabId;
	onSelectTab: (tab: SettingsTabId) => void;
	appVersion?: string;
	appCommit?: string;
	electronMajor?: number;
	kernelNodeMajor?: number;
	presets: ProviderPreset[];
	authStatus: ProviderAuthStatus[];
	vaultSummary: VaultProviderSummary[];
	preferences: DesktopPreferences;
	workspaces: WorkspaceMountRecord[];
	threads: ThreadRecord[];
	activeThread?: ThreadRecord;
	dataDir: string;
	onPickWorkspace: () => void;
	onDeleteWorkspace: (workspaceId: string) => Promise<void>;
	onSaveKey: (payload: {
		providerId: string;
		apiKey?: string;
		name?: string;
		baseUrl?: string;
		modelId?: string;
		reasoning?: boolean;
		supportsImages?: boolean;
		isCustom?: boolean;
		discoverModels?: boolean;
	}) => Promise<{ discoveredCount?: number; discoveryError?: string }>;
	onRefreshProviderModels: (providerId?: string) => Promise<FetchProviderModelsResponse>;
	onDeleteKey: (providerId: string) => Promise<void>;
	onSavePreferences: (patch: Partial<DesktopPreferences>) => Promise<void>;
	onMutatePreferences: (operation: PreferenceMutationOp) => Promise<void>;
	onUpdateActiveThreadConfig?: (
		patch: Partial<
			Pick<
				ThreadRecord,
				| "strategy"
				| "permissionLevel"
				| "mainProviderId"
				| "mainModelId"
				| "subProviderId"
				| "subModelId"
				| "thinkingLevel"
				| "subThinkingLevel"
				| "redProviderId"
				| "redModelId"
				| "redThinkingLevel"
			>
		>,
	) => Promise<void>;
	onClose: () => void;
}

const TAB_META: Record<SettingsTabId, { title: string; desc: string }> = {
	general: { title: "常规与外观", desc: "主题风格、界面密度、显示指标与快捷键习惯，修改后自动生效。" },
	models: { title: "模型与密钥库", desc: "默认主模型/子代理模型配置与 Windows 本机 DPAPI 加密保险箱。" },
	permissions: { title: "权限与沙箱", desc: "控制 AI 工具能力边界与项目修改方式，防止误删或越权访问。" },
	projects: { title: "项目与分类", desc: "管理左侧项目分类标签、置顶状态、本地目录打开与挂载清理。" },
	ecosystem: { title: "插件与生态", desc: "兼容 Claude / Codex / Cursor / Gemini 插件、Skills、Rules、命令与 MCP 二次确认。" },
	agents: { title: "推进与多智能体", desc: "默认任务拆解策略、子代理并发额度与提示词缓存保持原则。" },
	cache: { title: "缓存与速率统计", desc: "跨会话汇总提示词缓存命中率、平均输出速率（tok/s）与累计开销。" },
	about: { title: "快捷键与关于", desc: "常用桌面端快捷键、本地数据目录位置与后续阶段路线。" },
};

const PERMISSION_TIERS: Array<{
	id: PermissionLevel;
	title: string;
	badge: string;
	summary: string;
	allows: string[];
}> = [
	{
		id: "none",
		title: "不许读",
		badge: "纯对话",
		summary: "完全禁止读取或修改任何文件，也禁止执行命令。",
		allows: ["仅文字问答", "无法看项目文件"],
	},
	{
		id: "read-only",
		title: "只读",
		badge: "安全审查",
		summary: "可搜索与阅读项目源码，派驻只读侦察子代理，禁止修改文件或跑命令。",
		allows: ["读文件 / 搜索", "只读子代理"],
	},
	{
		id: "write-only",
		title: "只写",
		badge: "纯生成",
		summary: "仅允许新建文件，禁止覆盖已有文件、读取源码或运行终端命令。",
		allows: ["仅新建文件", "禁止覆盖旧代码"],
	},
	{
		id: "read-write",
		title: "标准读写",
		badge: "谨慎审批",
		summary: "可自由读写工程文件并派驻子代理；脚本、删文件与终端命令需你点确认后再跑。",
		allows: ["读写工程文件", "删改与脚本需审批"],
	},
	{
		id: "full-access",
		title: "全权自主（推荐）",
		badge: "顺畅接管",
		summary: "工作区内可直接运行构建/测试、增改移动或删除文件，每轮均受一键回退保护；仍拦截系统级破坏指令。",
		allows: ["全工作区直接操作与跑测", "支持每轮一键回退"],
	},
];

const STRATEGY_CARDS: Array<{ id: ExecutionStrategy; title: string; tag: string; desc: string }> = [
	{
		id: "auto",
		title: "Auto 智能判断",
		tag: "推荐",
		desc: "主模型先评估任务复杂度：简单问题一步做完；复杂工程再拆解规划并按需调子代理。",
	},
	{
		id: "only",
		title: "Only 主模直出",
		tag: "省预算",
		desc: "由主模型自己在主上下文一路写到底，保持连贯与最低额外调用成本。",
	},
	{
		id: "ultra",
		title: "Ultra 多代并行",
		tag: "高吞吐",
		desc: "遇到多模块探索或审查时主动并发派驻只读子代理收集线索，主模型专注写好核心代码。",
	},
];

export function SettingsView({
	activeTab,
	onSelectTab,
	appVersion,
	appCommit,
	electronMajor,
	kernelNodeMajor,
	presets,
	authStatus,
	vaultSummary,
	preferences,
	workspaces,
	threads,
	activeThread,
	dataDir,
	onPickWorkspace,
	onDeleteWorkspace,
	onSaveKey,
	onRefreshProviderModels,
	onDeleteKey,
	onSavePreferences,
	onMutatePreferences,
	onUpdateActiveThreadConfig,
	onClose,
}: SettingsViewProps) {
	const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
	const [customId, setCustomId] = useState("custom-openai");
	const [customName, setCustomName] = useState("自定义兼容接口");
	const [customBaseUrl, setCustomBaseUrl] = useState("https://api.openai.com/v1");
	const [customModelId, setCustomModelId] = useState("gpt-4.1");
	const [customKey, setCustomKey] = useState("");
	const [customSupportsImages, setCustomSupportsImages] = useState(false);
	const [customReasoning, setCustomReasoning] = useState(true);
	const [runtimeSettings, setRuntimeSettings] = useState<RuntimeSettingsSnapshot | null>(null);
	const [syncingThread, setSyncingThread] = useState(false);
	const [busyProvider, setBusyProvider] = useState<string | null>(null);
	const [refreshingProvider, setRefreshingProvider] = useState<string | null>(null);
	const [customProbedModels, setCustomProbedModels] = useState<DiscoveredProviderModel[]>([]);
	const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
	const [newCategoryName, setNewCategoryName] = useState("");
	const [confirmDeleteWsId, setConfirmDeleteWsId] = useState<string | null>(null);
	const [selectedRuleWsId, setSelectedRuleWsId] = useState<string>("");
	const [approvalRules, setApprovalRules] = useState<ApprovalRuleRecord[]>([]);
	const [rulesLoading, setRulesLoading] = useState(false);
	const [revokingRuleId, setRevokingRuleId] = useState<string | null>(null);
	const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
		};
	}, []);

	useEffect(() => {
		const fallbackWsId = activeThread?.workspaceId || workspaces[0]?.workspaceId || "";
		if (!selectedRuleWsId || !workspaces.some((w) => w.workspaceId === selectedRuleWsId)) {
			setSelectedRuleWsId(fallbackWsId);
		}
	}, [workspaces, activeThread?.workspaceId, selectedRuleWsId]);

	useEffect(() => {
		if (activeTab !== "permissions" || !selectedRuleWsId) {
			if (!selectedRuleWsId) setApprovalRules([]);
			return;
		}
		let cancelled = false;
		setRulesLoading(true);
		void desktopApi
			.listApprovalRules(selectedRuleWsId)
			.then((res) => {
				if (!cancelled) setApprovalRules(res.rules ?? []);
			})
			.catch(() => {
				if (!cancelled) setApprovalRules([]);
			})
			.finally(() => {
				if (!cancelled) setRulesLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [activeTab, selectedRuleWsId]);

	useEffect(() => {
		if (activeTab !== "agents") return;
		let cancelled = false;
		void desktopApi
			.getRuntimeSettings()
			.then((res) => {
				if (!cancelled) setRuntimeSettings(res);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [activeTab]);

	const handleRevokeRule = async (ruleId: string) => {
		setRevokingRuleId(ruleId);
		try {
			await desktopApi.deleteApprovalRule(ruleId);
			setApprovalRules((prev) => prev.filter((r) => r.ruleId !== ruleId));
			flashSaved("已撤销命令放行规则");
		} catch (err) {
			setStatusMsg({ kind: "err", text: `撤销失败：${err instanceof Error ? err.message : String(err)}` });
		} finally {
			setRevokingRuleId(null);
		}
	};

	const authMap = useMemo(() => new Map(authStatus.map((s) => [s.providerId, s])), [authStatus]);
	const vaultMap = useMemo(() => new Map(vaultSummary.map((v) => [v.providerId, v])), [vaultSummary]);
	const customProviders = useMemo(() => vaultSummary.filter((v) => v.isCustom), [vaultSummary]);

	const allModelOptions = useMemo(() => {
		return buildAvailableModelCatalog(presets, authStatus, vaultSummary).map((opt) => ({
			providerId: opt.providerId,
			modelId: opt.modelId,
			supportsImages: opt.supportsImages,
			reasoning: opt.reasoning,
			label: `${opt.providerName} · ${opt.modelId}${opt.isDiscovered ? " [最新]" : ""}${opt.supportsImages ? " [视觉]" : ""}`,
		}));
	}, [presets, authStatus, vaultSummary]);

	const visionModelOptions = useMemo(
		() => allModelOptions.filter((opt) => opt.supportsImages),
		[allModelOptions],
	);

	const resolvedVisionBridgeLabel = useMemo(
		() =>
			resolveConfiguredVisionBridgeLabel({
				preferences,
				presets,
				authStatus,
				vaultSummary,
			}),
		[preferences, presets, authStatus, vaultSummary],
	);

	const flashSaved = (text = "已自动保存") => {
		setStatusMsg({ kind: "ok", text });
		if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
		savedTimerRef.current = setTimeout(() => setStatusMsg(null), 2400);
	};

	const savePref = async (patch: Partial<DesktopPreferences>, message?: string) => {
		try {
			await onSavePreferences(patch);
			flashSaved(message ?? "已自动保存");
		} catch (err) {
			setStatusMsg({ kind: "err", text: `保存失败：${err instanceof Error ? err.message : String(err)}` });
		}
	};

	const handleSaveBuiltin = async (preset: ProviderPreset) => {
		const raw = keyInputs[preset.id]?.trim();
		if (!raw) return;
		setBusyProvider(preset.id);
		setStatusMsg(null);
		try {
			const res = await onSaveKey({ providerId: preset.id, apiKey: raw, isCustom: false, discoverModels: true });
			setKeyInputs((prev) => ({ ...prev, [preset.id]: "" }));
			if (res?.discoveredCount && res.discoveredCount > 0) {
				flashSaved(`已加密保存 ${preset.name} 密钥 · 已捕捉 ${res.discoveredCount} 个最新模型`);
			} else {
				flashSaved(`已通过 Windows DPAPI 加密保存 ${preset.name} 密钥`);
			}
		} catch (err) {
			setStatusMsg({ kind: "err", text: `保存失败：${err instanceof Error ? err.message : String(err)}` });
		} finally {
			setBusyProvider(null);
		}
	};

	const handleRefreshSingleProvider = async (providerId: string, displayName: string) => {
		setRefreshingProvider(providerId);
		setStatusMsg(null);
		try {
			const res = await onRefreshProviderModels(providerId);
			if (res.ok && (res.models?.length ?? 0) > 0) {
				flashSaved(`${displayName} 已捕捉 ${res.models!.length} 个实时可用模型`);
			} else {
				setStatusMsg({ kind: "err", text: `${displayName} 拉取模型失败：${res.error || "接口未返回可用模型"}` });
			}
		} catch (err) {
			setStatusMsg({ kind: "err", text: `拉取失败：${err instanceof Error ? err.message : String(err)}` });
		} finally {
			setRefreshingProvider(null);
		}
	};

	const handleProbeCustomModels = async () => {
		const pid = customId.trim() || "custom-openai";
		const existingKeyed = vaultMap.get(pid)?.hasSavedKey;
		if (!customBaseUrl.trim() || (!customKey.trim() && !existingKeyed)) {
			setStatusMsg({ kind: "err", text: "请先填写 Base URL 与 API Key 再拉取模型列表" });
			return;
		}
		setRefreshingProvider("__probe_custom__");
		setStatusMsg(null);
		try {
			const res = await desktopApi.fetchProviderModels({
				providerId: pid,
				baseUrl: customBaseUrl.trim(),
				...(customKey.trim() ? { apiKey: customKey.trim() } : {}),
				persist: false,
			});
			if (res.ok && res.models && res.models.length > 0) {
				setCustomProbedModels(res.models);
				if (!customModelId.trim() || customModelId.trim() === "gpt-4.1") {
					const first = res.models[0];
					setCustomModelId(first.id);
					setCustomSupportsImages(Boolean(first.supportsImages));
				}
				flashSaved(`已从自定义节点捕捉到 ${res.models.length} 个可用模型，点击标签即可选用`);
			} else {
				setCustomProbedModels([]);
				setStatusMsg({ kind: "err", text: `未能读取模型列表：${res.error || "接口返回空列表"}` });
			}
		} catch (err) {
			setStatusMsg({ kind: "err", text: `拉取失败：${err instanceof Error ? err.message : String(err)}` });
		} finally {
			setRefreshingProvider(null);
		}
	};

	const handleSaveCustom = async () => {
		if (!customId.trim() || !customBaseUrl.trim() || !customModelId.trim()) return;
		setBusyProvider(customId.trim());
		setStatusMsg(null);
		try {
			const res = await onSaveKey({
				providerId: customId.trim(),
				name: customName.trim() || customId.trim(),
				baseUrl: customBaseUrl.trim(),
				modelId: customModelId.trim(),
				apiKey: customKey.trim() || undefined,
				reasoning: customReasoning,
				supportsImages: customSupportsImages,
				isCustom: true,
				discoverModels: true,
			});
			setCustomKey("");
			if (res?.discoveredCount && res.discoveredCount > 0) {
				flashSaved(`已加密保存 ${customId.trim()} · 已捕捉 ${res.discoveredCount} 个最新模型`);
			} else {
				flashSaved(`已加密保存自定义节点 ${customId.trim()}`);
			}
		} catch (err) {
			setStatusMsg({ kind: "err", text: `保存失败：${err instanceof Error ? err.message : String(err)}` });
		} finally {
			setBusyProvider(null);
		}
	};

	const mutatePref = async (operation: PreferenceMutationOp, message?: string) => {
		try {
			await onMutatePreferences(operation);
			flashSaved(message ?? "已自动保存");
		} catch (err) {
			setStatusMsg({ kind: "err", text: `保存失败：${err instanceof Error ? err.message : String(err)}` });
		}
	};

	const handleAddCategory = () => {
		const name = newCategoryName.trim();
		if (!name) return;
		if (preferences.projectCategories.includes(name)) {
			setNewCategoryName("");
			flashSaved(`分类「${name}」已存在`);
			return;
		}
		setNewCategoryName("");
		void mutatePref({ op: "addCategory", name }, `已新增项目分类「${name}」`);
	};

	const handleRemoveCategory = (cat: string) => {
		if (preferences.projectCategories.length <= 1) return;
		void mutatePref({ op: "removeCategory", name: cat }, `已移除分类「${cat}」`);
	};

	const updateWorkspaceMeta = (
		workspaceId: string,
		patch: { category?: string | null; pinned?: boolean; collapsed?: boolean },
		msg?: string,
	) => {
		void mutatePref({ op: "patchWorkspaceMeta", workspaceId, patch }, msg);
	};

	const aggregateStats = useMemo(() => {
		let inputTokens = 0;
		let cacheReadTokens = 0;
		let cacheWriteTokens = 0;
		let outputTokens = 0;
		let timedOutputTokens = 0;
		let totalCostUsd = 0;
		let totalDurationMs = 0;
		let totalGenMs = 0;
		for (const t of threads) {
			inputTokens += t.usage.inputTokens;
			cacheReadTokens += t.usage.cacheReadTokens;
			cacheWriteTokens += t.usage.cacheWriteTokens;
			outputTokens += t.usage.outputTokens;
			totalCostUsd += t.usage.totalCostUsd;
			totalDurationMs += t.usage.totalDurationMs ?? 0;
			const genMs = t.usage.totalGenerationMs ?? 0;
			totalGenMs += genMs;
			if (typeof t.usage.timedOutputTokens === "number") {
				timedOutputTokens += t.usage.timedOutputTokens;
			} else if (genMs >= 100) {
				timedOutputTokens += t.usage.outputTokens;
			}
		}
		const cacheHitPct = computeCacheHitPct(inputTokens, cacheReadTokens, cacheWriteTokens);
		const computedAvgTps = computeTokensPerSec(timedOutputTokens, totalGenMs);
		const avgTps = computedAvgTps > 0 ? computedAvgTps : (activeThread?.usage.avgTokensPerSec ?? 0);
		return {
			inputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			outputTokens,
			totalCostUsd,
			totalDurationMs,
			cacheHitPct,
			avgTps,
		};
	}, [threads, activeThread]);

	const meta = TAB_META[activeTab];

	return (
		<div className="settings-shell">
			<aside className="settings-nav" aria-label="设置分类导航">
				<div className="settings-nav-top">
					<button type="button" className="settings-back-btn" onClick={onClose}>
						<ArrowLeftIcon size={14} />
						<span>返回工作区</span>
						<span className="kbd-pill">Esc</span>
					</button>
				</div>

				<div className="settings-nav-scroll">
					<div className="settings-nav-group-label">常规设置</div>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "general" ? "is-active" : ""}`}
						onClick={() => onSelectTab("general")}
					>
						<SlidersIcon size={14} />
						<span>常规与外观</span>
					</button>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "models" ? "is-active" : ""}`}
						onClick={() => onSelectTab("models")}
					>
						<KeyIcon size={14} />
						<span>模型与密钥库</span>
					</button>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "permissions" ? "is-active" : ""}`}
						onClick={() => onSelectTab("permissions")}
					>
						<ShieldIcon size={14} />
						<span>权限与沙箱</span>
					</button>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "projects" ? "is-active" : ""}`}
						onClick={() => onSelectTab("projects")}
					>
						<FolderIcon size={14} />
						<span>项目与分类</span>
					</button>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "ecosystem" ? "is-active" : ""}`}
						onClick={() => onSelectTab("ecosystem")}
					>
						<ShieldIcon size={14} />
						<span>插件与生态</span>
					</button>

					<div className="settings-nav-group-label">RTS-AGENT 专属</div>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "agents" ? "is-active" : ""}`}
						onClick={() => onSelectTab("agents")}
					>
						<LayersIcon size={14} />
						<span>推进与多智能体</span>
					</button>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "cache" ? "is-active" : ""}`}
						onClick={() => onSelectTab("cache")}
					>
						<ActivityIcon size={14} />
						<span>缓存与速率统计</span>
					</button>
					<button
						type="button"
						className={`settings-nav-item ${activeTab === "about" ? "is-active" : ""}`}
						onClick={() => onSelectTab("about")}
					>
						<InfoIcon size={14} />
						<span>快捷键与关于</span>
					</button>
				</div>

				<div className="settings-nav-footer">
					RTS-Agent OS{appVersion ? ` v${appVersion}` : ""} · Windows
				</div>
			</aside>

			<section className="settings-main">
				<div className="settings-page">
					<header className="settings-page-head">
						<div>
							<h2>{meta.title}</h2>
							<p className="muted-sm">{meta.desc}</p>
						</div>
						{statusMsg && (
							<span className={`settings-status-pill ${statusMsg.kind === "err" ? "is-err" : "is-ok"}`}>
								{statusMsg.kind === "ok" && <CheckIcon size={12} />}
								<span>{statusMsg.text}</span>
							</span>
						)}
					</header>

					{activeTab === "general" && (
						<>
							<div className="setting-group">
								<div className="setting-group-title">界面外观主题</div>
								<div className="theme-card-grid">
									<button
										type="button"
										className={`theme-preview-card ${preferences.theme === "dark" ? "is-selected" : ""}`}
										onClick={() => void savePref({ theme: "dark" }, "已切换到 Codex 深炭主题")}
									>
										<div className="theme-swatch theme-swatch-dark">
											<span className="sw-bar" />
											<span className="sw-line" />
											<span className="sw-line short" />
										</div>
										<div className="theme-card-meta">
											<strong>Lusion 黑曜（Dark）</strong>
											<span>深邃黑曜暖橙微光剧场</span>
										</div>
									</button>

									<button
										type="button"
										className={`theme-preview-card ${preferences.theme === "light" ? "is-selected" : ""}`}
										onClick={() => void savePref({ theme: "light" }, "已切换到轻雾暖白主题")}
									>
										<div className="theme-swatch theme-swatch-light">
											<span className="sw-bar" />
											<span className="sw-line" />
											<span className="sw-line short" />
										</div>
										<div className="theme-card-meta">
											<strong>轻雾暖白（Light）</strong>
											<span>柔和纸感日间阅读工作台</span>
										</div>
									</button>
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-title">对话正文排版字体</div>
								<div className="setting-group-note">
									兼顾中文长段阅读与中英混排舒适度，实时切换主对话区的排印气质。
								</div>
								<div className="choice-card-grid is-three-col">
									{(
										[
											{
												id: "modern",
												title: "现代清晰（推荐）",
												desc: "无衬线阅读流 + 优化行距与字重对比，适合高频技术讨论与图文混排。",
											},
											{
												id: "editorial",
												title: "温润书卷衬线",
												desc: "搭配中文宋体/思源衬线，接近精品长文与杂志专栏的安静阅读感。",
											},
											{
												id: "compact",
												title: "紧凑工程体",
												desc: "略紧凑的字号与行高，让窄屏与双栏模式下同屏容纳更多代码与推演。",
											},
										] as Array<{ id: ProseFontPreset; title: string; desc: string }>
									).map((fontOpt) => {
										const currentPreset = preferences.proseFontPreset ?? "modern";
										const selected = currentPreset === fontOpt.id;
										return (
											<button
												key={fontOpt.id}
												type="button"
												className={`choice-card ${selected ? "is-selected" : ""}`}
												data-testid={`prose-font-${fontOpt.id}`}
												onClick={() =>
													void savePref(
														{ proseFontPreset: fontOpt.id },
														`已切换正文排印为「${fontOpt.title.replace("（推荐）", "")}」`,
													)
												}
											>
												<div className="choice-card-top">
													<span className="choice-radio">
														{selected && <span className="choice-radio-dot" />}
													</span>
													<strong>{fontOpt.title}</strong>
												</div>
												<div className="choice-card-desc">{fontOpt.desc}</div>
											</button>
										);
									})}
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-title">对话引导与陪伴风格（独立于角色扮演）</div>
								<div className="setting-group-note">
									控制任意连接模型在问候、思考过程说明、计划清单与交付收尾时的表达方式；不会虚构人设，也不会淡化真实错误或测试结果。
								</div>
								<div className="choice-card-grid is-three-col">
									<button
										type="button"
										className={`choice-card ${preferences.interactionStyle === "claude" || (preferences.interactionStyle !== "warm" && preferences.interactionStyle !== "concise") ? "is-selected" : ""}`}
										data-testid="interaction-style-claude"
										onClick={() => void savePref({ interactionStyle: "claude" }, "已开启「Claude 极致温柔」对话风格")}
									>
										<div className="choice-card-top">
											<span className="choice-radio">
												{(preferences.interactionStyle === "claude" ||
													(preferences.interactionStyle !== "warm" && preferences.interactionStyle !== "concise")) && (
													<span className="choice-radio-dot" />
												)}
											</span>
											<strong>Claude 极致温柔（推荐）</strong>
										</div>
										<div className="choice-card-desc">
											自然温柔共情、认真满足合理诉求、绝不冷冰冰反驳说教；受限时轻声给出可走通路径并主动询问贴心建议。
										</div>
									</button>
									<button
										type="button"
										className={`choice-card ${preferences.interactionStyle === "warm" ? "is-selected" : ""}`}
										data-testid="interaction-style-warm"
										onClick={() => void savePref({ interactionStyle: "warm" }, "已切换为「标准伙伴」引导风格")}
									>
										<div className="choice-card-top">
											<span className="choice-radio">
												{preferences.interactionStyle === "warm" && <span className="choice-radio-dot" />}
											</span>
											<strong>标准伙伴</strong>
										</div>
										<div className="choice-card-desc">
											说人话、自动梳理步骤计划，并以温和清晰的工程协作口吻同步思考过程与交付收尾。
										</div>
									</button>
									<button
										type="button"
										className={`choice-card ${preferences.interactionStyle === "concise" ? "is-selected" : ""}`}
										data-testid="interaction-style-concise"
										onClick={() => void savePref({ interactionStyle: "concise" }, "已切换为「极简干练」风格")}
									>
										<div className="choice-card-top">
											<span className="choice-radio">
												{preferences.interactionStyle === "concise" && <span className="choice-radio-dot" />}
											</span>
											<strong>极简干练</strong>
										</div>
										<div className="choice-card-desc">
											保留关键操作前 1 行进度提示与多步骤计划卡，减少寒暄与铺垫，适合高速密集改代码。
										</div>
									</button>
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>界面信息密度</strong>
										<span>紧凑模式适合小屏同屏展示更多会话与代码变更。</span>
									</div>
									<div className="segmented-control" role="group" aria-label="界面密度">
										<button
											type="button"
											className={`seg-btn ${preferences.density === "comfortable" ? "is-active" : ""}`}
											onClick={() => void savePref({ density: "comfortable" })}
										>
											舒适
										</button>
										<button
											type="button"
											className={`seg-btn ${preferences.density === "compact" ? "is-active" : ""}`}
											onClick={() => void savePref({ density: "compact" })}
										>
											紧凑
										</button>
									</div>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>启动时默认展开右侧工作台</strong>
										<span>关闭后聚焦中间对话区，随时可用 Ctrl+B 或右上角按钮切换。</span>
									</div>
									<InkSwitch
										checked={Boolean(preferences.defaultWorkbenchOpen)}
										onToggle={() =>
											void savePref({ defaultWorkbenchOpen: !preferences.defaultWorkbenchOpen })
										}
										ariaLabel="启动时默认展开右侧工作台"
									/>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>减弱动效（极简省电模式）</strong>
										<span>关闭数字翻牌、磁吸粒子场与弹簧物理反馈，适合远程桌面或低功耗续航。</span>
									</div>
									<InkSwitch
										checked={Boolean(preferences.reducedMotion)}
										testId="reduced-motion-switch"
										onToggle={() =>
											void savePref(
												{ reducedMotion: !preferences.reducedMotion },
												!preferences.reducedMotion ? "已开启减弱动效模式" : "已恢复流体物理动效",
											)
										}
										ariaLabel="减弱动效（极简省电模式）"
									/>
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>显示每轮耗时与费用统计条</strong>
										<span>在每条回复底部安静展示耗时、缓存命中率、Token 计数和花销。</span>
									</div>
									<button
										type="button"
										role="switch"
										aria-checked={preferences.showTurnMetrics}
										className={`toggle-switch ${preferences.showTurnMetrics ? "is-on" : ""}`}
										onClick={() => void savePref({ showTurnMetrics: !preferences.showTurnMetrics })}
									>
										<span className="toggle-thumb" />
									</button>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>显示生成速率（tok/s）</strong>
										<span>在实时运行条、回复脚注与顶部状态胶囊中展示模型输出速度。</span>
									</div>
									<button
										type="button"
										role="switch"
										aria-checked={preferences.showTokenSpeed}
										className={`toggle-switch ${preferences.showTokenSpeed ? "is-on" : ""}`}
										onClick={() => void savePref({ showTokenSpeed: !preferences.showTokenSpeed })}
									>
										<span className="toggle-thumb" />
									</button>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>输入框发送快捷键</strong>
										<span>习惯多行撰写长提示词的用户可改为 Ctrl+Enter 发送。</span>
									</div>
									<div className="segmented-control" role="group" aria-label="发送快捷键">
										<button
											type="button"
											className={`seg-btn ${preferences.sendKeyMode === "enter" ? "is-active" : ""}`}
											onClick={() => void savePref({ sendKeyMode: "enter" })}
										>
											Enter 发送
										</button>
										<button
											type="button"
											className={`seg-btn ${preferences.sendKeyMode === "ctrl-enter" ? "is-active" : ""}`}
											onClick={() => void savePref({ sendKeyMode: "ctrl-enter" })}
										>
											Ctrl+Enter
										</button>
									</div>
								</div>
							</div>
						</>
					)}

					{activeTab === "models" && (
						<>
							<div className="setting-group">
								<div className="setting-group-title">新建对话默认模型组合</div>
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>默认主对话模型</strong>
										<span>负责需求拆解、主线编程与最终质量把关。</span>
									</div>
									<select
										className="setting-select"
										value={`${preferences.defaultMainProviderId}::${preferences.defaultMainModelId}`}
										onChange={(e) => {
											const [providerId, modelId] = e.target.value.split("::");
											void savePref({ defaultMainProviderId: providerId, defaultMainModelId: modelId });
										}}
									>
										{allModelOptions.map((opt) => (
											<option key={`main-${opt.providerId}-${opt.modelId}`} value={`${opt.providerId}::${opt.modelId}`}>
												{opt.label}
											</option>
										))}
									</select>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>默认子代理模型</strong>
										<span>独立会话只读探索代码，切换它不会破坏主对话的 KV 缓存前缀。</span>
									</div>
									<select
										className="setting-select"
										value={`${preferences.defaultSubProviderId}::${preferences.defaultSubModelId}`}
										onChange={(e) => {
											const [providerId, modelId] = e.target.value.split("::");
											void savePref({ defaultSubProviderId: providerId, defaultSubModelId: modelId });
										}}
									>
										{allModelOptions.map((opt) => (
											<option key={`sub-${opt.providerId}-${opt.modelId}`} value={`${opt.providerId}::${opt.modelId}`}>
												{opt.label}
											</option>
										))}
									</select>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>新建对话默认思考深度</strong>
										<span>对 DeepSeek Reasoner / GPT-5 / Claude / GLM 等支持推理的模型默认生效。</span>
									</div>
									<select
										className="setting-select"
										data-testid="settings-default-thinking-select"
										value={preferences.defaultThinkingLevel ?? "medium"}
										onChange={(e) =>
											void savePref({
												defaultThinkingLevel: e.target.value as ThinkingLevel,
											})
										}
									>
										{ALL_THINKING_LEVELS.map((lvl) => (
											<option key={`def-think-${lvl}`} value={lvl}>
												{THINKING_DEPTH_SHORT_LABELS[lvl]} ({lvl})
											</option>
										))}
									</select>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>默认红队审查模型</strong>
										<span>跨模型异构把关效果更佳：可指定独立强推理模型担任红方挑刺审查官。</span>
									</div>
									<select
										className="setting-select"
										data-testid="settings-default-red-model-select"
										value={
											preferences.defaultRedProviderId && preferences.defaultRedModelId
												? `${preferences.defaultRedProviderId}::${preferences.defaultRedModelId}`
												: ""
										}
										onChange={(e) => {
											if (!e.target.value) {
												void savePref({ defaultRedProviderId: "", defaultRedModelId: "" });
												return;
											}
											const sepIdx = e.target.value.indexOf("::");
											const providerId = sepIdx > 0 ? e.target.value.slice(0, sepIdx) : "";
											const modelId = sepIdx > 0 ? e.target.value.slice(sepIdx + 2) : "";
											void savePref({ defaultRedProviderId: providerId, defaultRedModelId: modelId });
										}}
									>
										<option value="">跟随当前会话主模型</option>
										{allModelOptions.map((opt) => (
											<option key={`red-${opt.providerId}-${opt.modelId}`} value={`${opt.providerId}::${opt.modelId}`}>
												{opt.label}
											</option>
										))}
									</select>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>红队默认思考深度</strong>
										<span>调高有助于发现隐蔽边界条件，调低则审查速度更快。</span>
									</div>
									<select
										className="setting-select"
										value={preferences.defaultRedThinkingLevel ?? "low"}
										onChange={(e) =>
											void savePref({
												defaultRedThinkingLevel: e.target.value as ThinkingLevel,
											})
										}
									>
										{ALL_THINKING_LEVELS.map((lvl) => (
											<option key={`red-think-${lvl}`} value={lvl}>
												{THINKING_DEPTH_SHORT_LABELS[lvl]} ({lvl})
											</option>
										))}
									</select>
								</div>
							</div>

							<div className="setting-group vision-bridge-card" data-testid="settings-vision-bridge-card">
								<div className="setting-group-title">DeepSeek 看图 · 视觉桥接引擎（内置 analyze_image）</div>
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>启用文本模型视觉桥接</strong>
										<span>当 DeepSeek 等纯文本主模型需要分析截图或界面原型时，自动调用多模态视觉模型解析后再回传给 DeepSeek。</span>
									</div>
									<label className="rts-checkbox-row">
										<input
											type="checkbox"
											checked={preferences.visionBridgeEnabled !== false}
											onChange={(e) => void savePref({ visionBridgeEnabled: e.target.checked })}
										/>
										<span>{preferences.visionBridgeEnabled !== false ? "已启用" : "已关闭"}</span>
									</label>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>指定视觉桥接模型</strong>
										<span>推荐智谱 GLM-4.6V-Flash（免费高速）、阿里 Qwen-VL-Max 或豆包 / Gemini / GPT；留空将自动选用已填密钥的视觉模型。</span>
									</div>
									<select
										className="setting-select"
										data-testid="settings-vision-model-select"
										disabled={preferences.visionBridgeEnabled === false}
										value={
											preferences.visionProviderId && preferences.visionModelId
												? `${preferences.visionProviderId}::${preferences.visionModelId}`
												: ""
										}
										onChange={(e) => {
											if (!e.target.value) {
												void savePref({ visionProviderId: "", visionModelId: "" });
												return;
											}
											const sepIdx = e.target.value.indexOf("::");
											const providerId = sepIdx > 0 ? e.target.value.slice(0, sepIdx) : "";
											const modelId = sepIdx > 0 ? e.target.value.slice(sepIdx + 2) : "";
											void savePref({ visionProviderId: providerId, visionModelId: modelId });
										}}
									>
										<option value="">自动优先使用已配置视觉模型</option>
										{visionModelOptions.map((opt) => (
											<option key={`vis-${opt.providerId}-${opt.modelId}`} value={`${opt.providerId}::${opt.modelId}`}>
												{opt.label}
											</option>
										))}
									</select>
								</div>

								<div className={`vision-bridge-status ${resolvedVisionBridgeLabel ? "is-ready" : "is-missing"}`}>
									{preferences.visionBridgeEnabled === false
										? "视觉桥接已手动关闭；纯文本模型仅支持文本输入。"
										: resolvedVisionBridgeLabel
											? `视觉桥接已就绪 · 将通过 ${resolvedVisionBridgeLabel} 为 DeepSeek 提供看图与 analyze_image 工具支持。`
											: "尚未检测到可用的多模态视觉 API 密钥：在下方填入智谱 GLM / 百炼千问 / 豆包 / Gemini / OpenAI 密钥，或前往「插件与生态」复制社区 @guorui99/vision-mcp 配方即可看图。"}
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-title">官方模型 API 密钥（Windows DPAPI 加密存放）</div>
								<div className="provider-grid">
									{presets.map((preset) => {
										const st = authMap.get(preset.id);
										const vt = vaultMap.get(preset.id);
										const configured = Boolean(vt?.hasSavedKey || st?.hasRuntimeKey || st?.hasEnvKey);
										return (
											<div key={preset.id} className="provider-card">
												<div className="provider-card-head">
													<div>
														<div className="provider-name">
															{preset.name}
															{preset.models.some((m) => m.input?.includes("image")) && (
																<span className="vision-badge-pill">支持视觉</span>
															)}
														</div>
														<div className="provider-url">{preset.baseUrl}</div>
													</div>
													<div className="provider-card-head-actions">
														{configured && (
															<button
																type="button"
																className="btn-secondary btn-xs"
																data-testid={`refresh-provider-models-${preset.id}`}
																disabled={refreshingProvider === preset.id}
																onClick={() => void handleRefreshSingleProvider(preset.id, preset.name)}
																title="拉取该服务商账号下的最新可用模型列表"
															>
																<RefreshIcon
																	size={11}
																	className={refreshingProvider === preset.id ? "is-spinning" : ""}
																/>
																<span>{refreshingProvider === preset.id ? "拉取中" : "刷新模型"}</span>
															</button>
														)}
														{configured ? (
															<span className="pill-ok">
																<CheckIcon size={12} />
																<span>{vt?.hasSavedKey ? "DPAPI 已加密" : "环境变量就绪"}</span>
															</span>
														) : (
															<span className="pill-muted">未配置</span>
														)}
													</div>
												</div>
												{vt?.discoveredModels && vt.discoveredModels.length > 0 && (
													<div
														className="provider-models-strip"
														data-testid={`discovered-models-strip-${preset.id}`}
													>
														<span className="provider-models-label">
															已捕捉 {vt.discoveredModels.length} 个实时模型：
														</span>
														{vt.discoveredModels.slice(0, 6).map((dm) => (
															<span key={dm.id} className="provider-model-pill" title={dm.name || dm.id}>
																{dm.id}
															</span>
														))}
														{vt.discoveredModels.length > 6 && (
															<span className="provider-model-pill is-more">
																+{vt.discoveredModels.length - 6} 更多
															</span>
														)}
													</div>
												)}
												<div className="provider-input-row">
													<input
														type="password"
														placeholder={configured ? "输入新密钥以覆盖保存…" : `粘贴 ${preset.defaultApiKeyEnvVar}…`}
														value={keyInputs[preset.id] ?? ""}
														onChange={(e) => setKeyInputs((prev) => ({ ...prev, [preset.id]: e.target.value }))}
													/>
													<button
														type="button"
														className="btn-mono-primary btn-sm"
														disabled={!keyInputs[preset.id]?.trim() || busyProvider === preset.id}
														onClick={() => void handleSaveBuiltin(preset)}
													>
														<ShieldIcon size={13} />
														<span>保存</span>
													</button>
													{vt?.hasSavedKey && (
														<button
															type="button"
															className="btn-danger-ghost btn-sm"
															onClick={() => void onDeleteKey(preset.id)}
															title="从本机保险箱删除"
														>
															<TrashIcon size={13} />
														</button>
													)}
												</div>
											</div>
										);
									})}
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-title">自定义 OpenAI 兼容端点</div>
								{customProviders.length > 0 && (
									<div className="custom-saved-list">
										{customProviders.map((cp) => (
											<div key={cp.providerId} className="custom-saved-row">
												<div className="custom-saved-info">
													<strong>
														{cp.name || cp.providerId}
														{cp.supportsImages && <span className="vision-badge-pill">支持视觉</span>}
													</strong>
													<div className="muted-sm">
														{cp.modelId} · {cp.baseUrl}
													</div>
													{cp.discoveredModels && cp.discoveredModels.length > 0 && (
														<div
															className="provider-models-strip is-compact"
															data-testid={`discovered-models-strip-${cp.providerId}`}
														>
															<span className="provider-models-label">
																已捕捉 {cp.discoveredModels.length} 个模型：
															</span>
															{cp.discoveredModels.slice(0, 6).map((dm) => (
																<span key={dm.id} className="provider-model-pill">
																	{dm.id}
																</span>
															))}
															{cp.discoveredModels.length > 6 && (
																<span className="provider-model-pill is-more">
																	+{cp.discoveredModels.length - 6}
																</span>
															)}
														</div>
													)}
												</div>
												<div className="custom-saved-actions">
													<button
														type="button"
														className="btn-secondary btn-xs"
														data-testid={`refresh-provider-models-${cp.providerId}`}
														disabled={refreshingProvider === cp.providerId}
														onClick={() =>
															void handleRefreshSingleProvider(cp.providerId, cp.name || cp.providerId)
														}
													>
														<RefreshIcon
															size={11}
															className={refreshingProvider === cp.providerId ? "is-spinning" : ""}
														/>
														<span>{refreshingProvider === cp.providerId ? "拉取中" : "刷新模型"}</span>
													</button>
													<button
														type="button"
														className="btn-danger-ghost btn-xs"
														onClick={() => void onDeleteKey(cp.providerId)}
													>
														<TrashIcon size={12} />
														<span>删除</span>
													</button>
												</div>
											</div>
										))}
									</div>
								)}
								<div className="custom-provider-box">
									<div className="settings-form-grid">
										<label className="field-block">
											<span>节点标识（英文 ID）</span>
											<input value={customId} onChange={(e) => setCustomId(e.target.value)} />
										</label>
										<label className="field-block">
											<span>显示名称</span>
											<input value={customName} onChange={(e) => setCustomName(e.target.value)} />
										</label>
										<label className="field-block">
											<span>Base URL</span>
											<input value={customBaseUrl} onChange={(e) => setCustomBaseUrl(e.target.value)} />
										</label>
										<label className="field-block">
											<span>Model ID</span>
											<div className="custom-model-input-row">
												<input value={customModelId} onChange={(e) => setCustomModelId(e.target.value)} />
												<button
													type="button"
													className="btn-secondary btn-xs"
													data-testid="probe-custom-models-btn"
													disabled={refreshingProvider === "__probe_custom__"}
													onClick={() => void handleProbeCustomModels()}
													title="立即请求该端点的 /models 接口获取真实可用模型"
												>
													<RefreshIcon
														size={11}
														className={refreshingProvider === "__probe_custom__" ? "is-spinning" : ""}
													/>
													<span>{refreshingProvider === "__probe_custom__" ? "拉取中" : "拉取列表"}</span>
												</button>
											</div>
										</label>
										<label className="field-block">
											<span>API Key</span>
											<input
												type="password"
												placeholder="sk-..."
												value={customKey}
												onChange={(e) => setCustomKey(e.target.value)}
											/>
										</label>
									</div>
									<div className="settings-checkbox-pair">
										<label className="rts-checkbox-row settings-vision-toggle">
											<input
												type="checkbox"
												checked={customSupportsImages}
												onChange={(e) => setCustomSupportsImages(e.target.checked)}
											/>
											<span>支持图片视觉输入（Vision / 多模态）</span>
										</label>
										<label className="rts-checkbox-row settings-vision-toggle">
											<input
												type="checkbox"
												checked={customReasoning}
												onChange={(e) => setCustomReasoning(e.target.checked)}
											/>
											<span>支持深度思考 / 推理（Reasoning / Thinking）</span>
										</label>
									</div>
									{customProbedModels.length > 0 && (
										<div className="custom-probe-chips" data-testid="custom-probe-chips">
											{customProbedModels.slice(0, 12).map((pm) => (
												<button
													key={`probe-${pm.id}`}
													type="button"
													className={`custom-probe-chip ${customModelId.trim() === pm.id ? "is-selected" : ""}`}
													onClick={() => {
														setCustomModelId(pm.id);
														setCustomSupportsImages(Boolean(pm.supportsImages));
														setCustomReasoning(Boolean(pm.reasoning));
													}}
												>
													{pm.id}
												</button>
											))}
										</div>
									)}
									<div className="custom-provider-actions">
										<button type="button" className="btn-mono-primary btn-sm" onClick={() => void handleSaveCustom()}>
											加密保存自定义节点
										</button>
										<span className="muted-sm">保险箱位置：{dataDir}</span>
									</div>
								</div>
							</div>
						</>
					)}

					{activeTab === "permissions" && (
						<>
							<div className="setting-group">
								<div className="setting-group-title">新建对话默认工具权限（5 档安全闸门）</div>
								<div className="choice-stack">
									{PERMISSION_TIERS.map((tier) => {
										const selected = preferences.defaultPermissionLevel === tier.id;
										return (
											<button
												key={tier.id}
												type="button"
												className={`choice-card ${selected ? "is-selected" : ""}`}
												onClick={() => void savePref({ defaultPermissionLevel: tier.id })}
											>
												<div className="choice-card-top">
													<span className="choice-radio">{selected && <span className="choice-radio-dot" />}</span>
													<strong>{tier.title}</strong>
													<span className="choice-badge">{tier.badge}</span>
													<span className="choice-caps">
														{tier.allows.map((a) => (
															<span key={a} className="cap-chip">
																{a}
															</span>
														))}
													</span>
												</div>
												<div className="choice-card-desc">{tier.summary}</div>
											</button>
										);
									})}
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-title">默认项目工作区隔离方式</div>
								<div className="choice-card-grid">
									<button
										type="button"
										className={`choice-card ${preferences.defaultSandboxMode === "auto" ? "is-selected" : ""}`}
										onClick={() => void savePref({ defaultSandboxMode: "auto" })}
									>
										<div className="choice-card-top">
											<span className="choice-radio">
												{preferences.defaultSandboxMode === "auto" && <span className="choice-radio-dot" />}
											</span>
											<strong>原地直改 + 安全回退（默认）</strong>
										</div>
										<div className="choice-card-desc">
											新项目会话直接写入当前项目目录，每轮记录文件前后快照，随时可一键安全回退。
										</div>
									</button>

									<button
										type="button"
										className={`choice-card ${preferences.defaultSandboxMode === "worktree" ? "is-selected" : ""}`}
										onClick={() => void savePref({ defaultSandboxMode: "worktree" })}
									>
										<div className="choice-card-top">
											<span className="choice-radio">
												{preferences.defaultSandboxMode === "worktree" && <span className="choice-radio-dot" />}
											</span>
											<strong>影分身隔离副本</strong>
										</div>
										<div className="choice-card-desc">先在独立工作副本生成与修改，查看对比和验证结果后再显式写回原项目。</div>
									</button>

									<button
										type="button"
										className={`choice-card ${preferences.defaultSandboxMode === "direct" ? "is-selected" : ""}`}
										onClick={() => void savePref({ defaultSandboxMode: "direct" })}
									>
										<div className="choice-card-top">
											<span className="choice-radio">
												{preferences.defaultSandboxMode === "direct" && <span className="choice-radio-dot" />}
											</span>
											<strong>显式原地直改</strong>
										</div>
										<div className="choice-card-desc">始终直接在打开的项目文件夹读写，保留每轮安全回退检查点。</div>
									</button>
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-head-row">
									<div className="setting-group-title">已保存的命令放行规则</div>
									{workspaces.length > 0 && (
										<select
											className="rule-ws-select"
											value={selectedRuleWsId}
											onChange={(e) => setSelectedRuleWsId(e.target.value)}
											aria-label="选择项目查看放行规则"
										>
											{workspaces.map((ws) => (
												<option key={ws.workspaceId} value={ws.workspaceId}>
													{ws.name}
												</option>
											))}
										</select>
									)}
								</div>
								{workspaces.length === 0 ? (
									<div className="rule-empty-hint">请先挂载项目文件夹，再管理该项目的作用域命令白名单。</div>
								) : rulesLoading ? (
									<div className="rule-empty-hint">正在加载命令放行规则…</div>
								) : approvalRules.length === 0 ? (
									<div className="rule-empty-hint">
										暂无已保存的命令白名单；审批终端命令时选择「本会话允许」或「工作区允许」后会显示在此处。
									</div>
								) : (
									approvalRules.map((rule) => (
										<div key={rule.ruleId} className="setting-row rule-item-row">
											<div className="setting-row-copy rule-item-copy">
												<div className="rule-item-head">
													<code className="rule-cmd-code">{rule.commandPattern}</code>
													<span className="rule-scope-pill">
														{rule.scope === "workspace" ? "工作区生效" : "当前会话"}
													</span>
												</div>
												<span className="rule-meta-line" title={rule.workingDir}>
													{rule.permissionLevel} · {rule.sandboxMode === "worktree" ? "影分身" : "原目录"} · 已自动放行{" "}
													{rule.useCount} 次 · {rule.workingDir}
												</span>
											</div>
											<button
												type="button"
												className="btn-danger-ghost btn-sm"
												disabled={revokingRuleId === rule.ruleId}
												onClick={() => void handleRevokeRule(rule.ruleId)}
											>
												{revokingRuleId === rule.ruleId ? "撤销中…" : "撤销"}
											</button>
										</div>
									))
								)}
							</div>

							<div className="setting-group">
								<div className="setting-group-title">底层安全护栏</div>
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>工作区符号链接边界保护</strong>
										<span>所有读写与本地打开请求强制限制在当前会话工作目录及其挂载根目录内。</span>
									</div>
									<span className="pill-ok">始终开启</span>
								</div>
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>毁灭性系统指令拦截</strong>
										<span>即使开启“全权接管”，也始终拦截盘符格式化、分区清理、关机及注册表删除。</span>
									</div>
									<span className="pill-ok">始终开启</span>
								</div>
							</div>
						</>
					)}

					{activeTab === "projects" && (
						<>
							<div className="setting-group">
								<div className="setting-group-title">项目分类标签管理</div>
								<div className="category-chip-list">
									{preferences.projectCategories.map((cat) => (
										<span key={cat} className="cat-manage-chip">
											<span>{cat}</span>
											{preferences.projectCategories.length > 1 && (
												<button
													type="button"
													className="cat-manage-del"
													onClick={() => handleRemoveCategory(cat)}
													title={`删除分类 ${cat}`}
												>
													×
												</button>
											)}
										</span>
									))}
								</div>
								<div className="category-add-row">
									<input
										type="text"
										placeholder="输入新分类名称（如：前端项目 / 客户交付）…"
										value={newCategoryName}
										onChange={(e) => setNewCategoryName(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter") {
												e.preventDefault();
												handleAddCategory();
											}
										}}
									/>
									<button
										type="button"
										className="btn-mono-primary btn-sm"
										disabled={!newCategoryName.trim()}
										onClick={handleAddCategory}
									>
										<PlusIcon size={13} />
										<span>添加分类</span>
									</button>
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-head">
									<div className="setting-group-title">已挂载本地项目（{workspaces.length}）</div>
									<button type="button" className="btn-secondary btn-xs" onClick={onPickWorkspace}>
										<PlusIcon size={12} />
										<span>挂载新项目</span>
									</button>
								</div>

								{workspaces.length === 0 ? (
									<div className="settings-empty-box">暂无挂载项目，点击右上「挂载新项目」选中电脑文件夹即可。</div>
								) : (
									<div className="project-manage-list">
										{workspaces.map((ws) => {
											const wsMeta = preferences.workspaceMeta[ws.workspaceId];
											const currentCat = resolveWorkspaceCategory(ws, wsMeta);
											const count = threads.filter((t) => t.workspaceId === ws.workspaceId).length;
											const armed = confirmDeleteWsId === ws.workspaceId;
											return (
												<div key={ws.workspaceId} className="project-manage-row">
													<div className="project-manage-info">
														<div className="project-manage-title">
															<strong>{ws.name}</strong>
															<span className="ws-kind">{ws.kind === "git" ? "Git 仓库" : "普通目录"}</span>
															<span className="muted-sm">{count} 个会话</span>
														</div>
														<div className="project-manage-path">{ws.rootPath}</div>
													</div>
													<div className="project-manage-actions">
														<select
															className="setting-select setting-select-sm"
															value={currentCat}
															onChange={(e) =>
																updateWorkspaceMeta(
																	ws.workspaceId,
																	{ category: e.target.value },
																	`已将「${ws.name}」归类到 ${e.target.value}`,
																)
															}
														>
															{Array.from(new Set([...preferences.projectCategories, currentCat])).map((cat) => (
																<option key={cat} value={cat}>
																	{cat}
																</option>
															))}
														</select>
														<button
															type="button"
															className={`btn-secondary btn-xs ${wsMeta?.pinned ? "is-active-pin" : ""}`}
															onClick={() =>
																updateWorkspaceMeta(ws.workspaceId, { pinned: !wsMeta?.pinned })
															}
															title={wsMeta?.pinned ? "取消置顶" : "置顶此项目"}
														>
															<PinIcon size={12} />
															<span>{wsMeta?.pinned ? "已置顶" : "置顶"}</span>
														</button>
														<button
															type="button"
															className="btn-secondary btn-xs"
															onClick={() =>
																void desktopApi
																	.openFolder({ kind: "workspace", workspaceId: ws.workspaceId })
																	.catch((err) =>
																		setStatusMsg({
																			kind: "err",
																			text: err instanceof Error ? err.message : String(err),
																		}),
																	)
															}
														>
															<FolderIcon size={12} />
															<span>打开目录</span>
														</button>
														<button
															type="button"
															className={`btn-danger-ghost btn-xs ${armed ? "is-armed" : ""}`}
															onClick={() => {
																if (armed) {
																	setConfirmDeleteWsId(null);
																	void onDeleteWorkspace(ws.workspaceId).then(() =>
																		flashSaved(`已移除项目挂载「${ws.name}」（原文件夹不受影响）`),
																	);
																} else {
																	setConfirmDeleteWsId(ws.workspaceId);
																}
															}}
															title="仅移除工作台挂载记录并清理副本，不删除你电脑里的原文件夹"
														>
															<TrashIcon size={12} />
															<span>{armed ? "确认移除?" : "移除"}</span>
														</button>
													</div>
												</div>
											);
										})}
									</div>
								)}
							</div>
						</>
					)}

					{activeTab === "ecosystem" && (
						<EcosystemTab
							workspaces={workspaces}
							activeWorkspaceId={activeThread?.workspaceId}
							preferences={preferences}
							onSavePreferences={onSavePreferences}
							onStatusMsg={setStatusMsg}
						/>
					)}

					{activeTab === "agents" && (
						<>
							<div className="setting-group">
								<div className="setting-group-title">新建会话默认推进模式</div>
								<div className="choice-card-grid">
									{STRATEGY_CARDS.map((card) => {
										const selected = preferences.defaultStrategy === card.id;
										return (
											<button
												key={card.id}
												type="button"
												className={`choice-card ${selected ? "is-selected" : ""}`}
												onClick={() => void savePref({ defaultStrategy: card.id })}
											>
												<div className="choice-card-top">
													<span className="choice-radio">{selected && <span className="choice-radio-dot" />}</span>
													<strong>{card.title}</strong>
													<span className="choice-badge">{card.tag}</span>
												</div>
												<div className="choice-card-desc">{card.desc}</div>
											</button>
										);
									})}
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>最大并发子代理数量</strong>
										<span>同时允许并行侦察或审查的子代理上限，修改后实时同步到本地内核并发闸门。</span>
									</div>
									<div className="segmented-control" role="group" aria-label="子代理并发上限">
										{[1, 2, 3, 4, 5].map((num) => (
											<button
												key={num}
												type="button"
												className={`seg-btn ${preferences.maxConcurrentSubagents === num ? "is-active" : ""}`}
												onClick={() => {
													void savePref(
														{ maxConcurrentSubagents: num },
														`已同步内核并发上限为 ${num} 个子代理`,
													).then(() =>
														desktopApi.getRuntimeSettings().then(setRuntimeSettings).catch(() => {}),
													);
												}}
											>
												{num}
											</button>
										))}
									</div>
								</div>

								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>上下文与 KV 前缀缓存协同规则</strong>
										<span>主代理使用固定不变的系统提示词与工具顺序；子代理运行在独立只读上下文中，不污染主线缓存前缀。</span>
									</div>
									<span className="pill-ok">已启用</span>
								</div>
							</div>

							<div className="setting-group settings-live-status-card" data-testid="agents-live-runtime-card">
								<div className="setting-group-head-row">
									<div className="setting-group-title">当前内核实时生效状态</div>
									{activeThread && onUpdateActiveThreadConfig && (
										<button
											type="button"
											className="btn-secondary btn-xs"
											data-testid="agents-sync-active-thread-btn"
											disabled={syncingThread || activeThread.status === "running"}
											onClick={() => {
												setSyncingThread(true);
												const subResolved = resolveConfiguredSubModelSelection({
													preferences,
													presets,
													authStatus,
													vaultSummary,
													fallback: {
														providerId: activeThread.mainProviderId,
														modelId: activeThread.mainModelId,
													},
												});
												const redResolved = resolveConfiguredRedModelSelection({
													preferences,
													presets,
													authStatus,
													vaultSummary,
												});
												void onUpdateActiveThreadConfig({
													strategy: preferences.defaultStrategy,
													subProviderId: subResolved.providerId,
													subModelId: subResolved.modelId,
													...(preferences.defaultThinkingLevel
														? { thinkingLevel: preferences.defaultThinkingLevel }
														: {}),
													redProviderId: redResolved ? redResolved.providerId : null,
													redModelId: redResolved ? redResolved.modelId : null,
													redThinkingLevel: preferences.defaultRedThinkingLevel ?? null,
												})
													.then(() => flashSaved("已将默认策略、子代理与红队模型同步到当前会话"))
													.catch((err) =>
														setStatusMsg({
															kind: "err",
															text: `同步失败：${err instanceof Error ? err.message : String(err)}`,
														}),
													)
													.finally(() => setSyncingThread(false));
											}}
										>
											{syncingThread ? "同步中…" : "立即同步策略与模型到当前会话"}
										</button>
									)}
								</div>
								<div className="settings-live-grid">
									<div className="settings-live-metric">
										<span>内核子代理并发上限</span>
										<strong>{runtimeSettings?.maxConcurrentSubagents ?? preferences.maxConcurrentSubagents} 路并行</strong>
									</div>
									<div className="settings-live-metric">
										<span>运行中子代理</span>
										<strong>{runtimeSettings?.activeSubagentsCount ?? 0} 个活跃</strong>
									</div>
									<div className="settings-live-metric">
										<span>当前会话调度模式</span>
										<strong>
											{activeThread
												? activeThread.strategy === "only"
													? "Only（禁用子代理工具）"
													: activeThread.strategy === "ultra"
														? "Ultra（积极并行）"
														: "Auto（按需派发）"
												: "暂无活跃会话"}
										</strong>
									</div>
									<div className="settings-live-metric">
										<span>当前会话红方模型</span>
										<strong>
											{activeThread
												? activeThread.redModelId
													? `${activeThread.redProviderId} / ${activeThread.redModelId}`
													: preferences.defaultRedModelId
														? `${preferences.defaultRedProviderId} / ${preferences.defaultRedModelId}`
														: `跟随主模型 (${activeThread.mainModelId})`
												: "—"}
										</strong>
									</div>
								</div>
							</div>
						</>
					)}

					{activeTab === "cache" && (
						<>
							<div className="stats-card-grid">
								<div className="stat-card">
									<div className="stat-label">累计提示词缓存命中率</div>
									<div className="stat-value is-good">{aggregateStats.cacheHitPct.toFixed(1)}%</div>
									<div className="stat-sub">
										读缓存 {aggregateStats.cacheReadTokens.toLocaleString()} · 新输入{" "}
										{aggregateStats.inputTokens.toLocaleString()}
									</div>
								</div>

								<div className="stat-card">
									<div className="stat-label">平均模型输出速率</div>
									<div className="stat-value">
										{aggregateStats.avgTps > 0 ? formatTokPerSec(aggregateStats.avgTps) : "暂无采样"}
									</div>
									<div className="stat-sub">总输出 {aggregateStats.outputTokens.toLocaleString()} tokens</div>
								</div>

								<div className="stat-card">
									<div className="stat-label">累计模型推理耗时</div>
									<div className="stat-value">
										{aggregateStats.totalDurationMs > 0
											? formatDurationMs(aggregateStats.totalDurationMs)
											: "0.0s"}
									</div>
									<div className="stat-sub">共统计 {threads.length} 个会话</div>
								</div>

								<div className="stat-card">
									<div className="stat-label">累计模型花费</div>
									<div className="stat-value">
										{formatCostWithCny(aggregateStats.totalCostUsd) || `$${aggregateStats.totalCostUsd.toFixed(4)}`}
									</div>
									<div className="stat-sub">已按人民币参考汇率折算 · 含跨会话累计账单</div>
								</div>
							</div>

							{activeThread && (
								<div className="setting-group">
									<div className="setting-group-title">当前会话明细（{activeThread.title}）</div>
									<div className="setting-row">
										<div className="setting-row-copy">
											<strong>模型与缓存命中</strong>
											<span>
												{activeThread.mainModelId} · 用户提问 {activeThread.usage.userTurns ?? 0} 轮 · 推理{" "}
												{activeThread.usage.assistantSteps ?? activeThread.usage.turns} 步 · 缓存命中{" "}
												{activeThread.usage.cacheHitPct.toFixed(1)}%
											</span>
										</div>
										<span className="muted-sm">
											{(activeThread.usage.avgTokensPerSec ?? 0) > 0
												? formatTokPerSec(activeThread.usage.avgTokensPerSec ?? 0)
												: "待统计"}
										</span>
									</div>
									{activeThread.usage.usageBreakdown && (
										<div className="settings-live-grid" data-testid="cache-usage-breakdown-grid">
											{(
												[
													{ key: "main", label: "主对话" },
													{ key: "subagents", label: "子代理侦察" },
													{ key: "redCritic", label: "红方审阅" },
													{ key: "visionBridge", label: "视觉桥接" },
												] as const
											).map(({ key, label }) => {
												const bucket = activeThread.usage.usageBreakdown![key];
												return (
													<div key={key} className="settings-live-metric">
														<span>{label}</span>
														<strong>{bucket.totalTokens.toLocaleString()} tokens</strong>
														<span className="muted-sm">
															{formatCostWithCny(bucket.costUsd, 7.2, {
																hasTokens: bucket.totalTokens > 0,
																costStatus: bucket.costStatus,
															}) || `$${bucket.costUsd.toFixed(4)}`}
														</span>
													</div>
												);
											})}
										</div>
									)}
								</div>
							)}

							<div className="setting-group">
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>本地数据与数据库目录</strong>
										<span>保存会话记录、隔离影分身目录与 DPAPI 加密保险箱：{dataDir}</span>
									</div>
									<button
										type="button"
										className="btn-secondary btn-sm"
										onClick={() =>
											void desktopApi.openFolder({ kind: "dataDir" }).catch((err) =>
												setStatusMsg({
													kind: "err",
													text: err instanceof Error ? err.message : String(err),
												}),
											)
										}
									>
										<FolderIcon size={13} />
										<span>打开目录</span>
									</button>
								</div>
							</div>
						</>
					)}

					{activeTab === "about" && (
						<>
							<div className="setting-group">
								<div className="setting-group-title">桌面端快捷键</div>
								<div className="shortcut-table">
									<div className="shortcut-row">
										<span>发送需求 / 运行中插话调整</span>
										<kbd className="kbd-pill">
											{preferences.sendKeyMode === "ctrl-enter" ? "Ctrl + Enter" : "Enter"}
										</kbd>
									</div>
									<div className="shortcut-row">
										<span>输入框换行</span>
										<kbd className="kbd-pill">
											{preferences.sendKeyMode === "ctrl-enter" ? "Enter" : "Shift + Enter"}
										</kbd>
									</div>
									<div className="shortcut-row">
										<span>打开或关闭设置面板</span>
										<kbd className="kbd-pill">Ctrl + ,</kbd>
									</div>
									<div className="shortcut-row">
										<span>展开或收起右侧工作台</span>
										<kbd className="kbd-pill">Ctrl + B</kbd>
									</div>
									<div className="shortcut-row">
										<span>重命名左侧会话标题</span>
										<kbd className="kbd-pill">双击标题或点铅笔</kbd>
									</div>
								</div>
							</div>

							<div className="setting-group">
								<div className="setting-group-title">版本与运行环境</div>
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong data-testid="about-app-version">
											RTS-Agent OS Desktop · v{appVersion || "0.1.0-beta.1"}
										</strong>
										<span>
											Electron {electronMajor ?? 45} · Kernel Node {kernelNodeMajor ?? 24}
											{appCommit ? ` · ${appCommit.slice(0, 7)}` : ""} · 本地数据目录：{dataDir}
										</span>
									</div>
									<button
										type="button"
										className="btn-secondary btn-sm"
										onClick={() =>
											void desktopApi.openFolder({ kind: "dataDir" }).catch((err) =>
												setStatusMsg({
													kind: "err",
													text: err instanceof Error ? err.message : String(err),
												}),
											)
										}
									>
										<FolderIcon size={13} />
										<span>打开目录</span>
									</button>
								</div>
								<div className="setting-row">
									<div className="setting-row-copy">
										<strong>后续演进阶段</strong>
										<span>M2：RTS 多智能体战术沙盘与迷雾预算控制 · M3：跨会话观察与用户技能自动提炼。</span>
									</div>
									<span className="pill-muted">规划中</span>
								</div>
							</div>
						</>
					)}
				</div>
			</section>
		</div>
	);
}
