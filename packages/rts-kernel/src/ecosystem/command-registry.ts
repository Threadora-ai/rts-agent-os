import type { EcosystemCommandEntry, EcosystemManifest } from "../contracts/types.ts";
import { RESERVED_COMMAND_ALIASES } from "./ecosystem-registry.ts";

export interface SlashCommandExpansionResult {
	matched: boolean;
	reserved?: boolean;
	blocked?: boolean;
	token?: string;
	entry?: EcosystemCommandEntry;
	expandedText?: string;
	rawArgs?: string;
	positionalArgs?: string[];
	error?: string;
}

/**
 * Quote-aware argument tokenizer preserving Windows paths (e.g. C:\Users\alice\a.ts or "C:\Program Files\x").
 */
export function parseCommandArgs(rawArgs: string): string[] {
	const args: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	let inToken = false;

	for (let i = 0; i < rawArgs.length; i += 1) {
		const ch = rawArgs[i];
		if (quote === '"') {
			if (ch === "\\" && rawArgs[i + 1] === '"') {
				current += '"';
				inToken = true;
				i += 1;
				continue;
			}
			if (ch === '"') {
				quote = undefined;
				inToken = true;
				continue;
			}
			current += ch;
			inToken = true;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				quote = undefined;
				inToken = true;
				continue;
			}
			current += ch;
			inToken = true;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			inToken = true;
			continue;
		}
		if (/\s/u.test(ch)) {
			if (inToken) {
				args.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		current += ch;
		inToken = true;
	}

	if (inToken) {
		args.push(current);
	}
	return args;
}

function findUniqueCaseInsensitive<T>(
	items: readonly T[],
	getKey: (item: T) => string | undefined,
	target: string,
): T | undefined {
	const lower = target.toLowerCase();
	const matches = items.filter((item) => getKey(item)?.toLowerCase() === lower);
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Expand a leading `/command` against the resolved ecosystem manifest in a single non-recursive pass.
 * Built-in reserved commands (including `/compact`) are never shadowed by bare short aliases.
 */
export function expandSlashCommand(text: string, manifest: EcosystemManifest): SlashCommandExpansionResult {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("/")) {
		return { matched: false };
	}
	const match = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/u);
	if (!match) {
		return { matched: false };
	}
	const token = match[1];
	const rawArgs = (match[2] ?? "").trim();

	if (RESERVED_COMMAND_ALIASES.has(token.toLowerCase())) {
		return {
			matched: false,
			reserved: true,
			token,
		};
	}

	let entry =
		manifest.commands.find((cmd) => cmd.qualifiedName === token) ??
		findUniqueCaseInsensitive(manifest.commands, (cmd) => cmd.qualifiedName, token) ??
		manifest.commands.find((cmd) => cmd.shortAlias === token) ??
		findUniqueCaseInsensitive(manifest.commands, (cmd) => cmd.shortAlias, token);

	if (!entry) {
		const sameName = manifest.commands.filter((cmd) => cmd.name.toLowerCase() === token.toLowerCase());
		if (sameName.length > 1) {
			const qualifiedChoices = sameName.map((cmd) => `/${cmd.qualifiedName}`).join(" 或 ");
			return {
				matched: false,
				token,
				error: `斜杠命令 "/${token}" 在多个插件或工作区中重名，请改用完整限定名：${qualifiedChoices}`,
			};
		}
		if (sameName.length === 1) {
			entry = sameName[0];
		} else {
			return { matched: false, token };
		}
	}

	if (entry.executableRisk || entry.trustStatus === "unsupported") {
		return {
			matched: true,
			blocked: true,
			token,
			entry,
			error: `已拦截斜杠命令 "/${entry.qualifiedName}"：该命令模板包含被禁用的可执行 Shell 片段，不允许运行。`,
		};
	}

	if (!entry.enabled) {
		return {
			matched: true,
			blocked: true,
			token,
			entry,
			error: `斜杠命令 "/${entry.qualifiedName}" 已在当前工作区生态设置中禁用。`,
		};
	}

	const positionalArgs = parseCommandArgs(rawArgs);
	let sawPlaceholder = false;
	let expanded = entry.template.replace(/\$(?:ARGUMENTS|([1-9]))/gu, (_whole, digit?: string) => {
		sawPlaceholder = true;
		if (digit) {
			const index = Number(digit) - 1;
			return positionalArgs[index] ?? "";
		}
		return rawArgs;
	});

	if (!sawPlaceholder && rawArgs.length > 0) {
		const trimmedBody = expanded.trimEnd();
		expanded = trimmedBody ? `${trimmedBody}\n\n${rawArgs}` : rawArgs;
	}

	return {
		matched: true,
		blocked: false,
		token,
		entry,
		expandedText: expanded,
		rawArgs,
		positionalArgs,
	};
}
