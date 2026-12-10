import type { Api, Model } from "@earendil-works/pi-ai";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, type ProviderConfig } from "@earendil-works/pi-coding-agent";

export type PresetApiType = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";

export interface ProviderPreset {
	id: string;
	name: string;
	baseUrl: string;
	api: PresetApiType;
	defaultApiKeyEnvVar: string;
	models: Array<{
		id: string;
		name: string;
		reasoning: boolean;
		input: Array<"text" | "image">;
		contextWindow: number;
		maxTokens: number;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		compat?: Record<string, unknown>;
	}>;
}

// Reference snapshot 2026-12-10, domestic online retail. Fixed accounting FX: CNY 7 / USD.
// Values below are CNY per million tokens, before discounts. No separate cache creation fee.
function chatModel(
	id: string,
	reasoning: boolean,
	input: ("text" | "image")[],
	inputCny: number,
	outputCny: number,
	cachedCny: number,
): ProviderPreset["models"][number] {
	return {
		id,
		name: id,
		reasoning,
		input,
		contextWindow: 128_000,
		maxTokens: 8192,
		cost: { input: inputCny / 7, output: outputCny / 7, cacheRead: cachedCny / 7, cacheWrite: 0 },
	};
}

export const BUILTIN_PROVIDER_PRESETS: Readonly<Record<string, ProviderPreset>> = {
	zhipu: {
		id: "zhipu",
		name: "Zhipu GLM (智谱开放平台)",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		api: "openai-completions",
		defaultApiKeyEnvVar: "ZHIPU_API_KEY",
		models: [
			// https://open.bigmodel.cn/pricing — both Flash vision endpoints are explicitly free.
			chatModel("glm-4.6v-flash", true, ["text", "image"], 0, 0, 0),
			chatModel("glm-4v-flash", false, ["text", "image"], 0, 0, 0),
			// GLM-4.5 input <32K, output >=0.2K.
			chatModel("glm-4.5", true, ["text"], 3, 14, 0.6),
		],
	},
	dashscope: {
		id: "dashscope",
		name: "Qwen / Bailian (阿里云百炼)",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		api: "openai-completions",
		defaultApiKeyEnvVar: "DASHSCOPE_API_KEY",
		models: [
			// https://help.aliyun.com/zh/model-studio/model-pricing — Beijing first tier, implicit cache.
			chatModel("qwen3-coder-plus", true, ["text"], 4, 16, 0.8),
			chatModel("qwen-vl-max", false, ["text", "image"], 1.6, 4, 0.32),
			chatModel("qwq-plus", true, ["text"], 1.6, 4, 1.6),
		],
	},
	moonshot: {
		id: "moonshot",
		name: "Kimi / Moonshot (月之暗面)",
		baseUrl: "https://api.moonshot.cn/v1",
		api: "openai-completions",
		defaultApiKeyEnvVar: "MOONSHOT_API_KEY",
		// https://platform.kimi.com/docs/pricing/chat — K2 standard, cache hit / miss billed separately.
		models: [
			chatModel("kimi-k2-thinking", true, ["text"], 4, 16, 1),
			chatModel("kimi-k2.5", true, ["text", "image"], 4, 21, 0.7),
		],
	},
	deepseek: {
		id: "deepseek",
		name: "DeepSeek",
		baseUrl: "https://api.deepseek.com",
		api: "openai-completions",
		defaultApiKeyEnvVar: "DEEPSEEK_API_KEY",
		models: [
			{
				id: "deepseek-chat",
				name: "DeepSeek Chat (V3/V4)",
				reasoning: false,
				input: ["text"],
				contextWindow: 128_000,
				maxTokens: 8_192,
				cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
				compat: {
					supportsStore: false,
					maxTokensField: "max_tokens",
					supportsStrictMode: true,
				},
			},
			{
				id: "deepseek-reasoner",
				name: "DeepSeek Reasoner (R1)",
				reasoning: true,
				input: ["text"],
				contextWindow: 128_000,
				maxTokens: 32_768,
				cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
				compat: {
					supportsStore: false,
					maxTokensField: "max_tokens",
					requiresReasoningContentOnAssistantMessages: true,
					thinkingFormat: "deepseek",
					supportsStrictMode: true,
				},
			},
			{
				id: "deepseek-flash",
				name: "DeepSeek V4.1 Flash",
				reasoning: true,
				input: ["text"],
				contextWindow: 1_000_000,
				maxTokens: 384_000,
				cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
				compat: {
					supportsStore: false,
					maxTokensField: "max_tokens",
					requiresReasoningContentOnAssistantMessages: true,
					thinkingFormat: "deepseek",
					supportsStrictMode: true,
					supportsMidConvoSystemMessages: true,
				},
			},
			{
				id: "deepseek-v4-pro",
				name: "DeepSeek V4 Pro",
				reasoning: true,
				input: ["text"],
				contextWindow: 1_000_000,
				maxTokens: 384_000,
				cost: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
				compat: {
					supportsStore: false,
					maxTokensField: "max_tokens",
					requiresReasoningContentOnAssistantMessages: true,
					thinkingFormat: "deepseek",
					supportsStrictMode: true,
				},
			},
		],
	},
	"volcano-ark": {
		id: "volcano-ark",
		name: "Volcano Ark (Doubao / 火山方舟)",
		baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
		api: "openai-completions",
		defaultApiKeyEnvVar: "ARK_API_KEY",
		models: [
			{
				id: "doubao-seed-1-6-250615",
				name: "Doubao Seed 1.6 (Volcano Ark)",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 256_000,
				maxTokens: 16_384,
				cost: { input: 0.12, output: 0.45, cacheRead: 0.03, cacheWrite: 0 },
				compat: {
					supportsStore: false,
					maxTokensField: "max_tokens",
				},
			},
			{
				id: "deepseek-v3-250324",
				name: "DeepSeek V3 (Volcano Ark)",
				reasoning: false,
				input: ["text"],
				contextWindow: 128_000,
				maxTokens: 16_384,
				cost: { input: 0.28, output: 1.12, cacheRead: 0.07, cacheWrite: 0 },
				compat: {
					supportsStore: false,
					maxTokensField: "max_tokens",
				},
			},
		],
	},
	openai: {
		id: "openai",
		name: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
		api: "openai-responses",
		defaultApiKeyEnvVar: "OPENAI_API_KEY",
		models: [
			{
				id: "gpt-5.4",
				name: "GPT-5.4",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 272_000,
				maxTokens: 128_000,
				cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
			},
			{
				id: "gpt-5.4-mini",
				name: "GPT-5.4 Mini",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 400_000,
				maxTokens: 128_000,
				cost: { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
			},
			{
				id: "gpt-4.1",
				name: "GPT-4.1",
				reasoning: false,
				input: ["text", "image"],
				contextWindow: 1_047_576,
				maxTokens: 32_768,
				cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
			},
		],
	},
	anthropic: {
		id: "anthropic",
		name: "Anthropic (Claude)",
		baseUrl: "https://api.anthropic.com",
		api: "anthropic-messages",
		defaultApiKeyEnvVar: "ANTHROPIC_API_KEY",
		models: [
			{
				id: "claude-sonnet-4-6",
				name: "Claude Sonnet 4.6",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			},
			{
				id: "claude-opus-4-6",
				name: "Claude Opus 4.6",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
			},
			{
				id: "claude-haiku-4-5",
				name: "Claude Haiku 4.5",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 200_000,
				maxTokens: 64_000,
				cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
			},
		],
	},
	google: {
		id: "google",
		name: "Google Gemini",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		api: "google-generative-ai",
		defaultApiKeyEnvVar: "GEMINI_API_KEY",
		models: [
			{
				id: "gemini-2.5-pro",
				name: "Gemini 2.5 Pro",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_048_576,
				maxTokens: 65_536,
				cost: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
			},
			{
				id: "gemini-2.5-flash",
				name: "Gemini 2.5 Flash",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_048_576,
				maxTokens: 65_536,
				cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
			},
		],
	},
};

export interface CustomProviderDefinition {
	providerId: string;
	name?: string;
	baseUrl: string;
	modelId: string;
	modelName?: string;
	reasoning?: boolean;
	supportsXhigh?: boolean;
	supportsImages?: boolean;
	input?: Array<"text" | "image">;
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	apiKeyEnvVar?: string;
}

function assertValidApiKeyFormat(providerId: string, apiKey: string): string {
	const trimmed = apiKey.trim();
	if (!trimmed) {
		throw new Error(`API key for "${providerId}" must not be empty`);
	}
	if (!/^[\x21-\x7E]+$/.test(trimmed)) {
		throw new Error(
			`API key for "${providerId}" contains non-ASCII or whitespace characters (make sure placeholder text was replaced with a real key)`,
		);
	}
	return trimmed;
}

export class RuntimeKeyStore {
	private readonly keys = new Map<string, string>();
	private readonly customProviders = new Map<string, CustomProviderDefinition>();
	private customProviderRevision = 0;

	setApiKey(providerId: string, apiKey: string): void {
		this.keys.set(providerId, assertValidApiKeyFormat(providerId, apiKey));
	}

	deleteApiKey(providerId: string): void {
		this.keys.delete(providerId);
	}

	resolveApiKey(providerId: string, envVarHint?: string): string | undefined {
		const direct = this.keys.get(providerId);
		if (direct) return assertValidApiKeyFormat(providerId, direct);

		if (envVarHint && process.env[envVarHint]?.trim()) {
			return assertValidApiKeyFormat(providerId, process.env[envVarHint]!);
		}
		const preset = BUILTIN_PROVIDER_PRESETS[providerId];
		if (preset && process.env[preset.defaultApiKeyEnvVar]?.trim()) {
			return assertValidApiKeyFormat(providerId, process.env[preset.defaultApiKeyEnvVar]!);
		}
		const custom = this.customProviders.get(providerId);
		if (custom?.apiKeyEnvVar && process.env[custom.apiKeyEnvVar]?.trim()) {
			return assertValidApiKeyFormat(providerId, process.env[custom.apiKeyEnvVar]!);
		}
		return undefined;
	}

	listConfiguredStatus(): Array<{ providerId: string; hasRuntimeKey: boolean; hasEnvKey: boolean }> {
		const ids = new Set<string>([
			...Object.keys(BUILTIN_PROVIDER_PRESETS),
			...this.keys.keys(),
			...this.customProviders.keys(),
		]);
		return [...ids].sort().map((providerId) => {
			const preset = BUILTIN_PROVIDER_PRESETS[providerId];
			const custom = this.customProviders.get(providerId);
			const envName = custom?.apiKeyEnvVar ?? preset?.defaultApiKeyEnvVar;
			return {
				providerId,
				hasRuntimeKey: this.keys.has(providerId),
				hasEnvKey: Boolean(envName && process.env[envName]?.trim()),
			};
		});
	}

	registerCustomProvider(def: CustomProviderDefinition): void {
		if (!def.providerId.trim() || !def.baseUrl.trim() || !def.modelId.trim()) {
			throw new Error("Custom provider requires providerId, baseUrl, and modelId");
		}
		const supportsImages = Boolean(def.supportsImages || def.input?.includes("image"));
		const normalizedInput: Array<"text" | "image"> = supportsImages ? ["text", "image"] : ["text"];
		this.customProviders.set(def.providerId, {
			...def,
			supportsImages,
			input: normalizedInput,
		});
		this.customProviderRevision += 1;
	}

	deleteCustomProvider(providerId: string): boolean {
		const deleted = this.customProviders.delete(providerId);
		if (deleted) {
			this.customProviderRevision += 1;
		}
		return deleted;
	}

	getCustomProvider(providerId: string): CustomProviderDefinition | undefined {
		const entry = this.customProviders.get(providerId);
		return entry ? { ...entry, ...(entry.input ? { input: [...entry.input] } : {}) } : undefined;
	}

	listCustomProviders(): CustomProviderDefinition[] {
		return [...this.customProviders.values()]
			.sort((a, b) => a.providerId.localeCompare(b.providerId))
			.map((entry) => ({
				...entry,
				...(entry.input ? { input: [...entry.input] } : {}),
			}));
	}

	getCustomProviderRevision(): number {
		return this.customProviderRevision;
	}
}

export function inferBuiltinModelMetadata(providerId: string, modelId: string) {
	const declared = BUILTIN_PROVIDER_PRESETS[providerId]?.models.find((model) => model.id === modelId);
	const reasoning =
		declared?.reasoning ??
		/reasoner|deepseek-r\d|deepseek-v[3-9]|deepseek-flash|cheetah|thinking|(?:\b|-)o[134](?:-|\b)|gpt-[5-9]|claude-(?:sonnet|opus|haiku)-4|claude-3[-.]7|gemini-(?:2\.5|3)|qwq|qwen[34]|doubao-seed|kimi-k2|glm-(?:4\.[56]|5)|minimax-m\d|hunyuan-t1|step-r/i.test(
			modelId,
		);
	const supportsImages =
		declared?.input.includes("image") ??
		/vision|(?:^|[-_/])vl(?:$|[-_/])|gpt-4o|gpt-4\.1|gpt-[5-9]|claude-(?:3|4)|claude-(?:sonnet|opus|haiku)-4|gemini-(?:1\.5|2|3)|doubao-seed|qwen.*vl|glm-4\.?6?v|kimi-k2\.5/i.test(
			modelId,
		);
	const input: Array<"text" | "image"> = supportsImages ? ["text", "image"] : ["text"];
	const compat: Model<"openai-completions">["compat"] =
		providerId === "deepseek"
			? {
					supportsStore: false,
					maxTokensField: "max_tokens",
					supportsStrictMode: true,
					...(reasoning
						? { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" as const }
						: {}),
				}
			: undefined;
	return {
		reasoning,
		thinkingLevelMap:
			reasoning &&
			/gpt-[5-9]|(?:^|-)o[34](?:-|$)|deepseek-v4|claude-(?:sonnet|opus|haiku)-4|kimi-k2\.5|glm-5/i.test(modelId)
				? { xhigh: "xhigh" }
				: undefined,
		supportsImages,
		input,
		compat,
		contextWindow: providerId === "google" ? 1_048_576 : providerId === "anthropic" ? 200_000 : 128_000,
		maxTokens: reasoning ? 32_768 : 16_384,
	};
}

export function resolveCustomThinkingMetadata(providerId: string, modelId: string, custom?: CustomProviderDefinition) {
	const inferred = inferBuiltinModelMetadata(providerId, modelId);
	const supportsXhigh = custom?.supportsXhigh ?? Boolean(inferred.thinkingLevelMap);
	const reasoning = custom?.reasoning ?? (supportsXhigh || inferred.reasoning);
	return { reasoning, thinkingLevelMap: reasoning && supportsXhigh ? { xhigh: "xhigh" } : undefined };
}

export function resolveModelInputCapabilities(
	keyStore: RuntimeKeyStore,
	providerId: string,
	modelId: string,
): {
	input: Array<"text" | "image">;
	supportsImages: boolean;
	fingerprint: string;
} {
	const customDef = keyStore.getCustomProvider(providerId);
	if (customDef) {
		const supportsImages = Boolean(customDef.supportsImages || customDef.input?.includes("image"));
		const input: Array<"text" | "image"> = supportsImages ? ["text", "image"] : ["text"];
		const fingerprint = [
			"custom",
			customDef.baseUrl,
			customDef.modelId,
			String(customDef.reasoning),
			String(customDef.supportsXhigh),
			String(customDef.contextWindow),
			input.join(","),
		].join("|");
		return { input, supportsImages, fingerprint };
	}

	const preset = BUILTIN_PROVIDER_PRESETS[providerId];
	const presetModel = preset?.models.find((m) => m.id === modelId);
	if (presetModel) {
		const input: Array<"text" | "image"> = [...presetModel.input];
		const supportsImages = input.includes("image");
		const fingerprint = ["preset", providerId, modelId, input.join(",")].join("|");
		return { input, supportsImages, fingerprint };
	}

	if (preset) {
		const { input, supportsImages } = inferBuiltinModelMetadata(providerId, modelId);
		return { input, supportsImages, fingerprint: ["inferred", providerId, modelId, input.join(",")].join("|") };
	}

	return {
		input: ["text"],
		supportsImages: false,
		fingerprint: ["fallback", providerId, modelId, "text"].join("|"),
	};
}

export async function createIsolatedModelRuntime(options: {
	keyStore: RuntimeKeyStore;
	providerId: string;
	modelId: string;
	baseUrl?: string;
	apiKeyEnvVar?: string;
}): Promise<{ modelRuntime: ModelRuntime; model: Model<Api> }> {
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
		allowModelNetwork: false,
	});

	for (const preset of Object.values(BUILTIN_PROVIDER_PRESETS)) {
		const existingBuiltinModels = preset.models.some((m) => Boolean(modelRuntime.getModel(preset.id, m.id)));
		if (existingBuiltinModels && preset.id !== "volcano-ark") {
			// Native pi-ai catalog already carries full compat, inputLimits, promptCache, and thinkingLevelMap.
			// Ensure preset models' declared input capabilities match and merge any preset models absent from catalog.
			const existingModels = modelRuntime.getModels(preset.id);
			const presetById = new Map(preset.models.map((m) => [m.id, m]));
			let needsUpdate = false;
			const normalizedExisting = existingModels.map((em) => {
				const pm = presetById.get(em.id);
				if (!pm) return em;
				const expectedInput = [...pm.input];
				const matches =
					Array.isArray(em.input) &&
					em.input.length === expectedInput.length &&
					em.input.every((val, idx) => val === expectedInput[idx]);
				const pricedHere = ["zhipu", "dashscope", "moonshot"].includes(preset.id);
				if (
					!matches ||
					(pricedHere &&
						(em.cost.input !== pm.cost.input ||
							em.cost.output !== pm.cost.output ||
							em.cost.cacheRead !== pm.cost.cacheRead ||
							em.cost.cacheWrite !== pm.cost.cacheWrite))
				) {
					needsUpdate = true;
					return { ...em, input: expectedInput, ...(pricedHere ? { cost: pm.cost } : {}) };
				}
				return em;
			});
			const missingModels = preset.models.filter((m) => !modelRuntime.getModel(preset.id, m.id));
			if (missingModels.length === 0 && !needsUpdate) continue;
			const mergedProviderModels = [
				...normalizedExisting,
				...missingModels.map((m) => ({
					id: m.id,
					name: m.name,
					api: preset.api as Api,
					baseUrl: preset.baseUrl,
					reasoning: m.reasoning,
					input: [...m.input] as ("text" | "image")[],
					cost: m.cost,
					contextWindow: m.contextWindow,
					maxTokens: m.maxTokens,
					compat: m.compat as Model<Api>["compat"],
				})),
			];
			modelRuntime.registerProvider(preset.id, {
				name: preset.name,
				baseUrl: preset.baseUrl,
				api: preset.api as Api,
				models: mergedProviderModels,
			});
			continue;
		}
		const providerConfig: ProviderConfig = {
			name: preset.name,
			baseUrl: preset.baseUrl,
			api: preset.api as Api,
			models: preset.models.map((m) => ({
				id: m.id,
				name: m.name,
				api: preset.api as Api,
				baseUrl: preset.baseUrl,
				reasoning: m.reasoning,
				input: [...m.input],
				cost: m.cost,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				compat: m.compat as Model<Api>["compat"],
			})),
		};
		modelRuntime.registerProvider(preset.id, providerConfig);
	}

	const customDef = options.keyStore.getCustomProvider(options.providerId);
	if (
		customDef ||
		(options.baseUrl &&
			!BUILTIN_PROVIDER_PRESETS[options.providerId] &&
			!modelRuntime.getModel(options.providerId, options.modelId))
	) {
		const effectiveBaseUrl = options.baseUrl ?? customDef?.baseUrl;
		if (!effectiveBaseUrl) {
			throw new Error(`Provider "${options.providerId}" requires baseUrl for model "${options.modelId}"`);
		}
		const customSupportsImages = Boolean(customDef?.supportsImages || customDef?.input?.includes("image"));
		const thinking = resolveCustomThinkingMetadata(options.providerId, options.modelId, customDef);
		const customInput: ("text" | "image")[] = customSupportsImages ? ["text", "image"] : ["text"];
		modelRuntime.registerProvider(options.providerId, {
			name: customDef?.name ?? options.providerId,
			baseUrl: effectiveBaseUrl,
			api: "openai-completions",
			models: [
				{
					id: options.modelId,
					name: customDef?.modelName ?? options.modelId,
					api: "openai-completions",
					baseUrl: effectiveBaseUrl,
					...thinking,
					input: customInput,
					cost: customDef?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: customDef?.contextWindow ?? 128_000,
					maxTokens: customDef?.maxTokens ?? 16_384,
				},
			],
		});
	}

	// Register custom model ID under a known preset (e.g., user-specific Ark endpoint ID like ep-2026...)
	let model = modelRuntime.getModel(options.providerId, options.modelId);
	if (!model && BUILTIN_PROVIDER_PRESETS[options.providerId]) {
		const preset = BUILTIN_PROVIDER_PRESETS[options.providerId];
		const { reasoning, input, contextWindow, maxTokens, compat, thinkingLevelMap } = inferBuiltinModelMetadata(
			preset.id,
			options.modelId,
		);
		modelRuntime.registerProvider(preset.id, {
			name: preset.name,
			baseUrl: options.baseUrl ?? preset.baseUrl,
			api: preset.api,
			models: [
				...modelRuntime.getModels(preset.id),
				{
					id: options.modelId,
					name: options.modelId,
					api: preset.api,
					baseUrl: options.baseUrl ?? preset.baseUrl,
					reasoning,
					input,
					contextWindow,
					maxTokens,
					thinkingLevelMap,
					compat,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		model = modelRuntime.getModel(options.providerId, options.modelId);
	}

	if (!model) {
		throw new Error(`Model "${options.providerId}/${options.modelId}" could not be resolved`);
	}

	const apiKey = options.keyStore.resolveApiKey(options.providerId, options.apiKeyEnvVar);
	if (!apiKey) {
		const hint =
			BUILTIN_PROVIDER_PRESETS[options.providerId]?.defaultApiKeyEnvVar ?? options.apiKeyEnvVar ?? "API key";
		throw new Error(`Missing API key for provider "${options.providerId}" (set ${hint} or supply runtime key)`);
	}
	await modelRuntime.setRuntimeApiKey(options.providerId, apiKey);

	const inferred = inferBuiltinModelMetadata(options.providerId, options.modelId);
	if (!customDef && model.reasoning && inferred.thinkingLevelMap) {
		const native = model.thinkingLevelMap;
		// Keep user-selectable depths while mapping them to efforts the endpoint accepts.
		const high = native?.high ?? "high";
		const medium = native?.medium === null ? high : (native?.medium ?? "medium");
		const low = native?.low === null ? medium : (native?.low ?? "low");
		model = {
			...model,
			thinkingLevelMap: {
				...native,
				minimal: native?.minimal === null ? low : native?.minimal,
				low,
				medium,
				high,
				xhigh: native?.xhigh ?? native?.max ?? "xhigh",
				max: null,
			},
		};
	}
	return { modelRuntime, model };
}
