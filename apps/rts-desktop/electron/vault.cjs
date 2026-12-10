const fs = require("node:fs");
const path = require("node:path");
const { safeStorage } = require("electron");
const { BUILTIN_DEFAULT_URLS, sanitizeDiscoveredModels } = require("./model-discovery.cjs");

const BUILTIN_IDS = new Set(["deepseek", "zhipu", "dashscope", "moonshot", "volcano-ark", "openai", "anthropic", "google"]);

function ensureDir(dirPath) {
	fs.mkdirSync(dirPath, { recursive: true });
}

function writeTextAtomic(filePath, text) {
	ensureDir(path.dirname(filePath));
	const tmpPath = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(tmpPath, text, "utf8");
	fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath, data) {
	writeTextAtomic(filePath, JSON.stringify(data, null, 2));
}

function readVaultRawSnapshot(vaultFile) {
	return fs.existsSync(vaultFile) ? fs.readFileSync(vaultFile, "utf8") : null;
}

function restoreVaultSnapshot(vaultFile, snapshotText) {
	if (snapshotText === null || snapshotText === undefined) {
		if (fs.existsSync(vaultFile)) {
			fs.unlinkSync(vaultFile);
		}
		return;
	}
	writeTextAtomic(vaultFile, snapshotText);
}

function normalizeEndpoint(rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return "";
	return rawUrl.trim().replace(/\/+$/, "").toLowerCase();
}

function backupCorruptVault(vaultFile) {
	try {
		if (!fs.existsSync(vaultFile)) return;
		const backupPath = `${vaultFile}.corrupt.${Date.now()}.json`;
		fs.copyFileSync(vaultFile, backupPath);
	} catch {
		// Best-effort backup
	}
}

function readVaultRaw(vaultFile) {
	if (!fs.existsSync(vaultFile)) {
		return { version: 1, providers: {} };
	}
	try {
		const raw = fs.readFileSync(vaultFile, "utf8").trim();
		if (!raw) return { version: 1, providers: {} };
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || typeof parsed.providers !== "object") {
			backupCorruptVault(vaultFile);
			return { version: 1, providers: {} };
		}
		return { version: 1, providers: parsed.providers };
	} catch {
		backupCorruptVault(vaultFile);
		return { version: 1, providers: {} };
	}
}

function assertDpapiAvailable() {
	if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
		throw new Error("OS credential encryption (DPAPI / safeStorage) is unavailable; refusing to store plaintext API keys.");
	}
}

function decryptSecret(base64Cipher) {
	assertDpapiAvailable();
	const buf = Buffer.from(base64Cipher, "base64");
	return safeStorage.decryptString(buf);
}

function encryptSecret(plaintext) {
	assertDpapiAvailable();
	const trimmed = String(plaintext ?? "").trim();
	if (!trimmed) {
		throw new Error("API key must not be empty");
	}
	return safeStorage.encryptString(trimmed).toString("base64");
}

function loadDecryptedProviders(vaultFile) {
	const vault = readVaultRaw(vaultFile);
	const out = [];
	const decryptErrors = [];
	for (const [providerId, entry] of Object.entries(vault.providers)) {
		if (!entry || typeof entry !== "object") continue;
		let apiKey;
		if (typeof entry.encryptedKeyBase64 === "string" && entry.encryptedKeyBase64.length > 0) {
			try {
				apiKey = decryptSecret(entry.encryptedKeyBase64);
			} catch (err) {
				const rawMsg = err instanceof Error ? err.message : String(err);
				decryptErrors.push({
					providerId,
					message: `密钥解密失败（可能由旧版不同应用目录加密，请重新保存一次即可永久生效）：${rawMsg}`,
				});
			}
		}
		const discoveredModels = sanitizeDiscoveredModels(entry.discoveredModels);
		out.push({
			providerId,
			apiKey,
			name: typeof entry.name === "string" ? entry.name : undefined,
			baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : undefined,
			modelId: typeof entry.modelId === "string" ? entry.modelId : undefined,
			reasoning: Boolean(entry.reasoning),
			supportsImages: Boolean(entry.supportsImages),
			...(discoveredModels.length > 0 ? { discoveredModels } : {}),
			...(typeof entry.modelsFetchedAt === "string" ? { modelsFetchedAt: entry.modelsFetchedAt } : {}),
			updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : undefined,
		});
	}
	return { entries: out, decryptErrors };
}

function saveProviderSecret(vaultFile, payload) {
	const providerId = String(payload?.providerId ?? "").trim();
	if (!providerId) {
		throw new Error("providerId is required");
	}
	const vault = readVaultRaw(vaultFile);
	const prev = vault.providers[providerId] ?? {};
	const nextBaseUrl =
		typeof payload.baseUrl === "string" && payload.baseUrl.trim() ? payload.baseUrl.trim() : prev.baseUrl;
	const hasFreshKey = typeof payload.apiKey === "string" && payload.apiKey.trim().length > 0;

	const defaultEndpoint = BUILTIN_DEFAULT_URLS[providerId] ?? "";
	const effectivePrevUrl = prev.baseUrl || defaultEndpoint;
	const effectiveNextUrl = nextBaseUrl || defaultEndpoint;

	// Bind stored secrets to endpoint identity (including implicit defaults & empty->explicit transitions).
	if (
		prev.encryptedKeyBase64 &&
		!hasFreshKey &&
		normalizeEndpoint(effectiveNextUrl) !== normalizeEndpoint(effectivePrevUrl)
	) {
		throw new Error("修改或新增接口地址 Base URL 时必须重新输入对应的 API 密钥，防止旧密钥发往新地址。");
	}

	const nextKey = hasFreshKey ? encryptSecret(payload.apiKey) : prev.encryptedKeyBase64;
	if (!nextKey) {
		throw new Error("API key is required");
	}

	const sameEndpoint = normalizeEndpoint(effectiveNextUrl) === normalizeEndpoint(effectivePrevUrl);
	const preservedDiscovered = sameEndpoint ? sanitizeDiscoveredModels(prev.discoveredModels) : [];

	vault.providers[providerId] = {
		encryptedKeyBase64: nextKey,
		name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : prev.name,
		baseUrl: nextBaseUrl,
		modelId: typeof payload.modelId === "string" && payload.modelId.trim() ? payload.modelId.trim() : prev.modelId,
		reasoning: typeof payload.reasoning === "boolean" ? payload.reasoning : Boolean(prev.reasoning),
		supportsImages: typeof payload.supportsImages === "boolean" ? payload.supportsImages : Boolean(prev.supportsImages),
		isCustom: typeof payload.isCustom === "boolean" ? payload.isCustom : !BUILTIN_IDS.has(providerId),
		...(preservedDiscovered.length > 0
			? {
					discoveredModels: preservedDiscovered,
					...(typeof prev.modelsFetchedAt === "string" ? { modelsFetchedAt: prev.modelsFetchedAt } : {}),
				}
			: {}),
		updatedAt: new Date().toISOString(),
	};

	writeJsonAtomic(vaultFile, vault);
	return listVaultSummary(vaultFile);
}

function saveProviderDiscoveredModels(vaultFile, providerId, models, fetchedAt) {
	const id = String(providerId ?? "").trim();
	if (!id) {
		throw new Error("providerId is required");
	}
	const sanitized = sanitizeDiscoveredModels(models);
	const vault = readVaultRaw(vaultFile);
	const prev = vault.providers[id] ?? {};
	vault.providers[id] = {
		...prev,
		isCustom: typeof prev.isCustom === "boolean" ? prev.isCustom : !BUILTIN_IDS.has(id),
		discoveredModels: sanitized,
		modelsFetchedAt: typeof fetchedAt === "string" && fetchedAt ? fetchedAt : new Date().toISOString(),
	};
	writeJsonAtomic(vaultFile, vault);
	return listVaultSummary(vaultFile);
}

function getDecryptedProviderKey(vaultFile, providerId) {
	const id = String(providerId ?? "").trim();
	const { entries } = loadDecryptedProviders(vaultFile);
	return entries.find((e) => e.providerId === id)?.apiKey;
}

function deleteProviderSecret(vaultFile, providerId) {
	const id = String(providerId ?? "").trim();
	const vault = readVaultRaw(vaultFile);
	delete vault.providers[id];
	writeJsonAtomic(vaultFile, vault);
	return listVaultSummary(vaultFile);
}

function listVaultSummary(vaultFile) {
	const vault = readVaultRaw(vaultFile);
	return Object.entries(vault.providers).map(([providerId, entry]) => {
		const discoveredModels = sanitizeDiscoveredModels(entry?.discoveredModels);
		return {
			providerId,
			hasSavedKey: Boolean(entry && typeof entry.encryptedKeyBase64 === "string" && entry.encryptedKeyBase64.length > 0),
			name: typeof entry?.name === "string" ? entry.name : undefined,
			baseUrl: typeof entry?.baseUrl === "string" ? entry.baseUrl : undefined,
			modelId: typeof entry?.modelId === "string" ? entry.modelId : undefined,
			reasoning: Boolean(entry?.reasoning),
			supportsImages: Boolean(entry?.supportsImages),
			isCustom: Boolean(entry?.isCustom ?? !BUILTIN_IDS.has(providerId)),
			...(discoveredModels.length > 0 ? { discoveredModels } : {}),
			...(typeof entry?.modelsFetchedAt === "string" ? { modelsFetchedAt: entry.modelsFetchedAt } : {}),
			updatedAt: typeof entry?.updatedAt === "string" ? entry.updatedAt : undefined,
		};
	});
}

const DEFAULT_PROJECT_CATEGORIES = ["代码仓库", "本地目录", "实验项目"];

function buildPreferenceDefaults() {
	return {
		prefsVersion: 6,
		theme: "dark",
		proseFontPreset: "modern",
		density: "comfortable",
		sendKeyMode: "enter",
		showTurnMetrics: true,
		showTokenSpeed: true,
		defaultWorkbenchOpen: false,
		defaultStrategy: "auto",
		defaultPermissionLevel: "full-access",
		defaultSandboxMode: "auto",
		defaultMainProviderId: "deepseek",
		defaultMainModelId: "deepseek-chat",
		defaultSubProviderId: "deepseek",
		defaultSubModelId: "deepseek-chat",
		defaultThinkingLevel: "medium",
		defaultRedProviderId: "",
		defaultRedModelId: "",
		defaultRedThinkingLevel: "low",
		redBlueAutoConverge: false,
		redBlueFocusAreas: ["bug", "motion_physics", "visual_craft", "interaction_ux"],
		visionBridgeEnabled: true,
		visionProviderId: "",
		visionModelId: "",
		includeUserLocalEcosystem: false,
		lastUsedProviderId: undefined,
		lastUsedModelId: undefined,
		redBlueEnabled: false,
		maxConcurrentSubagents: 3,
		interactionStyle: "claude",
		reducedMotion: false,
		projectCategories: [...DEFAULT_PROJECT_CATEGORIES],
		workspaceMeta: {},
	};
}

const VALID_STRATEGIES = new Set(["auto", "only", "ultra"]);
const VALID_PERMISSIONS = new Set(["none", "read-only", "write-only", "read-write", "full-access"]);
const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
const VALID_PROSE_FONTS = new Set(["modern", "editorial", "compact"]);
const VALID_RED_FOCUS_AREAS = new Set([
	"bug",
	"motion_physics",
	"visual_craft",
	"interaction_ux",
	"architecture_perf",
]);

function pickNonEmptyString(val, fallback) {
	return typeof val === "string" && val.trim() ? val.trim() : fallback;
}

function sanitizePreferences(raw) {
	const defaults = buildPreferenceDefaults();
	const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

	const seenCats = new Set();
	const projectCategories = [];
	if (Array.isArray(src.projectCategories)) {
		for (const item of src.projectCategories) {
			if (typeof item !== "string") continue;
			const trimmed = item.trim();
			if (!trimmed || seenCats.has(trimmed)) continue;
			seenCats.add(trimmed);
			projectCategories.push(trimmed);
		}
	}

	const workspaceMeta = {};
	if (src.workspaceMeta && typeof src.workspaceMeta === "object" && !Array.isArray(src.workspaceMeta)) {
		for (const [wsId, meta] of Object.entries(src.workspaceMeta)) {
			if (!wsId || !meta || typeof meta !== "object" || Array.isArray(meta)) continue;
			const nextEntry = {};
			if (typeof meta.category === "string" && meta.category.trim()) {
				nextEntry.category = meta.category.trim();
			}
			if (typeof meta.pinned === "boolean") {
				nextEntry.pinned = meta.pinned;
			}
			if (typeof meta.collapsed === "boolean") {
				nextEntry.collapsed = meta.collapsed;
			}
			if (Object.keys(nextEntry).length > 0) {
				workspaceMeta[wsId] = nextEntry;
			}
		}
	}

	const rawConc = Number(src.maxConcurrentSubagents);
	const maxConcurrentSubagents = Number.isFinite(rawConc)
		? Math.min(6, Math.max(1, Math.round(rawConc)))
		: defaults.maxConcurrentSubagents;

	const redBlueFocusAreas = Array.isArray(src.redBlueFocusAreas)
		? Array.from(
				new Set(
					src.redBlueFocusAreas.filter((item) => typeof item === "string" && VALID_RED_FOCUS_AREAS.has(item)),
				),
			)
		: [...defaults.redBlueFocusAreas];

	return {
		prefsVersion: 6,
		theme: src.theme === "light" ? "light" : "dark",
		proseFontPreset: VALID_PROSE_FONTS.has(src.proseFontPreset)
			? src.proseFontPreset
			: defaults.proseFontPreset,
		density: src.density === "compact" ? "compact" : "comfortable",
		sendKeyMode: src.sendKeyMode === "ctrl-enter" ? "ctrl-enter" : "enter",
		showTurnMetrics: typeof src.showTurnMetrics === "boolean" ? src.showTurnMetrics : defaults.showTurnMetrics,
		showTokenSpeed: typeof src.showTokenSpeed === "boolean" ? src.showTokenSpeed : defaults.showTokenSpeed,
		defaultWorkbenchOpen:
			typeof src.defaultWorkbenchOpen === "boolean" ? src.defaultWorkbenchOpen : defaults.defaultWorkbenchOpen,
		defaultStrategy: VALID_STRATEGIES.has(src.defaultStrategy) ? src.defaultStrategy : defaults.defaultStrategy,
		defaultPermissionLevel: VALID_PERMISSIONS.has(src.defaultPermissionLevel)
			? src.defaultPermissionLevel
			: defaults.defaultPermissionLevel,
		defaultSandboxMode:
			src.defaultSandboxMode === "worktree" || src.defaultSandboxMode === "direct"
				? src.defaultSandboxMode
				: "auto",
		defaultMainProviderId: pickNonEmptyString(src.defaultMainProviderId, defaults.defaultMainProviderId),
		defaultMainModelId: pickNonEmptyString(src.defaultMainModelId, defaults.defaultMainModelId),
		defaultSubProviderId: pickNonEmptyString(src.defaultSubProviderId, defaults.defaultSubProviderId),
		defaultSubModelId: pickNonEmptyString(src.defaultSubModelId, defaults.defaultSubModelId),
		defaultThinkingLevel: VALID_THINKING_LEVELS.has(src.defaultThinkingLevel)
			? src.defaultThinkingLevel
			: defaults.defaultThinkingLevel,
		defaultRedProviderId: typeof src.defaultRedProviderId === "string" ? src.defaultRedProviderId.trim() : "",
		defaultRedModelId: typeof src.defaultRedModelId === "string" ? src.defaultRedModelId.trim() : "",
		defaultRedThinkingLevel: VALID_THINKING_LEVELS.has(src.defaultRedThinkingLevel)
			? src.defaultRedThinkingLevel
			: defaults.defaultRedThinkingLevel,
		visionBridgeEnabled:
			typeof src.visionBridgeEnabled === "boolean" ? src.visionBridgeEnabled : defaults.visionBridgeEnabled,
		visionProviderId: typeof src.visionProviderId === "string" ? src.visionProviderId.trim() : "",
		visionModelId: typeof src.visionModelId === "string" ? src.visionModelId.trim() : "",
		includeUserLocalEcosystem:
			typeof src.includeUserLocalEcosystem === "boolean"
				? src.includeUserLocalEcosystem
				: defaults.includeUserLocalEcosystem,
		...(typeof src.lastUsedProviderId === "string" && src.lastUsedProviderId.trim()
			? { lastUsedProviderId: src.lastUsedProviderId.trim() }
			: {}),
		...(typeof src.lastUsedModelId === "string" && src.lastUsedModelId.trim()
			? { lastUsedModelId: src.lastUsedModelId.trim() }
			: {}),
		redBlueEnabled: typeof src.redBlueEnabled === "boolean" ? src.redBlueEnabled : false,
		redBlueAutoConverge:
			typeof src.redBlueAutoConverge === "boolean" ? src.redBlueAutoConverge : defaults.redBlueAutoConverge,
		redBlueFocusAreas: redBlueFocusAreas.length > 0 ? redBlueFocusAreas : [...defaults.redBlueFocusAreas],
		maxConcurrentSubagents,
		interactionStyle:
			src.interactionStyle === "concise" || src.interactionStyle === "warm" || src.interactionStyle === "claude"
				? src.interactionStyle
				: "claude",
		reducedMotion: typeof src.reducedMotion === "boolean" ? src.reducedMotion : false,
		projectCategories: projectCategories.length > 0 ? projectCategories : [...DEFAULT_PROJECT_CATEGORIES],
		workspaceMeta,
	};
}

function readPreferences(prefsFile) {
	const defaults = buildPreferenceDefaults();
	if (!fs.existsSync(prefsFile)) return defaults;
	try {
		const raw = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
		const merged = { ...defaults, ...raw };
		// Migrate v1 default ("worktree") once to v2 ("auto") so plain non-Git folders default to direct writes.
		if (!raw.prefsVersion || Number(raw.prefsVersion) < 2) {
			if (merged.defaultSandboxMode === "worktree") {
				merged.defaultSandboxMode = "auto";
			}
		}
		const sanitized = sanitizePreferences(merged);
		if (!raw.prefsVersion || Number(raw.prefsVersion) < 6) {
			writeJsonAtomic(prefsFile, sanitized);
		}
		return sanitized;
	} catch {
		return defaults;
	}
}

function writePreferences(prefsFile, patch) {
	const current = readPreferences(prefsFile);
	const cleanPatch = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
	const next = sanitizePreferences({ ...current, ...cleanPatch });
	writeJsonAtomic(prefsFile, next);
	return next;
}

function applyPreferenceOperation(prefsFile, operation) {
	const current = readPreferences(prefsFile);
	if (!operation || typeof operation !== "object") {
		throw new Error("Invalid preference operation");
	}
	const nextMeta = { ...current.workspaceMeta };
	let nextCategories = [...current.projectCategories];

	switch (operation.op) {
		case "patchWorkspaceMeta": {
			const wsId = String(operation.workspaceId ?? "").trim();
			if (!wsId) throw new Error("workspaceId is required");
			const prevEntry = nextMeta[wsId] ? { ...nextMeta[wsId] } : {};
			const p = operation.patch && typeof operation.patch === "object" ? operation.patch : {};
			if (p.category === null) {
				delete prevEntry.category;
			} else if (typeof p.category === "string" && p.category.trim()) {
				prevEntry.category = p.category.trim();
			}
			if (typeof p.pinned === "boolean") {
				prevEntry.pinned = p.pinned;
			}
			if (typeof p.collapsed === "boolean") {
				prevEntry.collapsed = p.collapsed;
			}
			nextMeta[wsId] = prevEntry;
			break;
		}
		case "deleteWorkspaceMeta": {
			const wsId = String(operation.workspaceId ?? "").trim();
			if (wsId) {
				delete nextMeta[wsId];
			}
			break;
		}
		case "addCategory": {
			const name = String(operation.name ?? "").trim();
			if (name && !nextCategories.includes(name)) {
				nextCategories.push(name);
			}
			break;
		}
		case "removeCategory": {
			const name = String(operation.name ?? "").trim();
			if (name && nextCategories.length > 1) {
				nextCategories = nextCategories.filter((c) => c !== name);
				for (const [wsId, meta] of Object.entries(nextMeta)) {
					if (meta?.category === name) {
						const copy = { ...meta };
						delete copy.category;
						nextMeta[wsId] = copy;
					}
				}
			}
			break;
		}
		default:
			throw new Error(`Unsupported preference operation: ${String(operation.op)}`);
	}

	const next = sanitizePreferences({
		...current,
		projectCategories: nextCategories,
		workspaceMeta: nextMeta,
	});
	writeJsonAtomic(prefsFile, next);
	return next;
}

module.exports = {
	loadDecryptedProviders,
	readVaultRawSnapshot,
	restoreVaultSnapshot,
	saveProviderSecret,
	saveProviderDiscoveredModels,
	getDecryptedProviderKey,
	deleteProviderSecret,
	listVaultSummary,
	readPreferences,
	writePreferences,
	applyPreferenceOperation,
};
