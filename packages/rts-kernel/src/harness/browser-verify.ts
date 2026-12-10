import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { PreviewManager } from "../preview/preview-manager.ts";
import type { SqliteStore } from "../state/sqlite-store.ts";
import {
	probeViewports,
	type RuntimeBrowserProbe,
	type RuntimeBrowserProbeResult,
	runtimeIssues,
} from "../verification/runtime-browser-probe.ts";
import { stageVerificationFiles, verificationFiles } from "../verification/verification-staging.ts";
import { listWorkspaceFiles } from "../workspace/workspace-mounts.ts";
import { type ProbeEvidence, probeImageHash } from "./probe-evidence.ts";
import { inspectionPath } from "./workspace-inspection.ts";

const schema = Type.Object(
	{
		entryPath: Type.Optional(Type.String()),
		goal: Type.Optional(Type.String()),
		viewports: Type.Optional(
			Type.Array(Type.Union([Type.Literal("desktop"), Type.Literal("mobile")]), {
				minItems: 1,
				maxItems: 2,
				uniqueItems: true,
			}),
		),
		checkMotion: Type.Optional(Type.Boolean()),
		checkInteractions: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export interface BrowserContext {
	root: string;
	threadId: string;
	store: SqliteStore;
	probe?: RuntimeBrowserProbe;
	keys: readonly string[];
	changed: readonly string[];
	evidence?: ProbeEvidence;
	trigger?: "tool" | "auto_preflight";
}
export async function verifyBrowser(ctx: BrowserContext, args: Static<typeof schema>, signal: AbortSignal) {
	const requestedEntry = args.entryPath ?? null;
	const trigger = ctx.trigger ?? "tool";
	const unknownKeys = Object.keys(args).filter((k) => !Object.hasOwn(schema.properties, k));
	const probeRunId = randomUUID();
	if (unknownKeys.length)
		return {
			unavailable: true as const,
			isError: true,
			errorCode: "invalid_arguments",
			unknownKeys,
			requestedEntry,
			resolvedEntry: null,
			trigger,
			probeRunId,
			issues: [],
			verificationStatus: "not_run" as const,
		};
	let selectionReason: "explicit" | "changed_file" | "index_html" | "workspace_candidate" = "explicit";
	let entryPath = args.entryPath ?? "";
	let stage: string | undefined;
	const owner = randomUUID(),
		preview = new PreviewManager(ctx.store);
	try {
		if (!ctx.probe && requestedEntry === null) throw new Error("Desktop browser probe unavailable");
		signal.throwIfAborted();
		const inventory = listWorkspaceFiles(ctx.root, 10001);
		if (inventory.length > 10000) throw new Error("Preview inventory exceeds 10000 files");
		const visible = inventory
			.filter(
				(f) =>
					!f.path.split("/").some((part) => part.startsWith(".")) &&
					/\.(?:html?|svg|css|[cm]?js|json|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|wasm|mp[34]|webm)$/i.test(
						f.path,
					),
			)
			.filter((f) => {
				try {
					inspectionPath(ctx.root, f.path, ctx.keys);
					return true;
				} catch {
					return false;
				}
			})
			.map((f) => f.path);
		if (requestedEntry === null)
			entryPath =
				[...ctx.changed, "index.html", ...visible].find(
					(p) => /\.(?:html?|svg)$/i.test(p) && visible.includes(p),
				) ?? "";
		if (requestedEntry === null)
			selectionReason = ctx.changed.includes(entryPath)
				? "changed_file"
				: entryPath === "index.html"
					? "index_html"
					: "workspace_candidate";
		if (!entryPath) throw new Error("Preview entry unavailable");
		try {
			entryPath = inspectionPath(ctx.root, entryPath, ctx.keys).relative;
		} catch {
			throw new Error("Preview entry unavailable");
		}
		if (!visible.includes(entryPath) || !/\.(?:html?|svg)$/i.test(entryPath))
			throw new Error("Preview entry unavailable");
		if (!ctx.probe) throw new Error("Desktop browser probe unavailable");
		const plan = verificationFiles(ctx.root, visible, [entryPath], "preview");
		const digest = createHash("sha256");
		let bytes = 0;
		for (const path of plan.files) {
			bytes += statSync(inspectionPath(ctx.root, path, ctx.keys).full).size;
			if (bytes > 64 * 1024 * 1024) throw new Error("Preview exceeds 64 MiB");
		}
		stage = mkdtempSync(join(tmpdir(), "rts-browser-"));
		stageVerificationFiles(
			ctx.root,
			stage,
			plan.files,
			{ mode: plan.mode, copiedFiles: 0, copiedBytes: 0, inventoryFiles: visible.length },
			signal,
		);
		for (const path of plan.files.sort()) {
			const data = readFileSync(join(stage, path));
			digest.update(JSON.stringify([path, data.length])).update(data);
		}
		const viewports = probeViewports.filter((v) => !args.viewports || args.viewports.some((name) => name === v.name));
		const probeMotion = args.checkMotion ?? true,
			probeInteractions = args.checkInteractions ?? true;
		const contentHash = digest.digest("hex");
		const key = JSON.stringify([
			"browser_verify",
			ctx.probe.probeVersion,
			contentHash,
			entryPath,
			viewports,
			probeMotion,
			probeInteractions,
		]);
		const cached = ctx.store.getRuntimeProbeReceipt(ctx.threadId, key);
		let result: (RuntimeBrowserProbeResult & { evidenceHashes?: Record<string, string | undefined> }) | undefined =
			cached ? JSON.parse(cached) : undefined;
		if (
			result &&
			[...result.viewports.map((v) => v.screenshotPath), result.motion.frame0Path, result.motion.frame1Path].some(
				(path) => path && (!result?.evidenceHashes?.[path] || probeImageHash(path) !== result.evidenceHashes[path]),
			)
		)
			result = undefined;
		const reused = !!result;
		if (!result) {
			const state = await preview.startDirectoryPreview(owner, stage, entryPath, false, true);
			const url = new URL(entryPath.split("/").map(encodeURIComponent).join("/"), state.url).href;
			result = await ctx.probe.probe({ url, viewports, probeMotion, probeInteractions, timeoutMs: 10000 }, signal);
			signal.throwIfAborted();
			if (
				result.url !== url ||
				result.probeVersion !== ctx.probe.probeVersion ||
				result.loadStatus === "not_run" ||
				(result.loadStatus === "loaded" &&
					((!result.ok &&
						!(result.timeoutPhase === "interactions" || result.stages?.interactions?.status === "timed_out")) ||
						!viewports.every((v) =>
							result!.viewports.some((a) => a.width === v.width && a.height === v.height && a.name === v.name),
						)))
			)
				throw new Error("Incomplete desktop probe observation");
			result.probeRunId = probeRunId;
			result.evidenceHashes = Object.fromEntries(
				[
					...new Set([
						...result.viewports.map((v) => v.screenshotPath),
						result.motion.frame0Path,
						result.motion.frame1Path,
					]),
				]
					.filter((p): p is string => !!p)
					.map((path) => [path, probeImageHash(path)]),
			);
			if (
				result.loadStatus === "loaded" ||
				(result.viewports.length &&
					(result.timeoutPhase === "interactions" || result.stages?.interactions?.status === "timed_out"))
			)
				ctx.store.saveRuntimeProbeReceipt(ctx.threadId, key, JSON.stringify(result));
		}
		if (!result.probeRunId) {
			result.probeRunId = probeRunId;
			ctx.store.saveRuntimeProbeReceipt(ctx.threadId, key, JSON.stringify(result));
		}
		const runId = result.probeRunId;
		const evidence = (viewport: string, path?: string) =>
			path && result?.evidenceHashes?.[path]
				? ctx.evidence?.register(ctx.threadId, runId, viewport, path, Date.now(), result.evidenceHashes[path])
				: undefined;
		const issues = runtimeIssues(result, args.goal ?? "");
		const partialInteraction =
			result.viewports.length > 0 &&
			(result.timeoutPhase === "interactions" || result.stages?.interactions?.status === "timed_out");
		const verificationStatus = issues.some((x) => x.severity === "P0")
			? ("failed" as const)
			: issues.length || result.interactionCoverage?.skipped.length
				? ("partial" as const)
				: ("passed" as const);
		const strings = (arr: string[]) => arr.slice(0, 8).map((s) => s.slice(0, 180));
		return {
			entryPath,
			loadStatus: partialInteraction ? "loaded" : result.loadStatus,
			verificationStatus,
			stages: result.stages,
			timeoutPhase: result.timeoutPhase,
			interactionCoverage: result.interactionCoverage,
			schemaVersion: 2,
			probeDurationMs: result.durationMs,
			parameters: { viewports: viewports.map((v) => v.name), probeMotion, probeInteractions },
			trigger,
			requestedEntry,
			resolvedEntry: entryPath,
			selectionReason,
			probeRunId: runId,
			contentHash,
			...(reused
				? { reuseReason: "matching_content_and_parameters" }
				: { missReason: cached ? "missing_evidence" : "no_matching_receipt" }),
			reused,
			viewports: result.viewports.map(
				({ name, width, height, screenshotPath, blankFrame, horizontalOverflowPx, occludedInteractiveCount }) => ({
					name,
					width,
					height,
					screenshotPath,
					evidenceId: evidence(name, screenshotPath),
					blankFrame,
					horizontalOverflowPx,
					occludedTargetCount: occludedInteractiveCount,
				}),
			),
			motion: {
				...result.motion,
				frame0EvidenceId: evidence("motion-0", result.motion.frame0Path),
				frame1EvidenceId: evidence("motion-1", result.motion.frame1Path),
			},
			interactions: result.interactions
				.slice(0, 12)
				.map((v) => ({ ...v, selector: v.selector.slice(0, 160), label: v.label.slice(0, 160) })),
			pageErrors: strings(result.pageErrors),
			consoleErrors: strings(result.consoleErrors),
			failedLocalRequests: strings(result.failedLocalRequests),
			issues: issues
				.slice(0, 12)
				.map((i) => ({ ...i, summary: i.summary.slice(0, 200), evidence: i.evidence.slice(0, 240) })),
		};
	} catch (err) {
		return {
			unavailable: true as const,
			entryPath,
			requestedEntry,
			resolvedEntry: null,
			selectionReason,
			probeRunId,
			trigger,
			verificationStatus: "not_run" as const,
			isError: true,
			errorCode:
				err instanceof Error && err.message === "Preview entry unavailable"
					? "entry_not_found"
					: "probe_unavailable",
			reason: err instanceof Error ? err.message : String(err),
			issues: [],
		};
	} finally {
		await preview.stopPreview(owner, false);
		if (stage) rmSync(stage, { recursive: true, force: true });
	}
}
export function browserVerifyDefinition(context: () => BrowserContext): ToolDefinition {
	return {
		name: "browser_verify",
		label: "Verify in browser",
		description:
			"Inspect a local HTML or SVG in desktop Chromium and collect screenshots, console and interaction evidence.",
		parameters: schema,
		prepareArguments(raw) {
			if (raw && typeof raw === "object") {
				const keys = Object.keys(raw).filter((k) => !Object.hasOwn(schema.properties, k));
				if (keys.length)
					throw new Error(
						JSON.stringify({
							unavailable: true,
							isError: true,
							errorCode: "invalid_arguments",
							unknownKeys: keys,
							requestedEntry: Reflect.get(raw, "entryPath") ?? null,
							resolvedEntry: null,
							trigger: "tool",
							probeRunId: randomUUID(),
							verificationStatus: "not_run",
							issues: [],
						}),
					);
			}
			return raw as Static<typeof schema>;
		},
		execute: async (_id, args: Static<typeof schema>, signal) => {
			const details = await verifyBrowser(context(), args, signal ?? new AbortController().signal);
			return {
				isError: details.isError === true,
				content: [{ type: "text", text: JSON.stringify(details) }],
				details,
			};
		},
	};
}
