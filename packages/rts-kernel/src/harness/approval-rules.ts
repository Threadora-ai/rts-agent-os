import { posix, resolve, win32 } from "node:path";
import type {
	ApprovalRuleRecord,
	ApprovalRuleScope,
	ApprovalShellKind,
	PermissionLevel,
	ThreadApprovalActionContext,
	ThreadRecord,
	WorkspaceSandboxMode,
} from "../contracts/types.ts";

export const CURRENT_APPROVAL_RULE_VERSION = 7;

export interface CommandApprovalSignature {
	executable: string;
	commandPattern: string;
	tokens: string[];
	reusable: boolean;
	disallowReason?: string;
}

type SplitResult = { kind: "tokens"; tokens: string[] } | { kind: "rejected"; reason: string };

export function parseCommandForApproval(
	rawCommand: string,
	shellKind: ApprovalShellKind = "bash",
): CommandApprovalSignature {
	if (rawCommand.trim().length === 0) {
		return {
			executable: "",
			commandPattern: "",
			tokens: [],
			reusable: false,
			disallowReason: "Empty command",
		};
	}
	const result = splitSimpleArgv(rawCommand);
	if (result.kind === "rejected") {
		return {
			executable: "",
			commandPattern: "",
			tokens: [],
			reusable: false,
			disallowReason: result.reason,
		};
	}

	const [head, ...args] = result.tokens;
	const executable = head ?? "";
	if (executable === "") {
		return {
			executable: "",
			commandPattern: "",
			tokens: result.tokens,
			reusable: false,
			disallowReason: "Missing executable",
		};
	}

	// Preserve exact shell command string (quoting, leading/trailing/escaped whitespace) so expansion semantics never alias.
	const commandPattern = rawCommand;

	if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(executable)) {
		return {
			executable,
			commandPattern,
			tokens: result.tokens,
			reusable: false,
			disallowReason: "Leading shell variable assignment is not reusable",
		};
	}

	if (hasInlineCodeFlag(executable, args, shellKind)) {
		return {
			executable,
			commandPattern,
			tokens: result.tokens,
			reusable: false,
			disallowReason: "Inline code execution or shell delegation flag",
		};
	}

	return { executable, commandPattern, tokens: result.tokens, reusable: true };
}

export function canonicalizeApprovalWorkingDir(workingDir: string): string {
	const absolute = resolve(workingDir);
	return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

const VALID_PERMISSION_LEVELS = new Set<PermissionLevel>([
	"none",
	"read-only",
	"write-only",
	"read-write",
	"full-access",
]);

export function parseActionContextJson(raw: unknown): ThreadApprovalActionContext | undefined {
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const obj = parsed as Record<string, unknown>;
	if (
		typeof obj.workspaceId !== "string" ||
		!obj.workspaceId ||
		typeof obj.workingDir !== "string" ||
		!obj.workingDir ||
		(obj.sandboxMode !== "worktree" && obj.sandboxMode !== "direct") ||
		!VALID_PERMISSION_LEVELS.has(obj.permissionLevel as PermissionLevel)
	) {
		return undefined;
	}
	if (obj.ownerId !== undefined && (typeof obj.ownerId !== "string" || obj.ownerId.trim().length === 0)) {
		return undefined;
	}
	if (
		obj.ownerGeneration !== undefined &&
		(typeof obj.ownerGeneration !== "number" || !Number.isSafeInteger(obj.ownerGeneration) || obj.ownerGeneration < 1)
	) {
		return undefined;
	}
	const ownerFields = {
		...(typeof obj.ownerId === "string" ? { ownerId: obj.ownerId } : {}),
		...(typeof obj.ownerGeneration === "number" ? { ownerGeneration: obj.ownerGeneration } : {}),
	};
	if (obj.kind === "shell_command") {
		if (
			typeof obj.command !== "string" ||
			!obj.command ||
			(obj.shellKind !== "powershell" && obj.shellKind !== "bash")
		) {
			return undefined;
		}
		return {
			kind: "shell_command",
			...(typeof obj.workspaceRoot === "string" ? { workspaceRoot: obj.workspaceRoot } : {}),
			workspaceId: obj.workspaceId,
			workingDir: obj.workingDir,
			permissionLevel: obj.permissionLevel as PermissionLevel,
			sandboxMode: obj.sandboxMode,
			shellKind: obj.shellKind,
			command: obj.command,
			...ownerFields,
		};
	}
	if (obj.kind === "session_delete" && typeof obj.targetThreadId === "string" && obj.targetThreadId) {
		return {
			kind: "session_delete",
			targetThreadId: obj.targetThreadId,
			workspaceId: obj.workspaceId,
			workingDir: obj.workingDir,
			permissionLevel: obj.permissionLevel as PermissionLevel,
			sandboxMode: obj.sandboxMode,
			...ownerFields,
		};
	}
	if (
		obj.kind === "patch_delete" &&
		Array.isArray(obj.deletePaths) &&
		obj.deletePaths.length > 0 &&
		obj.deletePaths.every((p) => typeof p === "string" && p.length > 0)
	) {
		return {
			kind: "patch_delete",
			workspaceId: obj.workspaceId,
			workingDir: obj.workingDir,
			permissionLevel: obj.permissionLevel as PermissionLevel,
			sandboxMode: obj.sandboxMode,
			deletePaths: [...obj.deletePaths],
			...ownerFields,
		};
	}
	return undefined;
}

export function doesActionContextMatchThread(
	ctx: ThreadApprovalActionContext,
	thread: Pick<ThreadRecord, "workspaceId" | "workingDir" | "permissionLevel" | "sandboxMode">,
): boolean {
	return (
		ctx.workspaceId === thread.workspaceId &&
		ctx.permissionLevel === thread.permissionLevel &&
		ctx.sandboxMode === thread.sandboxMode &&
		canonicalizeApprovalWorkingDir(
			ctx.kind === "shell_command" ? (ctx.workspaceRoot ?? ctx.workingDir) : ctx.workingDir,
		) === canonicalizeApprovalWorkingDir(thread.workingDir)
	);
}

export function doesApprovalRuleMatch(
	rule: ApprovalRuleRecord,
	query: {
		workspaceId: string;
		threadId: string;
		workingDir: string;
		permissionLevel: PermissionLevel;
		sandboxMode: WorkspaceSandboxMode;
		shellKind: ApprovalShellKind;
		signature: CommandApprovalSignature;
	},
): boolean {
	const scope: ApprovalRuleScope = rule.scope;
	if (rule.shellKind !== "powershell" && rule.shellKind !== "bash") {
		return false;
	}
	if (rule.signatureVersion !== CURRENT_APPROVAL_RULE_VERSION) {
		return false;
	}
	return (
		query.signature.reusable &&
		rule.workspaceId === query.workspaceId &&
		(scope === "workspace" || (scope === "session" && rule.threadId === query.threadId)) &&
		rule.shellKind === query.shellKind &&
		rule.permissionLevel === query.permissionLevel &&
		rule.sandboxMode === query.sandboxMode &&
		rule.executable === query.signature.executable &&
		rule.commandPattern === query.signature.commandPattern &&
		canonicalizeApprovalWorkingDir(rule.workingDir) === canonicalizeApprovalWorkingDir(query.workingDir)
	);
}

function splitSimpleArgv(command: string): SplitResult {
	if (
		command.includes("\0") ||
		/[\r\n`;|<>]/u.test(command) ||
		command.includes("&&") ||
		command.includes("$(") ||
		command.includes("${") ||
		/%[^%]+%|![^!]+!/u.test(command)
	) {
		return { kind: "rejected", reason: "Disallowed shell syntax" };
	}

	const tokens: string[] = [];
	let quote: "'" | '"' | undefined;
	let token = "";
	let started = false;

	for (let index = 0; index < command.length; index++) {
		const char = command.charAt(index);

		if (quote === undefined && /[&(){}^*?[\]]/u.test(char)) {
			return { kind: "rejected", reason: "Unquoted shell metacharacter" };
		}
		if (quote !== "'" && char === "$") {
			return { kind: "rejected", reason: "Expansion syntax is not reusable" };
		}
		if (quote === undefined && !started && (char === "~" || char === "@")) {
			return { kind: "rejected", reason: "Expansion prefix is not reusable" };
		}

		if (char === "\\" && quote !== "'") {
			const next = command.charAt(index + 1);
			// Preserve ordinary path separators, including a leading UNC pair.
			const escaped =
				next === '"' ||
				(quote === '"' && next === "\\") ||
				(quote === undefined && (next === "'" || /\s/u.test(next)));
			if (escaped) {
				token += next;
				started = true;
				index++;
				continue;
			}
		}

		if (quote !== undefined) {
			if (char === quote) {
				quote = undefined;
			} else {
				token += char;
			}
		} else if (char === "'" || char === '"') {
			quote = char;
			started = true;
		} else if (/\s/u.test(char)) {
			if (started) {
				tokens.push(token);
				token = "";
				started = false;
			}
		} else {
			token += char;
			started = true;
		}
	}

	if (quote !== undefined) {
		return { kind: "rejected", reason: "Unclosed quote" };
	}
	if (started) {
		tokens.push(token);
	}
	return tokens.length === 0 ? { kind: "rejected", reason: "Empty command" } : { kind: "tokens", tokens };
}

function classifyInterpreterBasename(token: string): string {
	const base = win32.basename(posix.basename(token)).toLowerCase();
	return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/u, "");
}

const BASH_DISALLOWED_BUILTINS_AND_WRAPPERS = new Set([
	"!",
	"if",
	"while",
	"until",
	"for",
	"case",
	"select",
	"function",
	"eval",
	"source",
	".",
	"exec",
	"builtin",
	"fc",
	"trap",
	"alias",
	"enable",
	"coproc",
	"compgen",
	"bind",
	"declare",
	"typeset",
	"export",
	"readonly",
	"local",
	"set",
	"shopt",
	"xargs",
	"sudo",
	"su",
	"doas",
	"chroot",
	"watch",
	"strace",
	"stdbuf",
	"ionice",
	"taskset",
	"chrt",
	"unshare",
	"nsenter",
	"runuser",
	"pkexec",
	"ltrace",
	"script",
	"rlwrap",
]);

const POWERSHELL_DISALLOWED_COMMANDS = new Set([
	"&",
	".",
	"iex",
	"invoke-expression",
	"invoke-command",
	"icm",
	"start-process",
	"saps",
	"start",
]);

function hasInlineCodeFlag(executable: string, args: string[], shellKind: ApprovalShellKind, depth = 0): boolean {
	if (depth > 4) {
		return true;
	}
	if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(executable)) {
		return true;
	}
	const base = classifyInterpreterBasename(executable);
	if (shellKind === "bash") {
		if (executable.includes("\\") && !/^(?:[A-Za-z]:\\|\\\\)/u.test(executable)) {
			return true;
		}
		if (args.some((arg) => /^\\-|^-.*\\/u.test(arg))) {
			return true;
		}
		if (BASH_DISALLOWED_BUILTINS_AND_WRAPPERS.has(base)) {
			return true;
		}
		if (base === "command") {
			let idx = 0;
			while (idx < args.length) {
				const arg = args[idx];
				if (arg === "--") {
					idx += 1;
					break;
				}
				if (arg === "-p") {
					idx += 1;
					continue;
				}
				if (arg.startsWith("-")) {
					return true;
				}
				break;
			}
			const delegated = args[idx];
			return delegated ? hasInlineCodeFlag(delegated, args.slice(idx + 1), shellKind, depth + 1) : true;
		}
		if (base === "time") {
			let idx = 0;
			while (idx < args.length) {
				const arg = args[idx];
				if (arg === "--") {
					idx += 1;
					break;
				}
				if (arg === "-p") {
					idx += 1;
					continue;
				}
				if (arg.startsWith("-")) {
					return true;
				}
				break;
			}
			const delegated = args[idx];
			return delegated ? hasInlineCodeFlag(delegated, args.slice(idx + 1), shellKind, depth + 1) : true;
		}
		if (base === "nohup" || base === "setsid") {
			let idx = 0;
			if (args[idx] === "--") {
				idx += 1;
			} else if (args[idx]?.startsWith("-")) {
				return true;
			}
			const delegated = args[idx];
			return delegated ? hasInlineCodeFlag(delegated, args.slice(idx + 1), shellKind, depth + 1) : true;
		}
		if (base === "nice") {
			let idx = 0;
			while (idx < args.length) {
				const arg = args[idx];
				if (arg === "--") {
					idx += 1;
					break;
				}
				if (/^--adjustment=-?\d+$/u.test(arg) || /^-n-?\d+$/u.test(arg)) {
					idx += 1;
					continue;
				}
				if (arg === "-n" || arg === "--adjustment") {
					if (idx + 1 >= args.length || !/^-?\d+$/u.test(args[idx + 1])) {
						return true;
					}
					idx += 2;
					continue;
				}
				if (arg.startsWith("-")) {
					return true;
				}
				break;
			}
			const delegated = args[idx];
			return delegated ? hasInlineCodeFlag(delegated, args.slice(idx + 1), shellKind, depth + 1) : true;
		}
		if (base === "timeout") {
			let idx = 0;
			if (args[idx] === "--") {
				idx += 1;
			} else if (args[idx]?.startsWith("-")) {
				return true;
			}
			const duration = args[idx];
			if (!duration || !/^\d+(?:\.\d+)?[smhd]?$/iu.test(duration)) {
				return true;
			}
			idx += 1;
			const delegated = args[idx];
			return delegated ? hasInlineCodeFlag(delegated, args.slice(idx + 1), shellKind, depth + 1) : true;
		}
	} else if (shellKind === "powershell") {
		if (POWERSHELL_DISALLOWED_COMMANDS.has(base)) {
			return true;
		}
	}
	if (base === "env") {
		let idx = 0;
		while (idx < args.length) {
			const arg = args[idx];
			if (arg === "--") {
				idx += 1;
				break;
			}
			if (arg === "-") {
				idx += 1;
				continue;
			}
			if (arg.startsWith("-")) {
				// Reject split-string in all forms (short, combined short, long, GNU prefix/equals).
				if (
					arg === "-S" ||
					/^-[a-zA-Z]*S/u.test(arg) ||
					/^--s(?:p(?:l(?:i(?:t(?:-s(?:t(?:r(?:i(?:n(?:g)?)?)?)?)?)?)?)?)?)?(?:=|$)/u.test(arg)
				) {
					return true;
				}
				// Explicitly supported zero-operand env flags:
				if (
					arg === "-i" ||
					arg === "--ignore-environment" ||
					arg === "-0" ||
					arg === "--null" ||
					arg === "-v" ||
					arg === "--debug"
				) {
					idx += 1;
					continue;
				}
				// Explicitly supported inline value-taking env flags:
				if (/^--(?:unset|chdir)=/u.test(arg) || /^-[uC].+/u.test(arg)) {
					idx += 1;
					continue;
				}
				// Explicitly supported separate-operand value-taking env flags:
				if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
					if (idx + 1 >= args.length) {
						return true;
					}
					idx += 2;
					continue;
				}
				// Fail closed on any unknown, combined, or ambiguous env option.
				return true;
			}
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
				return true;
			}
			break;
		}
		const delegated = args[idx];
		return delegated ? hasInlineCodeFlag(delegated, args.slice(idx + 1), shellKind, depth + 1) : false;
	}
	switch (base) {
		case "node":
		case "nodejs":
		case "tsx":
		case "ts-node":
			return args.some((arg) => /^-(?:[ep]|-(?:eval|print)(?:=|$))/u.test(arg));
		case "bun":
		case "deno": {
			const endOpts = args.indexOf("--");
			const beforeDash = endOpts >= 0 ? args.slice(0, endOpts) : args;
			return beforeDash.some(
				(arg) => /^-(?:[ep]|-(?:eval|print)(?:=|$))/u.test(arg) || arg === "eval" || arg === "repl",
			);
		}
		case "python":
		case "python3":
		case "py":
			return args.some((arg) => /^-[bBdEiIOPqRsSuvx]*c/u.test(arg));
		case "powershell":
		case "pwsh":
			return args.some((arg) => /^[-/\u2013\u2014\u2015](?:[ce](?:[:=]|$)|ec(?:[:=]|$)|en|com|cwa)/iu.test(arg));
		case "cmd":
			return args.some((arg) => /^\/[ck]|^-c$/iu.test(arg));
		case "bash":
		case "sh":
		case "zsh":
		case "dash":
		case "ash":
		case "ksh":
		case "fish":
			return args.some((arg) => /^-[a-zA-Z]*c/u.test(arg));
		case "perl":
		case "ruby":
		case "php":
		case "lua":
			return args.some((arg) => /^-[a-zA-Z]*[eEr]/u.test(arg));
		default:
			return /^python(?:\d+(?:\.\d+)*)?$/u.test(base)
				? args.some((arg) => /^-[bBdEiIOPqRsSuvx]*c/u.test(arg))
				: false;
	}
}
