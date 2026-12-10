const BUILTIN_DEFAULT_URLS = {
	deepseek: "https://api.deepseek.com",
	zhipu: "https://open.bigmodel.cn/api/paas/v4",
	dashscope: "https://dashscope.aliyuncs.com/compatible-mode/v1",
	moonshot: "https://api.moonshot.cn/v1",
	"volcano-ark": "https://ark.cn-beijing.volces.com/api/v3",
	openai: "https://api.openai.com/v1",
	anthropic: "https://api.anthropic.com",
	google: "https://generativelanguage.googleapis.com",
};

const BUILTIN_ENV_VARS = {
	deepseek: "DEEPSEEK_API_KEY",
	zhipu: "ZHIPU_API_KEY",
	dashscope: "DASHSCOPE_API_KEY",
	moonshot: "MOONSHOT_API_KEY",
	"volcano-ark": "ARK_API_KEY",
	openai: "OPENAI_API_KEY",
	anthropic: "ANTHROPIC_API_KEY",
	google: "GEMINI_API_KEY",
};

const NON_CHAT_MODEL_RE =
	/(?:^|[\/_-])(?:embedding|embed|text-embedding|whisper|tts|dall-e|imagen|veo|moderation|rerank|bge|transcribe|speech|audio-preview|realtime|sora|omni-moderation|aqa|davinci|babbage)(?:$|[\/_-])/i;

const REASONING_MODEL_RE =
	/reasoner|deepseek-r\d|deepseek-v[3-9]|deepseek-flash|cheetah|thinking|(?:\b|-)o[134](?:-|\b)|gpt-[5-9]|claude-(?:sonnet|opus|haiku)-4|claude-3[-.]7|gemini-(?:2\.5|3)|qwq|qwen[34]|doubao-seed|kimi-k2|glm-(?:4\.[56]|5)|minimax-m\d|hunyuan-t1|step-r/i;

const VISION_MODEL_RE =
	/vision|(?:^|[-_/])vl(?:$|[-_/])|qwen.*vl|glm-4\.?6?v|kimi-k2\.5|gpt-4o|gpt-4\.1|gpt-[5-9]|claude-(?:3|4)|claude-(?:sonnet|opus|haiku)-4|gemini-(?:1\.5|2|3)|doubao-seed/i;

function normalizeBaseUrl(rawUrl) {
	if (typeof rawUrl !== "string") return "";
	return rawUrl.trim().replace(/\/+$/, "");
}

function isHttpUrl(rawUrl) {
	return /^https?:\/\//i.test(rawUrl);
}

function buildModelDiscoveryRequests({ providerId, apiKey, baseUrl }) {
	const pid = String(providerId ?? "").trim();
	const key = String(apiKey ?? "").trim();
	const clean = normalizeBaseUrl(baseUrl || BUILTIN_DEFAULT_URLS[pid] || "");
	if (!key || !clean || !isHttpUrl(clean)) {
		return [];
	}

	const isAnthropic = pid === "anthropic" || /anthropic\.com/i.test(clean);
	if (isAnthropic) {
		const endpoint = /\/v1$/i.test(clean) ? `${clean}/models` : `${clean}/v1/models`;
		return [
			{
				url: endpoint,
				headers: {
					"x-api-key": key,
					"anthropic-version": "2023-06-01",
					Accept: "application/json",
				},
			},
		];
	}

	const isGoogle = pid === "google" || /generativelanguage\.googleapis\.com/i.test(clean);
	if (isGoogle) {
		const endpoint = /\/v1(?:beta)?$/i.test(clean) ? `${clean}/models` : `${clean}/v1beta/models`;
		return [
			{
				url: endpoint,
				headers: {
					"x-goog-api-key": key,
					Accept: "application/json",
				},
			},
		];
	}

	const headers = {
		Authorization: `Bearer ${key}`,
		Accept: "application/json",
	};
	if (/\/models$/i.test(clean)) {
		return [{ url: clean, headers }];
	}
	if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) {
		return [{ url: `${clean}/models`, headers }];
	}
	return [
		{ url: `${clean}/models`, headers },
		{ url: `${clean}/v1/models`, headers },
	];
}

function inferModelCapabilities(id, item) {
	const text = `${id} ${typeof item?.display_name === "string" ? item.display_name : typeof item?.name === "string" ? item.name : ""}`;
	const explicitInput = Array.isArray(item?.input)
		? item.input
		: Array.isArray(item?.architecture?.input_modalities)
			? item.architecture.input_modalities
			: [];
	const supportsImages =
		typeof item?.supportsImages === "boolean"
			? item.supportsImages
			: explicitInput.includes("image") || VISION_MODEL_RE.test(text);
	const reasoning =
		typeof item?.reasoning === "boolean"
			? item.reasoning
			: Boolean(item?.thinking) || REASONING_MODEL_RE.test(text);
	return { reasoning, supportsImages };
}

function parseDiscoveredModelsPayload(providerId, payload) {
	let rawList = [];
	if (Array.isArray(payload)) {
		rawList = payload;
	} else if (payload && typeof payload === "object") {
		if (Array.isArray(payload.data)) {
			rawList = payload.data;
		} else if (Array.isArray(payload.models)) {
			rawList = payload.models;
		}
	}

	const normalized = [];
	const seen = new Set();

	for (const item of rawList) {
		if (!item || typeof item !== "object") continue;
		if (
			Array.isArray(item.supportedGenerationMethods) &&
			!item.supportedGenerationMethods.includes("generateContent")
		) {
			continue;
		}
		let rawId =
			typeof item.id === "string"
				? item.id.trim()
				: typeof item.name === "string"
					? item.name.trim()
					: "";
		if (!rawId) continue;
		if ((providerId === "google" || rawId.startsWith("models/")) && rawId.startsWith("models/")) {
			rawId = rawId.slice("models/".length);
		}
		if (!rawId || rawId.length > 160 || seen.has(rawId)) continue;
		seen.add(rawId);

		const displayName =
			typeof item.display_name === "string" && item.display_name.trim()
				? item.display_name.trim()
				: typeof item.displayName === "string" && item.displayName.trim()
					? item.displayName.trim()
					: typeof item.name === "string" && item.name.trim() && !item.name.startsWith("models/")
						? item.name.trim()
						: rawId;
		const { reasoning, supportsImages } = inferModelCapabilities(rawId, item);
		const created =
			typeof item.created === "number" && Number.isFinite(item.created) ? item.created : undefined;
		normalized.push({
			id: rawId,
			name: displayName,
			reasoning,
			supportsImages,
			created,
		});
	}

	const chatFiltered = normalized.filter((m) => !NON_CHAT_MODEL_RE.test(m.id));
	const effective = chatFiltered.length > 0 ? chatFiltered : normalized;

	effective.sort((a, b) => {
		const ca = a.created ?? 0;
		const cb = b.created ?? 0;
		if (cb !== ca) return cb - ca;
		return b.id.localeCompare(a.id, "en", { numeric: true });
	});

	return effective.slice(0, 120).map(({ id, name, reasoning, supportsImages }) => ({
		id,
		name,
		reasoning,
		supportsImages,
	}));
}

function sanitizeDiscoveredModels(models) {
	if (!Array.isArray(models)) return [];
	const seen = new Set();
	const out = [];
	for (const item of models) {
		if (!item || typeof item !== "object") continue;
		const id = typeof item.id === "string" ? item.id.trim() : "";
		if (!id || id.length > 160 || seen.has(id)) continue;
		seen.add(id);
		out.push({
			id,
			...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim().slice(0, 160) } : {}),
			reasoning: Boolean(item.reasoning),
			supportsImages: Boolean(item.supportsImages),
		});
		if (out.length >= 120) break;
	}
	return out;
}

async function discoverProviderModels({
	providerId,
	apiKey,
	baseUrl,
	timeoutMs = 8000,
	fetchImpl = fetch,
}) {
	const pid = String(providerId ?? "").trim();
	const requests = buildModelDiscoveryRequests({ providerId: pid, apiKey, baseUrl });
	if (requests.length === 0) {
		return {
			ok: false,
			providerId: pid,
			models: [],
			error: "缺少有效的 API 密钥或接口 Base URL",
		};
	}

	let lastError = "未能获取到模型列表";
	let lastStatus;

	for (const reqSpec of requests) {
		try {
			const res = await fetchImpl(reqSpec.url, {
				method: "GET",
				headers: reqSpec.headers,
				signal: AbortSignal.timeout(timeoutMs),
			});
			lastStatus = res.status;
			if (!res.ok) {
				const errText = await res.text().catch(() => "");
				let errDetail = "";
				try {
					const parsedErr = errText ? JSON.parse(errText) : null;
					errDetail = parsedErr?.error?.message || parsedErr?.message || "";
				} catch {
					errDetail = errText.trim().slice(0, 120);
				}
				lastError = `HTTP ${res.status}${errDetail ? `: ${errDetail}` : ""}`;
				if (res.status === 401 || res.status === 403) {
					break;
				}
				continue;
			}
			const data = await res.json();
			const models = parseDiscoveredModelsPayload(pid, data);
			return {
				ok: true,
				providerId: pid,
				models,
				endpoint: reqSpec.url,
				fetchedAt: new Date().toISOString(),
			};
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
		}
	}

	return {
		ok: false,
		providerId: pid,
		models: [],
		status: lastStatus,
		error: lastError,
	};
}

module.exports = {
	BUILTIN_DEFAULT_URLS,
	BUILTIN_ENV_VARS,
	buildModelDiscoveryRequests,
	parseDiscoveredModelsPayload,
	sanitizeDiscoveredModels,
	discoverProviderModels,
};
