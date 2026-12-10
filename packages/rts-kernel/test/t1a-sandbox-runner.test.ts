import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createSandboxedShellOperations,
	prepareExclusiveLowIntegrityDir,
	runSandboxedProcess,
	runSandboxedProcessSync,
	SandboxUnavailableError,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	delete process.env.RTS_SANDBOX_FORCE_UNAVAILABLE;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

function spawnDetachedProbeCommand(): string[] {
	return [
		"-e",
		[
			"const { spawn } = require('node:child_process');",
			"const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });",
			"console.log(String(child.pid));",
			"child.unref();",
			"setInterval(() => {}, 1000);",
		].join(" "),
	];
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

describe("T1-A-01: Windows Native Low-Integrity Sandbox", () => {
	it("permits writes inside prepareExclusiveLowIntegrityDir while blocking writes to untouched Medium dirs", async () => {
		const root = makeTempDir("rts-sbx-rw-");
		const cacheDir = makeTempDir("rts-sbx-cache-");
		const exclusiveDir = join(root, "exclusive");
		const mediumDir = join(root, "medium");
		mkdirSync(exclusiveDir, { recursive: true });
		mkdirSync(mediumDir, { recursive: true });

		prepareExclusiveLowIntegrityDir(exclusiveDir);

		const allowedFile = join(exclusiveDir, "allowed.txt");
		const deniedFile = join(mediumDir, "denied.txt");

		const okRes = await runSandboxedProcess(
			process.execPath,
			["-e", "require('node:fs').writeFileSync(process.argv[1], 'inside-low')", allowedFile],
			{
				mode: "low-integrity",
				workingDir: exclusiveDir,
				networkGuard: "node-and-proxy-deny",
				sandboxCacheDir: cacheDir,
			},
		);

		expect(okRes.exitCode).toBe(0);
		expect(readFileSync(allowedFile, "utf8")).toBe("inside-low");
		expect(okRes.guarantees).toMatchObject({
			mode: "low-integrity",
			osProcessTreeKill: "win32-atomic-job-object",
			osPrivilegeDrop: "win32-restricted-low-integrity",
			noWriteUpToMediumOrHigh: true,
			strictWriteAllowlistAcrossLowObjects: false,
			osReadIsolation: "not-enforced-unelevated",
			networkIsolation: "node-preload-and-proxy-env",
			envCredentialsStripped: true,
			tempDirsRedirected: true,
			mutatedCallerWorkspaceAcls: false,
		});

		const denyRes = await runSandboxedProcess(
			process.execPath,
			[
				"-e",
				"try { require('node:fs').writeFileSync(process.argv[1], 'escape'); process.exit(0); } catch (e) { console.error(e.code); process.exit(42); }",
				deniedFile,
			],
			{
				mode: "low-integrity",
				workingDir: exclusiveDir,
				networkGuard: "node-and-proxy-deny",
				sandboxCacheDir: cacheDir,
			},
		);

		expect(denyRes.exitCode).toBe(42);
		expect(["EPERM", "EACCES"].some((code) => denyRes.stderr.includes(code))).toBe(true);
		expect(existsSync(deniedFile)).toBe(false);

		const icaclsOut = execFileSync("icacls", [mediumDir], { encoding: "utf8", windowsHide: true });
		expect(icaclsOut).not.toMatch(/Low Mandatory Level/i);
	}, 20_000);

	it("blocks external network & strips host credentials while allowing loopback when configured", async () => {
		const workDir = makeTempDir("rts-sbx-net-");
		const cacheDir = makeTempDir("rts-sbx-cache-");
		prepareExclusiveLowIntegrityDir(workDir);

		const prevKeys = {
			DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
			RTS_DESKTOP_TOKEN: process.env.RTS_DESKTOP_TOKEN,
		};
		process.env.DEEPSEEK_API_KEY = "sk-secret-deepseek";
		process.env.OPENAI_API_KEY = "sk-secret-openai";
		process.env.RTS_DESKTOP_TOKEN = "tok-desktop-secret";

		const server = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("loopback-ok");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;

		try {
			const denyNet = await runSandboxedProcess(
				process.execPath,
				[
					"-e",
					[
						"const net = require('node:net');",
						"const out = {",
						"  hasDeepseek: Boolean(process.env.DEEPSEEK_API_KEY),",
						"  hasOpenai: Boolean(process.env.OPENAI_API_KEY),",
						"  hasDesktop: Boolean(process.env.RTS_DESKTOP_TOKEN),",
						"  httpProxy: process.env.HTTP_PROXY,",
						"};",
						"(async () => {",
						"  let fetchCode = '';",
						"  try { await fetch('http://1.1.1.1'); } catch (e) { fetchCode = e.code || String(e); }",
						"  const sockCode = await new Promise((res) => {",
						"    const s = net.connect(80, '1.1.1.1', () => res('CONNECTED'));",
						"    s.on('error', (e) => res(e.code || e.message));",
						"  });",
						"  console.log(JSON.stringify({ ...out, fetchCode, sockCode }));",
						"})();",
					].join(" "),
				],
				{
					mode: "low-integrity",
					workingDir: workDir,
					networkGuard: "node-and-proxy-deny",
					sandboxCacheDir: cacheDir,
				},
			);

			expect(denyNet.exitCode).toBe(0);
			const parsed = JSON.parse(denyNet.stdout.trim()) as Record<string, unknown>;
			expect(parsed.hasDeepseek).toBe(false);
			expect(parsed.hasOpenai).toBe(false);
			expect(parsed.hasDesktop).toBe(false);
			expect(parsed.httpProxy).toBe("http://127.0.0.1:1");
			expect(parsed.fetchCode).toBe("EACCES");
			expect(parsed.sockCode).toBe("EACCES");

			const loopbackRes = await runSandboxedProcess(
				process.execPath,
				[
					"-e",
					[
						"(async () => {",
						"  const local = await fetch(process.argv[1]).then((r) => r.text());",
						"  let extCode = '';",
						"  try { await fetch('https://example.com'); } catch (e) { extCode = e.code || String(e); }",
						"  console.log(JSON.stringify({ local, extCode }));",
						"})();",
					].join(" "),
					`http://127.0.0.1:${port}/`,
				],
				{
					mode: "low-integrity",
					workingDir: workDir,
					networkGuard: "node-and-proxy-loopback",
					sandboxCacheDir: cacheDir,
				},
			);
			expect(loopbackRes.exitCode).toBe(0);
			expect(JSON.parse(loopbackRes.stdout.trim())).toEqual({
				local: "loopback-ok",
				extCode: "EACCES",
			});
		} finally {
			server.close();
			for (const [k, v] of Object.entries(prevKeys)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	}, 20_000);

	it("kills detached grandchild processes atomically via Win32 Job Object on abort", async () => {
		const workDir = makeTempDir("rts-sbx-job-");
		const cacheDir = makeTempDir("rts-sbx-cache-");
		prepareExclusiveLowIntegrityDir(workDir);

		const controller = new AbortController();
		let capturedPid = 0;

		const runPromise = runSandboxedProcess(
			process.execPath,
			spawnDetachedProbeCommand(),
			{
				mode: "low-integrity",
				workingDir: workDir,
				networkGuard: "node-and-proxy-deny",
				sandboxCacheDir: cacheDir,
				signal: controller.signal,
			},
			{
				onData: (chunk) => {
					const match = chunk
						.toString("utf8")
						.trim()
						.match(/^(\d+)/);
					if (match && capturedPid === 0) {
						capturedPid = Number(match[1]);
						setTimeout(() => controller.abort(), 150);
					}
				},
			},
		);

		const result = await runPromise;
		expect(result.aborted).toBe(true);
		expect(capturedPid).toBeGreaterThan(0);

		await new Promise((r) => setTimeout(r, 250));
		expect(isPidAlive(capturedPid)).toBe(false);
	}, 20_000);

	it("fails closed with SandboxUnavailableError before spawning when forced or compiler missing", async () => {
		const workDir = makeTempDir("rts-sbx-fc-");
		const cacheDir = makeTempDir("rts-sbx-cache-");
		const probeFile = join(workDir, "must-not-exist.txt");

		process.env.RTS_SANDBOX_FORCE_UNAVAILABLE = "1";
		await expect(
			runSandboxedProcess(
				process.execPath,
				["-e", "require('node:fs').writeFileSync(process.argv[1], 'x')", probeFile],
				{
					mode: "low-integrity",
					workingDir: workDir,
					networkGuard: "node-and-proxy-deny",
					sandboxCacheDir: cacheDir,
				},
			),
		).rejects.toThrow(SandboxUnavailableError);
		expect(() => prepareExclusiveLowIntegrityDir(workDir)).toThrow(SandboxUnavailableError);
		delete process.env.RTS_SANDBOX_FORCE_UNAVAILABLE;

		const missingCompiler = join(workDir, "missing-csc.exe");
		writeFileSync(join(workDir, "dummy.txt"), "ok", "utf8");
		expect(() =>
			runSandboxedProcessSync(
				process.execPath,
				["-e", "require('node:fs').writeFileSync(process.argv[1], 'x')", probeFile],
				{
					mode: "low-integrity",
					workingDir: workDir,
					networkGuard: "node-and-proxy-deny",
					sandboxCacheDir: cacheDir,
					compilerPathOverride: missingCompiler,
				},
			),
		).toThrow(SandboxUnavailableError);
		expect(() => prepareExclusiveLowIntegrityDir(homedir())).toThrow(SandboxUnavailableError);
		expect(existsSync(probeFile)).toBe(false);
	}, 15_000);

	it("runs PowerShell via createSandboxedShellOperations and enforces seconds-based timeouts", async () => {
		const workDir = makeTempDir("rts-sbx-ps-");
		const cacheDir = makeTempDir("rts-sbx-cache-");
		prepareExclusiveLowIntegrityDir(workDir);

		const ops = createSandboxedShellOperations("powershell", (cwd) => ({
			mode: "low-integrity",
			workingDir: cwd,
			networkGuard: "node-and-proxy-deny",
			sandboxCacheDir: cacheDir,
		}));

		let output = "";
		const ok = await ops.exec("Write-Output 'PWSH_SANDBOX_OK'", workDir, {
			onData: (buf) => {
				output += buf.toString("utf8");
			},
			timeout: 10,
		});
		expect(ok.exitCode).toBe(0);
		expect(output).toContain("PWSH_SANDBOX_OK");

		await expect(
			ops.exec("Start-Sleep -Seconds 5", workDir, {
				onData: () => {},
				timeout: 0.4,
			}),
		).rejects.toThrow(/timeout:0\.4/);
	}, 20_000);
});
