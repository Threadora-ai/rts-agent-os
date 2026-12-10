import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDiagnostics } from "../../src/harness/workspace-diagnostics.ts";
import { formatBatchSlice, readBatch } from "../../src/harness/workspace-inspection.ts";
import { BUILTIN_PROVIDER_PRESETS } from "../../src/providers/presets.ts";
import { createSandboxedShellOperations } from "../../src/sandbox/sandbox-runner.ts";
import { type RuntimeBrowserProbeResult, runtimeIssues } from "../../src/verification/runtime-browser-probe.ts";
import { stageVerificationFiles, verificationFiles } from "../../src/verification/verification-staging.ts";

interface Task {
	id: string;
	kind: "fix" | "web" | "modules" | "qa";
	goal: string;
	initial: Record<string, string>;
	expected: Record<string, string>;
	answer?: string;
}

function workload(): Task[] {
	const tasks: Task[] = [];
	const settings: [string, string | number | boolean, string | number | boolean][] = [
		["port", 300, 3000],
		["theme", "light", "dark"],
		["locale", "en", "zh"],
		["pageSize", 0, 20],
		["maxRetries", 30, 3],
		["compact", false, true],
		["timeoutMs", 5, 5000],
		["indent", 8, 2],
		["retryDelay", 2, 200],
		["currency", "EUR", "CNY"],
		["sort", "asc", "desc"],
		["autosave", false, true],
	];
	for (const [key, old, value] of settings) {
		const file = key + ".json";
		tasks.push({
			id: key,
			kind: "fix",
			goal: "Align the " + key + " setting with its client contract.",
			initial: {
				[file]: JSON.stringify({ [key]: old }),
				"client.json": JSON.stringify({ source: file, key }),
				"contract.json": JSON.stringify({ [key]: value }),
			},
			expected: { [file]: JSON.stringify({ [key]: value }) },
		});
	}
	for (const [name, field] of [
		["catalog", "sku"],
		["billing", "currency"],
		["orders", "orderId"],
		["chat", "messageId"],
		["search", "query"],
		["preview", "entry"],
	]) {
		const files = ["schema", "producer", "consumer", "serializer", "router", "docs"].map(
			(m) => name + "-" + m + ".json",
		);
		const expected = Object.fromEntries(files.slice(1).map((file) => [file, JSON.stringify({ key: field })]));
		tasks.push({
			id: name,
			kind: "modules",
			goal: "Propagate the public " + field + " key across the module contracts.",
			initial: Object.fromEntries(files.map((file, i) => [file, JSON.stringify({ key: i ? "legacy" : field })])),
			expected,
		});
	}
	for (const [i, name] of [
		"hidden-heading",
		"hidden-form",
		"hidden-list",
		"hidden-help",
		"icon-circle",
		"icon-path",
		"icon-rect",
		"icon-line",
	].entries()) {
		const shapes = [
			"<circle r='2'/>",
			"<path d='M0 0L3 3'/>",
			"<rect width='3' height='2'/>",
			"<line x2='3' y2='4'/>",
		];
		const file = i < 4 ? "index.html" : "icon.svg";
		const wanted = i < 4 ? "<main>" + name + "</main>" : "<svg viewBox='0 0 8 8'>" + shapes[i - 4] + "</svg>";
		tasks.push({
			id: name,
			kind: "web",
			goal: i < 4 ? "Show " + name : "Deliver the requested single-primitive SVG icon",
			initial: {
				[file]: i < 4 ? wanted.replace("<main>", "<main hidden>") : wanted,
				"design.json": JSON.stringify({ entry: file }),
				"route.json": JSON.stringify({ route: "/", asset: file }),
			},
			expected: { [file]: wanted },
		});
	}
	for (const [goal, answer] of [
		["What is 7+6?", "13"],
		["Reverse 'cache'.", "ehcac"],
		["Count characters in 'skip'.", "4"],
		["What is 3 squared?", "9"],
	])
		tasks.push({
			id: "qa-" + tasks.filter((t) => t.kind === "qa").length,
			kind: "qa",
			goal,
			answer,
			initial: {},
			expected: {},
		});
	return tasks;
}

// Record exactly what the local substitute consumes and emits. Both arms share the same transport.
type Call = { input: string; output: string; hit: boolean };
function meter() {
	const transcript = new Map<string, string>();
	const calls: Call[] = [];
	const receipt = {
		diagnosticMs: 0,
		checks: 0,
		calls: 0,
		tokens: 0,
		microUsd: 0,
		criticalMs: 0,
		copiedBytes: 0,
		detected: 0,
		delivered: false,
	};
	function request(actor: "main" | "critic", input: string, output: string) {
		const previous = transcript.get(actor);
		const prompt = previous ? previous + "\n" + input : input;
		calls.push({ input: prompt, output, hit: previous !== undefined });
		transcript.set(actor, prompt + "\n" + output);
	}
	return { calls, receipt, request };
}

// Only fixture markup generated above is recognized. Chromium's rule evaluator consumes the
// synthetic telemetry. The independent Sprint B suite separately exercises a real browser.
function browserFindings(markup: string) {
	const hidden = markup.includes("<main hidden>");
	const trace: RuntimeBrowserProbeResult = {
		ok: true,
		url: "http://127.0.0.1/",
		probeVersion: "paired-fixture",
		loadStatus: "loaded",
		blockedExternalRequests: [],
		consoleErrors: [],
		pageErrors: [],
		failedLocalRequests: [],
		interactions: [],
		viewports: [
			{
				name: "mobile",
				width: 390,
				height: 844,
				blankFrame: hidden,
				rootHidden: hidden,
				monochromeRatio: 0,
				visibleElementCount: hidden ? 0 : 1,
				horizontalOverflowPx: 0,
				clippedInteractiveCount: 0,
				occludedInteractiveCount: 0,
			},
		],
		motion: {
			checked: false,
			animatedElementCount: 0,
			delayMs: 0,
			framePixelDiffRatio: 0,
			maxTranslationPx: 0,
			maxRotationDeg: 0,
			primaryTargetDisplaced: false,
			stationarySpinDetected: false,
		},
		durationMs: 0,
	};
	return runtimeIssues(trace, "show content");
}

async function replay(task: Task, root: string, modern: boolean) {
	mkdirSync(root);
	const { receipt, request, calls } = meter();
	if (task.kind === "qa") {
		const answers: Record<string, string> = {
			"What is 7+6?": String(7 + 6),
			"Reverse 'cache'.": [..."cache"].reverse().join(""),
			"Count characters in 'skip'.": String("skip".length),
			"What is 3 squared?": String(3 ** 2),
		};
		const answer = answers[task.goal];
		request("main", task.goal, answer);
		receipt.delivered = answer === task.answer;
		return { receipt, calls };
	}
	const paths = Object.keys(task.initial);
	for (const [file, text] of Object.entries(task.initial)) writeFileSync(join(root, file), text);
	// Identical unrelated assets in both trees; copying is metered from actual staged files.
	for (let i = 0; i < 24; i++)
		writeFileSync(join(root, "asset-" + i + ".txt"), "background asset " + i + "\n" + "x".repeat(256));
	const all = readdirSync(root);
	const read: Record<string, string> = {};
	let history = task.goal;
	if (modern) {
		const calls = paths.map((path) => ({ path }));
		request("main", history, "read_batch " + JSON.stringify(calls));
		const slices = await readBatch(root, calls);
		history = slices.map(formatBatchSlice).join("\n");
		for (const s of slices) {
			read[s.path] = s.numberedText.slice(4);
		}
	} else {
		for (const file of paths) {
			request("main", history, JSON.stringify({ name: "read", arguments: { path: file } }));
			read[file] = readFileSync(join(root, file), "utf8");
			history = read[file];
		}
	}
	const patches: Record<string, string> = {};
	if (task.kind === "fix") {
		const client = JSON.parse(read["client.json"]);
		const value = JSON.parse(read["contract.json"])[client.key];
		patches[client.source] = JSON.stringify({ ...JSON.parse(read[client.source]), [client.key]: value });
	} else if (task.kind === "modules") {
		const key = JSON.parse(read[paths[0]]).key;
		for (const file of paths.slice(1)) patches[file] = JSON.stringify({ ...JSON.parse(read[file]), key });
	} else {
		const file = JSON.parse(read["design.json"]).entry;
		const findings = browserFindings(read[file]);
		if (!modern || !findings.length) request("critic", read[file], findings.length ? "Hidden main" : "Visible");
		if (findings.length) {
			receipt.detected++;
			patches[file] = read[file].replace("<main hidden>", "<main>");
		}
		// Historical wave1-svg-minimal-primitives blocked fewer than four primitives for every SVG goal.
		if (!modern && file.endsWith(".svg")) {
			request("main", "Too few vector primitives for SVG", "Inspect the icon contract before changing it");
			request("critic", read[file] + " " + task.goal, "One primitive is explicitly required; retain the icon");
		}
	}
	if (Object.keys(patches).length) {
		request("main", history, "patch_files " + JSON.stringify(patches));
		for (const [file, text] of Object.entries(patches)) writeFileSync(join(root, file), text);
		history = "Patch applied: " + Object.keys(patches).join(", ");
		if (task.kind !== "web")
			receipt.detected += Object.keys(patches).filter((file) => patches[file] !== read[file]).length;
	}
	const changed = Object.keys(task.expected);
	const selection = verificationFiles(root, all, modern ? changed : undefined);
	const stage = join(root, "review");
	const stats = { mode: selection.mode, copiedBytes: 0, copiedFiles: 0, inventoryFiles: all.length };
	stageVerificationFiles(root, stage, selection.files, stats, new AbortController().signal);
	receipt.copiedBytes = stats.copiedBytes;
	receipt.criticalMs += Math.ceil(stats.copiedBytes / 512);
	const checkPaths = modern ? [changed] : changed.map((file) => [file]);
	let passed = true;
	for (const group of checkPaths) {
		const command = group
			.map((file) =>
				file.endsWith(".json")
					? "Get-Content -LiteralPath " + file + " -Raw | ConvertFrom-Json -ErrorAction Stop | Out-Null"
					: file.endsWith(".html")
						? "if ((Get-Content -Raw -LiteralPath " +
							file +
							") -notmatch '<main>.+</main>') { throw 'missing main' }"
						: "[xml](Get-Content -Raw -LiteralPath " + file + ")",
			)
			.join("; ");
		request(
			"main",
			history,
			modern
				? JSON.stringify({ name: "run_diagnostics", arguments: { kind: "web_syntax", targetPaths: group } })
				: JSON.stringify({ name: "powershell", arguments: { command } }),
		);
		history = "";
		const policy = { mode: "low-integrity", networkGuard: "node-and-proxy-deny", workingDir: stage } as const;
		const start = performance.now();
		if (modern || !process.env.RTS_DEEPSEEK_V3_TOKENIZER) {
			// Ordinary CI replays the same validators without starting fifty legacy shells.
			const result = await runDiagnostics(stage, "web_syntax", group, policy);
			passed &&= result.passed;
			history = modern ? JSON.stringify(result) : "Exit code " + result.exitCode;
		} else {
			const shell = createSandboxedShellOperations("powershell", () => policy);
			const run = await shell.exec(command, stage, { onData: () => undefined });
			passed &&= run.exitCode === 0;
			history = "Exit code " + run.exitCode;
		}
		receipt.checks++;
		receipt.diagnosticMs += Math.round(performance.now() - start);
	}
	if (task.kind !== "web" || patches[paths[0]])
		request(
			"critic",
			changed.map((f) => readFileSync(join(stage, f), "utf8")).join("\n"),
			passed ? "Verified" : "Failed",
		);
	request("main", history, passed ? "Delivered " + changed.join(",") : "Checks failed");
	receipt.delivered =
		passed && Object.entries(task.expected).every(([file, text]) => readFileSync(join(stage, file), "utf8") === text);
	return { receipt, calls };
}

interface EncodingReceipt {
	sha256: string;
	counts: number[];
	medianCheckMs: { baseline: number; current: number };
}

export async function pairedWorkload(root: string) {
	type Arm = Awaited<ReturnType<typeof replay>>;
	const rows: Array<Pick<Task, "id" | "kind"> & { baseline: Arm; current: Arm }> = [];
	for (const task of workload()) {
		const baseline = await replay(task, join(root, task.id + "-old"), false);
		const current = await replay(task, join(root, task.id + "-new"), true);
		rows.push({ id: task.id, kind: task.kind, baseline, current });
	}
	const strings = rows.flatMap((row) =>
		[row.baseline, row.current].flatMap((arm) => arm.calls.flatMap((call) => [call.input, call.output])),
	);
	const hash = createHash("sha256").update(JSON.stringify(strings)).digest("hex");
	const tokenizer = process.env.RTS_DEEPSEEK_V3_TOKENIZER;
	let encoding: EncodingReceipt;
	if (tokenizer) {
		const code = [
			"import hashlib,json,sys",
			"from tokenizers import Tokenizer",
			"b=open(sys.argv[1],'rb').read()",
			"assert hashlib.sha256(b).hexdigest()=='621ac2e32d0dba658404412318818aaa8ce8cda492e59830109d8da6b517fb41'",
			"t=Tokenizer.from_str(b.decode())",
			"print(json.dumps([len(x.ids) for x in t.encode_batch(json.load(sys.stdin),add_special_tokens=False)]))",
		].join("\n");
		const median = (arm: "baseline" | "current") => {
			const samples = rows
				.filter((r) => r[arm].receipt.checks)
				.map((r) => r[arm].receipt.diagnosticMs / r[arm].receipt.checks)
				.sort((a, b) => a - b);
			return Math.round((samples[(samples.length - 1) >> 1] + samples[samples.length >> 1]) / 2);
		};
		encoding = {
			sha256: hash,
			medianCheckMs: { baseline: median("baseline"), current: median("current") },
			counts: JSON.parse(
				execFileSync("python", ["-X", "utf8", "-c", code, tokenizer], {
					input: JSON.stringify(strings),
					encoding: "utf8",
					windowsHide: true,
				}),
			),
		};
		console.log("SPRINT_C_ENCODING " + JSON.stringify(encoding));
	} else {
		encoding = JSON.parse(readFileSync(new URL("./sprint-c-encoding.json", import.meta.url), "utf8"));
	}
	if (hash !== encoding.sha256 || strings.length !== encoding.counts.length)
		throw new Error("Re-measure the changed transcript with RTS_DEEPSEEK_V3_TOKENIZER");
	const rate = BUILTIN_PROVIDER_PRESETS.deepseek.models[0].cost;
	let index = 0;
	function bill(arm: Awaited<ReturnType<typeof replay>>, prefix: number, checkMs: number) {
		const { receipt, calls } = arm;
		receipt.criticalMs += receipt.checks * checkMs;
		for (const call of calls) {
			const incoming = encoding.counts[index++],
				outgoing = encoding.counts[index++];
			receipt.calls++;
			receipt.tokens += prefix + incoming + outgoing;
			receipt.microUsd +=
				(call.hit ? rate.cacheRead : rate.input) * prefix + rate.input * incoming + rate.output * outgoing;
			receipt.criticalMs += 300 + incoming + outgoing * 12 + Math.ceil(prefix * (call.hit ? 0.02 : 0.1));
		}
		receipt.microUsd = Number(receipt.microUsd.toFixed(3));
		return receipt;
	}
	return rows.map((row) => ({
		id: row.id,
		kind: row.kind,
		baseline: bill(row.baseline, 1402, encoding.medianCheckMs.baseline),
		current: bill(row.current, 703, encoding.medianCheckMs.current),
	}));
}
