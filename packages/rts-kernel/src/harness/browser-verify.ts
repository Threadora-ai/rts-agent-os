import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
import { inspectionPath } from "./workspace-inspection.ts";

const schema = Type.Object({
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
});
export interface BrowserContext {
	root: string;
	threadId: string;
	store: SqliteStore;
	probe?: RuntimeBrowserProbe;
	keys: readonly string[];
	changed: readonly string[];
}
export async function verifyBrowser(ctx: BrowserContext, args: Static<typeof schema>, signal: AbortSignal) {
	let entryPath = args.entryPath ?? "";
	let stage: string | undefined;
	const owner = randomUUID(),
		preview = new PreviewManager(ctx.store);
	try {
		if (!ctx.probe) throw new Error("Desktop browser probe unavailable");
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
		entryPath ||=
			[...ctx.changed, "index.html", ...visible].find((p) => /\.(?:html?|svg)$/i.test(p) && visible.includes(p)) ??
			"";
		entryPath = inspectionPath(ctx.root, entryPath, ctx.keys).relative;
		if (!visible.includes(entryPath) || !/\.(?:html?|svg)$/i.test(entryPath))
			throw new Error("Preview entry unavailable");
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
		const key = JSON.stringify([
			"browser_verify",
			ctx.probe.probeVersion,
			digest.digest("hex"),
			entryPath,
			viewports,
			probeMotion,
			probeInteractions,
		]);
		const cached = ctx.store.getRuntimeProbeReceipt(ctx.threadId, key);
		let result: RuntimeBrowserProbeResult | undefined = cached ? JSON.parse(cached) : undefined;
		if (
			result &&
			[...result.viewports.map((v) => v.screenshotPath), result.motion.frame0Path, result.motion.frame1Path].some(
				(path) => path && !existsSync(path),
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
					(!result.ok ||
						!viewports.every((v) =>
							result!.viewports.some((a) => a.width === v.width && a.height === v.height && a.name === v.name),
						)))
			)
				throw new Error("Incomplete desktop probe observation");
			if (result.loadStatus === "loaded")
				ctx.store.saveRuntimeProbeReceipt(ctx.threadId, key, JSON.stringify(result));
		}
		const strings = (arr: string[]) => arr.slice(0, 8).map((s) => s.slice(0, 180));
		return {
			entryPath,
			loadStatus: result.loadStatus,
			reused,
			viewports: result.viewports.map(
				({ name, width, height, screenshotPath, blankFrame, horizontalOverflowPx, occludedInteractiveCount }) => ({
					name,
					width,
					height,
					screenshotPath,
					blankFrame,
					horizontalOverflowPx,
					occludedTargetCount: occludedInteractiveCount,
				}),
			),
			motion: result.motion,
			interactions: result.interactions
				.slice(0, 12)
				.map((v) => ({ ...v, selector: v.selector.slice(0, 160), label: v.label.slice(0, 160) })),
			pageErrors: strings(result.pageErrors),
			consoleErrors: strings(result.consoleErrors),
			failedLocalRequests: strings(result.failedLocalRequests),
			issues: runtimeIssues(result, args.goal ?? "")
				.slice(0, 12)
				.map((i) => ({ ...i, summary: i.summary.slice(0, 200), evidence: i.evidence.slice(0, 240) })),
		};
	} catch (err) {
		return {
			unavailable: true as const,
			entryPath,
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
		execute: async (_id, args: Static<typeof schema>, signal) => {
			const details = await verifyBrowser(context(), args, signal ?? new AbortController().signal);
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	};
}
