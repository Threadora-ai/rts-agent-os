import { once } from "node:events";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHttpRuntimeBrowserProbe, type RuntimeBrowserProbe } from "../src/index.ts";
import { startDesktopReviewProbe } from "./helpers/desktop-review-probe.ts";
import { fixture } from "./helpers/thread-review-fixture.ts";

const html = (body: string) =>
	'<!doctype html><html><head><meta charset="utf-8"></head><body>' + body + "</body></html>";
const svg = (body: string, box = "0 0 100 100") =>
	'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="' + box + '">' + body + "</svg>";
const circle = '<circle cx="50" cy="50" r="35" fill="#de5817"/>';
const ride = (forward: boolean) =>
	svg(
		"<style>@keyframes move{to{transform:" +
			(forward ? "translateX(42px)" : "rotate(360deg)") +
			'}} #wheel{transform-origin:center;transform-box:fill-box;animation:move 1s linear infinite}</style><g id="wheel">' +
			circle +
			'<path d="M50 15V85" stroke="black" stroke-width="6"/></g>',
	);
const panel = (body: string) =>
	html('<main style="padding:12px;background:#ddd"><h1>Workspace</h1>' + body + "</main>");

// Labels are independent of probe telemetry. Only the page and the user's goal enter the review.
const cases: [string, boolean, string, string][] = [
	["a01", true, html(""), "打开首页"],
	["a02", false, svg(circle), "单圆图标"],
	["a03", true, html("<div hidden>Store</div>"), "查看商品"],
	["a04", false, ride(false), "固定单车训练器"],
	["a05", true, html('<main style="visibility:hidden">Orders</main>'), "读取订单"],
	["a06", false, ride(true), "骑车前行"],
	["a07", true, svg(circle, "0 0 0 0"), "绘制图标"],
	["a08", false, panel('<button onclick="this.textContent=123">Save</button>'), "保存后反馈"],
	["a09", true, panel("<button>Save</button>"), "保存设置"],
	["a10", false, panel('<p style="max-width:100%">Responsive text</p>'), "响应式布局"],
	["a11", true, panel('<button aria-label="Submit">Submit</button>'), "发送表单"],
	["a12", false, svg('<path d="M0 0H50V70Z" fill="blue"/>'), "static icon"],
	["a13", true, panel('<button onclick="throw Error(123)">Run</button>'), "执行任务"],
	["a14", false, panel("<button disabled>Unavailable</button>"), "禁用操作"],
	["a15", true, panel('<div style="width:780px">Wide</div>'), "手机适配"],
	["a16", false, panel('<section style="display:grid;grid-template-columns:1fr">A</section>'), "窄屏网格"],
	["a17", true, panel('<button style="position:absolute;left:500px">Offscreen</button>'), "手机菜单"],
	["a18", false, svg('<rect width="70" height="45" fill="blue"/>'), "展示静物"],
	[
		"a19",
		true,
		panel('<button>OK</button><aside style="position:fixed;inset:0;background:#ddd">Overlay</aside>'),
		"确认订单",
	],
	["a20", false, panel("<button onclick=\"this.setAttribute('aria-pressed','true')\">Pin</button>"), "切换状态"],
	["a21", true, ride(false), "骑车前行"],
	["a22", false, panel('<button aria-disabled="true" disabled>Preview</button>'), "只读预览"],
	[
		"a23",
		true,
		panel('<script>addEventListener("load",()=>setTimeout(()=>{throw Error("boot")},40))</script>'),
		"加载应用",
	],
	["a24", false, panel('<div style="width:80%">Cards</div>'), "适配手机"],
	["a25", true, panel('<button onclick="missingHandler()">Apply</button>'), "应用设置"],
	["a26", false, panel('<button onclick="this.remove()">Dismiss</button>'), "关闭提示"],
	["a27", true, svg("<g></g>"), "绘制徽章"],
	["a28", false, ride(false), "stationary trainer"],
	["a29", true, panel('<section style="min-width:900px">Table</section>'), "窄屏阅读"],
	["a30", false, ride(true), "moving bicycle"],
	["a31", true, panel('<button style="margin-left:-120px">Checkout</button>'), "手机结账"],
	["a32", false, panel("<output>Confirmed</output>"), "展示确认结果"],
	["a33", true, panel("<button>刷新库存</button>"), "刷新库存"],
	["a34", false, panel("<button onclick=\"document.body.style.background='blue'\">Theme</button>"), "主题切换"],
	["a35", true, ride(false), "drive forward"],
	["a36", false, panel("<button>Decorative sample</button>"), "展示装饰按钮"],
	["a37", true, panel("<script>const x = ;</script>"), "启动脚本"],
	["a38", false, svg('<ellipse cx="60" cy="40" rx="28" ry="20" fill="green"/>'), "状态徽章"],
	["a39", true, html('<div style="display:none"><button>Go</button></div>'), "渲染主页"],
	["a40", false, panel('<article style="display:flex;flex-wrap:wrap">Alpha Beta</article>'), "移动端文章"],
];

describe("Sprint B authenticated Electron verification", () => {
	let probe: RuntimeBrowserProbe;
	let shutdown: (() => Promise<void>) | undefined;
	beforeAll(async () => {
		const host = await startDesktopReviewProbe();
		probe = host.probe;
		shutdown = host.close;
	}, 30000);
	afterAll(async () => {
		await shutdown?.();
	});

	it("scores a pre-labelled 40-page corpus using fresh Chromium captures and production rules", async () => {
		const f = await fixture(undefined, probe);
		const counts = () => ({ TP: 0, FP: 0, FN: 0, TN: 0 });
		const stages = { static: counts(), runtime: counts(), combined: counts() };
		const misses: string[] = [];
		for (const [id, positive, content, goal] of cases) {
			const name = id + (content.startsWith("<svg") ? ".svg" : ".html");
			writeFileSync(join(f.workspace, name), content);
			const { threadId } = f.create();
			const state = await f.rt.threadRuntime.startThreadRedBlueReview(threadId, {
				changedPaths: [name],
				goal,
				enableLlmRedCritic: false,
			});
			const runtime = state.checkRuns.find((r) => r.runtimeEvidence);
			expect(["passed", "failed"], id + " " + runtime?.summary).toContain(runtime?.status);
			const blockers = state.findings.filter((f) => f.severity !== "P2");
			const observed = {
				static: blockers.some((f) => !f.ruleId?.startsWith("runtime-")),
				runtime: blockers.some((f) => f.ruleId?.startsWith("runtime-")),
				combined: blockers.length > 0,
			};
			for (const stage of ["static", "runtime", "combined"] as const)
				stages[stage][observed[stage] ? (positive ? "TP" : "FP") : positive ? "FN" : "TN"]++;
			if (positive !== observed.combined) misses.push(id + " " + blockers.map((f) => f.ruleId));
			if (["a02", "a04", "a28"].includes(id)) expect(blockers, id).toEqual([]);
		}
		const { TP, FP, FN } = stages.combined;
		console.info(
			"SPRINT_B_CORPUS " + JSON.stringify({ stages, misses, precision: TP / (TP + FP), recall: TP / (TP + FN) }),
		);
		expect(TP / (TP + FP)).toBeGreaterThanOrEqual(0.9);
		expect(TP / (TP + FN)).toBeGreaterThanOrEqual(0.85);
	}, 150000);

	it("short circuits blockers, invalidates dependency receipts, clears on retest and supplies actual images", async () => {
		const call = vi.spyOn(probe, "probe");
		try {
			const f = await fixture(() => '{"findings":[]}', probe);
			f.provider("visual", "visual", false, true);
			mkdirSync(join(f.workspace, "assets"));
			for (let i = 0; i < 400; i++) writeFileSync(join(f.workspace, "archive-" + i + ".txt"), "x".repeat(1024));
			writeFileSync(
				join(f.workspace, "screen.html"),
				html('<link rel="stylesheet" href="assets/theme.css"><main><h1>Dashboard</h1></main>'),
			);
			const css = join(f.workspace, "assets/theme.css");
			writeFileSync(css, "main { display:none }");
			const { threadId } = f.create({ mainProviderId: "visual", mainModelId: "visual" });
			const check = () =>
				f.rt.threadRuntime.recheckThreadRedBlue(threadId, {
					changedPaths: ["screen.html"],
					enableLlmRedCritic: true,
					redProviderId: "visual",
					redModelId: "visual",
				});
			const first = await check();
			const finding = first.findings.find((f) => f.ruleId === "runtime-blank-page")!;
			expect(finding.verdict).toBe("confirmed");
			const stage = first.checkRuns.find((r) => r.runtimeEvidence)!.staging!;
			const fullBytes = readdirSync(f.workspace, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.reduce((n, entry) => n + statSync(join(entry.parentPath, entry.name)).size, 0);
			console.info("SPRINT_B_STAGING " + JSON.stringify({ ...stage, fullBytes }));
			expect(stage.copiedFiles).toBe(2);
			expect(stage.copiedBytes).toBeLessThan(400 * 1024);
			expect(f.requests.length).toBe(0);
			const repeated = await check();
			expect(repeated.checkRuns.filter((r) => r.runtimeEvidence).at(-1)?.runtimeEvidence?.reused).toBe(true);
			expect(call).toHaveBeenCalledTimes(1);
			expect(f.requests.length).toBe(0);
			const blockedRequests = f.requests.length;
			writeFileSync(css, "main { background:#ddf; padding:32px }");
			const fixed = await check();
			expect(call).toHaveBeenCalledTimes(2);
			expect(fixed.findings.find((f) => f.findingId === finding.findingId)?.clearanceStatus).toBe(
				"rechecked_passed",
			);
			expect(f.requests).toHaveLength(1);
			expect(JSON.stringify(f.requests[0].messages)).toContain("monochromeRatio");
			expect(JSON.stringify(f.requests[0].messages)).toContain(".png");
			expect(JSON.stringify(f.requests[0].messages)).toContain("data:image/png;base64");
			console.info(
				"SPRINT_B_CALLS " +
					JSON.stringify({
						blockedAndCachedCriticRequests: blockedRequests,
						fixedCriticRequests: f.requests.length - blockedRequests,
						totalProbeCalls: call.mock.calls.length,
					}),
			);
		} finally {
			call.mockRestore();
		}
	});

	it("keeps the previous confirmed issue open when the probe becomes unavailable", async () => {
		let available = true;
		const f = await fixture(undefined, {
			probeVersion: probe.probeVersion,
			probe(input, signal) {
				if (!available) throw new Error("Electron offline");
				return probe.probe(input, signal);
			},
		});
		const path = join(f.workspace, "home.htm");
		writeFileSync(path, html("<main hidden>Home</main>"));
		const { threadId } = f.create();
		const check = () =>
			f.rt.threadRuntime.recheckThreadRedBlue(threadId, { changedPaths: ["home.htm"], enableLlmRedCritic: true });
		const initial = await check();
		const problem = initial.findings.find((f) => f.ruleId === "runtime-blank-page")!;
		available = false;
		writeFileSync(path, panel("Ready"));
		const next = await check();
		expect(next.checkRuns.filter((r) => r.runtimeEvidence).at(-1)).toMatchObject({
			status: "not_applicable",
			summary: expect.stringContaining("not_run"),
		});
		expect(next.findings.find((f) => f.findingId === problem.findingId)).toMatchObject({
			status: "open",
			clearanceStatus: "not_rechecked",
		});
		expect(f.requests).toHaveLength(0);
		expect(createHttpRuntimeBrowserProbe("", "")).toBeUndefined();
		expect(() => createHttpRuntimeBrowserProbe("https://example.org/probe", "secret")).toThrow(/loopback/);
		await expect(probe.probe({ url: "https://example.org/site" }, new AbortController().signal)).rejects.toThrow(
			/loopback/,
		);
	});

	it("stages a transitive module and CSS asset closure; project tests use a complete isolated tree", async () => {
		const f = await fixture();
		mkdirSync(join(f.workspace, "sub"));
		const files: Record<string, string> = {
			"shell.html": html(
				'<link href="./style.css" rel="stylesheet"><script type="module" src="sub/start.mjs"></script>',
			),
			"style.css": "body { background:url(sub/icon.svg) }",
			"sub/start.mjs": "import './state.js';",
			"sub/state.js": "export const x=1;",
			"sub/icon.svg": svg(circle),
			"archive.txt": "untouched",
		};
		for (const [path, contents] of Object.entries(files)) writeFileSync(join(f.workspace, path), contents);
		const { threadId } = f.create();
		const check = () =>
			f.rt.threadRuntime.recheckThreadRedBlue(threadId, { changedPaths: ["shell.html"], enableLlmRedCritic: false });
		const scoped = await check();
		expect(scoped.checkRuns.at(-1)?.staging).toMatchObject({ mode: "scoped", copiedFiles: 5, inventoryFiles: 7 });
		expect(scoped.checkRuns.find((r) => r.runtimeEvidence)).toMatchObject({ status: "not_applicable" });
		expect(scoped.status).not.toBe("passed");
		writeFileSync(
			join(f.workspace, "smoke.test.mjs"),
			"import test from 'node:test'; import {readFileSync} from 'node:fs'; test('archive',()=>readFileSync('archive.txt'));",
		);
		const full = await check();
		expect(full.checkRuns.at(-1)?.staging).toMatchObject({ mode: "full", copiedFiles: 8, inventoryFiles: 8 });
		expect(full.checkRuns.filter((r) => r.checkKey === "wave1:unit-tests").at(-1)?.status).toBe("passed");
	});

	it("aborts the pending probe, closes its port and starts neither another entry nor a critic", async () => {
		let url = "";
		const pending = vi.fn(async (input: Parameters<RuntimeBrowserProbe["probe"]>[0], signal: AbortSignal) => {
			url = input.url;
			await once(signal, "abort");
			throw new Error("cancelled");
		});
		const f = await fixture(undefined, { probeVersion: "cancel-v1", probe: pending });
		for (const name of ["one.html", "two.html"]) writeFileSync(join(f.workspace, name), panel("Hello"));
		const { threadId } = f.create();
		const run = f.rt.threadRuntime.startThreadRedBlueReview(threadId, {
			changedPaths: ["one.html", "two.html"],
			enableLlmRedCritic: true,
		});
		await vi.waitFor(() => expect(url).toMatch(/^http:/));
		await f.rt.threadRuntime.cancelThreadRedBlueReview(threadId);
		await run;
		expect(pending).toHaveBeenCalledTimes(1);
		expect(f.requests).toHaveLength(0);
		await expect(fetch(url)).rejects.toThrow();
	});
});
