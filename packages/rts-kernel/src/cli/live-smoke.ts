#!/usr/bin/env node
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createRtsKernelRuntime } from "../index.ts";

interface SmokeArgs {
	goal: string;
	maxUsd: number;
	maxTokens: number;
	providerId: string;
	modelId: string;
	campaignsRoot: string;
}

function parseSmokeArgs(argv: readonly string[]): SmokeArgs {
	let goal =
		"Create a minimal Node.js ESM utility module in src/math.mjs with add and clamp functions plus a smoke test script in test/math.test.mjs using node:test and node:assert/strict.";
	let maxUsd = 0.25;
	let maxTokens = 200_000;
	let providerId = "deepseek";
	let modelId = "deepseek-chat";
	let campaignsRoot = resolve(process.cwd(), "..", "..", "campaigns");

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--goal" && argv[i + 1]) {
			goal = argv[++i];
		} else if (arg === "--max-usd" && argv[i + 1]) {
			maxUsd = Number(argv[++i]);
		} else if (arg === "--max-tokens" && argv[i + 1]) {
			maxTokens = Number(argv[++i]);
		} else if (arg === "--provider" && argv[i + 1]) {
			providerId = argv[++i];
		} else if (arg === "--model" && argv[i + 1]) {
			modelId = argv[++i];
		} else if (arg === "--campaigns-root" && argv[i + 1]) {
			campaignsRoot = resolve(argv[++i]);
		}
	}

	return { goal, maxUsd, maxTokens, providerId, modelId, campaignsRoot };
}

function listFilesRecursive(dir: string, prefix = ""): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".git" || entry.name === "node_modules") continue;
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			out.push(...listFilesRecursive(resolve(dir, entry.name), rel));
		} else if (entry.isFile()) {
			out.push(rel);
		}
	}
	return out;
}

async function main(): Promise<void> {
	const args = parseSmokeArgs(process.argv.slice(2));
	const runtime = createRtsKernelRuntime({
		campaignsRoot: args.campaignsRoot,
		defaultProviderId: args.providerId,
		defaultModelId: args.modelId,
		autoResolveEscalations: true,
	});

	const resolvedKey = runtime.keyStore.resolveApiKey(args.providerId);
	if (!resolvedKey) {
		console.error(
			`[RTS-Agent OS] Missing API key for provider "${args.providerId}". Set DEEPSEEK_API_KEY (or ARK_API_KEY for volcano-ark) and re-run.`,
		);
		await runtime.close();
		process.exit(1);
	}

	runtime.coordinator.subscribeEvents((evt) => {
		if (evt.kind === "campaign.state" || evt.kind === "sector.state" || evt.kind === "revision.published") {
			console.log(`[EVENT #${evt.seq} rev=${evt.revision}] ${evt.kind}: ${JSON.stringify(evt.data)}`);
		} else if (evt.kind === "fog.measured") {
			const data = evt.data as { measurement: { sectorId: string; savingsPct: number } };
			console.log(`[FOG #${evt.seq}] sector=${data.measurement.sectorId} savings=${data.measurement.savingsPct}%`);
		} else if (evt.kind === "finding.changed") {
			const data = evt.data as {
				finding: { wave: number; severity: string; filePath: string; status: string; summary: string };
			};
			console.log(
				`[RED-BLUE #${evt.seq}] W${data.finding.wave} ${data.finding.severity} (${data.finding.status}) ${data.finding.filePath}: ${data.finding.summary}`,
			);
		} else if (evt.kind === "decision.changed") {
			const data = evt.data as { decision: { kind: string; status: string; title: string } };
			console.log(`[GATE #${evt.seq}] ${data.decision.kind} (${data.decision.status}): ${data.decision.title}`);
		}
	});

	try {
		const campaign = runtime.coordinator.createCampaign({
			goal: args.goal,
			maxCostUsd: args.maxUsd,
			maxTokens: args.maxTokens,
			defaultProviderId: args.providerId,
			defaultModelId: args.modelId,
		});
		console.log(`Started live campaign ${campaign.id} in ${campaign.workspaceDir}`);
		const result = await runtime.coordinator.startCampaign(campaign.id);
		const snapshot = runtime.coordinator.getSnapshot(campaign.id);
		const files = listFilesRecursive(campaign.workspaceDir);
		const findings = snapshot?.findings ?? [];
		const openBlocking = findings.filter((f) => f.status === "open" && (f.severity === "P0" || f.severity === "P1"));
		console.log("\n=== LIVE CAMPAIGN SUMMARY ===");
		console.log(`Status: ${result.status}`);
		console.log(`Revision: ${result.revision}`);
		console.log(`Files (${files.length}): ${files.join(", ")}`);
		console.log(
			`Budget committed: ${snapshot?.budget.committedTokens ?? 0} tokens / $${snapshot?.budget.committedCostUsd ?? 0}`,
		);
		console.log(
			`Red-Blue Findings: total=${findings.length}, openBlocking=${openBlocking.length}, repaired=${findings.filter((f) => f.status === "repaired").length}`,
		);
		const fog = snapshot?.fog;
		const grossSavedTokens = fog ? fog.totalBaselineEstimatedTokens - fog.totalScopedEstimatedTokens : 0;
		const grossPct =
			fog && fog.totalBaselineEstimatedTokens > 0
				? ((grossSavedTokens / fog.totalBaselineEstimatedTokens) * 100).toFixed(2)
				: "0";
		console.log(
			`Fog-of-War: grossSaved=${grossSavedTokens} est. tokens (${grossPct}%), reconCost=${fog?.totalReconTokens ?? 0} tokens, net=${fog?.netSavingsPct ?? 0}% across ${fog?.turnsMeasured ?? 0} turns`,
		);
		if (result.status !== "completed") {
			console.error(`Error: ${result.errorMessage ?? "unknown"}`);
			process.exitCode = 1;
		}
	} finally {
		await runtime.close();
	}
}

await main();
