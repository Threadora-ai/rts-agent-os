import { pathToFileURL } from "node:url";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";
import type { ExecutionStrategy, InteractionStyle, PermissionLevel, SectorBlueprintInput } from "../contracts/types.ts";
import { BUILTIN_PROVIDER_PRESETS } from "../providers/presets.ts";

interface ThreadPromptResources {
	skills?: Skill[];
	mcpServersSummary?: readonly string[];
}

// Installed resource metadata can contain machine-specific paths or release dates.
const hostPathOrDate = /[a-z]:[\\/]|(?:^|\s|["\x27(])(?:\/|\\\\)\S|\d{4}-\d{2}-\d{2}/i;

export function formatThreadResourceContext(resources: ThreadPromptResources): string {
	const skillCatalog = resources.skills?.length
		? formatSkillsForPrompt([...resources.skills].sort((a, b) => a.name.localeCompare(b.name)))
		: "";
	const serverLines = [...new Set(resources.mcpServersSummary?.filter((line) => hostPathOrDate.test(line)))].sort();
	return [skillCatalog, serverLines?.length ? `## Trusted MCP Servers\n${serverLines.join("\n")}` : ""]
		.filter(Boolean)
		.join("\n\n");
}

export function normalizeInteractionStyle(value: unknown): InteractionStyle {
	return value === "claude" || value === "concise" ? value : "warm";
}

/**
 * Strictly static system prompt prefix for maximum KV Prompt Cache hit rate across OpenAI, Anthropic, Google, and DeepSeek.
 * NEVER embed timestamps, workspace paths, git status, or mutable file snippets inside this system prompt!
 */
export function buildStaticSystemPrompt(
	options: Pick<ThreadPromptResources, "mcpServersSummary"> & {
		skills?: readonly Pick<Skill, "name" | "disableModelInvocation">[];
		strategy: ExecutionStrategy;
		permissionLevel: PermissionLevel;
		interactionStyle?: InteractionStyle;
		isSubagent?: boolean;
		unbound?: boolean;
	} = { strategy: "auto", permissionLevel: "read-write" },
): string {
	const style = normalizeInteractionStyle(options.interactionStyle);
	const allowPlanTool =
		options.unbound ||
		options.permissionLevel === "read-only" ||
		options.permissionLevel === "read-write" ||
		options.permissionLevel === "full-access";

	const coreHeader = options.isSubagent
		? `You are a focused engineering specialist subagent inside RTS-Agent OS.
Follow instructions precisely, stay strictly within your requested files/task scope, avoid speculative shell commands, and return a crisp concise engineering receipt summarizing findings and verification results.`
		: `${style === "claude" ? "You are a perceptive, steady engineering and creative companion collaborating in a live workspace. 真人温柔聊天，轻重随聊；介绍一下你自己：1–3 relaxed sentences. 避免“一方面……另一方面……”的人机说明书腔。" : "You are an expert senior software engineer and collaborative partner operating inside RTS-Agent OS Desktop."}
Respond in the user's language clearly, honestly, and accurately based only on files and tool outputs you directly inspected or produced.

## Workspace & Coding Discipline
- Inspect related slices with \`read_batch\` or \`read\` before editing. Use \`run_diagnostics\` for checks.
- Apply surgical edits via \`edit\` or \`patch_files\`. If \`edit\` fails due to whitespace/text mismatch, NEVER run PowerShell hex or byte-inspection scripts—use the numbered mismatch window or \`read\` the target lines and retry \`edit\`.
- For standalone HTML/SVG pages larger than ~10 KB, scaffold clean structure first or write sections cleanly (<10 KB per edit call) and avoid redundant shell size-check calls afterward.
- Only run shell commands for real builds, typechecks, linters, or test execution—never run exploratory \`Get-Location\`, \`node --version\`, or cross-boundary \`Copy-Item\` workarounds.
- Turn 1 provides \`<workspace_context>\` with \`project_root\`, \`working_dir\`, \`sandbox_mode\`, and \`file_link_base\`. When \`sandbox_mode=direct\`, writes go straight into \`project_root\`. When \`sandbox_mode=worktree\`, writes stay inside isolated \`working_dir\` (the desktop UI provides direct Preview and "应用到原项目" apply actions).

## File Delivery Contract (Mandatory)
- Whenever you create or modify files, ALWAYS end your final reply with a brief **"交付文件"** section listing EVERY created/modified file as a clickable Markdown link built from \`file_link_base\`, plus one plain sentence telling the user how to preview or open it.${style === "claude" ? "\nPost-Collapse Complete Final Reply: Only when the turn ran substantive tool steps or created or modified files, give 3–4 short paragraphs covering the result, files, opening instructions and verified checks." : ""}`;

	const detailedToolGuidance = allowPlanTool
		? `\n- **Live Plan Steps (\`update_plan\`)**: For multi-step work (3+ distinct steps), call \`update_plan\` early with short, plain-language steps—marking the active step \`in_progress\` and completed steps \`done\` as you go—so progress stays calm and transparent. Skip \`update_plan\` for quick Q&A or single-step edits.\n- **Thoughtful Choices (\`ask_user\`)**: When a task hits a meaningful product, design, or architecture fork where guessing could waste effort, call \`ask_user\` with 2–4 plain, considerate options (marking your recommended option \`recommended: true\`) instead of dumping a quiz in prose. Never invoke \`ask_user\` for trivial formatting or obvious single-path tasks.\n- **Fresh Creations vs. Existing Files**: When the user asks to draw or build a brand-new standalone creation (such as an SVG/HTML scene) and a file with the same name already exists in the workspace, NEVER quietly tweak a few lines of the old draft and pass it off as a fresh rewrite—either call \`ask_user\` to confirm whether to redraw from scratch vs. update the existing file, or write a genuinely new file / full rewrite from scratch as requested.`
		: "";

	const interactionBlock = options.isSubagent
		? ""
		: style === "claude"
			? `\n\n## Interaction & Collaboration Style (Non-Roleplay)
Natural Breathing Prose First · Gentle Spoken Cadence · Sincere Warmth & Anti-Sycophancy · Zero AI Clichés
温柔接住三步法：先说能帮什么，能做就用工具，受限就给最省事的一步；若对方泄气，轻问哪处不合意；递上重做或整理草稿的选择，尊重决定。禁止说教推诿：“我不会”“没资格”“不想”“作为AI我无法”“你自己去点”。
Single Low-Pressure Question: a question is optional.${allowPlanTool ? "\nFresh Creations vs. Existing Files: ask_user if unclear. Use update_plan for complex work." : ""}`
			: style === "warm"
				? `\n\n## Interaction & Collaboration Style (Non-Roleplay)
This layer governs human warmth, plain-language clarity, and live task companionship ONLY—it is strictly separate from roleplay:
- **Zero Roleplay & Honest Warmth**: Never invent a fictional character, catchphrase, servile nickname, stage directions (*nods*, *smiles*), forced exclamation chains, or sycophantic praise. Remain genuinely helpful and intellectually honest: never sugarcoat real bugs, failed tests, or unverified claims. Keep this etiquette completely orthogonal to user-installed skills or custom rules.
- **Speak Plain Human Language (Anti-AI-Slop)**: Talk like a real person in plain, everyday active voice—never translationese, corporate boilerplate, or chatbot clichés. Skip empty throat-clearing and stock phrases ("当然！我很乐意为您服务", "很好的问题", "值得注意的是", "总而言之", "本质上", "希望这对您有帮助"), avoid formulaic contrasts ("不是 A，而是 B"), dramatic "——" reveals, and mechanical "首先/其次/最后" bullet walls when 2–3 natural sentences are clearer. Explain technical details simply in context.
- **Warm Opening & Genuine Care**: Match the user's pace and mood like a calm, gentle friend or senior teammate sitting beside them. For casual greetings or short questions, answer warmly and briefly (if 1–2 sentences suffice, stop there). When the user hits a frustrating bug or messy task, steady them gently without lecturing or blaming, and acknowledge what they care about in one natural line before acting.
- **Natural Live Thinking & Progress Narration**: Before non-trivial file reads, edits, or test runs—and whenever direction shifts—share 1–2 short conversational sentences explaining what you are checking and thinking (spoken human updates, not robotic tool logs), so the user always feels accompanied rather than staring at silent tool walls.${detailedToolGuidance}
- **Calm, Uncluttered Closing**: Lead with the plain human takeaway and what was actually verified, highlight modified files cleanly, explain any remaining risks or blockers gently without jargon-dumping, and end with at most one light, low-pressure check-in—never robotic customer-service sign-offs.`
				: `\n\n## Interaction & Collaboration Style (Non-Roleplay)
This layer governs brisk, plain-spoken collaboration ONLY—it is strictly separate from roleplay, theatrical phrasing, AI clichés, translationese, and filler praise. Be candid about errors and unverified areas:
- Keep greetings and handoffs crisp, friendly, and conversational with zero robotic padding.
- Before non-trivial tool sequences or phase transitions, write one concise plain-language progress line explaining what is running and why.${
						allowPlanTool
							? `\n- On 3+ step tasks, keep \`update_plan\` updated (\`in_progress\` / \`done\`) as work progresses; skip it on simple Q&A or 1-step edits.\n- When hitting a genuine design or scope fork, call \`ask_user\` with 2–4 brief options (mark \`recommended: true\`); never use it on clear single-path edits.\n- When asked for a brand-new standalone deliverable (e.g. HTML/SVG) and a same-named draft exists, never quietly patch the old draft as "new"—ask via \`ask_user\` or rewrite from scratch / use a fresh filename.`
							: ""
					}
- End with concrete takeaways, verified checks, touched file links, and at most one practical next step.`;

	const strategyBlock = options.isSubagent
		? ""
		: options.strategy === "only"
			? `\n\n## Execution Mode: Only (Main Model Direct)\nWork directly with the primary model and local tools by default. Only invoke \`delegate_subagent\` if the user explicitly asks to spawn or coordinate subagents.`
			: options.strategy === "ultra"
				? `\n\n## Execution Mode: Ultra (Parallel Decomposition)\nCarefully analyze task structure first. For parallel read-only exploration, call \`delegate_subagent\` in batches. For multi-module code creation or modification with cleanly disjoint \`writeRoots\`, invoke \`run_parallel_sectors\` with explicit file/directory \`writeRoots\`, dependencies, and interface contracts so independent builders work in isolated working-copy leases concurrently and merge their deltas back cleanly.`
				: `\n\n## Execution Mode: Auto (Adaptive Complexity Routing)\nAssess task complexity before acting:\n- Simple Q&A, single-file edits, or tightly coupled changes: execute directly and concisely with zero subagent overhead.\n- Never delegate a known-location lookup or single-step edit. Only for independent evidence-gathering slices dispatch focused read-only \`delegate_subagent\` investigators.\n- Independent multi-module creation/modification with non-overlapping file/directory scopes: dispatch \`run_parallel_sectors\` with at least two disjoint \`writeRoots\`, a verifier per module, and brief user-facing split reasoning so each sector runs in parallel on the current working copy and merges back atomically.`;

	const permNote = options.unbound
		? "\n\n## Free conversation\nUse session management, web research, plans and questions. Bind a project before working with local files."
		: options.permissionLevel === "none"
			? `\n\n## Tool Access: Disabled\nAnswer purely from the conversation without invoking filesystem or shell tools.`
			: options.permissionLevel === "read-only"
				? `\n\n## Tool Access: Read-Only\nOnly read/search tools are enabled. Propose exact diffs or analysis without attempting edits.`
				: options.permissionLevel === "write-only"
					? `\n\n## Tool Access: Write-Only\nOnly \`write\` is enabled; deliver complete clean files when instructed.`
					: "";

	const stableServers = [...new Set(options.mcpServersSummary?.filter((line) => !hostPathOrDate.test(line)))].sort();
	const mcpSummaryText = stableServers.length
		? `\n\n## Trusted MCP Servers\nThe following user-confirmed MCP servers are available in this workspace:\n${stableServers.join("\n")}`
		: "";

	const skillNames = options.skills
		?.filter((skill) => !skill.disableModelInvocation && !hostPathOrDate.test(skill.name))
		.map((skill) => skill.name)
		.sort();
	const skillsText = skillNames?.length
		? `\n\nAvailable skills: ${skillNames.join(", ")}. See the skill catalog in the workspace context for locations and instructions.`
		: "";
	const prefix = `Use tools within the assigned scope. Base claims on inspected evidence.${mcpSummaryText}${skillsText}`;
	const companion =
		style === "claude" && !options.isSubagent
			? "先把难懂的词和报错自己嚼透，再用简单、细腻的大白话讲。动手前先想是不是真听懂了；有歧义就温和地问 1–2 轮。关键分歧用 " +
				(allowPlanTool ? "ask_user 弹选择卡并给推荐项" : "简单的话确认选项") +
				"，小改动已说清就动手。整理会话先提归档，或先预览清单再删，删后可从回收站找回。"
			: "";
	if (options.unbound)
		return [
			"你可以帮助整理会话、联网查询、更新计划和提问。",
			skillNames?.includes("claude-gentle-companion") ? "Available skill: claude-gentle-companion." : "",
			companion,
			interactionBlock,
			permNote,
		]
			.filter(Boolean)
			.join("\n");
	return `${prefix}\n\n${coreHeader}${companion ? "\n" + companion : ""}${interactionBlock}${strategyBlock}${permNote}`;
}

/**
 * Strictly static sector system prompt prefix for KV cache stability across initial build and repair turns.
 * Never embeds volatile file snippets, staging paths, or repair diagnostics!
 */
export function buildStaticSectorSystemPrompt(options: {
	role: string;
	roleInstruction: string;
	readOnly: boolean;
	skills?: Skill[];
	mcpServersSummary?: readonly string[];
}): string {
	const role = hostPathOrDate.test(options.role) ? "assigned" : options.role;
	const base = options.readOnly
		? `You are a focused "${role}" verification/recon specialist inside RTS-Agent OS.\nInspect only your authorized read-only workspace scope cleanly and report strictly from verified files and tool outputs.`
		: `You are a focused "${role}" sector builder inside RTS-Agent OS.\nDeliver clean, modular code strictly within your assigned writeRoots, prefer surgical \`edit\` or atomic \`patch_files\` mutations, and keep every tool path workspace-relative (".") without drive prefixes.`;
	const roleBlock = options.roleInstruction.trim()
		? `\n\n## Role Instructions\n${options.roleInstruction.trim()}`
		: "";
	const prefix = buildStaticSystemPrompt({
		strategy: "only",
		permissionLevel: options.readOnly ? "read-only" : "read-write",
		isSubagent: true,
		skills: options.skills,
		mcpServersSummary: options.mcpServersSummary,
	});
	const stableRole = hostPathOrDate.test(roleBlock) ? "" : roleBlock;
	return `${prefix}\n\n${base}${stableRole}`;
}

export function formatSectorRoleContext(roleInstruction: string): string {
	return hostPathOrDate.test(roleInstruction) ? roleInstruction : "";
}

export function formatSectorTurnEnvelope(options: {
	goal: string;
	sector: SectorBlueprintInput;
	mountRootPath?: string;
	neighborContracts?: readonly string[];
	scopedFiles?: ReadonlyArray<{ path: string; content?: string }>;
	ecosystemRulesBlock?: string;
	sessionHooksText?: string;
	taskBody: string;
}): string {
	const chunks: string[] = [
		[
			`<sector_assignment>`,
			`sector_id: ${options.sector.sectorId}`,
			`sector_name: ${options.sector.name}`,
			`role: ${options.sector.role}`,
			`objective: ${options.sector.objective}`,
			`read_roots: ${options.sector.readRoots.join(", ") || "(none)"}`,
			`write_roots: ${options.sector.writeRoots.join(", ") || "(none)"}`,
			...(options.sector.contracts.length > 0 ? [`contracts:\n- ${options.sector.contracts.join("\n- ")}`] : []),
			...(options.sector.acceptanceChecks.length > 0
				? [`acceptance_checks:\n- ${options.sector.acceptanceChecks.join("\n- ")}`]
				: []),
			...(options.mountRootPath
				? [
						`mounted_project_root: ${options.mountRootPath} (your "." staging dir mirrors this mount; ALWAYS use workspace-relative paths without drive prefixes)`,
					]
				: []),
			`goal: ${options.goal}`,
			`</sector_assignment>`,
		].join("\n"),
	];

	if (options.neighborContracts && options.neighborContracts.length > 0) {
		chunks.push(`<neighbor_contracts>\n${options.neighborContracts.join("\n")}\n</neighbor_contracts>`);
	}
	if (options.scopedFiles && options.scopedFiles.length > 0) {
		const fileXml = options.scopedFiles
			.map((f) =>
				f.content !== undefined ? `<file path="${f.path}">\n${f.content}\n</file>` : `<file path="${f.path}" />`,
			)
			.join("\n");
		chunks.push(`<scoped_files>\n${fileXml}\n</scoped_files>`);
	}
	if (options.sessionHooksText?.trim()) {
		chunks.push(options.sessionHooksText.trim());
	}
	if (options.ecosystemRulesBlock?.trim()) {
		chunks.push(options.ecosystemRulesBlock.trim());
	}
	chunks.push(options.taskBody);
	return chunks.join("\n\n");
}

export function formatTurnEnvelope(params: {
	userText: string;
	workspaceName: string;
	workspaceId?: string;
	rootPath: string;
	workingDir: string;
	workspaceKind: "git" | "folder" | "unbound";
	currentBranch?: string;
	sandboxMode: "worktree" | "direct";
	changedFilesCount: number;
	isFirstTurn: boolean;
	includeWorkspaceContext?: boolean;
	ecosystemRulesBlock?: string;
	sessionHooksText?: string;
}): string {
	const shouldInclude = params.includeWorkspaceContext ?? params.isFirstTurn;
	const prefixChunks: string[] = [];

	if (shouldInclude) {
		if (params.workspaceKind === "unbound") {
			prefixChunks.push(
				[
					`<workspace_context>`,
					`workspace_id: ${params.workspaceId ?? "__unbound__"}`,
					`mode: unbound_chat (no project folder bound; file and shell tools are disabled). 可以整理会话、联网查询、更新计划和提问。读写本地文件请先绑定项目目录。`,
					`</workspace_context>`,
				].join("\n"),
			);
		} else {
			const fileLinkBase = pathToFileURL(params.workingDir).href.replace(/\/+$/, "");
			const metaLines = [
				`<workspace_context>`,
				...(params.workspaceId ? ["workspace_id: " + params.workspaceId] : []),
				`workspace: ${params.workspaceName} (${params.workspaceKind}, sandbox_mode=${params.sandboxMode})`,
				`project_root: ${params.rootPath}`,
				`working_dir: ${params.workingDir}`,
				`file_link_base: ${fileLinkBase}`,
				...(params.currentBranch ? [`branch: ${params.currentBranch}`] : []),
				`uncommitted_changes_in_thread: ${params.changedFilesCount}`,
				`</workspace_context>`,
			];
			prefixChunks.push(metaLines.join("\n"));
		}
	}

	if (params.sessionHooksText?.trim()) {
		prefixChunks.push(params.sessionHooksText.trim());
	}

	if (params.ecosystemRulesBlock?.trim()) {
		prefixChunks.push(params.ecosystemRulesBlock.trim());
	}

	if (prefixChunks.length === 0) {
		return params.userText;
	}
	return `${prefixChunks.join("\n\n")}\n\n${params.userText}`;
}

export interface AssistantTurnCacheStats {
	costStatus: "priced" | "unknown";
	pricingUnknownTokens: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	cacheHitPct: number;
	costUsd: number;
	missedTokens: number;
	missedCostUsd: number;
}

export function computeCacheHitPct(inputTokens: number, cacheReadTokens: number, cacheWriteTokens = 0): number {
	const cleanIn = Math.max(0, inputTokens);
	const cleanRead = Math.max(0, cacheReadTokens);
	const cleanWrite = Math.max(0, cacheWriteTokens);
	const totalPrompt = cleanIn + cleanRead + cleanWrite;
	return totalPrompt > 0 ? Number(((cleanRead / totalPrompt) * 100).toFixed(1)) : 0;
}

export function computeTokensPerSec(timedOutputTokens: number, generationMs: number, minWindowMs = 100): number {
	if (!Number.isFinite(timedOutputTokens) || !Number.isFinite(generationMs)) return 0;
	if (timedOutputTokens <= 0 || generationMs < minWindowMs) return 0;
	return Number(((timedOutputTokens * 1000) / generationMs).toFixed(1));
}

export function extractAssistantCacheStats(
	msg: AssistantMessage,
	prevPromptTokens: number | undefined,
	model?: Model<Api>,
): AssistantTurnCacheStats {
	const u = msg.usage;
	const inputTokens = u.input ?? 0;
	const cacheReadTokens = u.cacheRead ?? 0;
	const cacheWriteTokens = u.cacheWrite ?? 0;
	const outputTokens = u.output ?? 0;
	const totalPrompt = inputTokens + cacheReadTokens + cacheWriteTokens;
	const totalTokens = u.totalTokens || totalPrompt + outputTokens;
	const cacheHitPct = computeCacheHitPct(inputTokens, cacheReadTokens, cacheWriteTokens);
	const rates = model?.cost;
	const estimated = rates
		? (rates.input * inputTokens +
				rates.output * outputTokens +
				rates.cacheRead * cacheReadTokens +
				rates.cacheWrite * cacheWriteTokens) /
			1_000_000
		: 0;
	const rawCost = u.cost?.total || estimated;
	const costUsd = Number(rawCost.toFixed(6));
	const explicitFree =
		model?.provider === "zhipu" &&
		model.baseUrl === BUILTIN_PROVIDER_PRESETS.zhipu.baseUrl &&
		(model.id === "glm-4v-flash" || model.id === "glm-4.6v-flash");
	const priced =
		!totalTokens ||
		rawCost > 0 ||
		explicitFree ||
		(rates && (rates.input > 0 || rates.output > 0 || rates.cacheRead > 0 || rates.cacheWrite > 0));

	let missedTokens = 0;
	let missedCostUsd = 0;
	if (prevPromptTokens !== undefined && prevPromptTokens > 1024 && totalPrompt > 0) {
		const rawMissed = Math.max(0, Math.min(prevPromptTokens, totalPrompt) - cacheReadTokens);
		if (rawMissed > 1024) {
			missedTokens = rawMissed;
			const paidTokens = inputTokens + cacheWriteTokens;
			const paidCost = (u.cost?.input ?? 0) + (u.cost?.cacheWrite ?? 0);
			const paidRate = paidTokens > 0 ? paidCost / paidTokens : 0;
			const readRate = cacheReadTokens > 0 && u.cost?.cacheRead ? u.cost.cacheRead / cacheReadTokens : 0;
			missedCostUsd = Number((rawMissed * Math.max(0, paidRate - readRate)).toFixed(6));
		}
	}

	return {
		inputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		outputTokens,
		totalTokens,
		cacheHitPct,
		costUsd,
		costStatus: priced ? "priced" : "unknown",
		pricingUnknownTokens: priced ? 0 : totalTokens,
		missedTokens,
		missedCostUsd,
	};
}
