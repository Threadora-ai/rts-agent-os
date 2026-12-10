import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DesktopPreferences, ProviderAuthStatus, ProviderPreset, VaultProviderSummary } from "../src/renderer/types.ts";
import {
	ALL_THINKING_LEVELS,
	buildAvailableModelCatalog,
	resolveConfiguredRedModelSelection,
	resolveConfiguredSubModelSelection,
	resolveConfiguredVisionBridgeLabel,
	resolveDefaultModelSelection,
	resolveSelectableThinkingLevels,
} from "../src/renderer/utils/model-resolver.ts";

const PRESETS: ProviderPreset[] = [
	{
		id: "deepseek",
		name: "DeepSeek",
		api: "openai-completions",
		baseUrl: "https://api.deepseek.com/v1",
		envKey: "DEEPSEEK_API_KEY",
		models: [
			{ id: "deepseek-chat", name: "DeepSeek Chat", reasoning: false, input: ["text"] },
			{ id: "deepseek-reasoner", name: "DeepSeek R1", reasoning: true, input: ["text"] },
		],
	},
	{
		id: "openai",
		name: "OpenAI",
		api: "openai-completions",
		baseUrl: "https://api.openai.com/v1",
		envKey: "OPENAI_API_KEY",
		models: [
			{ id: "gpt-4o-mini", name: "GPT-4o mini", reasoning: false, input: ["text", "image"] },
		],
	},
];

const BASE_PREFS: Pick<
	DesktopPreferences,
	"defaultMainProviderId" | "defaultMainModelId" | "lastUsedProviderId" | "lastUsedModelId"
> = {
	defaultMainProviderId: "deepseek",
	defaultMainModelId: "deepseek-chat",
};

describe("model-resolver", () => {
	it("auto-selects a single non-default synced provider key when default provider has no key", () => {
		const authStatus: ProviderAuthStatus[] = [
			{ providerId: "deepseek", hasRuntimeKey: false, hasEnvKey: false },
			{ providerId: "openai", hasRuntimeKey: true, hasEnvKey: false },
		];
		const vaultSummary: VaultProviderSummary[] = [
			{ providerId: "openai", hasSavedKey: true, updatedAt: "2026-12-09T00:00:00Z" },
		];
		const resolved = resolveDefaultModelSelection({
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary,
		});
		assert.equal(resolved.providerId, "openai");
		assert.equal(resolved.modelId, "gpt-4o-mini");
		assert.equal(resolved.configured, true);
		assert.equal(resolved.synced, true);
		assert.equal(resolved.hasSavedKeyNotSynced, false);
	});

	it("includes custom endpoints from vaultSummary and selects synced custom provider", () => {
		const authStatus: ProviderAuthStatus[] = [
			{ providerId: "deepseek", hasRuntimeKey: false, hasEnvKey: false },
			{ providerId: "openai", hasRuntimeKey: false, hasEnvKey: false },
			{ providerId: "my-relay", hasRuntimeKey: true, hasEnvKey: false },
		];
		const vaultSummary: VaultProviderSummary[] = [
			{
				providerId: "my-relay",
				name: "My Relay",
				baseUrl: "http://127.0.0.1:9999/v1",
				modelId: "relay-coder",
				reasoning: true,
				supportsImages: false,
				isCustom: true,
				hasSavedKey: true,
				updatedAt: "2026-12-09T00:00:00Z",
			},
		];
		const catalog = buildAvailableModelCatalog(PRESETS, authStatus, vaultSummary);
		const custom = catalog.find((c) => c.providerId === "my-relay");
		assert.ok(custom);
		assert.equal(custom.isCustom, true);
		assert.equal(custom.modelId, "relay-coder");
		assert.equal(custom.reasoning, true);

		const resolved = resolveDefaultModelSelection({
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary,
		});
		assert.equal(resolved.providerId, "my-relay");
		assert.equal(resolved.modelId, "relay-coder");
		assert.equal(resolved.synced, true);
	});

	it("respects priority preferProviderId > explicit > recentSuccess > defaultMain", () => {
		const authStatus: ProviderAuthStatus[] = [
			{ providerId: "deepseek", hasRuntimeKey: true, hasEnvKey: false },
			{ providerId: "openai", hasRuntimeKey: true, hasEnvKey: false },
		];
		const vaultSummary: VaultProviderSummary[] = [];

		const byPrefer = resolveDefaultModelSelection({
			preferProviderId: "openai",
			explicit: { providerId: "deepseek", modelId: "deepseek-reasoner" },
			recentSuccess: { providerId: "deepseek", modelId: "deepseek-chat" },
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary,
		});
		assert.equal(byPrefer.providerId, "openai");

		const byExplicit = resolveDefaultModelSelection({
			explicit: { providerId: "deepseek", modelId: "deepseek-reasoner" },
			recentSuccess: { providerId: "openai", modelId: "gpt-4o-mini" },
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary,
		});
		assert.equal(byExplicit.providerId, "deepseek");
		assert.equal(byExplicit.modelId, "deepseek-reasoner");

		const byRecent = resolveDefaultModelSelection({
			recentSuccess: { providerId: "openai", modelId: "gpt-4o-mini" },
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary,
		});
		assert.equal(byRecent.providerId, "openai");
		assert.equal(byRecent.modelId, "gpt-4o-mini");
	});

	it("filters to vision-capable models when requireImages is true", () => {
		const authStatus: ProviderAuthStatus[] = [
			{ providerId: "deepseek", hasRuntimeKey: true, hasEnvKey: false },
			{ providerId: "openai", hasRuntimeKey: true, hasEnvKey: false },
		];
		const resolved = resolveDefaultModelSelection({
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary: [],
			requireImages: true,
		});
		assert.equal(resolved.providerId, "openai");
		assert.equal(resolved.modelId, "gpt-4o-mini");
	});

	it("flags hasSavedKeyNotSynced when Vault has key but runtime sync is missing", () => {
		const authStatus: ProviderAuthStatus[] = [
			{ providerId: "deepseek", hasRuntimeKey: false, hasEnvKey: false },
			{ providerId: "openai", hasRuntimeKey: false, hasEnvKey: false },
		];
		const vaultSummary: VaultProviderSummary[] = [
			{ providerId: "openai", hasSavedKey: true, updatedAt: "2026-12-09T00:00:00Z" },
		];
		const resolved = resolveDefaultModelSelection({
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary,
		});
		assert.equal(resolved.providerId, "openai");
		assert.equal(resolved.configured, true);
		assert.equal(resolved.synced, false);
		assert.equal(resolved.hasSavedKeyNotSynced, true);
	});

	it("merges discoveredModels for both built-in presets and custom endpoints without duplicates", () => {
		const authStatus: ProviderAuthStatus[] = [
			{ providerId: "deepseek", hasRuntimeKey: true, hasEnvKey: false },
			{ providerId: "my-relay", hasRuntimeKey: true, hasEnvKey: false },
		];
		const vaultSummary: VaultProviderSummary[] = [
			{
				providerId: "deepseek",
				hasSavedKey: true,
				isCustom: false,
				reasoning: false,
				discoveredModels: [
					{ id: "deepseek-chat", name: "DeepSeek Chat", reasoning: false, supportsImages: false },
					{ id: "deepseek-v4.5-preview", name: "DeepSeek V4.5", reasoning: true, supportsImages: false },
				],
			},
			{
				providerId: "my-relay",
				name: "Relay Hub",
				baseUrl: "http://127.0.0.1:9999/v1",
				modelId: "relay-base",
				reasoning: false,
				supportsImages: false,
				isCustom: true,
				hasSavedKey: true,
				discoveredModels: [
					{ id: "relay-latest-vision", name: "Relay Latest Vision", reasoning: true, supportsImages: true },
				],
			},
		];
		const catalog = buildAvailableModelCatalog(PRESETS, authStatus, vaultSummary);
		const deepseekChatEntries = catalog.filter((c) => c.providerId === "deepseek" && c.modelId === "deepseek-chat");
		assert.equal(deepseekChatEntries.length, 1);
		assert.equal(deepseekChatEntries[0].isDiscovered, false);

		const dsLatest = catalog.find((c) => c.providerId === "deepseek" && c.modelId === "deepseek-v4.5-preview");
		assert.ok(dsLatest);
		assert.equal(dsLatest.isDiscovered, true);
		assert.equal(dsLatest.configured, true);
		assert.equal(dsLatest.reasoning, true);

		const relayLatest = catalog.find((c) => c.providerId === "my-relay" && c.modelId === "relay-latest-vision");
		assert.ok(relayLatest);
		assert.equal(relayLatest.isCustom, true);
		assert.equal(relayLatest.isDiscovered, true);
		assert.equal(relayLatest.supportsImages, true);

		const resolvedVision = resolveDefaultModelSelection({
			preferences: BASE_PREFS,
			presets: PRESETS,
			authStatus,
			vaultSummary,
			requireImages: true,
		});
		assert.equal(resolvedVision.providerId, "my-relay");
		assert.equal(resolvedVision.modelId, "relay-latest-vision");
	});

	it("resolves configured subagent model, red-team critic model, vision bridge label, and free thinking levels", () => {
		const extPresets: ProviderPreset[] = [
			...PRESETS,
			{
				id: "zhipu",
				name: "Zhipu GLM",
				api: "openai-completions",
				baseUrl: "https://open.bigmodel.cn/api/paas/v4",
				envKey: "ZHIPU_API_KEY",
				models: [
					{ id: "glm-4.6v-flash", name: "GLM-4.6V-Flash", reasoning: true, input: ["text", "image"] },
				],
			},
			{
				id: "dashscope",
				name: "DashScope",
				api: "openai-completions",
				baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
				envKey: "DASHSCOPE_API_KEY",
				models: [
					{ id: "qwen-vl-max", name: "Qwen-VL-Max", reasoning: false, input: ["text", "image"] },
				],
			},
		];
		const authStatus: ProviderAuthStatus[] = [
			{ providerId: "deepseek", hasRuntimeKey: true, hasEnvKey: false },
			{ providerId: "openai", hasRuntimeKey: true, hasEnvKey: false },
			{ providerId: "zhipu", hasRuntimeKey: true, hasEnvKey: false },
			{ providerId: "dashscope", hasRuntimeKey: true, hasEnvKey: false },
		];
		const vaultSummary: VaultProviderSummary[] = [
			{ providerId: "deepseek", hasSavedKey: true },
			{ providerId: "openai", hasSavedKey: true },
			{ providerId: "zhipu", hasSavedKey: true },
			{ providerId: "dashscope", hasSavedKey: true },
		];

		const sub = resolveConfiguredSubModelSelection({
			preferences: { defaultSubProviderId: "openai", defaultSubModelId: "gpt-4o-mini" },
			presets: extPresets,
			authStatus,
			vaultSummary,
			fallback: { providerId: "deepseek", modelId: "deepseek-chat" },
		});
		assert.deepEqual(sub, { providerId: "openai", modelId: "gpt-4o-mini" });

		const red = resolveConfiguredRedModelSelection({
			preferences: { defaultRedProviderId: "zhipu", defaultRedModelId: "glm-4.6v-flash" },
			presets: extPresets,
			authStatus,
			vaultSummary,
		});
		assert.deepEqual(red, { providerId: "zhipu", modelId: "glm-4.6v-flash" });

		const autoBridge = resolveConfiguredVisionBridgeLabel({
			preferences: { visionBridgeEnabled: true, visionProviderId: "", visionModelId: "" },
			presets: extPresets,
			authStatus,
			vaultSummary,
		});
		assert.equal(autoBridge, "zhipu/glm-4.6v-flash");

		const explicitBridge = resolveConfiguredVisionBridgeLabel({
			preferences: {
				visionBridgeEnabled: true,
				visionProviderId: "dashscope",
				visionModelId: "qwen-vl-max",
			},
			presets: extPresets,
			authStatus,
			vaultSummary,
		});
		assert.equal(explicitBridge, "dashscope/qwen-vl-max");

		const disabledBridge = resolveConfiguredVisionBridgeLabel({
			preferences: { visionBridgeEnabled: false },
			presets: extPresets,
			authStatus,
			vaultSummary,
		});
		assert.equal(disabledBridge, null);

		assert.deepEqual(
			resolveSelectableThinkingLevels({ backendLevels: ["off"], supportsReasoning: true }),
			[...ALL_THINKING_LEVELS],
		);
		assert.deepEqual(
			resolveSelectableThinkingLevels({ backendLevels: ["off"], supportsReasoning: false }),
			["off"],
		);
		assert.deepEqual(
			resolveSelectableThinkingLevels({
				backendLevels: ["off", "minimal", "low", "medium", "high"],
				supportsReasoning: true,
			}),
			["off", "minimal", "low", "medium", "high"],
		);
	});
});
