import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, matchesGlob } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ignoredWorkspaceEntry } from "../workspace/workspace-mounts.ts";
import { overlapsProtectedKey } from "./permission-policy.ts";
import { inspectionPath } from "./workspace-inspection.ts";

const supported = /\.(?:[cm]?js|jsx|tsx?|py|go|rs|css|html?)$/i;
interface SymbolEntry {
	symbol: string;
	kind: string;
	line: number;
	endLine: number;
	signature: string;
}

function lexicalMask(source: string, ext: string) {
	const python = ext === ".py";
	const pattern = python
		? /(?:'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|#[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")/g
		: /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/g;
	return source.replace(pattern, (m) => m.replace(/[^\n]/g, " "));
}

function scan(source: string, ext: string) {
	const original = source.split("\n");
	const markup = /^\.html?$/.test(ext);
	const lines = (
		markup ? source.replace(/<!--[\s\S]*?(?:-->|$)/g, (m) => m.replace(/[^\n]/g, " ")) : lexicalMask(source, ext)
	).split("\n");
	const entries: SymbolEntry[] = [];
	const add = (symbol: string, kind: string, i: number) => {
		const entry = { symbol, kind, line: i + 1, endLine: i + 1, signature: original[i].trim().slice(0, 240) };
		entries.push(entry);
		return entry;
	};
	if (markup) {
		const stack: { tag: string; entry?: SymbolEntry }[] = [];
		const pattern = /<(\/?)([\w:-]+)\b([^>]*?)>/g;
		let line = 0,
			last = 0;
		const html = lines.join("\n");
		for (const m of html.matchAll(pattern)) {
			line += html.slice(last, m.index).split("\n").length - 1;
			last = m.index;
			const tag = m[2].toLowerCase();
			if (m[1]) {
				const idx = stack.map((e) => e.tag).lastIndexOf(tag);
				if (idx >= 0) for (const x of stack.splice(idx)) if (x.entry) x.entry.endLine = line + 1;
				continue;
			}
			const id = /\bid\s*=\s*["']([^"']+)["']/i.exec(m[3])?.[1];
			const entry = id || tag === "section" ? add(id ?? tag, tag, line) : undefined;
			if (!m[3].endsWith("/") && !/^(?:img|input|br|hr|meta|link|area|base|col|embed|source|track|wbr)$/.test(tag))
				stack.push({ tag, entry });
		}
		return { entries, lines };
	}
	const braces = new Map<number, number>(),
		stack: number[] = [];
	let position = 0;
	const offsets: number[] = [];
	for (const [i, line] of lines.entries()) {
		offsets.push(position);
		for (let j = 0; j < line.length; j++) {
			if (line[j] === "{") stack.push(position + j);
			else if (line[j] === "}") {
				const start = stack.pop();
				if (start !== undefined) braces.set(start, i + 1);
			}
		}
		position += line.length + 1;
	}
	const pyScopes: { entry: SymbolEntry; indent: number }[] = [];
	let previousCode = 0;
	for (const [i, line] of lines.entries()) {
		const s = line.trim();
		if (!s) continue;
		let name: string | undefined, kind: string | undefined;
		if (ext === ".py") {
			const indent = line.slice(0, line.search(/\S/)).replace(/\t/g, "        ").length;
			while (pyScopes.length && indent <= pyScopes.at(-1)!.indent) pyScopes.pop()!.entry.endLine = previousCode;
			previousCode = i + 1;
			const m = /^(?:async\s+)?(class|def)\s+(\w+)/.exec(s);
			if (m) pyScopes.push({ entry: add(m[2], m[1], i), indent });
			continue;
		} else if (ext === ".go") {
			const m = /^(func|type)\s+(?:\([^)]*\)\s*)?(\w+)/.exec(s);
			if (m) {
				kind = m[1];
				name = m[2];
			}
		} else if (ext === ".rs") {
			const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|impl|trait)\s*(?:<[^>]*>\s*)?(\w+)/.exec(s);
			if (m) {
				kind = m[1];
				name = m[2];
			}
		} else if (ext === ".css") {
			const m = /^([^{}]+)\s*\{/.exec(s);
			if (m) {
				name = m[1].trim();
				kind = name.startsWith("@") ? name.split(/\s/)[0] : "selector";
			}
		} else {
			const decl =
				/^(?:(?:export|default|declare|abstract|async)\s+)*(class|function\s*\*?|interface|type|enum)\s+([\w$]+)/.exec(
					s,
				);
			const arrow =
				/^(?:export\s+)?(?:const|let|var)\s+([\w$]+)(?:\s*:[^=]+)?\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>/.exec(
					s,
				);
			const method =
				/^(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*([#$\w]+)\s*\([^)]*\)\s*(?::[^{;]+)?\s*\{/.exec(
					s,
				);
			if (decl) {
				kind = decl[1].trim();
				name = decl[2];
			} else if (arrow) {
				kind = "arrow";
				name = arrow[1];
			} else if (method && !/^(if|for|while|catch|switch|with|function)$/.test(method[1])) {
				kind = "method";
				name = method[1];
			}
		}
		if (!kind || !name) continue;
		const entry = add(name, kind, i);
		let j = i;
		while (
			j < lines.length - 1 &&
			!/[{;]/.test(lines[j]) &&
			(lines[j + 1].trim().startsWith("{") || /[(,=]$/.test(lines[j].trim()) || j > i)
		) {
			j++;
			if (j - i > 32) break;
		}
		const col = lines[j].indexOf("{");
		entry.endLine = col < 0 ? j + 1 : (braces.get(offsets[j] + col) ?? j + 1);
	}
	for (const p of pyScopes) p.entry.endLine = previousCode;
	return { entries, lines };
}

function readSource(root: string, path: string, keys: readonly string[]) {
	const { relative, full } = inspectionPath(root, path, keys);
	if (!supported.test(relative) || statSync(full).size > 1024 * 1024)
		throw new Error("Unsupported source or file exceeds 1 MiB");
	const source = readFileSync(full, "utf8");
	if (source.includes("\0")) throw new Error("Binary source");
	return scan(source, extname(relative).toLowerCase());
}

export function codeOutline(root: string, path: string, keys: readonly string[] = []) {
	return readSource(root, path, keys).entries;
}

export function findSymbol(root: string, query: string, glob?: string, maxResults = 30, keys: readonly string[] = []) {
	if (!query.trim()) throw new Error("Symbol name required");
	const matches: (SymbolEntry & { path: string; role: "definition" | "reference" })[] = [];
	const pattern = new RegExp("(?<![\\w$])" + query.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, "\\$&") + "(?![\\w$])");
	let truncated = false,
		bytes = 0;
	function walk(dir: string) {
		for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			if (truncated) return;
			if (entry.isSymbolicLink() || ignoredWorkspaceEntry(entry.name) || /^\.env(?:\.|$)/i.test(entry.name))
				continue;
			const path = dir ? dir + "/" + entry.name : entry.name;
			if (overlapsProtectedKey(join(root, path), keys)) continue;
			if (entry.isDirectory()) {
				walk(path);
				continue;
			}
			if (!entry.isFile() || !supported.test(path) || (glob && !matchesGlob(path, glob))) continue;
			let data: ReturnType<typeof readSource>;
			try {
				data = readSource(root, path, keys);
			} catch {
				continue;
			}
			const defs = new Map(data.entries.filter((e) => e.symbol === query).map((e) => [e.line, e]));
			for (const [i, line] of data.lines.entries()) {
				const def = defs.get(i + 1);
				if (!def && !pattern.test(line)) continue;
				const result = {
					...(def ?? {
						symbol: query,
						line: i + 1,
						endLine: i + 1,
						signature: line.trim().slice(0, 240),
						kind: "usage",
					}),
					path,
					role: def ? ("definition" as const) : ("reference" as const),
				};
				bytes += JSON.stringify(result).length;
				if (matches.length >= Math.min(100, Math.max(1, maxResults)) || bytes > 20000) {
					truncated = true;
					return;
				}
				matches.push(result);
			}
		}
	}
	walk("");
	return { matches, truncated };
}

export function createCodeTools(root: string, keys: readonly string[]): ToolDefinition[] {
	const outlineArgs = Type.Object({ path: Type.String() });
	const findArgs = Type.Object({
		query: Type.String({ minLength: 1, maxLength: 256 }),
		glob: Type.Optional(Type.String()),
		maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
	});
	const outline: ToolDefinition<typeof outlineArgs> = {
		name: "code_outline",
		label: "Code outline",
		description: "List declarations with source line ranges.",
		parameters: outlineArgs,
		async execute(_id, { path }) {
			const details = codeOutline(root, path, keys);
			return {
				details,
				content: [
					{
						type: "text",
						text: details
							.map((e) => "L" + e.line + "-" + e.endLine + " " + e.kind + " " + e.symbol + "  " + e.signature)
							.join("\n")
							.slice(0, 20000),
					},
				],
			};
		},
	};
	const find: ToolDefinition<typeof findArgs> = {
		name: "find_symbol",
		label: "Find symbol",
		description: "Find definitions and references by name and optional glob.",
		parameters: findArgs,
		async execute(_id, p) {
			const details = findSymbol(root, p.query, p.glob, p.maxResults, keys);
			return { details, content: [{ type: "text", text: JSON.stringify(details) }] };
		},
	};
	return [outline as ToolDefinition, find as ToolDefinition];
}
