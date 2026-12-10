import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { prepareExclusiveLowIntegrityDir, runSandboxedProcess, type SandboxPolicy } from "../sandbox/sandbox-runner.ts";
import { hasPassingTestCases, verifyHtmlSvgContent } from "../verification/red-blue-arena.ts";
import { stageVerificationFiles } from "../verification/verification-staging.ts";
import { listWorkspaceFiles } from "../workspace/workspace-mounts.ts";
import { resolveProtectedDirKeys } from "./permission-policy.ts";
import { formatBatchSlice, inspectionPath, readBatch } from "./workspace-inspection.ts";

type DiagnosticKind = "merge" | "auto" | "typecheck" | "test" | "web_syntax";
interface Diagnostic {
	file?: string;
	line?: number;
	message: string;
}
const webFile = /\.(?:html?|svg|[cm]?js|json)$/i;
const nodeTest = /\.(?:spec|test)\.[cm]?js$/i;

export async function runDiagnostics(
	root: string,
	kind: DiagnosticKind,
	targets: string[],
	policy: SandboxPolicy,
	protectedKeys: readonly string[] = [],
) {
	const items: Diagnostic[] = [];
	const commands: string[] = [];
	let exitCode = 0;
	const fail = (message: string, file?: string, line?: number) => {
		items.push({ file, line, message: message.slice(0, 800) });
		if (!exitCode) exitCode = 1;
	};
	const check = async (
		cwd: string,
		executable: string,
		args: string[],
		label: string,
		file?: string,
		test = false,
	) => {
		commands.push(label);
		const run = await runSandboxedProcess(executable, args, {
			...policy,
			workingDir: cwd,
			timeoutMs: policy.timeoutMs ?? 30_000,
			extraEnv: { ...policy.extraEnv, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
		});
		policy.signal?.throwIfAborted();
		if (run.exitCode === 0 && (!test || hasPassingTestCases(run.combined))) return;
		exitCode = run.exitCode || 1;
		const lines = run.combined.trim().split(/\r?\n/);
		let found = false;
		for (const entry of lines) {
			const ts = /^(.*?)\((\d+),\d+\):\s*(error TS.*)/.exec(entry);
			if (ts) {
				fail(ts[3], ts[1], Number(ts[2]));
				found = true;
			}
		}
		if (!found) {
			const loc = lines.map((v) => /:(\d+)(?::\d+)?\s*$/.exec(v)).find(Boolean);
			const detail = lines.find((v) => /(?:SyntaxError|Error:|not ok|FAIL|missing script)/i.test(v));
			fail(
				detail ||
					(test && !run.exitCode
						? "No passing test cases reported"
						: run.combined.trim() || "Check did not finish"),
				file,
				loc ? Number(loc[1]) : undefined,
			);
		}
	};
	try {
		const paths = targets.map((p) => inspectionPath(root, p, protectedKeys).relative);
		const inputs = paths.length ? paths : listWorkspaceFiles(root, 1001).map((f) => f.path);
		if (!paths.length && inputs.length > 1000) throw new Error("Specify targetPaths for workspaces over 1000 files");
		const hasConfig = existsSync(join(root, "tsconfig.json"));
		const hasPackage = kind !== "web_syntax" && existsSync(join(root, "package.json"));
		const pkg = hasPackage
			? JSON.parse(readFileSync(inspectionPath(root, "package.json", protectedKeys).full, "utf8"))
			: {};
		if (kind === "auto" || kind === "merge" || kind === "web_syntax") {
			for (const file of inputs.filter(
				(p) => webFile.test(p) || (kind === "merge" && !hasConfig && /\.[cm]?ts$/i.test(p)),
			)) {
				// TypeScript owns JSONC project configuration, including comments and trailing commas.
				if ((kind === "auto" || kind === "merge") && /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/i.test(file) && hasConfig)
					continue;
				policy.signal?.throwIfAborted();
				const { full } = inspectionPath(root, file, protectedKeys);
				if (/\.[cm]?[jt]s$/i.test(file)) {
					await check(root, process.execPath, ["--check", full], "node --check " + file, file);
					continue;
				}
				const src = readFileSync(full, "utf8");
				commands.push("syntax " + file);
				if (/\.json$/i.test(file)) {
					try {
						JSON.parse(src);
					} catch (error) {
						const message = String(error);
						const pos = /position (\d+)/i.exec(message);
						const token = /Unexpected token '([^']+)'/.exec(message)?.[1];
						const index = pos
							? Number(pos[1])
							: token && src.indexOf(token) === src.lastIndexOf(token)
								? src.indexOf(token)
								: -1;
						fail(message, file, index >= 0 ? src.slice(0, index).split("\n").length : undefined);
					}
				} else {
					for (const issue of verifyHtmlSvgContent(file, src, ""))
						fail(issue.summary + " " + issue.evidence, file, issue.lineStart);
					if (/\.html?$/i.test(file)) {
						const open = [...src.matchAll(/<script\b[^>]*>/gi)];
						if (open.length > [...src.matchAll(/<\/script\s*>/gi)].length)
							fail("Unclosed <script>", file, src.slice(0, open.at(-1)?.index).split("\n").length);
					}
				}
			}
		}
		const typecheck =
			(kind === "merge" && hasConfig) ||
			kind === "typecheck" ||
			(kind === "auto" && (hasConfig || !!pkg.scripts?.check));
		const tests = inputs.filter((p) => nodeTest.test(p));
		const script: unknown = pkg.scripts?.test;
		const testScript = typeof script === "string" && !/no test specified/i.test(script) ? script : undefined;
		const test = kind === "test" || (kind === "auto" && (!!testScript || tests.length > 0));
		if (typecheck || test) {
			const files = listWorkspaceFiles(root, 10_001);
			if (files.length > 10_000) throw new Error("Project exceeds diagnostic staging limit");
			const stage = mkdtempSync(join(tmpdir(), "rts-diagnostics-"));
			try {
				for (const f of files) inspectionPath(root, f.path, protectedKeys);
				stageVerificationFiles(
					root,
					stage,
					files.map((f) => f.path),
					{ mode: "full", copiedFiles: 0, copiedBytes: 0, inventoryFiles: files.length },
					policy.signal ?? new AbortController().signal,
				);
				// Dependencies are already installed. Run project scripts against disposable source files.
				if (policy.mode === "low-integrity" && process.platform === "win32") prepareExclusiveLowIntegrityDir(stage);
				const deps = join(root, "node_modules");
				if (existsSync(deps)) {
					inspectionPath(root, "node_modules", protectedKeys);
					symlinkSync(deps, join(stage, "node_modules"), "junction");
				}
				if (typecheck) {
					if (hasConfig) {
						const req = createRequire(join(root, "package.json"));
						let tsc: string;
						try {
							tsc = req.resolve("typescript/package.json");
						} catch {
							const compiler = createRequire(import.meta.url)
								.resolve.paths("typescript")
								?.map((p) => join(p, "typescript", "package.json"))
								.find((p) => existsSync(p));
							if (!compiler) throw new Error("TypeScript compiler unavailable for this workspace");
							tsc = compiler;
						}
						tsc = join(dirname(tsc), "bin", "tsc");
						await check(stage, process.execPath, [tsc, "--noEmit", "--pretty", "false"], "tsc --noEmit");
					} else if (pkg.scripts?.check) await check(stage, "npm", ["run", "check"], "npm run check");
					else fail("No tsconfig.json or check script");
				}
				if (test) {
					if (testScript) {
						const scoped = paths.filter((p) => /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p));
						const filterable = /^(?:vitest(?: run)?|jest|mocha|node --test)$/.test(testScript.trim());
						const args = filterable && scoped.length ? ["test", "--", ...scoped.map((p) => "./" + p)] : ["test"];
						await check(stage, "npm", args, "npm " + args.join(" "), undefined, true);
					} else if (tests.length)
						await check(
							stage,
							process.execPath,
							["--test", ...tests.map((p) => "./" + p)],
							"node --test " + tests.join(" "),
							undefined,
							true,
						);
					else fail("No test script or targeted test files");
				}
			} finally {
				rmSync(stage, { recursive: true, force: true });
			}
		}
		if (!commands.length && !items.length) fail("No applicable checks");
	} catch (error) {
		policy.signal?.throwIfAborted();
		fail(error instanceof Error ? error.message : String(error));
	}
	return {
		kind,
		command: commands.join("\n"),
		exitCode,
		passed: !exitCode && commands.length > 0,
		errorCount: items.length,
		topDiagnostics: items.slice(0, 12),
	};
}

export function createWorkspaceInspectionTools(
	root: string,
	names: readonly string[],
	protectedDirs: readonly string[],
): ToolDefinition[] {
	const keys = resolveProtectedDirKeys(protectedDirs);
	const tools: ToolDefinition[] = [];
	if (names.includes("read_batch")) {
		const parameters = Type.Object({
			requests: Type.Array(
				Type.Object({
					path: Type.String(),
					offset: Type.Optional(Type.Integer({ minimum: 1 })),
					limit: Type.Optional(Type.Integer({ minimum: 1 })),
				}),
				{ minItems: 1, maxItems: 8 },
			),
		});
		const tool: ToolDefinition<typeof parameters> = {
			name: "read_batch",
			label: "Read slices",
			description: "Read up to eight workspace slices with line numbers and SHA-256 in one call.",
			parameters,
			async execute(_id, { requests }, signal) {
				const slices = await readBatch(root, requests, keys, signal);
				return {
					content: slices.map((slice) => ({ type: "text" as const, text: formatBatchSlice(slice) })),
					details: { slices },
				};
			},
		};
		tools.push(tool as ToolDefinition);
	}
	if (names.includes("run_diagnostics")) {
		const parameters = Type.Object({
			kind: Type.Optional(
				Type.Union([
					Type.Literal("auto"),
					Type.Literal("typecheck"),
					Type.Literal("test"),
					Type.Literal("web_syntax"),
				]),
			),
			targetPaths: Type.Optional(Type.Array(Type.String())),
		});
		const tool: ToolDefinition<typeof parameters> = {
			name: "run_diagnostics",
			label: "Run diagnostics",
			description: "Run local type, test or web syntax checks and return exit code and source diagnostics.",
			parameters,
			async execute(_id, { kind, targetPaths }, signal) {
				const result = await runDiagnostics(
					root,
					kind ?? "auto",
					targetPaths ?? [],
					{
						workingDir: root,
						mode: "low-integrity",
						networkGuard: "node-and-proxy-deny",
						allowHostCredentials: false,
						signal,
					},
					keys,
				);
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			},
		};
		tools.push(tool as ToolDefinition);
	}
	return tools;
}
