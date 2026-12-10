import { validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { SquadMemberProfile, SquadPresetV1 } from "../contracts/types.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";

const SECRET_KEYS = new Set(["apiKey", "apikey", "api_key", "secret", "token", "password"]);
const SECRET_VALUE_PATTERN = /^(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+\S{12,})$/;

export class PresetValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PresetValidationError";
	}
}

export function createDefaultSquadPreset(providerId = "deepseek", modelId = "deepseek-chat"): SquadPresetV1 {
	return {
		v: 1,
		presetId: "rts-opc-standard-v1",
		name: "RTS-Agent OS OPC Standard Corps",
		description: "Balanced Blue-Team build corps + Red-Team verification squad",
		members: [
			{
				id: "blue-scout",
				name: "Recon Scout",
				adapterType: "pi-model",
				faction: "blue",
				role: "scout",
				providerId,
				modelId,
				inheritDefaultModel: true,
				apiKeyEnvVar: providerId === "deepseek" ? "DEEPSEEK_API_KEY" : "ARK_API_KEY",
				systemPrompt:
					"You are an RTS Recon Scout. Survey the goal and existing files, match sector count to real file modularity (use 1 focused sector for a single self-contained file deliverable, and multi-sector parallel partitions for independent files/modules), and emit valid JSON with disjoint writeRoots.",
				allowedTools: ["read", "grep", "find", "ls"],
				budgetSharePct: 20,
				visualMeta: { codename: "FOG-RECON-01", accent: "#38bdf8", badge: "Recon" },
			},
			{
				id: "blue-builder-core",
				name: "Core Combat Engineer",
				adapterType: "pi-model",
				faction: "blue",
				role: "builder",
				providerId,
				modelId,
				inheritDefaultModel: true,
				apiKeyEnvVar: providerId === "deepseek" ? "DEEPSEEK_API_KEY" : "ARK_API_KEY",
				systemPrompt:
					"You are a Blue-Team Combat Engineer. Deliver complete, runnable, polished files cleanly via <=10 KB write/edit calls inside leased writeRoots without placeholders. For large single-file HTML/SVG/CSS pages, scaffold unique anchor comments first and fill them in 2-3 concise edits (~12-20 KB total). Never run exploratory shell commands (Get-Location, node --version) or custom PowerShell/Python scripts to validate static HTML/SVG—Red-Team Wave 1-3 verifies automatically.",
				allowedTools: ["read", "write", "edit", "grep", "find", "ls", "powershell", "bash"],
				budgetSharePct: 80,
				visualMeta: { codename: "ENG-CORE-01", accent: "#3b82f6", badge: "Builder" },
			},
			{
				id: "blue-repair",
				name: "Field Repair Engineer",
				adapterType: "pi-model",
				faction: "blue",
				role: "repair",
				providerId,
				modelId,
				inheritDefaultModel: true,
				apiKeyEnvVar: providerId === "deepseek" ? "DEEPSEEK_API_KEY" : "ARK_API_KEY",
				systemPrompt:
					"You are a Blue-Team Field Repair Engineer. Rely on Scoped Visible Files already in context (avoid full-file re-reads), fix Red-Team findings via concise surgical edit hunks (<6 KB) rather than full-file write rewrites, and finish immediately once static HTML/SVG fixes are saved without running PowerShell/Python/grep validation loops.",
				allowedTools: ["read", "write", "edit", "grep", "find", "ls", "powershell", "bash"],
				budgetSharePct: 75,
				visualMeta: { codename: "REPAIR-01", accent: "#10b981", badge: "Repair" },
			},
			{
				id: "red-tester",
				name: "Red-Team Strike Tester",
				adapterType: "pi-model",
				faction: "red",
				role: "tester",
				providerId,
				modelId,
				inheritDefaultModel: true,
				apiKeyEnvVar: providerId === "deepseek" ? "DEEPSEEK_API_KEY" : "ARK_API_KEY",
				systemPrompt:
					"You are a Red-Team Strike Tester. Attack the delivered build with real compilation, edge-case tests, security scans, and compliance audits.",
				allowedTools: ["read", "grep", "find", "ls", "powershell", "bash"],
				budgetSharePct: 30,
				visualMeta: { codename: "RED-STRIKE-01", accent: "#ef4444", badge: "Red Wave" },
			},
		],
	};
}

function assertNoInlineSecrets(obj: unknown, path: string): void {
	if (!obj || typeof obj !== "object") return;
	if (Array.isArray(obj)) {
		for (let idx = 0; idx < obj.length; idx += 1) {
			assertNoInlineSecrets(obj[idx], `${path}[${idx}]`);
		}
		return;
	}
	for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
		const childPath = `${path}.${key}`;
		if (SECRET_KEYS.has(key) && typeof value === "string" && value.trim().length > 0) {
			throw new PresetValidationError(
				`Raw credential field "${childPath}" is forbidden in portable presets; use "apiKeyEnvVar" reference instead`,
			);
		}
		if (typeof value === "string" && SECRET_VALUE_PATTERN.test(value.trim())) {
			throw new PresetValidationError(
				`Literal secret token detected at "${childPath}"; presets must only store credential references`,
			);
		}
		if (typeof value === "object" && value !== null) {
			assertNoInlineSecrets(value, childPath);
		}
	}
}

export function validateSquadMember(raw: unknown): SquadMemberProfile {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new PresetValidationError("Squad member must be an object");
	}
	assertNoInlineSecrets(raw, "member");

	const record = raw as Record<string, unknown>;
	const requiredStrings = ["id", "name", "providerId", "modelId", "systemPrompt"] as const;
	for (const field of requiredStrings) {
		if (typeof record[field] !== "string" || record[field].trim().length === 0) {
			throw new PresetValidationError(`Squad member field "${field}" must be a non-empty string`);
		}
	}

	const adapterType = record.adapterType;
	if (adapterType !== "pi-model" && adapterType !== "mcp-specialist" && adapterType !== "external-cli") {
		throw new PresetValidationError(`Invalid adapterType "${String(adapterType)}"`);
	}

	const faction = record.faction;
	if (faction !== "blue" && faction !== "red") {
		throw new PresetValidationError(`Invalid faction "${String(faction)}"`);
	}

	const validRoles = new Set([
		"scout",
		"architect",
		"builder",
		"repair",
		"tester",
		"security",
		"compliance",
		"custom",
	]);
	if (typeof record.role !== "string" || !validRoles.has(record.role)) {
		throw new PresetValidationError(`Invalid role "${String(record.role)}"`);
	}

	if (!Array.isArray(record.allowedTools) || record.allowedTools.some((t) => typeof t !== "string" || !t.trim())) {
		throw new PresetValidationError("allowedTools must be an array of non-empty strings");
	}

	const share = Number(record.budgetSharePct);
	if (!Number.isFinite(share) || share <= 0 || share > 100) {
		throw new PresetValidationError(`budgetSharePct must be between 1 and 100, got ${String(record.budgetSharePct)}`);
	}

	if (record.adapterType === "external-cli" && (typeof record.cliCommand !== "string" || !record.cliCommand.trim())) {
		throw new PresetValidationError("external-cli member requires non-empty cliCommand");
	}

	if (record.mcpServers !== undefined) {
		if (!record.mcpServers || typeof record.mcpServers !== "object" || Array.isArray(record.mcpServers)) {
			throw new PresetValidationError("mcpServers must be an object map keyed by server name");
		}
		for (const [serverName, cfg] of Object.entries(record.mcpServers as Record<string, unknown>)) {
			const result = validateMcpServerConfig(serverName, cfg);
			if (result.kind === "invalid") {
				throw new PresetValidationError(`Invalid MCP server "${serverName}": ${result.error}`);
			}
		}
	}

	return {
		id: String(record.id).trim(),
		name: String(record.name).trim(),
		adapterType,
		faction,
		role: record.role as SquadMemberProfile["role"],
		providerId: String(record.providerId).trim(),
		modelId: String(record.modelId).trim(),
		...(typeof record.inheritDefaultModel === "boolean" ? { inheritDefaultModel: record.inheritDefaultModel } : {}),
		...(typeof record.baseUrl === "string" && record.baseUrl.trim() ? { baseUrl: record.baseUrl.trim() } : {}),
		...(typeof record.apiKeyEnvVar === "string" && record.apiKeyEnvVar.trim()
			? { apiKeyEnvVar: record.apiKeyEnvVar.trim() }
			: {}),
		systemPrompt: String(record.systemPrompt),
		allowedTools: [...(record.allowedTools as string[])],
		budgetSharePct: share,
		...(record.mcpServers ? { mcpServers: structuredClone(record.mcpServers as Record<string, unknown>) } : {}),
		...(typeof record.cliCommand === "string" && record.cliCommand.trim()
			? { cliCommand: record.cliCommand.trim() }
			: {}),
		...(record.visualMeta && typeof record.visualMeta === "object"
			? { visualMeta: structuredClone(record.visualMeta as SquadMemberProfile["visualMeta"]) }
			: {}),
	};
}

function sanitizeMemberForExport(member: SquadMemberProfile): SquadMemberProfile {
	const clone = structuredClone(member) as unknown as Record<string, unknown>;
	for (const key of SECRET_KEYS) {
		delete clone[key];
	}
	return clone as unknown as SquadMemberProfile;
}

export class BarracksRegistry {
	private presetId: string;
	private presetName: string;
	private presetDescription: string;
	private readonly members = new Map<string, SquadMemberProfile>();
	private readonly store?: SqliteStore;

	constructor(initialPreset?: SquadPresetV1, store?: SqliteStore) {
		const base = initialPreset ?? createDefaultSquadPreset();
		this.presetId = base.presetId;
		this.presetName = base.name;
		this.presetDescription = base.description;
		this.store = store;

		if (this.store) {
			if (!this.store.isBarracksSeeded()) {
				const seeded = base.members.map((m) => validateSquadMember(m));
				for (const m of seeded) {
					this.members.set(m.id, m);
				}
				this.store.replaceBarracksMembers(seeded);
				this.store.markBarracksSeeded();
			} else {
				const persisted = this.store.listBarracksMembers();
				for (const raw of persisted) {
					const m = validateSquadMember(raw);
					this.members.set(m.id, m);
				}
			}
			return;
		}

		for (const m of base.members) {
			const validated = validateSquadMember(m);
			this.members.set(validated.id, validated);
		}
	}

	listMembers(faction?: "blue" | "red"): SquadMemberProfile[] {
		const all = [...this.members.values()];
		return faction ? all.filter((m) => m.faction === faction) : all;
	}

	getMember(id: string): SquadMemberProfile | undefined {
		return this.members.get(id);
	}

	findMemberForRole(faction: "blue" | "red", role: SquadMemberProfile["role"]): SquadMemberProfile | undefined {
		const list = this.listMembers(faction);
		return list.find((m) => m.role === role) ?? list[0];
	}

	upsertMember(rawMember: unknown): SquadMemberProfile {
		const member = validateSquadMember(rawMember);
		this.members.set(member.id, member);
		this.store?.upsertBarracksMember(member);
		return member;
	}

	removeMember(id: string): boolean {
		const existed = this.members.delete(id);
		if (existed) {
			this.store?.removeBarracksMember(id);
		}
		return existed;
	}

	resetDefaults(defaultProviderId = "deepseek", defaultModelId = "deepseek-chat"): SquadMemberProfile[] {
		const fresh = createDefaultSquadPreset(defaultProviderId, defaultModelId);
		this.presetId = fresh.presetId;
		this.presetName = fresh.name;
		this.presetDescription = fresh.description;
		const validated = fresh.members.map((m) => validateSquadMember(m));
		this.members.clear();
		for (const m of validated) {
			this.members.set(m.id, m);
		}
		if (this.store) {
			this.store.replaceBarracksMembers(validated);
			this.store.markBarracksSeeded();
		}
		return validated;
	}

	exportPreset(format: "json" | "yaml" = "json"): string {
		const preset: SquadPresetV1 = {
			v: 1,
			presetId: this.presetId,
			name: this.presetName,
			description: this.presetDescription,
			members: this.listMembers().map(sanitizeMemberForExport),
		};
		return format === "yaml" ? stringifyYaml(preset) : `${JSON.stringify(preset, null, 2)}\n`;
	}

	importPreset(rawText: string, format: "json" | "yaml" = "json"): SquadPresetV1 {
		let parsed: unknown;
		try {
			parsed = format === "yaml" ? parseYaml(rawText, { maxAliasCount: 25 }) : JSON.parse(rawText);
		} catch (error) {
			throw new PresetValidationError(
				`Failed to parse ${format.toUpperCase()} preset: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new PresetValidationError("Preset root must be an object");
		}
		assertNoInlineSecrets(parsed, "preset");

		const obj = parsed as Record<string, unknown>;
		if (obj.v !== 1) {
			throw new PresetValidationError(`Unsupported preset version: ${String(obj.v)}`);
		}
		if (typeof obj.presetId !== "string" || !obj.presetId.trim()) {
			throw new PresetValidationError("Preset requires non-empty presetId");
		}
		if (typeof obj.name !== "string" || !obj.name.trim()) {
			throw new PresetValidationError("Preset requires non-empty name");
		}
		if (!Array.isArray(obj.members) || obj.members.length === 0) {
			throw new PresetValidationError("Preset requires at least one member");
		}

		const validatedMembers = obj.members.map(validateSquadMember);
		this.presetId = obj.presetId.trim();
		this.presetName = obj.name.trim();
		this.presetDescription = typeof obj.description === "string" ? obj.description : "";
		this.members.clear();
		for (const member of validatedMembers) {
			this.members.set(member.id, member);
		}
		if (this.store) {
			this.store.replaceBarracksMembers(validatedMembers);
			this.store.markBarracksSeeded();
		}

		return {
			v: 1,
			presetId: this.presetId,
			name: this.presetName,
			description: this.presetDescription,
			members: validatedMembers,
		};
	}
}
