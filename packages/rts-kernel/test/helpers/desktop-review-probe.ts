import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createHttpRuntimeBrowserProbe, type RuntimeBrowserProbe } from "../../src/index.ts";

export async function startDesktopReviewProbe() {
	const root = mkdtempSync(join(tmpdir(), "rts-runtime-corpus-"));
	const desktop = new URL("../../../../apps/rts-desktop/package.json", import.meta.url);
	const executable: string = createRequire(desktop)("electron");
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	const child = spawn(
		executable,
		[
			fileURLToPath(new URL("./electron-review-host.cjs", import.meta.url)),
			root,
			"--user-data-dir=" + join(root, "profile"),
		],
		{ env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
	);
	child.stderr.resume();
	const exit = once(child, "exit");
	const close = async () => {
		writeFileSync(join(root, "stop-host"), "");
		await exit;
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	};
	const lines = createInterface({ input: child.stdout });
	const ready = new Promise<RuntimeBrowserProbe>((resolve) =>
		lines.on("line", (line) => {
			if (!line.startsWith('{"url":')) return;
			const credentials = JSON.parse(line);
			resolve(createHttpRuntimeBrowserProbe(credentials.url, credentials.token)!);
		}),
	);
	try {
		const probe = await Promise.race([
			ready,
			exit.then(() => {
				throw new Error("Electron exited before readiness");
			}),
			new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error("Electron probe startup timed out")), 20000).unref();
			}),
		]);
		return { probe, close };
	} catch (error) {
		child.kill();
		await close();
		throw error;
	}
}
