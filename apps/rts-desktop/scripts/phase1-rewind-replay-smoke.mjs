import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function getFreePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			srv.close(() => resolve(addr.port));
		});
		srv.on("error", reject);
	});
}

class CdpClient {
	constructor(wsUrl) {
		this.ws = new WebSocket(wsUrl);
		this.nextId = 1;
		this.pending = new Map();
		this.events = [];
		this.readyPromise = new Promise((resolve, reject) => {
			this.ws.addEventListener("open", () => resolve());
			this.ws.addEventListener("error", (err) => reject(err));
		});
		this.ws.addEventListener("message", (evt) => {
			const msg = JSON.parse(String(evt.data));
			if (msg.id && this.pending.has(msg.id)) {
				const { resolve, reject } = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
				else resolve(msg.result);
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
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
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

async function waitUntil(fn, label, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	let lastErr;
	while (Date.now() < deadline) {
		try {
			const v = await fn();
			if (v) return v;
		} catch (err) {
			lastErr = err;
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..", "..", "..");
const suppliedScratchRoot = process.argv[2];
const ownsTempScratch = !suppliedScratchRoot;
const scratchRoot = suppliedScratchRoot || mkdtempSync(join(tmpdir(), "rts-p1-cdp-"));
const e2eRoot = join(scratchRoot, "t1c5-e2e");
rmSync(e2eRoot, { recursive: true, force: true });
const dataDir = join(e2eRoot, "data");
const userDataDir = join(e2eRoot, "user-data");
const wsDir = join(e2eRoot, "workspace");
mkdirSync(dataDir, { recursive: true });
mkdirSync(userDataDir, { recursive: true });
mkdirSync(wsDir, { recursive: true });
writeFileSync(join(wsDir, "app.txt"), "v0-clean\n", "utf8");

const mockServer = http.createServer(async (req, res) => {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	const lastMsg = body.messages?.[body.messages.length - 1];
	const hasTool = lastMsg?.role === "tool";
	const userTexts = (body.messages || [])
		.filter((m) => m.role === "user")
		.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
	const latestUser = userTexts[userTexts.length - 1] || "";

	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

	if (!hasTool && latestUser.includes("TURN1_EDIT_FILES")) {
		send({
			id: "c1",
			object: "chat.completion.chunk",
			created: 1700000000,
			model: "mock-c5-model",
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "tc_e1",
								type: "function",
								function: {
									name: "edit",
									arguments: JSON.stringify({
										path: "app.txt",
										oldText: "v0-clean\n",
										newText: "v1-agent\n",
									}),
								},
							},
							{
								index: 1,
								id: "tc_w1",
								type: "function",
								function: {
									name: "write",
									arguments: JSON.stringify({ path: "created.txt", content: "new-file\n" }),
								},
							},
						],
					},
					finish_reason: null,
				},
			],
		});
		send({
			id: "c1",
			object: "chat.completion.chunk",
			created: 1700000000,
			model: "mock-c5-model",
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
			usage: { prompt_tokens: 90, completion_tokens: 18, total_tokens: 108 },
		});
	} else {
		const reply = latestUser.includes("TURN1_EDIT_FILES")
			? "TURN1_COMPLETE"
			: latestUser.includes("TURN2_CHAT")
				? "TURN2_COMPLETE"
				: "FRESH_BRANCH_COMPLETE";
		send({
			id: "c2",
			object: "chat.completion.chunk",
			created: 1700000001,
			model: "mock-c5-model",
			choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
		});
		send({
			id: "c2",
			object: "chat.completion.chunk",
			created: 1700000001,
			model: "mock-c5-model",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 110, completion_tokens: 8, total_tokens: 118 },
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
		env: { ...process.env, RTS_EVENT_RETENTION_CAP: "8" },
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

	// Setup custom mock provider, workspace, and direct full-access thread
	const { threadId } = await cdp.eval(`
		await window.rtsDesktop.saveProviderKey({
			providerId: "mock-c5",
			apiKey: "sk-mock-c5",
			name: "Mock C5",
			baseUrl: ${JSON.stringify(mockBaseUrl)},
			modelId: "mock-c5-model",
			reasoning: false,
			supportsImages: false,
			isCustom: true,
		});
		const wsRes = await window.rtsDesktop.api("POST", "/v1/workspaces", { rootPath: ${JSON.stringify(wsDir)} });
		const thrRes = await window.rtsDesktop.api("POST", "/v1/threads", {
			workspaceId: wsRes.workspace.workspaceId,
			permissionLevel: "full-access",
			sandboxMode: "direct",
			mainProviderId: "mock-c5",
			mainModelId: "mock-c5-model",
			subProviderId: "mock-c5",
			subModelId: "mock-c5-model",
		});
		return { threadId: thrRes.thread.threadId };
	`);

	await cdp.eval("location.reload();");
	await waitUntil(
		() => cdp.eval("return Boolean(window.__RTS_DESKTOP_STATUS__?.ready && document.querySelector('.composer-textarea'));"),
		"thread composer ready",
	);

	const sendTurnText = async (txt) => {
		await cdp.eval(`
			const ta = document.querySelector(".composer-textarea");
			const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
			setter.call(ta, ${JSON.stringify(txt)});
			ta.dispatchEvent(new Event("input", { bubbles: true }));
		`);
		await waitUntil(() => cdp.eval("return !document.querySelector('.btn-send')?.disabled;"), "send enabled");
		await cdp.eval("document.querySelector('.btn-send').click();");
	};

	// Turn 1: edits app.txt and creates created.txt
	await sendTurnText("TURN1_EDIT_FILES");
	await waitUntil(
		() =>
			cdp.eval(
				"return document.body.innerText.includes('TURN1_COMPLETE') && document.querySelectorAll('.btn-turn-rewind').length === 1;",
			),
		"Turn 1 completion + rewind button",
	);
	if (readFileSync(join(wsDir, "app.txt"), "utf8") !== "v1-agent\n" || !existsSync(join(wsDir, "created.txt"))) {
		throw new Error("Turn 1 expected disk mutations missing");
	}

	// Turn 2: chat-only turn
	await sendTurnText("TURN2_CHAT");
	await waitUntil(
		() =>
			cdp.eval(
				"return document.body.innerText.includes('TURN2_COMPLETE') && document.querySelectorAll('.btn-turn-rewind').length === 2;",
			),
		"Turn 2 completion + second rewind button",
	);

	// Test keyboard focus + Enter on Turn 1 rewind while external edit creates conflict!
	writeFileSync(join(wsDir, "created.txt"), "tampered-externally\n", "utf8");
	const focusInfo = await cdp.eval(`
		const btns = [...document.querySelectorAll('.btn-turn-rewind')];
		const btn = btns[0];
		btn.focus();
		return {
			count: btns.length,
			disabled: btn.disabled,
			ariaLabel: btn.getAttribute('aria-label'),
			activeTag: document.activeElement?.tagName,
			activeClass: document.activeElement?.className,
		};
	`);
	await cdp.pressKey("Enter", "Enter", 13);
	let conflictDialogState;
	try {
		conflictDialogState = await waitUntil(
			() =>
				cdp.eval(`
					const dlg = document.querySelector(".rewind-dialog-panel");
					if (!dlg || dlg.querySelector(".rewind-dialog-status")) return null;
					return {
						text: dlg.innerText,
						confirmDisabled: Boolean(dlg.querySelector(".btn-primary")?.disabled),
						fileRows: dlg.querySelectorAll(".rewind-file-item").length,
					};
				`),
			"conflict rewind dialog",
			6_000,
		);
	} catch (err) {
		const diag = await cdp.eval(`({
			focusInfo: ${JSON.stringify(focusInfo)},
			activeClass: document.activeElement?.className,
			dlgHtml: document.querySelector(".rewind-dialog-panel")?.innerHTML || null,
			banner: document.querySelector(".rewind-conflict-banner")?.innerText || null,
		})`).catch((e) => String(e));
		throw new Error(`${err.message} | diag=${JSON.stringify(diag)} | consoleErrors=${JSON.stringify(consoleErrors)}`);
	}
	if (!conflictDialogState.text.includes("created.txt") || !conflictDialogState.confirmDisabled) {
		throw new Error(`Expected conflict dialog naming created.txt with disabled confirm: ${JSON.stringify(conflictDialogState)}`);
	}
	await cdp.pressKey("Escape", "Escape", 27);
	await waitUntil(() => cdp.eval("return !document.querySelector('.rewind-dialog-panel');"), "Escape closes dialog");

	// Restore external edit and execute keyboard-accessible rewind of Turn 1 (multi-turn suffix!)
	writeFileSync(join(wsDir, "created.txt"), "new-file\n", "utf8");
	await cdp.eval("document.querySelectorAll('.btn-turn-rewind')[0].focus();");
	await cdp.pressKey("Enter", "Enter", 13);
	const cleanPreviewState = await waitUntil(
		() =>
			cdp.eval(`
				const dlg = document.querySelector(".rewind-dialog-panel");
				if (!dlg || dlg.querySelector(".rewind-dialog-status")) return null;
				const confirmBtn = dlg.querySelector(".btn-primary");
				if (!confirmBtn || confirmBtn.disabled || document.activeElement !== confirmBtn) return null;
				return {
					fileCount: dlg.querySelectorAll(".rewind-file-item").length,
					text: dlg.innerText,
					activeIsConfirm: document.activeElement === confirmBtn,
				};
			`),
		"clean rewind preview ready + focused",
	);
	if (cleanPreviewState.fileCount !== 2 || !cleanPreviewState.text.includes("app.txt") || !cleanPreviewState.activeIsConfirm) {
		throw new Error(`Unexpected rewind preview dialog state: ${JSON.stringify(cleanPreviewState)}`);
	}
	await cdp.pressKey("Enter", "Enter", 13);
	await waitUntil(
		() => cdp.eval("return !document.querySelector('.rewind-dialog-panel') && document.querySelectorAll('.turn-unit').length === 0;"),
		"rewind completed and cleared active turns",
	);
	if (readFileSync(join(wsDir, "app.txt"), "utf8") !== "v0-clean\n" || existsSync(join(wsDir, "created.txt"))) {
		throw new Error("Rewind failed to restore workspace files accurately");
	}

	// Send fresh post-rewind turn, then reload fresh renderer and verify parity with authoritative snapshot!
	await sendTurnText("FRESH_BRANCH_POST_REWIND");
	await waitUntil(
		() => cdp.eval("return document.body.innerText.includes('FRESH_BRANCH_COMPLETE');"),
		"post-rewind fresh branch turn",
	);

	await cdp.eval("location.reload();");
	await waitUntil(
		() => cdp.eval("return Boolean(window.__RTS_DESKTOP_STATUS__?.ready && document.querySelector('.turn-unit'));"),
		"fresh renderer after reload",
	);

	// Resize to 1024x680 and verify zero overflow + authoritative snapshot parity
	await cdp.call("Emulation.setDeviceMetricsOverride", {
		width: 1024,
		height: 680,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await new Promise((r) => setTimeout(r, 250));

	const finalCheck = await cdp.eval(`
		const snap = await window.rtsDesktop.api("GET", ${JSON.stringify(`/v1/threads/${threadId}`)});
		const turnUnits = document.querySelectorAll(".turn-unit").length;
		const rewindBtns = document.querySelectorAll(".btn-turn-rewind").length;
		const bodyText = document.body.innerText;
		return {
			snapLastSeq: snap.lastSeq,
			snapMsgCount: snap.messages.length,
			snapCheckpointCount: snap.checkpoints?.length ?? 0,
			turnUnits,
			rewindBtns,
			hasFreshReply: bodyText.includes("FRESH_BRANCH_COMPLETE"),
			hasAbandonedTurn1: bodyText.includes("TURN1_COMPLETE"),
			docScrollW: document.documentElement.scrollWidth,
			innerW: window.innerWidth,
		};
	`);

	const ok =
		finalCheck.hasFreshReply &&
		!finalCheck.hasAbandonedTurn1 &&
		finalCheck.turnUnits === 1 &&
		finalCheck.rewindBtns === 1 &&
		finalCheck.docScrollW <= finalCheck.innerW + 1 &&
		consoleErrors.length === 0;

	const report = {
		ok,
		conflictDialogState,
		cleanPreviewState,
		finalCheck,
		consoleErrors,
	};
	writeFileSync(join(e2eRoot, "t1c5-smoke-report.json"), JSON.stringify(report, null, 2), "utf8");
	console.log(JSON.stringify(report, null, 2));
	if (!ok) {
		process.exitCode = 1;
	}
} finally {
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
