import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const {
	buildModelDiscoveryRequests,
	discoverProviderModels,
	parseDiscoveredModelsPayload,
} = require("../electron/model-discovery.cjs");

describe("model-discovery", () => {
	it("builds protocol-specific /models requests for OpenAI, DeepSeek, Anthropic, Google, and custom URLs", () => {
		const ds = buildModelDiscoveryRequests({
			providerId: "deepseek",
			apiKey: "sk-ds",
			baseUrl: "https://api.deepseek.com",
		});
		assert.equal(ds[0].url, "https://api.deepseek.com/models");
		assert.equal(ds[1].url, "https://api.deepseek.com/v1/models");
		assert.equal(ds[0].headers.Authorization, "Bearer sk-ds");

		const oai = buildModelDiscoveryRequests({
			providerId: "openai",
			apiKey: "sk-oai",
			baseUrl: "https://api.openai.com/v1/",
		});
		assert.deepEqual(
			oai.map((r) => r.url),
			["https://api.openai.com/v1/models"],
		);

		const claude = buildModelDiscoveryRequests({
			providerId: "anthropic",
			apiKey: "sk-ant",
			baseUrl: "https://api.anthropic.com",
		});
		assert.equal(claude[0].url, "https://api.anthropic.com/v1/models");
		assert.equal(claude[0].headers["x-api-key"], "sk-ant");
		assert.equal(claude[0].headers["anthropic-version"], "2023-06-01");

		const gemini = buildModelDiscoveryRequests({
			providerId: "google",
			apiKey: "AIza-test",
			baseUrl: "https://generativelanguage.googleapis.com",
		});
		assert.equal(gemini[0].url, "https://generativelanguage.googleapis.com/v1beta/models");
		assert.equal(gemini[0].headers["x-goog-api-key"], "AIza-test");
	});

	it("parses OpenAI and Gemini payloads, filters non-chat embeddings/audio, and infers capabilities", () => {
		const parsedOpenAi = parseDiscoveredModelsPayload("openai", {
			object: "list",
			data: [
				{ id: "text-embedding-3-small", created: 1700000100 },
				{ id: "whisper-1", created: 1700000050 },
				{ id: "gpt-4.1", created: 1740000000 },
				{ id: "gpt-5.5", created: 1765000000 },
			],
		});
		assert.deepEqual(
			parsedOpenAi.map((m) => m.id),
			["gpt-5.5", "gpt-4.1"],
		);
		assert.equal(parsedOpenAi[0].reasoning, true);
		assert.equal(parsedOpenAi[0].supportsImages, true);

		const parsedGemini = parseDiscoveredModelsPayload("google", {
			models: [
				{
					name: "models/embedding-001",
					supportedGenerationMethods: ["embedContent"],
				},
				{
					name: "models/gemini-2.5-pro",
					displayName: "Gemini 2.5 Pro",
					supportedGenerationMethods: ["generateContent", "countTokens"],
				},
			],
		});
		assert.equal(parsedGemini.length, 1);
		assert.equal(parsedGemini[0].id, "gemini-2.5-pro");
		assert.equal(parsedGemini[0].reasoning, true);
		assert.equal(parsedGemini[0].supportsImages, true);
	});

	it("falls back cleanly across candidate endpoints and never throws on network/auth failure", async () => {
		const seenUrls = [];
		const okResult = await discoverProviderModels({
			providerId: "my-relay",
			apiKey: "sk-relay",
			baseUrl: "http://127.0.0.1:8787",
			fetchImpl: async (url) => {
				seenUrls.push(url);
				if (url.endsWith("/models") && !url.endsWith("/v1/models")) {
					return new Response("not found", { status: 404 });
				}
				return new Response(
					JSON.stringify({
						data: [{ id: "latest-coder-v2", created: 1766000000 }],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		});
		assert.deepEqual(seenUrls, [
			"http://127.0.0.1:8787/models",
			"http://127.0.0.1:8787/v1/models",
		]);
		assert.equal(okResult.ok, true);
		assert.equal(okResult.models[0].id, "latest-coder-v2");

		const failResult = await discoverProviderModels({
			providerId: "openai",
			apiKey: "bad-key",
			baseUrl: "https://api.openai.com/v1",
			fetchImpl: async () =>
				new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), { status: 401 }),
		});
		assert.equal(failResult.ok, false);
		assert.equal(failResult.models.length, 0);
		assert.match(failResult.error, /401/);
		assert.match(failResult.error, /Incorrect API key/);
	});

	it("supports zhipu/dashscope/moonshot endpoints and infers Chinese reasoning and vision capabilities", () => {
		const zhipu = buildModelDiscoveryRequests({ providerId: "zhipu", apiKey: "zp-key" });
		assert.equal(zhipu[0].url, "https://open.bigmodel.cn/api/paas/v4/models");

		const dashscope = buildModelDiscoveryRequests({ providerId: "dashscope", apiKey: "ds-key" });
		assert.equal(dashscope[0].url, "https://dashscope.aliyuncs.com/compatible-mode/v1/models");

		const moonshot = buildModelDiscoveryRequests({ providerId: "moonshot", apiKey: "ms-key" });
		assert.equal(moonshot[0].url, "https://api.moonshot.cn/v1/models");

		const parsed = parseDiscoveredModelsPayload("zhipu", {
			data: [
				{ id: "deepseek-v4", created: 1770000005 },
				{ id: "cheetah", created: 1770000004 },
				{ id: "glm-4.6v-flash", created: 1770000003 },
				{ id: "qwen-vl-max", created: 1770000002 },
				{ id: "kimi-k2.5", created: 1770000001 },
				{ id: "gpt-5.4", created: 1770000000 },
			],
		});
		const byId = new Map(parsed.map((m) => [m.id, m]));
		assert.equal(byId.get("deepseek-v4")?.reasoning, true);
		assert.equal(byId.get("cheetah")?.reasoning, true);
		assert.equal(byId.get("glm-4.6v-flash")?.reasoning, true);
		assert.equal(byId.get("glm-4.6v-flash")?.supportsImages, true);
		assert.equal(byId.get("qwen-vl-max")?.supportsImages, true);
		assert.equal(byId.get("kimi-k2.5")?.reasoning, true);
		assert.equal(byId.get("kimi-k2.5")?.supportsImages, true);
		assert.equal(byId.get("gpt-5.4")?.reasoning, true);
		assert.equal(byId.get("gpt-5.4")?.supportsImages, true);
	});
});
