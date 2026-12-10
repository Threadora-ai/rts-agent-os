import {
	BarracksRegistry,
	BUILTIN_PROVIDER_PRESETS,
	createDefaultSquadPreset,
	createIsolatedModelRuntime,
	PresetValidationError,
	RuntimeKeyStore,
} from "@rts/kernel";
import { describe, expect, it } from "vitest";

describe("BarracksRegistry & Provider Presets", () => {
	it("exports and re-imports JSON and YAML presets without leaking raw secrets", () => {
		const registry = new BarracksRegistry(createDefaultSquadPreset("deepseek", "deepseek-chat"));
		registry.upsertMember({
			id: "ark-architect",
			name: "Doubao Volcano Architect",
			adapterType: "pi-model",
			faction: "blue",
			role: "architect",
			providerId: "volcano-ark",
			modelId: "doubao-seed-1-6-250615",
			baseUrl: BUILTIN_PROVIDER_PRESETS["volcano-ark"].baseUrl,
			apiKeyEnvVar: "ARK_API_KEY",
			systemPrompt: "Design system contracts cleanly.",
			allowedTools: ["read", "grep", "find", "ls"],
			budgetSharePct: 35,
			mcpServers: {
				local_fs: {
					command: "node",
					args: ["-v"],
				},
			},
		});

		const yamlText = registry.exportPreset("yaml");
		expect(yamlText).toContain("ark-architect");
		expect(yamlText).toContain("ARK_API_KEY");

		const importedRegistry = new BarracksRegistry();
		const parsed = importedRegistry.importPreset(yamlText, "yaml");
		expect(parsed.members.some((m) => m.id === "ark-architect")).toBe(true);
		expect(importedRegistry.getMember("ark-architect")?.providerId).toBe("volcano-ark");
	});

	it("rejects presets containing literal API keys or invalid MCP configs", () => {
		const registry = new BarracksRegistry();
		const badSecretPreset = JSON.stringify({
			v: 1,
			presetId: "bad",
			name: "Bad Preset",
			description: "Contains inline key",
			members: [
				{
					id: "leak-1",
					name: "Leaky",
					adapterType: "pi-model",
					faction: "blue",
					role: "builder",
					providerId: "deepseek",
					modelId: "deepseek-chat",
					apiKey: "sk-1234567890abcdef1234",
					systemPrompt: "hi",
					allowedTools: ["read"],
					budgetSharePct: 50,
				},
			],
		});
		expect(() => registry.importPreset(badSecretPreset, "json")).toThrow(PresetValidationError);

		expect(() =>
			registry.upsertMember({
				id: "bad-mcp",
				name: "Bad MCP",
				adapterType: "mcp-specialist",
				faction: "blue",
				role: "custom",
				providerId: "deepseek",
				modelId: "deepseek-chat",
				systemPrompt: "hi",
				allowedTools: ["read"],
				budgetSharePct: 20,
				mcpServers: {
					broken: { type: "sse", url: "https://example.com/sse" },
				},
			}),
		).toThrow(PresetValidationError);
	});

	it("resolves isolated pi ModelRuntime for DeepSeek, Volcano Ark, and custom OpenAI-compatible providers", async () => {
		const keyStore = new RuntimeKeyStore();
		keyStore.setApiKey("deepseek", "test-ds-key");
		keyStore.setApiKey("volcano-ark", "test-ark-key");
		keyStore.registerCustomProvider({
			providerId: "local-vllm",
			baseUrl: "http://127.0.0.1:8000/v1",
			modelId: "qwen-coder-32b",
		});
		keyStore.setApiKey("local-vllm", "test-vllm-key");

		const ds = await createIsolatedModelRuntime({
			keyStore,
			providerId: "deepseek",
			modelId: "deepseek-chat",
		});
		expect(ds.model.id).toBe("deepseek-chat");
		expect(ds.model.baseUrl).toBe("https://api.deepseek.com");

		const ark = await createIsolatedModelRuntime({
			keyStore,
			providerId: "volcano-ark",
			modelId: "ep-custom-doubao-endpoint",
		});
		expect(ark.model.id).toBe("ep-custom-doubao-endpoint");
		expect(ark.model.baseUrl).toBe("https://ark.cn-beijing.volces.com/api/v3");

		const custom = await createIsolatedModelRuntime({
			keyStore,
			providerId: "local-vllm",
			modelId: "qwen-coder-32b",
		});
		expect(custom.model.baseUrl).toBe("http://127.0.0.1:8000/v1");

		expect(() => keyStore.setApiKey("deepseek", "你的DeepSeek密钥")).toThrow(/non-ASCII/);
	});
});
