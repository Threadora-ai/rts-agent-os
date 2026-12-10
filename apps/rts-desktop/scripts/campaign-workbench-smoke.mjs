import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function getFreePort() {
	return new Promise((resolvePort, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			srv.close(() => resolvePort(addr.port));
		});
		srv.on("error", reject);
	});
}

function crc32(buf) {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		crc ^= buf[i];
		for (let b = 0; b < 8; b += 1) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, "utf8");
		const dataBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
		const sum = crc32(dataBuf);

		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0x5421, 12);
		local.writeUInt32LE(sum, 14);
		local.writeUInt32LE(dataBuf.length, 18);
		local.writeUInt32LE(dataBuf.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);
		nameBuf.copy(local, 30);
		locals.push(local, dataBuf);

		const central = Buffer.alloc(46 + nameBuf.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0x5421, 14);
		central.writeUInt32LE(sum, 16);
		central.writeUInt32LE(dataBuf.length, 20);
		central.writeUInt32LE(dataBuf.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);
		nameBuf.copy(central, 46);
		centrals.push(central);

		offset += local.length + dataBuf.length;
	}
	const centralBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);
	return Buffer.concat([...locals, centralBuf, eocd]);
}

class CdpClient {
	constructor(wsUrl) {
		this.ws = new WebSocket(wsUrl);
		this.nextId = 1;
		this.pending = new Map();
		this.events = [];
		this.readyPromise = new Promise((resolveReady, reject) => {
			this.ws.addEventListener("open", () => resolveReady());
			this.ws.addEventListener("error", (err) => reject(err));
		});
		this.ws.addEventListener("message", (evt) => {
			const msg = JSON.parse(String(evt.data));
			if (msg.id && this.pending.has(msg.id)) {
				const { resolve: resFn, reject: rejFn } = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				if (msg.error) rejFn(new Error(msg.error.message || JSON.stringify(msg.error)));
				else resFn(msg.result);
			} else if (msg.method) {
				this.events.push(msg);
			}
		});
	}
	async connect() {
		await this.readyPromise;
	}
	call(method, params = {}) {
		const id = this.nextId++;
		return new Promise((resolveCall, reject) => {
			this.pending.set(id, { resolve: resolveCall, reject });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}
	async eval(expression) {
		const res = await this.call("Runtime.evaluate", {
			expression: `(async () => { ${expression} })()`,
			awaitPromise: true,
			returnByValue: true,
		});
		if (res.exceptionDetails) {
			throw new Error(
				res.exceptionDetails.exception?.description ||
					res.exceptionDetails.text ||
					JSON.stringify(res.exceptionDetails),
			);
		}
		return res.result?.value;
	}
	async pressKey(key, code, windowsVirtualKeyCode) {
		const isEnter = key === "Enter";
		await this.call("Page.bringToFront").catch(() => {});
		await this.call("Input.dispatchKeyEvent", {
			type: isEnter ? "rawKeyDown" : "keyDown",
			key,
			code,
			windowsVirtualKeyCode,
		});
		if (isEnter) {
			await this.call("Input.dispatchKeyEvent", {
				type: "char",
				text: "\r",
				unmodifiedText: "\r",
				key,
				code,
				windowsVirtualKeyCode,
			});
		}
		await this.call("Input.dispatchKeyEvent", {
			type: "keyUp",
			key,
			code,
			windowsVirtualKeyCode,
		});
	}
	close() {
		this.ws.close();
	}
}

async function waitUntil(fn, label, timeoutMs = 20_000) {
	const deadline = Date.now() + timeoutMs;
	let lastErr;
	while (Date.now() < deadline) {
		try {
			const v = await fn();
			if (v) return v;
		} catch (err) {
			lastErr = err;
		}
		await new Promise((r) => setTimeout(r, 140));
	}
	throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..", "..", "..");
const suppliedScratchRoot = process.argv[2];
const ownsTempScratch = !suppliedScratchRoot;
const scratchRoot = suppliedScratchRoot || mkdtempSync(join(tmpdir(), "rts-t3ux-cdp-"));
const e2eRoot = join(scratchRoot, "t3ux-e2e");
rmSync(e2eRoot, { recursive: true, force: true });

const dataDir = join(e2eRoot, "data");
const userDataDir = join(e2eRoot, "user-data");
const emptyHomeDir = join(e2eRoot, "empty-home");
const wsDir = join(e2eRoot, "workspace");
const folderBundleDir = join(e2eRoot, "folder-bundle");
const validZipPath = join(e2eRoot, "valid-zip-plugin.zip");
const badZipPath = join(e2eRoot, "invalid-corrupt.zip");

mkdirSync(dataDir, { recursive: true });
mkdirSync(userDataDir, { recursive: true });
mkdirSync(emptyHomeDir, { recursive: true });
mkdirSync(join(wsDir, "src", "alpha"), { recursive: true });
mkdirSync(join(wsDir, "src", "beta"), { recursive: true });

writeFileSync(join(wsDir, "package.json"), JSON.stringify({ name: "t3ux-demo", type: "module" }, null, 2), "utf8");
writeFileSync(join(wsDir, "src", "alpha", "alpha.mjs"), "export const alphaVal = () => 0;\n", "utf8");
writeFileSync(
	join(wsDir, "src", "alpha", "alpha.test.mjs"),
	[
		'import test from "node:test";',
		'import assert from "node:assert/strict";',
		'import { alphaVal } from "./alpha.mjs";',
		'test("alphaVal returns 42", () => { assert.equal(alphaVal(), 42); });',
		"",
	].join("\n"),
	"utf8",
);
writeFileSync(join(wsDir, "src", "beta", "beta.mjs"), "export const betaVal = () => 0;\n", "utf8");
writeFileSync(
	join(wsDir, "src", "beta", "beta.test.mjs"),
	[
		'import test from "node:test";',
		'import assert from "node:assert/strict";',
		'import { betaVal } from "./beta.mjs";',
		'test("betaVal returns ok", () => { assert.equal(betaVal(), "ok"); });',
		"",
	].join("\n"),
	"utf8",
);
writeFileSync(
	join(wsDir, ".mcp.json"),
	JSON.stringify({
		mcpServers: {
			"demo-mcp": {
				command: "node",
				args: ["-e", "setInterval(()=>{},60000)"],
			},
		},
	}),
	"utf8",
);

// Valid folder plugin bundle
mkdirSync(join(folderBundleDir, ".claude-plugin"), { recursive: true });
mkdirSync(join(folderBundleDir, "skills", "t3-skill"), { recursive: true });
writeFileSync(
	join(folderBundleDir, ".claude-plugin", "plugin.json"),
	JSON.stringify({ name: "folder-smoke-plugin", version: "1.0.0", description: "Valid folder bundle" }),
	"utf8",
);
writeFileSync(
	join(folderBundleDir, "skills", "t3-skill", "SKILL.md"),
	"---\nname: t3-skill\ndescription: Smoke test skill\n---\nFollow workspace conventions.\n",
	"utf8",
);

// Valid ZIP plugin bundle & corrupt ZIP file
writeFileSync(
	validZipPath,
	buildStoredZip([
		{
			name: ".claude-plugin/plugin.json",
			content: JSON.stringify({ name: "zip-smoke-plugin", version: "1.2.0", description: "Valid ZIP bundle" }),
		},
		{
			name: "skills/zip-skill/SKILL.md",
			content: "---\nname: zip-skill\ndescription: ZIP smoke skill\n---\nKeep changes clean.\n",
		},
	]),
);
writeFileSync(badZipPath, Buffer.from("THIS_IS_NOT_A_VALID_ZIP_ARCHIVE_0000", "utf8"));

let releaseBuildHold;
const buildHoldPromise = new Promise((resolveHold) => {
	releaseBuildHold = resolveHold;
});
const activeBuildSectors = new Set();

function msgText(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((p) => (p && typeof p === "object" && "text" in p ? String(p.text || "") : ""))
			.join("\n");
	}
	return "";
}

const ALPHA_DEFECTIVE_JS = 'export function alphaVal() { return eval("0"); }\n';
const ALPHA_CLEAN_JS = "export function alphaVal() { return 42; }\n";
const BETA_CLEAN_JS = 'export function betaVal() { return "ok"; }\n';

const mockServer = http.createServer(async (req, res) => {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	const messages = body.messages || [];
	const userText = messages
		.filter((m) => m.role === "user")
		.map((m) => msgText(m.content))
		.join("\n");
	const toolResultCount = messages.filter((m) => m.role === "tool").length;
	const model = body.model || "mock-t3ux-model";

	let assistantText;
	let toolCall;
	let omitUsage = false;

	if (userText.includes("Inspect workspace metadata carefully, then respond strictly with JSON")) {
		assistantText = JSON.stringify({
			sectors: [
				{
					sectorId: "sec-alpha",
					name: "Alpha Auth Sector",
					role: "builder",
					objective: "Implement alphaVal in src/alpha/alpha.mjs",
					dependsOn: [],
					readRoots: ["src/alpha"],
					writeRoots: ["src/alpha"],
					contracts: ["alphaVal() === 42"],
					acceptanceChecks: ["node --test src/alpha/alpha.test.mjs"],
				},
				{
					sectorId: "sec-beta",
					name: "Beta Billing Sector",
					role: "builder",
					objective: "Implement betaVal in src/beta/beta.mjs",
					dependsOn: [],
					readRoots: ["src/beta"],
					writeRoots: ["src/beta"],
					contracts: ['betaVal() === "ok"'],
					acceptanceChecks: ["node --test src/beta/beta.test.mjs"],
				},
			],
		});
	} else if (userText.includes("Blue-Team Field Repair Mission")) {
		const isAlphaRepair = userText.includes("sector_id: sec-alpha");
		if (!isAlphaRepair) {
			omitUsage = true;
		}
		if (toolResultCount === 0) {
			toolCall = {
				id: isAlphaRepair ? "tc-repair-alpha" : "tc-repair-beta",
				name: "write",
				args: {
					path: isAlphaRepair ? "src/alpha/alpha.mjs" : "src/beta/beta.mjs",
					content: isAlphaRepair ? ALPHA_CLEAN_JS : BETA_CLEAN_JS,
				},
			};
		} else {
			assistantText = isAlphaRepair ? "Repaired src/alpha/alpha.mjs cleanly." : "Repaired src/beta/beta.mjs cleanly.";
		}
	} else if (
		userText.includes('Respond ONLY with valid JSON matching: {"findings"') ||
		userText.includes("sector_id: red-arena")
	) {
		assistantText = '{"findings":[]}';
	} else if (userText.includes("<sector_assignment>")) {
		const isAlpha = userText.includes("sector_id: sec-alpha");
		if (isAlpha) {
			if (toolResultCount === 0) {
				activeBuildSectors.add("sec-alpha");
				await buildHoldPromise;
				toolCall = {
					id: "tc-alpha-write",
					name: "write",
					args: { path: "src/alpha/alpha.mjs", content: ALPHA_DEFECTIVE_JS },
				};
			} else {
				assistantText = "Built sec-alpha initial output.";
			}
		} else {
			// sec-beta omits provider usage so UI must display unavailable usage honestly without NaN / null / $0.0000
			omitUsage = true;
			if (toolResultCount === 0) {
				activeBuildSectors.add("sec-beta");
				await buildHoldPromise;
				await new Promise((r) => setTimeout(r, 40));
				toolCall = {
					id: "tc-beta-write",
					name: "write",
					args: { path: "src/beta/beta.mjs", content: BETA_CLEAN_JS },
				};
			} else {
				assistantText = "Built sec-beta cleanly.";
			}
		}
	} else {
		assistantText = "ACK_NORMAL_OK";
	}

	if (res.writableEnded || res.destroyed) return;
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	const send = (obj) => {
		if (!res.writableEnded && !res.destroyed) {
			res.write(`data: ${JSON.stringify(obj)}\n\n`);
		}
	};
	const usagePayload = omitUsage
		? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
		: {
				prompt_tokens: 1800,
				completion_tokens: 120,
				total_tokens: 1920,
				prompt_tokens_details: { cached_tokens: 1200 },
			};

	if (toolCall) {
		send({
			id: `cm-${toolCall.id}`,
			object: "chat.completion.chunk",
			created: 1700000300,
			model,
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: toolCall.id,
								type: "function",
								function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
							},
						],
					},
					finish_reason: null,
				},
			],
		});
		send({
			id: `cm-${toolCall.id}`,
			object: "chat.completion.chunk",
			created: 1700000300,
			model,
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
			...(omitUsage ? {} : { usage: usagePayload }),
		});
	} else {
		send({
			id: "cm-final",
			object: "chat.completion.chunk",
			created: 1700000300,
			model,
			choices: [{ index: 0, delta: { role: "assistant", content: assistantText ?? "DONE" }, finish_reason: null }],
		});
		send({
			id: "cm-final",
			object: "chat.completion.chunk",
			created: 1700000300,
			model,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			...(omitUsage ? {} : { usage: usagePayload }),
		});
	}
	res.write("data: [DONE]\n\n");
	res.end();
});

await new Promise((res) => mockServer.listen(0, "127.0.0.1", res));
const mockPort = mockServer.address().port;
const mockBaseUrl = `http://127.0.0.1:${mockPort}/v1`;
const cdpPort = await getFreePort();

const electronExe = [
	join(repoRoot, "apps", "rts-desktop", "node_modules", "electron", "dist", "electron.exe"),
	join(repoRoot, "node_modules", "electron", "dist", "electron.exe"),
].find((p) => existsSync(p));
if (!electronExe) {
	throw new Error("Electron executable not found");
}

// Strip host provider env keys so startup exercises authentic first-run empty-provider onboarding
const cleanEnv = { ...process.env };
for (const keyName of [
	"OPENAI_API_KEY",
	"DEEPSEEK_API_KEY",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"OPENROUTER_API_KEY",
	"MOONSHOT_API_KEY",
	"ZHIPU_API_KEY",
	"DASHSCOPE_API_KEY",
]) {
	delete cleanEnv[keyName];
}
cleanEnv.RTS_ECOSYSTEM_USER_HOME = emptyHomeDir;

const electronChild = spawn(
	electronExe,
	[
		join(repoRoot, "apps", "rts-desktop", "electron", "main.cjs"),
		"--data-dir",
		dataDir,
		`--user-data-dir=${userDataDir}`,
		`--remote-debugging-port=${cdpPort}`,
		"--disable-gpu",
	],
	{
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		env: cleanEnv,
	},
);

let cdp;
const consoleErrors = [];
try {
	const pageTarget = await waitUntil(async () => {
		const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
		const list = await r.json();
		return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
	}, "Electron CDP target");

	cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
	await cdp.connect();
	await cdp.call("Runtime.enable");
	cdp.ws.addEventListener("message", (evt) => {
		const m = JSON.parse(String(evt.data));
		if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
			consoleErrors.push(JSON.stringify(m.params.args));
		}
		if (m.method === "Runtime.exceptionThrown") {
			consoleErrors.push(JSON.stringify(m.params.exceptionDetails));
		}
	});
	await cdp.call("Page.enable").catch(() => {});
	await cdp.call("Page.bringToFront").catch(() => {});
	await waitUntil(() => cdp.eval("return Boolean(window.__RTS_DESKTOP_STATUS__?.ready);"), "renderer ready");

	// 1. First-run empty-provider onboarding check + navigation to Settings -> Models
	const onboardingCheck = await waitUntil(
		() =>
			cdp.eval(`
				const box = document.querySelector('[data-testid="empty-provider-onboarding"]');
				const btn = document.querySelector('[data-testid="onboarding-open-models"]');
				if (!box || !btn) return null;
				return { visible: true, text: box.innerText };
			`),
		"empty-provider onboarding callout",
	);
	await cdp.eval("document.querySelector('[data-testid=\"onboarding-open-models\"]').click();");
	await waitUntil(
		() => cdp.eval("return document.body.innerText.includes('模型与密钥库');"),
		"onboarding button opens Settings -> Models",
	);

	// Register custom mock OpenAI provider using UI inputs & save button
	await cdp.eval(`
		const inputs = [...document.querySelectorAll('.custom-provider-box input:not([type="checkbox"])')];
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
		const setVal = (el, val) => {
			setter.call(el, val);
			el.dispatchEvent(new Event("input", { bubbles: true }));
			el.dispatchEvent(new Event("change", { bubbles: true }));
		};
		setVal(inputs[0], "mock-t3ux");
		setVal(inputs[1], "Mock T3UX");
		setVal(inputs[2], ${JSON.stringify(mockBaseUrl)});
		setVal(inputs[3], "mock-t3ux-model");
		setVal(inputs[4], "sk-mock-t3ux-key");
	`);
	await cdp.eval(`
		const saveBtn = [...document.querySelectorAll('.custom-provider-actions button')].find(b => b.textContent.includes('加密保存'));
		saveBtn.click();
	`);
	await waitUntil(
		() => cdp.eval("return document.body.innerText.includes('Mock T3UX');"),
		"saved custom mock-t3ux provider visible",
	);

	// 2. Mount workspace, reload UI so workspace list updates organically, then open Settings -> Ecosystem
	await cdp.eval(`
		await window.rtsDesktop.api("POST", "/v1/workspaces", { rootPath: ${JSON.stringify(wsDir)} });
	`);
	await cdp.eval("location.reload();");
	await waitUntil(() => cdp.eval("return Boolean(window.__RTS_DESKTOP_STATUS__?.ready);"), "post-mount reload ready");
	await cdp.eval(`
		const navBtn = [...document.querySelectorAll('.sidebar button, .conv-welcome button')].find(b => b.textContent.includes('模型与密钥设置') || b.getAttribute('title')?.includes('设置'));
		if (navBtn) navBtn.click();
	`);
	await waitUntil(
		() => cdp.eval("return Boolean([...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('插件与生态')));"),
		"settings nav ready after reload",
	);
	await cdp.eval(`
		const navBtns = [...document.querySelectorAll('.settings-nav-item')];
		const ecoBtn = navBtns.find(b => b.textContent.includes('插件与生态'));
		ecoBtn.click();
	`);
	await waitUntil(
		() => cdp.eval("return Boolean(document.querySelector('[data-testid=\"eco-path-import-input\"]'));"),
		"EcosystemTab path import input ready",
	);

	const importPathInUi = async (pathStr) => {
		await cdp.eval(`
			const inp = document.querySelector('[data-testid="eco-path-import-input"]');
			const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
			setter.call(inp, ${JSON.stringify(pathStr)});
			inp.dispatchEvent(new Event("input", { bubbles: true }));
		`);
		await waitUntil(() => cdp.eval("return !document.querySelector('[data-testid=\"eco-path-import-submit\"]').disabled;"), "import button enabled");
		await cdp.eval("document.querySelector('[data-testid=\"eco-path-import-submit\"]').click();");
	};

	await importPathInUi(folderBundleDir);
	await waitUntil(
		() => cdp.eval("return document.body.innerText.includes('folder-smoke-plugin');"),
		"folder plugin bundle imported",
	);

	// Secondary confirm demo-mcp from workspace .mcp.json
	await waitUntil(
		() => cdp.eval("return Boolean(document.querySelector('[data-testid=\"eco-confirm-trigger-demo-mcp\"]'));"),
		"demo-mcp awaiting confirmation",
	);
	const confirmMcpViaModal = async () => {
		await cdp.eval("document.querySelector('[data-testid=\"eco-confirm-trigger-demo-mcp\"]').click();");
		await waitUntil(() => cdp.eval("return Boolean(document.querySelector('[data-testid=\"eco-confirm-ack\"]'));"), "confirm modal open");
		await cdp.eval("document.querySelector('[data-testid=\"eco-confirm-ack\"]').click();");
		await waitUntil(() => cdp.eval("return !document.querySelector('[data-testid=\"eco-confirm-submit\"]').disabled;"), "confirm submit enabled");
		await cdp.eval("document.querySelector('[data-testid=\"eco-confirm-submit\"]').click();");
		await waitUntil(() => cdp.eval("return !document.querySelector('[data-testid=\"eco-confirm-ack\"]');"), "confirm modal closed");
	};
	await confirmMcpViaModal();
	await waitUntil(
		() => cdp.eval("return document.querySelector('[data-testid=\"eco-mcp-card-demo-mcp\"]')?.innerText.includes('已二次确认');"),
		"demo-mcp trusted badge",
	);

	// Mutate .mcp.json digest and re-scan -> must detect digest_changed_reconfirm_required
	writeFileSync(
		join(wsDir, ".mcp.json"),
		JSON.stringify({
			mcpServers: {
				"demo-mcp": {
					command: "node",
					args: ["-e", "setInterval(()=>{},99000)"],
				},
			},
		}),
		"utf8",
	);
	await cdp.eval("document.querySelector('[data-testid=\"eco-rescan-btn\"]').click();");
	const digestChangedState = await waitUntil(
		() =>
			cdp.eval(`
				const card = document.querySelector('[data-testid="eco-mcp-card-demo-mcp"]');
				if (!card || !card.innerText.includes('指纹变化')) return null;
				return card.innerText;
			`),
		"changed-digest reconfirmation prompt",
	);
	await confirmMcpViaModal();
	await waitUntil(
		() => cdp.eval("return document.querySelector('[data-testid=\"eco-mcp-card-demo-mcp\"]')?.innerText.includes('已二次确认');"),
		"demo-mcp reconfirmed after digest change",
	);

	// Valid ZIP import
	await importPathInUi(validZipPath);
	await waitUntil(
		() => cdp.eval("return document.body.innerText.includes('zip-smoke-plugin');"),
		"valid ZIP bundle imported",
	);

	// Corrupt ZIP import -> inline diagnostic
	await importPathInUi(badZipPath);
	const badZipDiagnostic = await waitUntil(
		() =>
			cdp.eval(`
				const el = document.querySelector('[data-testid="eco-import-error"]');
				return el ? el.innerText : null;
			`),
		"invalid ZIP inline diagnostic",
	);

	// Close Settings & reload cleanly into workspace + RTS mode
	await cdp.eval("location.reload();");
	await waitUntil(() => cdp.eval("return Boolean(window.__RTS_DESKTOP_STATUS__?.ready);"), "post-eco reload ready");

	// Switch to RTS mode
	await cdp.eval(`
		const rtsTab = [...document.querySelectorAll('.mode-tab')].find(b => b.textContent.includes('RTS 作战'));
		rtsTab.click();
	`);
	await waitUntil(
		() => cdp.eval("return Boolean(document.querySelector('.rts-draft-composer textarea'));"),
		"RTS draft composer visible",
	);

	// Attach frame/stream listeners on window before starting campaign so reconnect/resync events are also captured
	await cdp.eval(`
		window.__t3StreamStatuses = [];
		window.__t3CampaignFrames = [];
		window.rtsDesktop.onCampaignStreamStatus((s) => window.__t3StreamStatuses.push(s));
		window.rtsDesktop.onCampaignEvent((f) => window.__t3CampaignFrames.push(f.kind));
	`);

	// Start RTS campaign via UI composer
	await cdp.eval(`
		const ta = document.querySelector('.rts-draft-composer textarea');
		const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
		setter.call(ta, "Implement alphaVal and betaVal cleanly with tests");
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	`);
	await waitUntil(
		() =>
			cdp.eval(`
				const btn = [...document.querySelectorAll('.rts-draft-composer button')].find(b => b.textContent.includes('开始作战'));
				return btn && !btn.disabled;
			`),
		"RTS Start Campaign button enabled",
	);
	await cdp.eval(`
		const btn = [...document.querySelectorAll('.rts-draft-composer button')].find(b => b.textContent.includes('开始作战'));
		btn.click();
	`);

	// 3. Observe TWO active modules simultaneously + conversation-first layout while latched!
	const twoActiveCheck = await waitUntil(
		() =>
			cdp.eval(`
				const conv = document.querySelector('.rts-conv-stream');
				const comp = document.querySelector('.rts-conversation-pane .composer-textarea');
				const alphaRow = document.querySelector('[data-module-row="sec-alpha"]');
				const betaRow = document.querySelector('[data-module-row="sec-beta"]');
				const tiles = document.querySelectorAll('.iso-tile-group').length;
				if (!conv || !comp || !alphaRow || !betaRow || tiles < 2) return null;
				if (!alphaRow.innerText.includes('施工中') || !betaRow.innerText.includes('施工中')) return null;
				return {
					convVisible: conv.getBoundingClientRect().height > 50,
					composerVisible: comp.getBoundingClientRect().height > 20,
					alphaText: alphaRow.innerText,
					betaText: betaRow.innerText,
					tiles,
				};
			`),
		"two active modules in conversation-first RTS UI",
	);

	// Release parallel build latch -> sec-alpha hits Red-Team defect & repairs, sec-beta omits usage
	releaseBuildHold();

	const completedState = await waitUntil(
		() =>
			cdp.eval(`
				const list = await window.rtsDesktop.api("GET", "/v1/campaigns");
				if (list.campaigns[0]?.status !== "completed") return null;
				const alphaRow = document.querySelector('[data-module-row="sec-alpha"]');
				const betaRow = document.querySelector('[data-module-row="sec-beta"]');
				if (!alphaRow || !betaRow) return null;
				if (!alphaRow.innerText.includes('已完成') || !betaRow.innerText.includes('已完成')) return null;
				if (!document.body.innerText.includes('已修')) return null;
				return { alphaText: alphaRow.innerText, betaText: betaRow.innerText };
			`),
		"both modules completed and repaired",
		45_000,
	);

	// Wait briefly for module telemetry + changedFiles snapshot refresh on completion
	await waitUntil(
		() =>
			cdp.eval(`
				const insp = document.querySelector('[data-testid="rts-module-inspector"]');
				return Boolean(
					insp &&
					insp.innerText.includes('src/alpha/alpha.mjs') &&
					/发现\\s+[1-9]\\d*/.test(insp.innerText) &&
					/已修\\s+[1-9]\\d*/.test(insp.innerText)
				);
			`),
		"alpha telemetry and repaired defect synced into inspector",
	);

	// 4. Synchronized keyboard navigation across compact module rows & 2.5D map + unavailable usage verification
	await cdp.eval("document.querySelector('[data-module-row=\"sec-alpha\"]').focus();");
	await cdp.pressKey("ArrowDown", "ArrowDown", 40);

	const betaViaRowKeyboard = await waitUntil(
		() =>
			cdp.eval(`
				const betaRow = document.querySelector('[data-module-row="sec-beta"]');
				const betaTile = document.querySelector('.iso-tile-group[data-sector-id="sec-beta"]');
				const insp = document.querySelector('[data-testid="rts-module-inspector"]');
				if (!betaRow || !betaTile || !insp) return null;
				if (betaRow.getAttribute('aria-pressed') !== 'true' || !betaTile.classList.contains('is-selected')) return null;
				if (!insp.innerText.includes('Beta Billing Sector')) return null;
				return {
					inspectorText: insp.innerText,
					elapsed: document.querySelector('[data-testid="inspector-elapsed"]')?.innerText,
					tokens: document.querySelector('[data-testid="inspector-tokens"]')?.innerText,
					cache: document.querySelector('[data-testid="inspector-cache"]')?.innerText,
					cost: document.querySelector('[data-testid="inspector-cost"]')?.innerText,
					bugs: document.querySelector('[data-testid="inspector-bugs"]')?.innerText,
					changedFiles: document.querySelector('[data-testid="inspector-changed-files"]')?.innerText,
				};
			`),
		"ArrowDown on module row selects sec-beta across map & inspector",
	);
	if (
		betaViaRowKeyboard.tokens !== "用量不可用" ||
		betaViaRowKeyboard.cost !== "不可用" ||
		betaViaRowKeyboard.cache !== "不可用" ||
		/NaN|null|\$0\.0000/.test(betaViaRowKeyboard.inspectorText)
	) {
		throw new Error(`Unavailable usage rendered improperly: ${JSON.stringify(betaViaRowKeyboard)}`);
	}

	// Focus beta map tile -> ArrowLeft + Enter -> switches selection back to alpha
	await cdp.eval("document.querySelector('.iso-tile-group[data-sector-id=\"sec-beta\"]').focus();");
	await cdp.pressKey("ArrowLeft", "ArrowLeft", 37);
	await cdp.pressKey("Enter", "Enter", 13);

	const alphaViaMapKeyboard = await waitUntil(
		() =>
			cdp.eval(`
				const alphaRow = document.querySelector('[data-module-row="sec-alpha"]');
				const alphaTile = document.querySelector('.iso-tile-group[data-sector-id="sec-alpha"]');
				const insp = document.querySelector('[data-testid="rts-module-inspector"]');
				if (!alphaRow || !alphaTile || !insp) return null;
				if (alphaRow.getAttribute('aria-pressed') !== 'true' || !alphaTile.classList.contains('is-selected')) return null;
				if (!insp.innerText.includes('Alpha Auth Sector')) return null;
				return {
					inspectorText: insp.innerText,
					tokens: document.querySelector('[data-testid="inspector-tokens"]')?.innerText,
					cache: document.querySelector('[data-testid="inspector-cache"]')?.innerText,
					cost: document.querySelector('[data-testid="inspector-cost"]')?.innerText,
					bugs: document.querySelector('[data-testid="inspector-bugs"]')?.innerText,
					changedFiles: document.querySelector('[data-testid="inspector-changed-files"]')?.innerText,
				};
			`),
		"ArrowLeft+Enter on map selects sec-alpha across row & inspector",
	);

	// 5. Trigger authoritative resync via invalid cursor & verify reload parity
	const activeCampaignId = await cdp.eval(`
		const list = await window.rtsDesktop.api("GET", "/v1/campaigns");
		return list.campaigns[0]?.id;
	`);
	await cdp.eval(`await window.rtsDesktop.subscribeCampaign(${JSON.stringify(activeCampaignId)}, 999999);`);
	const resyncCheck = await waitUntil(
		() =>
			cdp.eval(`
				const frames = window.__t3CampaignFrames || [];
				const statuses = (window.__t3StreamStatuses || []).map(s => s.status);
				if (!frames.includes("campaign.snapshot.replace") || !statuses.includes("live")) return null;
				return { frames, statuses };
			`),
		"campaign reconnect & snapshot resync",
	);

	await cdp.eval("location.reload();");
	await waitUntil(() => cdp.eval("return Boolean(window.__RTS_DESKTOP_STATUS__?.ready);"), "reload ready");
	await cdp.eval(`
		const rtsTab = [...document.querySelectorAll('.mode-tab')].find(b => b.textContent.includes('RTS 作战'));
		rtsTab.click();
	`);
	const reloadParity = await waitUntil(
		() =>
			cdp.eval(`
				const alphaRow = document.querySelector('[data-module-row="sec-alpha"]');
				const betaRow = document.querySelector('[data-module-row="sec-beta"]');
				const insp = document.querySelector('[data-testid="rts-module-inspector"]');
				if (!alphaRow || !betaRow || !insp) return null;
				return {
					rowCount: document.querySelectorAll('[data-module-row]').length,
					alphaText: alphaRow.innerText,
					betaText: betaRow.innerText,
					inspText: insp.innerText,
				};
			`),
		"authoritative state after reload in RTS view",
	);

	// 6. Apply to mount -> test conflicted rollback -> restore -> test clean rollback
	await cdp.eval(`
		const diffTab = [...document.querySelectorAll('.wb-tab')].find(b => b.textContent.includes('变更'));
		diffTab.click();
	`);
	await waitUntil(
		() =>
			cdp.eval(`
				const btn = [...document.querySelectorAll('.wb-apply-bar button')].find(b => b.textContent.includes('写回原项目'));
				return btn && !btn.disabled;
			`),
		"Apply to mount button ready",
	);
	await cdp.eval(`
		const btn = [...document.querySelectorAll('.wb-apply-bar button')].find(b => b.textContent.includes('写回原项目'));
		btn.click();
	`);
	await waitUntil(
		() =>
			cdp.eval(`
				return Boolean(document.querySelector('[data-testid="campaign-rollback-btn"]'));
			`),
		"campaign rollback button rendered after apply",
	);
	if (readFileSync(join(wsDir, "src", "alpha", "alpha.mjs"), "utf8").replace(/\r\n/g, "\n") !== ALPHA_CLEAN_JS) {
		throw new Error("Applied mount did not receive repaired ALPHA_CLEAN_JS");
	}

	// Conflicted rollback: tamper src/alpha/alpha.mjs on disk
	writeFileSync(join(wsDir, "src", "alpha", "alpha.mjs"), "// tampered outside kernel\n", "utf8");
	await cdp.eval("document.querySelector('[data-testid=\"campaign-rollback-btn\"]').click();");
	const conflictedRollback = await waitUntil(
		() =>
			cdp.eval(`
				const modal = document.querySelector('[data-testid="campaign-rollback-modal"]');
				const confirmBtn = document.querySelector('[data-testid="campaign-rollback-confirm"]');
				if (!modal || modal.querySelector('.rewind-dialog-status')) return null;
				return {
					text: modal.innerText,
					confirmDisabled: Boolean(confirmBtn?.disabled),
				};
			`),
		"conflicted rollback modal",
	);
	if (!conflictedRollback.confirmDisabled || !conflictedRollback.text.includes("src/alpha/alpha.mjs")) {
		throw new Error(`Expected blocked rollback modal for src/alpha/alpha.mjs: ${JSON.stringify(conflictedRollback)}`);
	}
	await cdp.eval(`
		const closeBtn = [...document.querySelectorAll('[data-testid="campaign-rollback-modal"] button')].find(b => b.textContent.includes('取消'));
		closeBtn.click();
	`);
	await waitUntil(() => cdp.eval("return !document.querySelector('[data-testid=\"campaign-rollback-modal\"]');"), "rollback modal closed");

	// Restore disk state & execute clean rollback
	writeFileSync(join(wsDir, "src", "alpha", "alpha.mjs"), ALPHA_CLEAN_JS, "utf8");
	await cdp.eval("document.querySelector('[data-testid=\"campaign-rollback-btn\"]').click();");
	await waitUntil(
		() =>
			cdp.eval(`
				const confirmBtn = document.querySelector('[data-testid="campaign-rollback-confirm"]');
				return confirmBtn && !confirmBtn.disabled;
			`),
		"clean rollback preview ready",
	);
	await cdp.eval("document.querySelector('[data-testid=\"campaign-rollback-confirm\"]').click();");
	await waitUntil(
		() =>
			cdp.eval(`
				return Boolean(document.querySelector('[data-testid="campaign-rollback-notice"]')) &&
					!document.querySelector('[data-testid="campaign-rollback-modal"]');
			`),
		"clean rollback executed",
	);
	if (!readFileSync(join(wsDir, "src", "alpha", "alpha.mjs"), "utf8").includes("() => 0")) {
		throw new Error("Campaign rollback failed to restore original baseline file");
	}

	// Switch back to battlefield tab and verify zero horizontal overflow at both 1024x680 and 1440x900
	await cdp.eval(`
		const bfTab = [...document.querySelectorAll('.wb-tab')].find(b => b.textContent.includes('项目建筑'));
		bfTab.click();
	`);
	const viewportChecks = {};
	for (const vp of [
		{ name: "1024x680", width: 1024, height: 680 },
		{ name: "1440x900", width: 1440, height: 900 },
	]) {
		await cdp.call("Emulation.setDeviceMetricsOverride", {
			width: vp.width,
			height: vp.height,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await new Promise((r) => setTimeout(r, 220));
		if (vp.width <= 1140) {
			const openedDrawer = await cdp.eval(`
				if (document.querySelector('[data-testid="rts-module-inspector"]')) return false;
				const toggle = document.querySelector('.titlebar-right .topbar-btn');
				if (!toggle) return false;
				toggle.click();
				return true;
			`);
			if (openedDrawer) {
				await new Promise((r) => setTimeout(r, 180));
			}
		}
		viewportChecks[vp.name] = await cdp.eval(`return ({
			docScrollW: document.documentElement.scrollWidth,
			innerW: window.innerWidth,
			convVisible: Boolean(document.querySelector('.rts-conv-stream')),
			composerVisible: Boolean(document.querySelector('.rts-conversation-pane .composer-textarea')),
			inspectorVisible: Boolean(document.querySelector('[data-testid="rts-module-inspector"]')),
		});`);
	}

	const ok =
		onboardingCheck.visible &&
		digestChangedState.includes("指纹变化") &&
		badZipDiagnostic.includes("导入插件包失败") &&
		twoActiveCheck.convVisible &&
		twoActiveCheck.composerVisible &&
		completedState.alphaText.includes("已完成") &&
		betaViaRowKeyboard.tokens === "用量不可用" &&
		alphaViaMapKeyboard.bugs.match(/发现\s+[1-9]\d*/) &&
		alphaViaMapKeyboard.bugs.match(/已修\s+[1-9]\d*/) &&
		alphaViaMapKeyboard.changedFiles.includes("src/alpha/alpha.mjs") &&
		resyncCheck.frames.includes("campaign.snapshot.replace") &&
		reloadParity.rowCount === 2 &&
		conflictedRollback.confirmDisabled &&
		viewportChecks["1024x680"].docScrollW <= viewportChecks["1024x680"].innerW + 1 &&
		viewportChecks["1440x900"].docScrollW <= viewportChecks["1440x900"].innerW + 1 &&
		viewportChecks["1024x680"].inspectorVisible &&
		viewportChecks["1440x900"].inspectorVisible &&
		consoleErrors.length === 0;

	const report = {
		ok,
		onboardingCheck,
		badZipDiagnostic,
		twoActiveCheck,
		betaViaRowKeyboard,
		alphaViaMapKeyboard,
		resyncCheck,
		reloadParity,
		conflictedRollback,
		viewportChecks,
		consoleErrors,
	};
	writeFileSync(join(e2eRoot, "t3ux-smoke-report.json"), JSON.stringify(report, null, 2), "utf8");
	console.log(JSON.stringify(report, null, 2));
	if (!ok) {
		process.exitCode = 1;
	}
} finally {
	try {
		releaseBuildHold?.();
	} catch {
		// ignore
	}
	cdp?.close();
	if (process.platform === "win32" && electronChild.pid) {
		try {
			execFileSync("taskkill", ["/PID", String(electronChild.pid), "/T", "/F"], { stdio: "ignore" });
		} catch {
			// Ignore already exited tree.
		}
	} else {
		electronChild.kill("SIGTERM");
	}
	mockServer.close();
	if (ownsTempScratch) {
		rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}
