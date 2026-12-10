import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, parse, resolve } from "node:path";

export class SandboxUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SandboxUnavailableError";
	}
}

export type SandboxMode = "low-integrity" | "host-unsandboxed";
export type SandboxNetworkGuard = "node-and-proxy-deny" | "node-and-proxy-loopback" | "allow";

export interface SandboxGuarantees {
	mode: SandboxMode;
	osProcessTreeKill: "win32-atomic-job-object" | "posix-async-pgid" | "none";
	osPrivilegeDrop: "win32-restricted-low-integrity" | "none";
	/** Applies to writes checked by Windows mandatory integrity policy. */
	noWriteUpToMediumOrHigh: boolean;
	strictWriteAllowlistAcrossLowObjects: false;
	osReadIsolation: "not-enforced-unelevated";
	networkIsolation: "node-preload-and-proxy-env" | "none";
	/** Reports whether ambient host credentials were excluded, not explicit extraEnv values. */
	envCredentialsStripped: boolean;
	tempDirsRedirected: boolean;
	mutatedCallerWorkspaceAcls: false;
}

export interface SandboxPolicy {
	mode: SandboxMode;
	workingDir: string;
	networkGuard: SandboxNetworkGuard;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Host-controlled cache. Do not place executable caches under a low-integrity directory. */
	sandboxCacheDir?: string;
	extraEnv?: Record<string, string>;
	allowHostCredentials?: boolean;
	compilerPathOverride?: string;
}

export interface SandboxRunResult {
	exitCode: number | null;
	signal?: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	combined: string;
	timedOut: boolean;
	aborted: boolean;
	durationMs: number;
	guarantees: SandboxGuarantees;
}

export interface SandboxedBashOperations {
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null }>;
}

interface Invocation {
	executable: string;
	args: readonly string[];
	verbatim: boolean;
}

interface PreparedRun {
	invocation: Invocation;
	cwd: string;
	env: NodeJS.ProcessEnv;
	runTempDir?: string;
	controlDir?: string;
	statusPath?: string;
}

const windows = process.platform === "win32";
const safeEnvironmentKeys = [
	"SystemRoot",
	"WINDIR",
	"ComSpec",
	"PATHEXT",
	"PATH",
	"OS",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
	"PROCESSOR_IDENTIFIER",
	"PROCESSOR_LEVEL",
	"PROCESSOR_REVISION",
	"SystemDrive",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"ProgramW6432",
	"CommonProgramFiles",
	"CommonProgramFiles(x86)",
	"TERM",
	"LANG",
	"LC_ALL",
	"COLORTERM",
	"FORCE_COLOR",
	"NO_COLOR",
] as const;

const redirectedEnvironment = {
	HOME: "home",
	USERPROFILE: "home",
	APPDATA: "appdata",
	LOCALAPPDATA: "localappdata",
	TEMP: "tmp",
	TMP: "tmp",
	TMPDIR: "tmp",
	XDG_CONFIG_HOME: "xdg-config",
	XDG_CACHE_HOME: "xdg-cache",
	XDG_DATA_HOME: "xdg-data",
	NPM_CONFIG_CACHE: "npm-cache",
} as const;

const proxyDenyEnvironment = {
	HTTP_PROXY: "http://127.0.0.1:1",
	HTTPS_PROXY: "http://127.0.0.1:1",
	ALL_PROXY: "http://127.0.0.1:1",
	http_proxy: "http://127.0.0.1:1",
	https_proxy: "http://127.0.0.1:1",
	all_proxy: "http://127.0.0.1:1",
	NO_PROXY: "",
	no_proxy: "",
	npm_config_offline: "true",
	PIP_NO_INDEX: "1",
} as const;

const compiledHelpers = new Map<string, { executable: string; digest: string }>();

/** Labels a freshly created, exclusive directory that the kernel owns. */
export function prepareExclusiveLowIntegrityDir(dir: string): void {
	requireWindowsIsolation();
	try {
		const input = lstatSync(dir);
		if (input.isSymbolicLink() || !input.isDirectory()) {
			throw new Error("Expected a real directory");
		}

		const resolved = realpathSync.native(dir);
		const key = windowsPathKey(resolved);
		const protectedDirectories = [
			homedir(),
			process.env.USERPROFILE,
			process.env.SystemRoot || "C:\\Windows",
			process.env.WINDIR,
			process.env.ProgramFiles,
			process.env["ProgramFiles(x86)"],
			process.env.ProgramW6432,
			process.env.ProgramData,
			process.env.APPDATA,
			process.env.LOCALAPPDATA,
		];

		if (
			key === windowsPathKey(parse(resolved).root) ||
			protectedDirectories.some((path) => {
				if (!path) return false;
				if (key === windowsPathKey(resolve(path))) return true;
				try {
					return key === windowsPathKey(realpathSync.native(path));
				} catch {
					return false;
				}
			})
		) {
			throw new Error("Refusing to label a protected directory");
		}

		labelLowIntegrity(resolved);
	} catch (error) {
		throw new SandboxUnavailableError(`Cannot prepare low-integrity directory ${dir}: ${errorMessage(error)}`);
	}
}

/** Runs a process and collects output in stream delivery order. */
export async function runSandboxedProcess(
	executable: string,
	args: readonly string[],
	policy: SandboxPolicy,
	hooks?: {
		onData?: (chunk: Buffer) => void;
		onStarted?: (pid: number) => void;
		streamOnly?: boolean;
		stdinText?: string;
	},
): Promise<SandboxRunResult> {
	const started = Date.now();
	const guarantees = getGuarantees(policy, "async");
	validatePolicy(policy);
	if (policy.signal?.aborted) return abortedResult(started, guarantees);

	const prepared = prepareRun(executable, args, policy, hooks?.streamOnly);
	try {
		if (policy.signal?.aborted) return abortedResult(started, guarantees);

		return await new Promise<SandboxRunResult>((complete, reject) => {
			const grouped = guarantees.osProcessTreeKill === "posix-async-pgid";
			const child = spawn(prepared.invocation.executable, prepared.invocation.args, {
				...invocationOptions(prepared),
				detached: grouped,
				stdio: ["pipe", "pipe", "pipe"],
			});
			child.once("spawn", () => {
				if (child.pid) hooks?.onStarted?.(child.pid);
			});
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			const combined: Buffer[] = [];
			let timedOut = false;
			let aborted = false;
			let failure: { error: unknown } | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let killRequested = false;

			const killGroup = (): void => {
				if (!grouped || !child.pid) return;
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
			};

			const kill = (): void => {
				if (killRequested) return;
				killRequested = true;
				try {
					if (grouped) {
						killGroup();
					} else if (windows && (policy.mode === "host-unsandboxed" || hooks?.streamOnly) && child.pid) {
						try {
							const system32 = join(process.env.SystemRoot || "C:\\Windows", "System32");
							execFileSync(join(system32, "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
								windowsHide: true,
								stdio: "ignore",
							});
						} catch {
							child.kill("SIGKILL");
						}
					} else {
						child.kill("SIGKILL");
					}
				} catch (error) {
					failure ??= { error };
				}
			};

			const stop = (reason: "abort" | "timeout"): void => {
				if (timedOut || aborted || failure) return;
				if (reason === "abort") aborted = true;
				else timedOut = true;
				kill();
			};

			const onAbort = (): void => stop("abort");

			const collect = (target: Buffer[], chunk: Buffer): void => {
				if (!hooks?.streamOnly) {
					target.push(chunk);
					combined.push(chunk);
				}
				if (failure || !hooks?.onData) return;
				try {
					// A hook may retain or mutate its buffer.
					hooks.onData(Buffer.from(chunk));
				} catch (error) {
					failure = { error };
					kill();
				}
			};

			child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
			child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
			child.stdin.on("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED" || timedOut || aborted) return;
				failure ??= { error };
				kill();
			});
			child.on("error", (error) => {
				failure ??= { error: launchError(error, policy.mode) };
			});
			child.once("exit", () => {
				if (killRequested) return;
				try {
					// A surviving group member can still hold the output pipes open.
					killGroup();
				} catch (error) {
					failure ??= { error };
				}
			});
			child.once("close", (exitCode, signal) => {
				if (timer !== undefined) clearTimeout(timer);
				policy.signal?.removeEventListener("abort", onAbort);

				if (failure) {
					reject(failure.error);
					return;
				}
				try {
					if (!timedOut && !aborted) verifyHelperStatus(prepared);
					complete({
						exitCode,
						signal,
						stdout: Buffer.concat(stdout).toString("utf8"),
						stderr: Buffer.concat(stderr).toString("utf8"),
						combined: Buffer.concat(combined).toString("utf8"),
						timedOut,
						aborted,
						durationMs: Date.now() - started,
						guarantees,
					});
				} catch (error) {
					reject(error);
				}
			});

			policy.signal?.addEventListener("abort", onAbort, { once: true });
			if (policy.signal?.aborted) onAbort();
			if (policy.timeoutMs !== undefined && policy.timeoutMs > 0 && !aborted) {
				timer = setTimeout(() => stop("timeout"), policy.timeoutMs);
			}
			child.stdin.end(hooks?.stdinText, "utf8");
		});
	} finally {
		cleanRun(prepared);
	}
}

/** Runs a process synchronously and collects output by stream. */
export function runSandboxedProcessSync(
	executable: string,
	args: readonly string[],
	policy: SandboxPolicy,
): SandboxRunResult {
	const started = Date.now();
	const guarantees = getGuarantees(policy, "sync");
	validatePolicy(policy);
	if (policy.signal?.aborted) return abortedResult(started, guarantees);

	const prepared = prepareRun(executable, args, policy);
	try {
		if (policy.signal?.aborted) return abortedResult(started, guarantees);
		const result = spawnSync(prepared.invocation.executable, prepared.invocation.args, {
			...invocationOptions(prepared),
			timeout: policy.timeoutMs,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
			maxBuffer: Number.MAX_SAFE_INTEGER,
		});
		const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
		if (result.error && !timedOut) throw launchError(result.error, policy.mode);
		if (!timedOut) verifyHelperStatus(prepared);
		const stdout = result.stdout ?? "";
		const stderr = result.stderr ?? "";
		return {
			exitCode: result.status,
			signal: result.signal,
			stdout,
			stderr,
			combined: stdout + stderr,
			timedOut,
			aborted: false,
			durationMs: Date.now() - started,
			guarantees,
		};
	} finally {
		cleanRun(prepared);
	}
}

const blockedForwardedEnvKeys = new Set([
	"RTS_DESKTOP_TOKEN",
	"DEEPSEEK_API_KEY",
	"ARK_API_KEY",
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"NPM_TOKEN",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AZURE_CLIENT_SECRET",
]);

/** Adapts the runner to shell operations with second-based timeouts. */
export function createSandboxedShellOperations(
	shellKind: "powershell" | "bash",
	policyFactory: (cwd: string) => SandboxPolicy,
): SandboxedBashOperations {
	return {
		async exec(command, cwd, options) {
			try {
				accessSync(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}`);
			}
			if (options.signal?.aborted) throw new Error("aborted");

			const basePolicy = policyFactory(cwd);
			const policy: SandboxPolicy = {
				...basePolicy,
				workingDir: cwd,
				timeoutMs: options.timeout === undefined ? basePolicy.timeoutMs : options.timeout * 1000,
				signal: options.signal ?? basePolicy.signal,
				extraEnv: { ...basePolicy.extraEnv },
			};
			for (const [key, value] of Object.entries(options.env ?? {})) {
				if (value === undefined) continue;
				const upper = key.toUpperCase();
				if (upper === "RTS_DESKTOP_TOKEN") continue;
				if (basePolicy.allowHostCredentials !== true && blockedForwardedEnvKeys.has(upper)) continue;
				setEnvironmentValue(policy.extraEnv!, key, value);
			}

			const invocation =
				shellKind === "powershell" ? powerShellCommand(command) : { executable: "bash", args: ["-c", command] };
			const result = await runSandboxedProcess(invocation.executable, invocation.args, policy, {
				onData: options.onData,
			});
			if (result.aborted) throw new Error("aborted");
			if (result.timedOut) throw new Error(`timeout:${options.timeout ?? (policy.timeoutMs ?? 0) / 1000}`);
			return { exitCode: result.exitCode };
		},
	};
}

function requireWindowsIsolation(): void {
	if (process.env.RTS_SANDBOX_FORCE_UNAVAILABLE === "1") {
		throw new SandboxUnavailableError("Windows sandbox is forced unavailable");
	}
	if (!windows) throw new SandboxUnavailableError("low-integrity mode requires Windows");
}

function windowsPathKey(path: string): string {
	return path
		.replace(/^\\\\\?\\UNC\\/i, "\\\\")
		.replace(/^\\\\\?\\/i, "")
		.replace(/[\\/]+$/, "")
		.toLowerCase();
}

function labelLowIntegrity(dir: string): void {
	const system32 = join(process.env.SystemRoot || "C:\\Windows", "System32");
	execFileSync(join(system32, "icacls.exe"), [dir, "/setintegritylevel", "(OI)(CI)L", "/Q"], {
		cwd: system32,
		env: bootstrapEnvironment(),
		windowsHide: true,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function getGuarantees(policy: SandboxPolicy, execution: "sync" | "async"): SandboxGuarantees {
	const low = policy.mode === "low-integrity";
	return {
		mode: policy.mode,
		osProcessTreeKill: low
			? "win32-atomic-job-object"
			: !windows && execution === "async"
				? "posix-async-pgid"
				: "none",
		osPrivilegeDrop: low ? "win32-restricted-low-integrity" : "none",
		noWriteUpToMediumOrHigh: low,
		strictWriteAllowlistAcrossLowObjects: false,
		osReadIsolation: "not-enforced-unelevated",
		networkIsolation: policy.networkGuard === "allow" ? "none" : "node-preload-and-proxy-env",
		envCredentialsStripped: policy.allowHostCredentials !== true,
		tempDirsRedirected: low,
		mutatedCallerWorkspaceAcls: false,
	};
}

function validatePolicy(policy: SandboxPolicy): void {
	if (policy.mode === "low-integrity") requireWindowsIsolation();
	if (
		policy.timeoutMs !== undefined &&
		(!Number.isInteger(policy.timeoutMs) || policy.timeoutMs < 0 || policy.timeoutMs > 2_147_483_647)
	) {
		throw new RangeError("timeoutMs must be an integer between 0 and 2147483647");
	}
}

function abortedResult(started: number, guarantees: SandboxGuarantees): SandboxRunResult {
	return {
		exitCode: null,
		signal: null,
		stdout: "",
		stderr: "",
		combined: "",
		timedOut: false,
		aborted: true,
		durationMs: Date.now() - started,
		guarantees,
	};
}

function prepareRun(
	executable: string,
	args: readonly string[],
	policy: SandboxPolicy,
	background = false,
): PreparedRun {
	const low = policy.mode === "low-integrity";
	const cwd = resolve(policy.workingDir);
	const cacheDir = resolve(policy.sandboxCacheDir ?? join(tmpdir(), "rts-sandbox-bin"));
	let runTempDir: string | undefined;
	let controlDir: string | undefined;
	try {
		if (!statSync(cwd).isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);
		const compiler = low || (windows && background) ? resolveCompiler(policy) : undefined;
		const helper =
			compiler === undefined ? undefined : ensureHelper(cacheDir, compiler.workingPath, compiler.cacheIdentity);
		const preload = policy.networkGuard === "allow" ? undefined : ensureNetworkPreload(cacheDir);

		if (helper !== undefined && low) {
			runTempDir = mkdtempSync(join(dirname(cacheDir), "rts-sbx-run-"));
			labelLowIntegrity(runTempDir);
			for (const name of new Set(Object.values(redirectedEnvironment))) {
				mkdirSync(join(runTempDir, name));
			}
		}

		const env = childEnvironment(policy, runTempDir, preload);
		const runningInsideElectron = Boolean((process.versions as Record<string, string | undefined>).electron);
		if (
			runningInsideElectron &&
			(windows
				? windowsPathKey(resolve(executable)) === windowsPathKey(resolve(process.execPath))
				: resolve(executable) === resolve(process.execPath)) &&
			getEnvironmentValue(env, "ELECTRON_RUN_AS_NODE") === undefined
		) {
			setEnvironmentValue(env, "ELECTRON_RUN_AS_NODE", "1");
		}
		const invocation = makeInvocation(executable, args, cwd, env);
		if (helper === undefined) return { invocation, cwd, env };

		controlDir = mkdtempSync(join(dirname(helper), "launch-"));
		const manifestPath = join(controlDir, "manifest");
		const environmentPath = join(controlDir, "environment");
		const statusPath = join(controlDir, "status");
		const commandLine = [
			quoteWin32Arg(invocation.executable, true),
			...invocation.args.map((arg) => (invocation.verbatim ? arg : quoteWin32Arg(arg))),
		].join(" ");
		if (commandLine.length >= 32_767) throw new Error("Windows command line exceeds 32766 UTF-16 code units");

		writeFileSync(
			manifestPath,
			`${Buffer.from(cwd, "utf8").toString("base64")}\n${Buffer.from(commandLine, "utf8").toString("base64")}\n`,
			{ flag: "wx" },
		);
		writeFileSync(environmentPath, windowsEnvironmentBlock(env), { flag: "wx" });

		// Target environment variables must not be visible during CLR startup.
		return {
			invocation: { executable: helper, args: ["--manifest", manifestPath], verbatim: false },
			cwd: controlDir,
			env: {
				...bootstrapEnvironment(),
				TEMP: controlDir,
				TMP: controlDir,
				RTS_SANDBOX_CHILD_ENVIRONMENT: environmentPath,
				RTS_SANDBOX_JOB_ONLY: low ? "0" : "1",
				RTS_SANDBOX_HELPER_STATUS: statusPath,
			},
			runTempDir,
			controlDir,
			statusPath,
		};
	} catch (error) {
		try {
			cleanRun({ runTempDir, controlDir });
		} catch (cleanupError) {
			throw launchError(
				new Error(`${errorMessage(error)} (cleanup failed: ${errorMessage(cleanupError)})`),
				policy.mode,
			);
		}
		throw launchError(error, policy.mode);
	}
}

function invocationOptions(prepared: PreparedRun) {
	const { invocation, cwd, env } = prepared;
	return {
		cwd,
		env,
		windowsHide: true,
		windowsVerbatimArguments: invocation.verbatim,
		argv0: invocation.verbatim ? quoteWin32Arg(invocation.executable, true) : undefined,
	};
}

function cleanRun(paths: Pick<PreparedRun, "runTempDir" | "controlDir">): void {
	try {
		if (paths.runTempDir !== undefined) {
			rmSync(paths.runTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	} finally {
		if (paths.controlDir !== undefined) {
			rmSync(paths.controlDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
}

function verifyHelperStatus(prepared: PreparedRun): void {
	if (prepared.statusPath === undefined) return;
	let status: string;
	try {
		status = readFileSync(prepared.statusPath, "utf8");
	} catch (error) {
		throw new SandboxUnavailableError(`Windows sandbox helper did not confirm launch: ${errorMessage(error)}`);
	}
	if (status !== "ready") {
		throw new SandboxUnavailableError(`Windows sandbox helper failed: ${status || "empty status"}`);
	}
}

function launchError(error: unknown, mode: SandboxMode): Error {
	if (error instanceof SandboxUnavailableError) return error;
	if (mode === "low-integrity") return new SandboxUnavailableError(errorMessage(error));
	return error instanceof Error ? error : new Error(String(error));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function bootstrapEnvironment(): NodeJS.ProcessEnv {
	const systemRoot = process.env.SystemRoot || "C:\\Windows";
	const system32 = join(systemRoot, "System32");
	return {
		SystemRoot: systemRoot,
		WINDIR: systemRoot,
		PATH: system32,
		ComSpec: join(system32, "cmd.exe"),
	};
}

function resolveCompiler(policy: SandboxPolicy): { workingPath: string; cacheIdentity: string } {
	const candidate =
		policy.compilerPathOverride ??
		join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
	try {
		const workingPath = realpathSync.native(candidate);
		if (!statSync(workingPath).isFile()) throw new Error("Expected a compiler file");
		const cacheIdentity =
			policy.compilerPathOverride === undefined
				? workingPath
				: `${resolve(candidate)}\0${workingPath}\0${sha256(readFileSync(workingPath))}`;
		return { workingPath, cacheIdentity };
	} catch (error) {
		throw new SandboxUnavailableError(`C# compiler unavailable at ${candidate}: ${errorMessage(error)}`);
	}
}

function ensureHelper(cacheDir: string, compilerPath: string, compilerIdentity: string): string {
	const key = sha256(`${WIN32_HELPER_SOURCE}\0${compilerIdentity}`);
	const cacheKey = `${windowsPathKey(cacheDir)}\0${key}`;
	const cached = compiledHelpers.get(cacheKey);
	if (cached !== undefined) {
		try {
			if (sha256(readFileSync(cached.executable)) === cached.digest) return cached.executable;
		} catch {
			// A missing cache entry is rebuilt in a new directory.
		}
	}

	mkdirSync(cacheDir, { recursive: true });
	// A private build directory avoids cross-process publication races and trusting an existing executable.
	const buildDir = mkdtempSync(join(cacheDir, `win-${key}-`));
	const source = join(buildDir, "rts-win-sandbox.cs");
	const temporary = join(buildDir, "rts-win-sandbox.tmp.exe");
	const executable = join(buildDir, "rts-win-sandbox.exe");

	try {
		writeFileSync(source, WIN32_HELPER_SOURCE, { flag: "wx" });
		execFileSync(compilerPath, ["/nologo", "/optimize+", "/target:exe", `/out:${temporary}`, source], {
			cwd: buildDir,
			env: { ...bootstrapEnvironment(), TEMP: buildDir, TMP: buildDir },
			windowsHide: true,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		const output = readFileSync(temporary);
		if (output.length < 2 || output[0] !== 0x4d || output[1] !== 0x5a) {
			throw new Error("Compiler did not produce a Windows executable");
		}
		renameSync(temporary, executable);
		compiledHelpers.set(cacheKey, { executable, digest: sha256(output) });
		return executable;
	} catch (error) {
		rmSync(buildDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		const extra =
			error && typeof error === "object"
				? `${(error as { stdout?: unknown }).stdout ?? ""}${(error as { stderr?: unknown }).stderr ?? ""}`.trim()
				: "";
		throw new SandboxUnavailableError(
			`Cannot compile Windows sandbox helper: ${errorMessage(error)}${extra ? `\n${extra}` : ""}`,
		);
	}
}

function ensureNetworkPreload(cacheDir: string): string {
	mkdirSync(cacheDir, { recursive: true });
	const path = join(cacheDir, "rts-net-guard-v1.cjs");
	const expected = sha256(NETWORK_PRELOAD_SOURCE);
	const matches = (): boolean => {
		try {
			return sha256(readFileSync(path)) === expected;
		} catch {
			return false;
		}
	};
	if (matches()) return path;

	const staging = mkdtempSync(join(cacheDir, "net-guard-"));
	try {
		const stagedPath = join(staging, basename(path));
		writeFileSync(stagedPath, NETWORK_PRELOAD_SOURCE, { flag: "wx" });
		try {
			renameSync(stagedPath, path);
		} catch (error) {
			if (!matches()) throw error;
		}
		if (!matches()) throw new Error("Network preload could not be verified");
		return path;
	} finally {
		rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

function sha256(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

function setEnvironmentValue(env: NodeJS.ProcessEnv, key: string, value: string): void {
	if (key === "" || /[=\0]/.test(key) || value.includes("\0")) {
		throw new Error(`Invalid child environment entry: ${key}`);
	}
	if (windows) {
		const folded = key.toUpperCase();
		for (const existing of Object.keys(env)) {
			if (existing !== key && existing.toUpperCase() === folded) delete env[existing];
		}
	}
	Object.defineProperty(env, key, { value, enumerable: true, configurable: true, writable: true });
}

function childEnvironment(
	policy: SandboxPolicy,
	runTempDir: string | undefined,
	preload: string | undefined,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = Object.create(null);
	if (policy.allowHostCredentials === true) {
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined && key.toUpperCase() !== "RTS_DESKTOP_TOKEN" && !key.startsWith("=")) {
				setEnvironmentValue(env, key, value);
			}
		}
	} else {
		for (const key of safeEnvironmentKeys) {
			const value = process.env[key];
			if (value !== undefined) setEnvironmentValue(env, key, value);
		}
	}

	for (const [key, value] of Object.entries(policy.extraEnv ?? {})) {
		if (key.toUpperCase() !== "RTS_NET_GUARD_MODE") setEnvironmentValue(env, key, value);
	}
	for (const key of Object.keys(env)) {
		if (["RTS_NET_GUARD_MODE", "RTS_RUNTIME_PROBE_TOKEN"].includes(key.toUpperCase())) delete env[key];
	}
	if (runTempDir !== undefined) {
		for (const [key, name] of Object.entries(redirectedEnvironment)) {
			setEnvironmentValue(env, key, join(runTempDir, name));
		}
	}
	if (preload !== undefined) {
		const preloadArg = (windows ? preload.replaceAll("\\", "/") : preload).replace(/[\\"]/g, "\\$&");
		const existing = getEnvironmentValue(env, "NODE_OPTIONS");
		setEnvironmentValue(env, "NODE_OPTIONS", `--require="${preloadArg}"${existing ? ` ${existing}` : ""}`);
		setEnvironmentValue(
			env,
			"RTS_NET_GUARD_MODE",
			policy.networkGuard === "node-and-proxy-deny" ? "deny" : "loopback",
		);
	}
	if (policy.networkGuard === "node-and-proxy-deny") {
		// Windows resolves environment names case-insensitively.
		for (const [key, value] of Object.entries(proxyDenyEnvironment)) {
			if (!windows || !/^(http_proxy|https_proxy|all_proxy|no_proxy)$/.test(key)) {
				setEnvironmentValue(env, key, value);
			}
		}
	}
	return env;
}

function getEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	if (!windows) return env[name];
	const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
	return key === undefined ? undefined : env[key];
}

function windowsEnvironmentBlock(env: NodeJS.ProcessEnv): Buffer {
	const keys = Object.keys(env).sort((a, b) => {
		const left = a.toUpperCase();
		const right = b.toUpperCase();
		return left < right ? -1 : left > right ? 1 : 0;
	});
	const entries = keys.map((key) => `${key}=${env[key]}`);
	return Buffer.from(`${entries.join("\0")}\0\0`, "utf16le");
}

function makeInvocation(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Invocation {
	if (executable.length === 0 || executable.includes("\0") || args.some((arg) => arg.includes("\0"))) {
		throw new Error("Invalid executable or arguments");
	}
	if (!windows) return { executable, args, verbatim: false };

	const requested = /^(npm|npx)$/i.test(executable) ? `${executable}.cmd` : executable;
	const target = resolveWindowsExecutable(requested, cwd, env);
	if (!/\.(cmd|bat)$/i.test(target)) return { executable: target, args, verbatim: false };

	// cmd expands percent expressions inside quotes. Batch files can also enable delayed expansion.
	if ([target, ...args].some((arg) => /[%!"\r\n]/.test(arg))) {
		throw new Error("Batch invocation contains arguments that cannot be safely quoted for cmd.exe");
	}
	const shell = process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe";
	if (!isAbsolute(shell)) throw new Error("ComSpec must name an absolute executable");
	const inner = [target, ...args].map((arg) => quoteWin32Arg(arg, true)).join(" ");
	return {
		executable: shell,
		args: ["/d", "/s", "/v:off", "/c", `"${inner}"`],
		verbatim: true,
	};
}

function resolveWindowsExecutable(executable: string, cwd: string, env: NodeJS.ProcessEnv): string {
	if (/^[a-z]:[^\\/]/i.test(executable)) {
		throw new Error("Drive-relative executable paths are not supported");
	}
	const hasPath = isAbsolute(executable) || /[\\/]/.test(executable);
	const path = getEnvironmentValue(env, "PATH") ?? "";
	const directories = hasPath ? [""] : [cwd, ...path.split(delimiter)];
	const hasExtension = extname(executable) !== "";
	const extensions = hasExtension ? [""] : [".exe", ".cmd", ".bat", ".com"];

	for (const directory of directories) {
		const base = hasPath ? resolve(cwd, executable) : resolve(cwd, directory.replace(/^"|"$/g, ""), executable);
		for (const extension of extensions) {
			const candidate = base + extension;
			try {
				if (statSync(candidate).isFile()) return candidate;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			}
		}
	}
	throw new Error(`Executable not found: ${executable}`);
}

function quoteWin32Arg(value: string, force = false): string {
	if (!force && value.length > 0 && !/[\s"]/.test(value)) return value;
	return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;
}

export function powerShellCommand(command: string): { executable: string; args: string[] } {
	const systemPowerShell = windows
		? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		: undefined;
	let executable = "powershell.exe";
	if (systemPowerShell !== undefined) {
		try {
			if (statSync(systemPowerShell).isFile()) executable = systemPowerShell;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		}
	}
	const header =
		"try { [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}";
	const footer =
		';\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1';
	const script = command.trimEnd().endsWith("`") ? `${header}\n${command}` : `${header}\n${command}\n${footer}`;
	return {
		executable,
		args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
	};
}

const NETWORK_PRELOAD_SOURCE = String.raw`"use strict";

const net = require("node:net");
const tls = require("node:tls");
const http = require("node:http");
const https = require("node:https");
const dgram = require("node:dgram");
const dns = require("node:dns");
const { URL, urlToHttpOptions } = require("node:url");
const { syncBuiltinESMExports } = require("node:module");

const mode = process.env.RTS_NET_GUARD_MODE;
const nativeLookup = dns.lookup;
const next = process.nextTick.bind(process);

function denied() {
	return Object.assign(new Error("EACCES: Network access denied by RTS sandbox"), { code: "EACCES" });
}

function allows(host) {
	if (mode !== "loopback" || typeof host !== "string") return false;
	return /^(?:localhost|127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/i.test(host);
}

function localLookup(host, options, callback) {
	if (typeof options === "function") {
		callback = options;
		options = undefined;
	}
	if (typeof callback !== "function") return nativeLookup.call(dns, host, options, callback);
	if (!allows(host)) {
		next(callback, denied());
		return;
	}
	const family = typeof options === "number" ? options : options && options.family;
	const address = host.toLowerCase() === "localhost" ? (family === 6 || family === "IPv6" ? "::1" : "127.0.0.1") : host;
	return nativeLookup.call(dns, address, options, callback);
}

function localPromiseLookup(host, options) {
	return new Promise((resolve, reject) => {
		localLookup(host, options, (error, address, family) => {
			if (error) reject(error);
			else if (options && options.all) resolve(address);
			else resolve({ address, family });
		});
	});
}

function denyStream(stream) {
	next(() => stream.destroy(denied()));
	return stream;
}

function connectionArgs(raw) {
	const args = Array.isArray(raw[0]) ? raw[0] : raw;
	const first = args[0];
	const callback = typeof args[args.length - 1] === "function" ? args[args.length - 1] : undefined;
	if (first && typeof first === "object") return { options: { ...first }, callback };
	if (typeof first === "string" && (first.trim() === "" || !Number.isFinite(Number(first)))) {
		return { options: { path: first }, callback };
	}
	return { options: { port: first, host: typeof args[1] === "string" ? args[1] : undefined }, callback };
}

const nativeSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
	const { options, callback } = connectionArgs(args);
	if (options.path != null || !allows(options.host || "localhost")) return denyStream(this);
	options.lookup = localLookup;
	return callback ? nativeSocketConnect.call(this, options, callback) : nativeSocketConnect.call(this, options);
};

const nativeTlsConnect = tls.connect;
tls.connect = function (...args) {
	const { options, callback } = connectionArgs(args);
	if (typeof args[1] === "object" && args[1] !== null) Object.assign(options, args[1]);
	if (typeof args[2] === "object" && args[2] !== null) Object.assign(options, args[2]);
	const host = options.host || (options.socket && options.socket.remoteAddress) || "localhost";
	if (
		options.path != null ||
		!allows(host) ||
		(options.socket && !allows(options.socket.remoteAddress))
	) {
		return denyStream(new tls.TLSSocket());
	}
	options.lookup = localLookup;
	return callback ? nativeTlsConnect.call(this, options, callback) : nativeTlsConnect.call(this, options);
};

function patchHttp(module) {
	const request = module.request;
	module.request = function (input, options, callback) {
		let effective;
		if (typeof input === "string" || input instanceof URL) {
			const url = typeof input === "string" ? new URL(input) : input;
			effective = { ...urlToHttpOptions(url), ...(typeof options === "object" ? options : undefined) };
		} else {
			effective = { ...input };
		}
		const listener = typeof options === "function" ? options : callback;
		const host = effective.hostname || effective.host || "localhost";
		if (effective.socketPath != null || !allows(host)) {
			// Keep ClientRequest's asynchronous error contract without creating a socket.
			return request.call(this, {
				...effective,
				agent: false,
				socketPath: undefined,
				createConnection(_options, done) {
					next(done, denied());
				},
			}, listener);
		}
		return request.call(this, { ...effective, lookup: localLookup }, listener);
	};
	module.get = function (...args) {
		const req = module.request(...args);
		req.end();
		return req;
	};
}

patchHttp(http);
patchHttp(https);

const nativeCreateSocket = dgram.createSocket;
dgram.createSocket = function (type, listener) {
	const options = typeof type === "string" ? { type } : { ...type };
	// Binding must still be possible in deny mode. Destination checks are on connect and send.
	options.lookup = mode === "loopback" ? localLookup : nativeLookup;
	return nativeCreateSocket.call(this, options, listener);
};

function denyDatagram(socket, args) {
	const callback = typeof args[args.length - 1] === "function" ? args[args.length - 1] : undefined;
	if (callback) next(callback, denied());
	else next(() => socket.emit("error", denied()));
}

const nativeDatagramConnect = dgram.Socket.prototype.connect;
const nativeDatagramSend = dgram.Socket.prototype.send;
const nativeDatagramRemoteAddress = dgram.Socket.prototype.remoteAddress;
dgram.Socket.prototype.connect = function (...args) {
	const address = typeof args[1] === "string" ? args[1] : "localhost";
	if (!allows(address)) return denyDatagram(this, args);
	return nativeDatagramConnect.apply(this, args);
};
dgram.Socket.prototype.send = function (...args) {
	let address;
	try {
		address = nativeDatagramRemoteAddress.call(this).address;
	} catch (error) {
		if (error.code !== "ERR_SOCKET_DGRAM_NOT_CONNECTED" && error.code !== "ERR_SOCKET_DGRAM_NOT_RUNNING") {
			throw error;
		}
		const offsetForm = typeof args[2] === "number" && typeof args[3] !== "function";
		const target = args[offsetForm ? 4 : 2];
		address = typeof target === "string" ? target : "localhost";
	}
	if (!allows(address)) return denyDatagram(this, args);
	return nativeDatagramSend.apply(this, args);
};

dns.lookup = localLookup;
dns.promises.lookup = localPromiseLookup;

if (typeof globalThis.fetch === "function") {
	const nativeFetch = globalThis.fetch;
	globalThis.fetch = async function (input, init) {
		if (mode !== "loopback") throw denied();
		const url = new URL(input && typeof input === "object" && "url" in input ? input.url : input);
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const canonicalMappedLoopback = host === "::ffff:7f00:1";
		if ((url.protocol !== "http:" && url.protocol !== "https:") || (!allows(host) && !canonicalMappedLoopback)) {
			throw denied();
		}
		const redirect = init && init.redirect !== undefined
			? init.redirect
			: input && typeof input === "object" && "redirect" in input
				? input.redirect
				: "follow";
		// Native fetch does not expose a per-hop authorization callback.
		return nativeFetch.call(this, input, { ...init, redirect: redirect === "follow" ? "error" : redirect });
	};
}

syncBuiltinESMExports();
`;

const WIN32_HELPER_SOURCE = String.raw`using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class Program
{
	private const uint Infinite = 0xffffffff;
	private const uint ExtendedStartupInfoPresent = 0x00080000;
	private const uint CreateNoWindow = 0x08000000;
	private const uint CreateUnicodeEnvironment = 0x00000400;
	private const int JobObjectExtendedLimitInformation = 9;
	private const int ErrorInsufficientBuffer = 122;

	private static int Main(string[] args)
	{
		string statusPath = Environment.GetEnvironmentVariable("RTS_SANDBOX_HELPER_STATUS");
		IntPtr hProc = IntPtr.Zero, hLow = IntPtr.Zero, pSid = IntPtr.Zero, pTml = IntPtr.Zero;
		IntPtr hJob = IntPtr.Zero, attrList = IntPtr.Zero, pJobHandleBuf = IntPtr.Zero, pHandleList = IntPtr.Zero;
		IntPtr pDesk = IntPtr.Zero, pEnvironment = IntPtr.Zero;
		bool attributesInitialized = false;
		PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

		try
		{
			if (args.Length != 2 || args[0] != "--manifest" || String.IsNullOrEmpty(statusPath))
				throw new InvalidOperationException("Invalid sandbox helper arguments");

			string[] lines = File.ReadAllLines(args[1], Encoding.UTF8);
			if (lines.Length != 2) throw new InvalidDataException("Invalid sandbox manifest");
			var utf8 = new UTF8Encoding(false, true);
			string cwd = utf8.GetString(Convert.FromBase64String(lines[0]));
			string cmdLine = utf8.GetString(Convert.FromBase64String(lines[1]));
			if (cwd.Length == 0 || cwd.IndexOf('\0') >= 0 || cmdLine.Length == 0 ||
				cmdLine.Length >= 32767 || cmdLine.IndexOf('\0') >= 0)
				throw new InvalidDataException("Invalid sandbox command line or working directory");

			byte[] environment = File.ReadAllBytes(Environment.GetEnvironmentVariable("RTS_SANDBOX_CHILD_ENVIRONMENT"));
			if (environment.Length < 4 || (environment.Length & 1) != 0)
				throw new InvalidDataException("Invalid sandbox environment block");
			pEnvironment = Marshal.AllocHGlobal(environment.Length);
			Marshal.Copy(environment, 0, pEnvironment, environment.Length);

			bool jobOnly = Environment.GetEnvironmentVariable("RTS_SANDBOX_JOB_ONLY") == "1";
			if (!jobOnly) {
			Check(OpenProcessToken(GetCurrentProcess(), 0x0002 | 0x0001 | 0x0008 | 0x0080, out hProc), "OpenProcessToken");
			uint elevated, returnedLength;
			Check(GetTokenInformation(hProc, 20, out elevated, 4, out returnedLength), "GetTokenInformation(TokenElevation)");
			if (elevated != 0) throw new InvalidOperationException("Low-integrity launcher requires an unelevated host");

			Check(DuplicateTokenEx(hProc, 0x02000000, IntPtr.Zero, 2, 1, out hLow), "DuplicateTokenEx");
			Check(ConvertStringSidToSidW("S-1-16-4096", out pSid), "ConvertStringSidToSidW");

			var label = new TOKEN_MANDATORY_LABEL();
			label.Label.Sid = pSid;
			label.Label.Attributes = 0x20;
			int labelSize = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL));
			pTml = Marshal.AllocHGlobal(labelSize);
			Marshal.StructureToPtr(label, pTml, false);
			Check(SetTokenInformation(hLow, 25, pTml, (uint)labelSize + GetLengthSid(pSid)),
				"SetTokenInformation(TokenIntegrityLevel)");

			}
			hJob = CreateJobObjectW(IntPtr.Zero, null);
			Check(hJob != IntPtr.Zero, "CreateJobObjectW");
			var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
			limits.BasicLimitInformation.LimitFlags = 0x2000;
			Check(SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref limits,
				(uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))), "SetInformationJobObject");

			IntPtr hStdIn = GetStdHandle(-10);
			IntPtr hStdOut = GetStdHandle(-11);
			IntPtr hStdErr = GetStdHandle(-12);
			IntPtr[] rawHandles = new IntPtr[] { hStdIn, hStdOut, hStdErr };
			IntPtr[] inheritHandles = new IntPtr[3];
			int inheritCount = 0;
			for (int i = 0; i < rawHandles.Length; i++)
			{
				IntPtr h = rawHandles[i];
				if (h == IntPtr.Zero || h == new IntPtr(-1)) continue;
				bool dup = false;
				for (int j = 0; j < inheritCount; j++) { if (inheritHandles[j] == h) { dup = true; break; } }
				if (dup) continue;
				uint hFlags;
				if (GetHandleInformation(h, out hFlags) && (hFlags & 1u) != 0u)
				{
					inheritHandles[inheritCount++] = h;
				}
			}

			int attrCount = inheritCount > 0 ? 2 : 1;
			IntPtr attributeBytes = IntPtr.Zero;
			bool sized = InitializeProcThreadAttributeList(IntPtr.Zero, attrCount, 0, ref attributeBytes);
			int sizeError = Marshal.GetLastWin32Error();
			if (sized || sizeError != ErrorInsufficientBuffer || attributeBytes == IntPtr.Zero)
				throw new Win32Exception(sizeError, "InitializeProcThreadAttributeList sizing failed");

			attrList = Marshal.AllocHGlobal(attributeBytes);
			Check(InitializeProcThreadAttributeList(attrList, attrCount, 0, ref attributeBytes), "InitializeProcThreadAttributeList");
			attributesInitialized = true;
			pJobHandleBuf = Marshal.AllocHGlobal(IntPtr.Size);
			Marshal.WriteIntPtr(pJobHandleBuf, hJob);
			Check(UpdateProcThreadAttribute(attrList, 0, new IntPtr(0x0002000D), pJobHandleBuf,
				new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute(JOB_LIST)");
			if (inheritCount > 0)
			{
				pHandleList = Marshal.AllocHGlobal(IntPtr.Size * inheritCount);
				for (int i = 0; i < inheritCount; i++)
				{
					Marshal.WriteIntPtr(pHandleList, i * IntPtr.Size, inheritHandles[i]);
				}
				Check(UpdateProcThreadAttribute(attrList, 0, new IntPtr(0x00020002), pHandleList,
					new IntPtr(IntPtr.Size * inheritCount), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute(HANDLE_LIST)");
			}

			pDesk = Marshal.StringToHGlobalUni("winsta0\\default");
			var si = new STARTUPINFOEX();
			si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
			si.StartupInfo.lpDesktop = pDesk;
			si.StartupInfo.dwFlags = inheritCount > 0 ? 0x101u : 0x001u;
			si.StartupInfo.wShowWindow = 0;
			si.StartupInfo.hStdInput = hStdIn;
			si.StartupInfo.hStdOutput = hStdOut;
			si.StartupInfo.hStdError = hStdErr;
			si.lpAttributeList = attrList;

			// The job handle is non-inheritable and child handles are explicitly allowlisted.
			bool created = jobOnly ? CreateProcessW(null, new StringBuilder(cmdLine), IntPtr.Zero, IntPtr.Zero, inheritCount > 0,
				ExtendedStartupInfoPresent | CreateNoWindow | CreateUnicodeEnvironment,pEnvironment,cwd,ref si,out pi) :
				CreateProcessAsUserW(hLow, null, new StringBuilder(cmdLine), IntPtr.Zero, IntPtr.Zero, inheritCount > 0,
				ExtendedStartupInfoPresent | CreateNoWindow | CreateUnicodeEnvironment,
				pEnvironment, cwd, ref si, out pi);
			Check(created, jobOnly ? "CreateProcessW" : "CreateProcessAsUserW");
			File.WriteAllText(statusPath, "ready", utf8);

			Check(WaitForSingleObject(pi.hProcess, Infinite) == 0, "WaitForSingleObject");
			uint exitCode;
			Check(GetExitCodeProcess(pi.hProcess, out exitCode), "GetExitCodeProcess");
			return unchecked((int)exitCode);
		}
		catch (Exception error)
		{
			if (!String.IsNullOrEmpty(statusPath))
			{
				try { File.WriteAllText(statusPath, error.Message, new UTF8Encoding(false)); }
				catch (IOException) { }
				catch (UnauthorizedAccessException) { }
			}
			return 125;
		}
		finally
		{
			if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
			if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
			if (hJob != IntPtr.Zero) CloseHandle(hJob);
			if (attributesInitialized) DeleteProcThreadAttributeList(attrList);
			if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
			if (pHandleList != IntPtr.Zero) Marshal.FreeHGlobal(pHandleList);
			if (pJobHandleBuf != IntPtr.Zero) Marshal.FreeHGlobal(pJobHandleBuf);
			if (pDesk != IntPtr.Zero) Marshal.FreeHGlobal(pDesk);
			if (pEnvironment != IntPtr.Zero) Marshal.FreeHGlobal(pEnvironment);
			if (pTml != IntPtr.Zero) Marshal.FreeHGlobal(pTml);
			if (pSid != IntPtr.Zero) LocalFree(pSid);
			if (hLow != IntPtr.Zero) CloseHandle(hLow);
			if (hProc != IntPtr.Zero) CloseHandle(hProc);
		}
	}

	private static void Check(bool success, string operation)
	{
		if (success) return;
		int error = Marshal.GetLastWin32Error();
		throw new Win32Exception(error, operation + " failed (" + error + "): " + new Win32Exception(error).Message);
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct SID_AND_ATTRIBUTES
	{
		public IntPtr Sid;
		public uint Attributes;
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct TOKEN_MANDATORY_LABEL
	{
		public SID_AND_ATTRIBUTES Label;
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
	{
		public long PerProcessUserTimeLimit;
		public long PerJobUserTimeLimit;
		public uint LimitFlags;
		public UIntPtr MinimumWorkingSetSize;
		public UIntPtr MaximumWorkingSetSize;
		public uint ActiveProcessLimit;
		public UIntPtr Affinity;
		public uint PriorityClass;
		public uint SchedulingClass;
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct IO_COUNTERS
	{
		public ulong ReadOperationCount;
		public ulong WriteOperationCount;
		public ulong OtherOperationCount;
		public ulong ReadTransferCount;
		public ulong WriteTransferCount;
		public ulong OtherTransferCount;
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	{
		public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
		public IO_COUNTERS IoInfo;
		public UIntPtr ProcessMemoryLimit;
		public UIntPtr JobMemoryLimit;
		public UIntPtr PeakProcessMemoryUsed;
		public UIntPtr PeakJobMemoryUsed;
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct STARTUPINFO
	{
		public int cb;
		public IntPtr lpReserved;
		public IntPtr lpDesktop;
		public IntPtr lpTitle;
		public uint dwX;
		public uint dwY;
		public uint dwXSize;
		public uint dwYSize;
		public uint dwXCountChars;
		public uint dwYCountChars;
		public uint dwFillAttribute;
		public uint dwFlags;
		public ushort wShowWindow;
		public ushort cbReserved2;
		public IntPtr lpReserved2;
		public IntPtr hStdInput;
		public IntPtr hStdOutput;
		public IntPtr hStdError;
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct STARTUPINFOEX
	{
		public STARTUPINFO StartupInfo;
		public IntPtr lpAttributeList;
	}

	[StructLayout(LayoutKind.Sequential)]
	private struct PROCESS_INFORMATION
	{
		public IntPtr hProcess;
		public IntPtr hThread;
		public uint dwProcessId;
		public uint dwThreadId;
	}

	[DllImport("kernel32.dll")]
	private static extern IntPtr GetCurrentProcess();

	[DllImport("advapi32.dll", SetLastError = true)]
	private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

	[DllImport("advapi32.dll", SetLastError = true)]
	private static extern bool GetTokenInformation(IntPtr token, int informationClass, out uint information,
		uint size, out uint requiredSize);

	[DllImport("advapi32.dll", SetLastError = true)]
	private static extern bool DuplicateTokenEx(IntPtr existing, uint access, IntPtr attributes,
		int impersonationLevel, int tokenType, out IntPtr token);

	[DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
	private static extern bool ConvertStringSidToSidW(string text, out IntPtr sid);

	[DllImport("advapi32.dll")]
	private static extern uint GetLengthSid(IntPtr sid);

	[DllImport("advapi32.dll", SetLastError = true)]
	private static extern bool SetTokenInformation(IntPtr token, int informationClass, IntPtr information, uint size);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
	private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

	[DllImport("kernel32.dll", SetLastError = true)]
	private static extern bool SetInformationJobObject(IntPtr job, int informationClass,
		ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION information, uint size);

	[DllImport("kernel32.dll", SetLastError = true)]
	private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

	[DllImport("kernel32.dll", SetLastError = true)]
	private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
		IntPtr size, IntPtr previousValue, IntPtr returnSize);

	[DllImport("kernel32.dll")]
	private static extern void DeleteProcThreadAttributeList(IntPtr list);

	[DllImport("kernel32.dll")]
	private static extern IntPtr GetStdHandle(int handle);

	[DllImport("kernel32.dll", SetLastError = true)]
	private static extern bool GetHandleInformation(IntPtr handle, out uint flags);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
	private static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string cwd, ref STARTUPINFOEX startup, out PROCESS_INFORMATION process);

	[DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
	private static extern bool CreateProcessAsUserW(IntPtr token, string application, StringBuilder commandLine,
		IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment,
		string cwd, ref STARTUPINFOEX startup, out PROCESS_INFORMATION process);

	[DllImport("kernel32.dll", SetLastError = true)]
	private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

	[DllImport("kernel32.dll", SetLastError = true)]
	private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

	[DllImport("kernel32.dll")]
	private static extern bool CloseHandle(IntPtr handle);

	[DllImport("kernel32.dll")]
	private static extern IntPtr LocalFree(IntPtr memory);
}
`;
