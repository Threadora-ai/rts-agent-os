import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { overlapsProtectedKey } from "../harness/permission-policy.ts";
import { assertNoSymlinkEscape, resolveCandidateToRelativeScope } from "../workspace/path-guard.ts";
import { powerShellCommand, runSandboxedProcess, type SandboxPolicy } from "./sandbox-runner.ts";

const capacity = 65536;
class Job {
	readonly controller = new AbortController();
	readonly data = Buffer.alloc(capacity);
	bytes = 0;
	status: "running" | "stopped" | "exited" | "failed" = "running";
	exitCode: number | null = null;
	finished: Promise<void> = Promise.resolve();
	append(chunk: Buffer) {
		const end = this.bytes + chunk.length;
		const tail = chunk.subarray(Math.max(0, chunk.length - capacity));
		const start = (end - tail.length) % capacity;
		const n = tail.copy(this.data, start);
		if (n < tail.length) tail.copy(this.data, 0, n);
		this.bytes = end;
	}
	read(offset = 0, maxBytes = 8192) {
		const start = Math.min(this.bytes, Math.max(0, offset, this.bytes - capacity));
		const length = Math.min(this.bytes - start, capacity, Math.max(1, maxBytes));
		const pos = start % capacity;
		const first = this.data.subarray(pos, Math.min(pos + length, capacity));
		const output = Buffer.concat([first, this.data.subarray(0, length - first.length)]).toString();
		return {
			status: this.status,
			exitCode: this.exitCode,
			nextOffset: start + length,
			droppedBytes: Math.max(0, start - offset),
			output,
		};
	}
}
export class ThreadTerminal {
	readonly root: string;
	private readonly keys: readonly string[];
	private directory = ".";
	private readonly env: Record<string, string> = {};
	private readonly jobs = new Map<string, Job>();
	constructor(root: string, keys: readonly string[] = []) {
		this.root = root;
		this.keys = keys;
	}
	cwd(path = ".") {
		const rel = resolveCandidateToRelativeScope(this.root, resolve(this.root, this.directory, path));
		const full = assertNoSymlinkEscape(this.root, rel);
		if (
			rel.split("/").includes(".git") ||
			(rel !== "." && overlapsProtectedKey(full, this.keys)) ||
			!statSync(full).isDirectory()
		)
			throw new Error("Unavailable terminal directory: " + rel);
		return full;
	}
	context(command: string): string | undefined {
		const cmd = command.trim();
		const change =
			/^(?:cd|Set-Location)\s+(?:(?:-LiteralPath|-Path)\s+)?(?:"([^"$\n]+)"|'([^'\n]+)'|([^\s;&|<>$]+))$/i.exec(cmd);
		if (change) {
			const next = this.cwd(change[1] ?? change[2] ?? change[3]);
			this.directory = relative(this.root, next) || ".";
			return next;
		}
		if (/^(?:pwd|Get-Location)$/i.test(cmd)) return this.cwd();
		const set = /^(?:export\s+|\$env:)(NODE_ENV|NO_COLOR|LANG)\s*=\s*['"]?([a-zA-Z0-9_.-]{1,64})['"]?$/.exec(cmd);
		if (set) {
			this.env[set[1]] = set[2];
			return set[1] + "=" + set[2];
		}
		return undefined;
	}
	environment() {
		return { ...this.env };
	}
	async start(
		command: string,
		path: string | undefined,
		policyFor: (cwd: string) => SandboxPolicy,
		signal?: AbortSignal,
		label?: string,
	) {
		signal?.throwIfAborted();
		if ([...this.jobs.values()].filter((j) => j.status === "running").length >= 3)
			throw new Error("Three background jobs already running; use bg_stop first");
		const cwd = this.cwd(path),
			jobId = randomUUID(),
			startedAt = new Date().toISOString();
		const policy = policyFor(cwd);
		const invocation =
			process.platform === "win32" ? powerShellCommand(command) : { executable: "bash", args: ["-c", command] };
		const job = new Job();
		if (this.jobs.size >= 32)
			for (const [id, old] of this.jobs) {
				if (old.status !== "running") {
					this.jobs.delete(id);
					break;
				}
			}
		this.jobs.set(jobId, job);
		const abort = signal ? AbortSignal.any([signal, job.controller.signal]) : job.controller.signal;
		const started = Promise.withResolvers<number>();
		job.finished = runSandboxedProcess(
			invocation.executable,
			invocation.args,
			{
				...policy,
				workingDir: cwd,
				signal: abort,
				timeoutMs: undefined,
				allowHostCredentials: false,
				extraEnv: { ...policy.extraEnv, ...this.env },
			},
			{
				streamOnly: true,
				onStarted: started.resolve,
				onData: (chunk) => job.append(chunk),
			},
		).then(
			(res) => {
				job.exitCode = res.exitCode;
				job.status = res.aborted ? "stopped" : res.exitCode === 0 ? "exited" : "failed";
				started.reject(new Error("Job ended before startup"));
			},
			(err) => {
				job.status = "failed";
				job.append(Buffer.from(String(err)));
				started.reject(err);
			},
		);
		try {
			const pid = await started.promise;
			return {
				jobId,
				pid,
				command,
				cwd: relative(this.root, cwd) || ".",
				label,
				status: "running" as const,
				startedAt,
			};
		} catch (err) {
			this.jobs.delete(jobId);
			throw err;
		}
	}
	output(jobId: string, offset?: number, maxBytes?: number) {
		const job = this.jobs.get(jobId);
		if (!job) throw new Error("Unknown job");
		return { jobId, ...job.read(offset, maxBytes) };
	}
	async stop(jobId: string) {
		const job = this.jobs.get(jobId);
		if (!job) throw new Error("Unknown job");
		job.controller.abort();
		await job.finished;
		const result = this.output(jobId);
		this.jobs.delete(jobId);
		return result;
	}
	async dispose() {
		const jobs = [...this.jobs.values()];
		for (const job of jobs) job.controller.abort();
		await Promise.all(jobs.map((j) => j.finished));
		this.jobs.clear();
	}
	tools(policy: (cwd: string) => SandboxPolicy): ToolDefinition[] {
		const emit = (value: unknown) => ({
			content: [{ type: "text" as const, text: JSON.stringify(value) }],
			details: value,
		});
		return [
			{
				name: "bg_start",
				label: "Start background job",
				description: "Run an approved workspace command in the background.",
				parameters: Type.Object({
					command: Type.String(),
					cwd: Type.Optional(Type.String()),
					label: Type.Optional(Type.String()),
				}),
				execute: async (_id, p: { command: string; cwd?: string; label?: string }, signal) =>
					emit(await this.start(p.command, p.cwd, policy, signal, p.label)),
			},
			{
				name: "bg_output",
				label: "Read background output",
				description: "Read bytes since offset from a background job.",
				parameters: Type.Object({
					jobId: Type.String(),
					offset: Type.Optional(Type.Integer({ minimum: 0 })),
					maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 65536 })),
				}),
				execute: async (_id, p: { jobId: string; offset?: number; maxBytes?: number }) =>
					emit(this.output(p.jobId, p.offset, p.maxBytes)),
			},
			{
				name: "bg_stop",
				label: "Stop background job",
				description: "Terminate a background process tree.",
				parameters: Type.Object({ jobId: Type.String() }),
				execute: async (_id, p: { jobId: string }) => emit(await this.stop(p.jobId)),
			},
		];
	}
}
