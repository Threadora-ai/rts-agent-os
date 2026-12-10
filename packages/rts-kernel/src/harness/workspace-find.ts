import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, matchesGlob, resolve } from "node:path";
import { createFindToolDefinition, getAgentDir } from "@earendil-works/pi-coding-agent";

const excluded = [
	".ud_*",
	"node_modules",
	"User Data",
	"Crashpad",
	"GPUCache",
	"Code Cache",
	"browser-profile",
	"browser_profile",
	"chromium-profile",
	"chromium_profile",
];
function fdBinary() {
	const cached = join(getAgentDir(), "bin", process.platform === "win32" ? "fd.exe" : "fd");
	return existsSync(cached)
		? cached
		: ["fd", "fdfind"].find(
				(bin) => spawnSync(bin, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0,
			);
}

// Exclude browser caches before fd's result limit. Preserve the SDK's gitignore and cancellation behavior.
export function workspaceFind(root: string) {
	const sdk = createFindToolDefinition(root);
	let binary: string | undefined;
	return {
		...sdk,
		execute: async (...args: Parameters<typeof sdk.execute>) => {
			const [id, p, signal, update, ctx] = args;
			const explicit = /(?:^|[/\\])\.ud_/i.test([p.path, p.pattern].filter(Boolean).join("/"));
			const ignoredDirs: string[] = [];
			const tool = createFindToolDefinition(root, {
				operations: {
					exists: existsSync,
					async glob(pattern, cwd, { limit }) {
						binary ??= fdBinary();
						if (!binary) {
							await sdk.execute(id, { path: cwd, pattern: "*", limit: 1 }, signal, update, ctx);
							binary = fdBinary();
							if (!binary) throw new Error("fd unavailable");
						}
						const flags = ["--color=never", "--hidden", "--print0", "--exclude", ".git"];
						if (explicit) flags.push("--no-ignore");
						else {
							for (const glob of excluded) flags.push("--exclude", glob);
							for (const d of await readdir(cwd, { withFileTypes: true }))
								if (d.isDirectory() && (d.name.startsWith(".ud_") || excluded.includes(d.name)))
									ignoredDirs.push(d.name);
						}
						let dir = cwd;
						while (!existsSync(join(dir, ".git")) && dirname(dir) !== dir) dir = dirname(dir);
						if (!existsSync(join(dir, ".git"))) flags.push("--no-require-git");
						const glob = pattern.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
						const byPath = glob.includes("/");
						flags.push(
							...(byPath ? ["--", "", "."] : ["--glob", "--max-results", String(limit), "--", glob, "."]),
						);
						const child = spawn(binary, flags, {
							cwd,
							windowsHide: true,
							stdio: ["ignore", "pipe", "pipe"],
							signal,
						});
						child.stdout.setEncoding("utf8");
						child.stderr.setEncoding("utf8");
						let errorText = "";
						child.stderr.on("data", (chunk) => {
							errorText = (errorText + chunk).slice(-2000);
						});
						const completed = new Promise<number | null>((ok, fail) => {
							child.once("error", fail);
							child.once("close", ok);
						});
						const matches: string[] = [];
						let remainder = "";
						const collect = async () => {
							for await (const chunk of child.stdout) {
								const parts = (remainder + chunk).split("\0");
								remainder = parts.pop() ?? "";
								for (const line of parts) {
									const path = line.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
									const target = isAbsolute(glob) ? resolve(cwd, path).replaceAll("\\", "/") : path;
									if (
										byPath &&
										!matchesGlob(glob === glob.toLowerCase() ? target.toLowerCase() : target, glob)
									)
										continue;
									matches.push(resolve(cwd, path));
									if (matches.length === limit) {
										child.kill();
										return;
									}
								}
							}
						};
						const [, code] = await Promise.all([collect(), completed]);
						signal?.throwIfAborted();
						if (code !== 0 && matches.length < limit) throw new Error(errorText || "fd search failed");
						return matches;
					},
				},
			});
			const result = await tool.execute(...args);
			if (!explicit)
				result.content.push({
					type: "text",
					text: "ignoredDirs: " + (ignoredDirs.length ? ignoredDirs.slice(0, 32) : excluded).join(", "),
				});
			return result;
		},
	};
}
