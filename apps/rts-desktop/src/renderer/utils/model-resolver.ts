import type {
	DesktopPreferences,
	ProviderAuthStatus,
	ProviderPreset,
	VaultProviderSummary,
} from "../types.ts";

export interface AvailableModelOption {
	providerId: string;
	modelId: string;
	providerName: string;
	label: string;
	supportsImages: boolean;
	reasoning: boolean;
	isCustom: boolean;
	isDiscovered?: boolean;
	/** Has either synced runtime/env key OR a locally saved Vault secret. */
	configured: boolean;
	/** Credential is active in the local kernel right now. */
	synced: boolean;
	/** Vault holds an encrypted secret, but kernel sync did not report a runtime key yet. */
	hasSavedKeyNotSynced: boolean;
}

export interface ResolvedModelSelection {
	providerId: string;
	modelId: string;
	configured: boolean;
	synced: boolean;
	hasSavedKeyNotSynced: boolean;
}

export function buildAvailableModelCatalog(
	presets: readonly ProviderPreset[],
	authStatus: readonly ProviderAuthStatus[],
	vaultSummary: readonly VaultProviderSummary[],
): AvailableModelOption[] {
	const authMap = new Map(authStatus.map((s) => [s.providerId, s]));
	const vaultMap = new Map(vaultSummary.map((v) => [v.providerId, v]));
	const options: AvailableModelOption[] = [];
	const seen = new Set<string>();

	const pushEntry = (item: AvailableModelOption) => {
		const key = `${item.providerId}::${item.modelId}`;
		if (seen.has(key)) return;
		seen.add(key);
		options.push(item);
	};

	for (const p of presets) {
		const auth = authMap.get(p.id);
		const vt = vaultMap.get(p.id);
		const synced = Boolean(auth?.hasRuntimeKey || auth?.hasEnvKey);
		const hasVault = Boolean(vt?.hasSavedKey);
		for (const m of p.models) {
			pushEntry({
				providerId: p.id,
				modelId: m.id,
				providerName: p.name,
				label: `${p.name} · ${m.id}`,
				supportsImages: Array.isArray(m.input) ? m.input.includes("image") : false,
				reasoning: Boolean(m.reasoning),
				isCustom: false,
				isDiscovered: false,
				configured: synced || hasVault,
				synced,
				hasSavedKeyNotSynced: hasVault && !synced,
			});
		}
		for (const dm of vt?.discoveredModels ?? []) {
			if (!dm?.id) continue;
			pushEntry({
				providerId: p.id,
				modelId: dm.id,
				providerName: p.name,
				label: `${p.name} · ${dm.id}`,
				supportsImages: Boolean(dm.supportsImages),
				reasoning: Boolean(dm.reasoning),
				isCustom: false,
				isDiscovered: true,
				configured: synced || hasVault,
				synced,
				hasSavedKeyNotSynced: hasVault && !synced,
			});
		}
	}

	for (const v of vaultSummary) {
		if (!v.isCustom) continue;
		const auth = authMap.get(v.providerId);
		const synced = Boolean(auth?.hasRuntimeKey || auth?.hasEnvKey);
		const hasVault = Boolean(v.hasSavedKey);
		const displayName = v.name?.trim() || v.providerId;
		if (v.modelId) {
			pushEntry({
				providerId: v.providerId,
				modelId: v.modelId,
				providerName: displayName,
				label: `${displayName} · ${v.modelId}`,
				supportsImages: Boolean(v.supportsImages),
				reasoning: Boolean(v.reasoning),
				isCustom: true,
				isDiscovered: false,
				configured: synced || hasVault,
				synced,
				hasSavedKeyNotSynced: hasVault && !synced,
			});
		}
		for (const dm of v.discoveredModels ?? []) {
			if (!dm?.id) continue;
			pushEntry({
				providerId: v.providerId,
				modelId: dm.id,
				providerName: displayName,
				label: `${displayName} · ${dm.id}`,
				supportsImages: Boolean(dm.supportsImages ?? v.supportsImages),
				reasoning: Boolean(dm.reasoning ?? v.reasoning),
				isCustom: true,
				isDiscovered: true,
				configured: synced || hasVault,
				synced,
				hasSavedKeyNotSynced: hasVault && !synced,
			});
		}
	}

	return options;
}

export function resolveDefaultModelSelection(params: {
	explicit?: { providerId?: string; modelId?: string };
	preferProviderId?: string;
	recentSuccess?: { providerId?: string; modelId?: string };
	preferences: Pick<DesktopPreferences, "defaultMainProviderId" | "defaultMainModelId" | "lastUsedProviderId" | "lastUsedModelId">;
	presets: readonly ProviderPreset[];
	authStatus: readonly ProviderAuthStatus[];
	vaultSummary: readonly VaultProviderSummary[];
	requireImages?: boolean;
}): ResolvedModelSelection {
	const catalog = buildAvailableModelCatalog(params.presets, params.authStatus, params.vaultSummary);
	const compatible = (opt: AvailableModelOption) => !params.requireImages || opt.supportsImages;
	const findExact = (providerId?: string, modelId?: string) => {
		const pid = providerId?.trim();
		const mid = modelId?.trim();
		if (!pid || !mid) return undefined;
		return catalog.find((opt) => opt.providerId === pid && opt.modelId === mid);
	};

	const toResult = (opt: AvailableModelOption): ResolvedModelSelection => ({
		providerId: opt.providerId,
		modelId: opt.modelId,
		configured: opt.configured,
		synced: opt.synced,
		hasSavedKeyNotSynced: opt.hasSavedKeyNotSynced,
	});

	if (params.preferProviderId?.trim()) {
		const preferredSynced = catalog.find(
			(opt) => opt.providerId === params.preferProviderId!.trim() && opt.synced && compatible(opt),
		);
		if (preferredSynced) return toResult(preferredSynced);
		const preferredAny = catalog.find(
			(opt) => opt.providerId === params.preferProviderId!.trim() && compatible(opt),
		);
		if (preferredAny) return toResult(preferredAny);
	}

	const explicitMatch = findExact(params.explicit?.providerId, params.explicit?.modelId);
	if (explicitMatch && explicitMatch.synced && compatible(explicitMatch)) {
		return toResult(explicitMatch);
	}

	const recentPid = params.recentSuccess?.providerId ?? params.preferences.lastUsedProviderId;
	const recentMid = params.recentSuccess?.modelId ?? params.preferences.lastUsedModelId;
	const recentMatch = findExact(recentPid, recentMid);
	if (recentMatch && recentMatch.synced && compatible(recentMatch)) {
		return toResult(recentMatch);
	}

	const prefMatch = findExact(params.preferences.defaultMainProviderId, params.preferences.defaultMainModelId);
	if (prefMatch && prefMatch.synced && compatible(prefMatch)) {
		return toResult(prefMatch);
	}

	const firstSynced = catalog.find((opt) => opt.synced && compatible(opt));
	if (firstSynced) {
		return toResult(firstSynced);
	}

	const firstVaultUnsynced = catalog.find((opt) => opt.configured && compatible(opt));
	if (firstVaultUnsynced) {
		return toResult(firstVaultUnsynced);
	}

	if (explicitMatch) return toResult(explicitMatch);
	if (prefMatch) return toResult(prefMatch);
	if (catalog[0]) return toResult(catalog[0]);

	return {
		providerId: params.preferences.defaultMainProviderId || "deepseek",
		modelId: params.preferences.defaultMainModelId || "deepseek-chat",
		configured: false,
		synced: false,
		hasSavedKeyNotSynced: false,
	};
}

export function resolveConfiguredSubModelSelection(params: {
	preferences: Pick<DesktopPreferences, "defaultSubProviderId" | "defaultSubModelId">;
	presets: readonly ProviderPreset[];
	authStatus: readonly ProviderAuthStatus[];
	vaultSummary: readonly VaultProviderSummary[];
	fallback: { providerId: string; modelId: string };
}): { providerId: string; modelId: string } {
	const subPid = params.preferences.defaultSubProviderId?.trim();
	const subMid = params.preferences.defaultSubModelId?.trim();
	if (!subPid || !subMid) {
		return params.fallback;
	}
	const catalog = buildAvailableModelCatalog(params.presets, params.authStatus, params.vaultSummary);
	const exact = catalog.find((opt) => opt.providerId === subPid && opt.modelId === subMid);
	if (exact && (exact.synced || exact.configured)) {
		return { providerId: exact.providerId, modelId: exact.modelId };
	}
	return params.fallback;
}

export function resolveConfiguredRedModelSelection(params: {
	preferences: Pick<DesktopPreferences, "defaultRedProviderId" | "defaultRedModelId">;
	presets: readonly ProviderPreset[];
	authStatus: readonly ProviderAuthStatus[];
	vaultSummary: readonly VaultProviderSummary[];
}): { providerId: string; modelId: string } | undefined {
	const redPid = params.preferences.defaultRedProviderId?.trim();
	const redMid = params.preferences.defaultRedModelId?.trim();
	if (!redPid || !redMid) return undefined;
	const catalog = buildAvailableModelCatalog(params.presets, params.authStatus, params.vaultSummary);
	const exact = catalog.find((opt) => opt.providerId === redPid && opt.modelId === redMid);
	if (exact && (exact.synced || exact.configured)) {
		return { providerId: exact.providerId, modelId: exact.modelId };
	}
	return undefined;
}

export function resolveConfiguredVisionBridgeLabel(params: {
	preferences: Pick<DesktopPreferences, "visionBridgeEnabled" | "visionProviderId" | "visionModelId">;
	presets: readonly ProviderPreset[];
	authStatus: readonly ProviderAuthStatus[];
	vaultSummary: readonly VaultProviderSummary[];
}): string | null {
	if (params.preferences.visionBridgeEnabled === false) return null;
	const catalog = buildAvailableModelCatalog(params.presets, params.authStatus, params.vaultSummary);
	const explicitPid = params.preferences.visionProviderId?.trim();
	const explicitMid = params.preferences.visionModelId?.trim();
	if (explicitPid && explicitMid) {
		const exact = catalog.find(
			(opt) => opt.providerId === explicitPid && opt.modelId === explicitMid && opt.configured,
		);
		if (exact) return `${exact.providerId}/${exact.modelId}`;
	}
	const priorityOrder = ["zhipu", "dashscope", "volcano-ark", "google", "openai", "anthropic"];
	const sorted = catalog
		.filter((opt) => opt.configured && opt.supportsImages)
		.sort((a, b) => {
			const ia = priorityOrder.indexOf(a.providerId);
			const ib = priorityOrder.indexOf(b.providerId);
			const pa = ia === -1 ? 99 : ia;
			const pb = ib === -1 ? 99 : ib;
			return pa - pb;
		});
	return sorted[0] ? `${sorted[0].providerId}/${sorted[0].modelId}` : null;
}

export const ALL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
export type SelectableThinkingLevel = (typeof ALL_THINKING_LEVELS)[number];

export const THINKING_DEPTH_SHORT_LABELS: Record<SelectableThinkingLevel, string> = {
	off: "关闭思考",
	minimal: "极简",
	low: "轻度",
	medium: "均衡",
	high: "深度",
	xhigh: "极限深思",
};

export function resolveSelectableThinkingLevels(params: {
	backendLevels?: readonly string[];
	supportsReasoning?: boolean;
}): SelectableThinkingLevel[] {
	const raw = (params.backendLevels ?? []).filter((lvl): lvl is SelectableThinkingLevel =>
		(ALL_THINKING_LEVELS as readonly string[]).includes(lvl),
	);
	if (raw.length > 1) return raw;
	if (params.supportsReasoning) {
		return [...ALL_THINKING_LEVELS];
	}
	return raw.length > 0 ? raw : ["off"];
}
