const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { app, BrowserWindow, dialog, ipcMain, session, shell } = require("electron");
const { KernelHost } = require("./kernel-host.cjs");
const { isPathInsideDir, runElectronBrowserProbe, startRuntimeProbeBridge } = require("./runtime-probe.cjs");
const {
	BUILTIN_DEFAULT_URLS,
	BUILTIN_ENV_VARS,
	discoverProviderModels,
} = require("./model-discovery.cjs");
const {
	applyPreferenceOperation,
	deleteProviderSecret,
	getDecryptedProviderKey,
	listVaultSummary,
	loadDecryptedProviders,
	readPreferences,
	readVaultRawSnapshot,
	restoreVaultSnapshot,
	saveProviderDiscoveredModels,
	saveProviderSecret,
	writePreferences,
} = require("./vault.cjs");

function parseCliFlags(argv) {
	let dataDir;
	let smokeCaptureDir;
	let probeSelftestDir;
	let hasUserDataDir = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--data-dir" && argv[i + 1]) {
			dataDir = path.resolve(argv[i + 1]);
			i += 1;
		} else if (arg === "--smoke-capture" && argv[i + 1]) {
			smokeCaptureDir = path.resolve(argv[i + 1]);
			i += 1;
		} else if (arg === "--probe-selftest" && argv[i + 1]) {
			probeSelftestDir = path.resolve(argv[i + 1]);
			i += 1;
		} else if (arg === "--user-data-dir" || arg.startsWith("--user-data-dir=")) {
			hasUserDataDir = true;
		}
	}
	return { dataDir, smokeCaptureDir, probeSelftestDir, hasUserDataDir };
}

const cli = parseCliFlags(process.argv.slice(2));
// Unify Electron userData across dev (`@rts/desktop`) and packaged builds so DPAPI safeStorage keeps saved keys intact.
if (!cli.hasUserDataDir && !cli.smokeCaptureDir && !cli.probeSelftestDir) {
	app.setName("RTS-Agent-OS");
	app.setPath("userData", path.join(app.getPath("appData"), "RTS-Agent-OS"));
}

const appRoot = path.resolve(__dirname, "..");

function loadReleaseIdentity() {
	const runtimeNodeMajor = Number.parseInt((process.versions?.node || "0").split(".")[0] || "0", 10) || 24;
	const runtimeElectronMajor = Number.parseInt((process.versions?.electron || "0").split(".")[0] || "0", 10) || 45;
	const manifestCandidates = [
		path.resolve(appRoot, "..", "..", "release-manifest.json"),
		path.join(appRoot, "release-manifest.json"),
	];
	for (const candidate of manifestCandidates) {
		try {
			if (!fs.existsSync(candidate)) continue;
			const manifest = JSON.parse(fs.readFileSync(candidate, "utf8"));
			return {
				version:
					typeof manifest.version === "string" && manifest.version.trim()
						? manifest.version.trim()
						: "0.1.0-beta.1",
				commit: typeof manifest.commit === "string" ? manifest.commit.trim() : "",
				electronMajor: typeof manifest.electronMajor === "number" ? manifest.electronMajor : runtimeElectronMajor,
				kernelNodeMajor:
					typeof manifest.kernelNodeMajor === "number" ? manifest.kernelNodeMajor : runtimeNodeMajor,
				artifactDigest: typeof manifest.artifactDigest === "string" ? manifest.artifactDigest.trim() : null,
				manifestPath: candidate,
				packaged: true,
			};
		} catch {
			// Fall back to package.json.
		}
	}
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8"));
		return {
			version: typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.1.0-beta.1",
			commit: "",
			electronMajor: runtimeElectronMajor,
			kernelNodeMajor: runtimeNodeMajor,
			artifactDigest: null,
			manifestPath: null,
			packaged: false,
		};
	} catch {
		return {
			version: "0.1.0-beta.1",
			commit: "",
			electronMajor: runtimeElectronMajor,
			kernelNodeMajor: runtimeNodeMajor,
			artifactDigest: null,
			manifestPath: null,
			packaged: false,
		};
	}
}

const releaseIdentity = loadReleaseIdentity();
const baseAppDir =
	cli.dataDir ??
	(process.env.LOCALAPPDATA
		? path.join(process.env.LOCALAPPDATA, "RTS-Agent-OS")
		: path.join(os.homedir(), ".rts-agent-os"));
const dataDir = cli.dataDir ?? path.join(baseAppDir, "data");
const vaultFile = path.join(baseAppDir, "vault.v1.json");
const prefsFile = path.join(baseAppDir, "prefs.v1.json");
const indexHtml = path.join(appRoot, "dist", "renderer", "index.html");
const trustedAppUrl = pathToFileURL(indexHtml).href;
const trustedParsedUrl = new URL(trustedAppUrl);

function isTrustedAppUrl(rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return false;
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "file:" || parsed.search !== "") {
			return false;
		}
		const targetPath = process.platform === "win32" ? parsed.pathname.toLowerCase() : parsed.pathname;
		const expectedPath =
			process.platform === "win32" ? trustedParsedUrl.pathname.toLowerCase() : trustedParsedUrl.pathname;
		return targetPath === expectedPath;
	} catch {
		return false;
	}
}

if (!cli.smokeCaptureDir && !cli.probeSelftestDir) {
	const gotLock = app.requestSingleInstanceLock();
	if (!gotLock) {
		app.quit();
		process.exit(0);
	}
}

let mainWindow = null;
let kernelHost = null;
let runtimeProbeBridge = null;
let kernelStartupError = null;

function themeOverlayColors(theme) {
	return theme === "light"
		? { color: "#faf8f5", symbolColor: "#1f1d1a", height: 38 }
		: { color: "#11100f", symbolColor: "#f2efe9", height: 38 };
}

function assertTrustedIpcSender(event) {
	if (!mainWindow || mainWindow.isDestroyed()) {
		throw new Error("Main window is unavailable");
	}
	if (event.senderFrame !== mainWindow.webContents.mainFrame) {
		throw new Error("Untrusted IPC sender frame");
	}
	const frameUrl = event.senderFrame?.url ?? "";
	if (!isTrustedAppUrl(frameUrl)) {
		throw new Error("Untrusted IPC origin");
	}
}

const ALLOWED_KERNEL_ROUTES = [
	{ methods: ["GET"], pattern: /^\/v1\/health$/ },
	{ methods: ["GET"], pattern: /^\/v1\/registry$/ },
	{ methods: ["GET"], pattern: /^\/v1\/runtime\/settings$/ },
	{ methods: ["POST"], pattern: /^\/v1\/registry\/members$/ },
	{ methods: ["DELETE"], pattern: /^\/v1\/registry\/members\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/registry\/presets\/export(?:\?format=(?:json|yaml))?$/ },
	{ methods: ["POST"], pattern: /^\/v1\/registry\/(?:presets\/import|reset|cli-check)$/ },
	{ methods: ["GET", "POST"], pattern: /^\/v1\/workspaces$/ },
	{ methods: ["GET"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/buildings$/ },
	{ methods: ["GET"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/approval-rules$/ },
	{ methods: ["GET"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem$/ },
	{ methods: ["POST"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem\/(?:import|trust|override)$/ },
	{
		methods: ["DELETE"],
		pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem\/trust\?resourceKind=(?:mcp_server|hook|command)&resourceId=[^\r\n&#]+$/,
	},
	{ methods: ["DELETE"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+\/ecosystem\/bundles\/[A-Za-z0-9._-]+$/ },
	{ methods: ["DELETE"], pattern: /^\/v1\/approval-rules\/[A-Za-z0-9._-]+$/ },
	{ methods: ["DELETE"], pattern: /^\/v1\/workspaces\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET", "POST"], pattern: /^\/v1\/threads(?:\?workspaceId=[A-Za-z0-9._%-]+)?$/ },
	{ methods: ["GET", "DELETE"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET", "POST"], pattern: /^\/v1\/conversations(?:\?workspaceId=[A-Za-z0-9._%-]+)?$/ },
	{ methods: ["GET"], pattern: /^\/v1\/conversations\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/(?:conversations|threads)\/[A-Za-z0-9._-]+\/red-blue$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/(?:conversations|threads)\/[A-Za-z0-9._-]+\/red-blue\/(?:toggle|start|recheck|cancel|accept)$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/conversations\/[A-Za-z0-9._-]+\/(?:turns|bind-workspace|apply)$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/(?:config|bind-workspace|turns|abort|compact|apply|discard|rewind|preview\/(?:start|stop))$/,
	},
	{ methods: ["GET"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/(?:files|diff|checkpoints)$/ },
	{
		methods: ["GET"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/artifacts(?:\?scope=(?:turn|session)(?:&turnId=[A-Za-z0-9._%-]+)?)?$/,
	},
	{
		methods: ["GET"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/checkpoints\/[A-Za-z0-9._-]+\/rewind-preview$/,
	},
	{ methods: ["GET"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/files\/content\?path=.+$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/approvals\/[A-Za-z0-9._-]+$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/(?:threads|conversations)\/[A-Za-z0-9._-]+\/questions\/[A-Za-z0-9._-]+$/,
	},
	{ methods: ["POST"], pattern: /^\/v1\/threads\/[A-Za-z0-9._-]+\/rewind-conflicts\/[A-Za-z0-9._-]+\/resolve$/ },
	{ methods: ["GET", "POST"], pattern: /^\/v1\/campaigns(?:\?workspaceId=[A-Za-z0-9._%-]+)?$/ },
	{ methods: ["GET", "DELETE"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/(?:start|actions|apply|verify|turns|preview\/(?:start|stop))$/,
	},
	{
		methods: ["POST"],
		pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/turns\/[A-Za-z0-9._-]+\/confirm$/,
	},
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/(?:files|decisions|findings)$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/diff(?:\?.*)?$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/files\/content\?path=.+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/logs\?stream=.+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/comparison\?threadId=[A-Za-z0-9._%-]+$/ },
	{ methods: ["POST"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/decisions\/[A-Za-z0-9._-]+$/ },
	{ methods: ["GET"], pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/mount-revisions$/ },
	{
		methods: ["POST"],
		pattern: /^\/v1\/campaigns\/[A-Za-z0-9._-]+\/mount-conflicts\/[A-Za-z0-9._-]+\/resolve$/,
	},
];

function isAllowedKernelRoute(method, reqPath) {
	if (!reqPath || reqPath.includes("\\") || !reqPath.startsWith("/v1/")) {
		return false;
	}
	let decoded = reqPath;
	try {
		decoded = decodeURIComponent(reqPath);
	} catch {
		return false;
	}
	if (reqPath.includes("..") || decoded.includes("..") || decoded.includes("\\")) {
		return false;
	}
	if (reqPath.startsWith("/v1/providers/keys")) {
		return false;
	}
	return ALLOWED_KERNEL_ROUTES.some((rule) => rule.methods.includes(method) && rule.pattern.test(reqPath));
}

function createWindow() {
	const prefs = readPreferences(prefsFile);
	const initialTheme = prefs.theme === "light" ? "light" : "dark";
	const overlay = themeOverlayColors(initialTheme);

	mainWindow = new BrowserWindow({
		width: 1440,
		height: 900,
		minWidth: 1024,
		minHeight: 680,
		show: !cli.smokeCaptureDir,
		title: `RTS-Agent OS v${releaseIdentity.version}`,
		backgroundColor: overlay.color,
		titleBarStyle: "hidden",
		titleBarOverlay: overlay,
		webPreferences: {
			preload: path.join(__dirname, "preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
		},
	});

	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) {
			void shell.openExternal(url);
		}
		return { action: "deny" };
	});

	mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
		if (!isTrustedAppUrl(targetUrl)) {
			event.preventDefault();
		}
	});

	mainWindow.webContents.on("will-redirect", (event, targetUrl) => {
		if (!isTrustedAppUrl(targetUrl)) {
			event.preventDefault();
		}
	});

	mainWindow.on("closed", () => {
		mainWindow = null;
	});

	void mainWindow.loadFile(indexHtml);
	return mainWindow;
}

app.on("second-instance", () => {
	if (!mainWindow) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.focus();
});

async function runSmokeCapture(win, outDir) {
	fs.mkdirSync(outDir, { recursive: true });
	const consoleErrors = [];

	win.webContents.on("console-message", (event, levelArg, messageArg) => {
		const level = typeof event === "object" && event !== null && "level" in event ? event.level : levelArg;
		const message = typeof event === "object" && event !== null && "message" in event ? event.message : messageArg;
		const isError = level === "error" || level === 3;
		if (isError) {
			consoleErrors.push(String(message));
		}
	});
	win.webContents.on("render-process-gone", (_evt, details) => {
		consoleErrors.push(`render-process-gone: ${details?.reason ?? "unknown"}`);
	});

	let status = null;
	for (let i = 0; i < 100; i += 1) {
		status = await win.webContents.executeJavaScript("window.__RTS_DESKTOP_STATUS__ || null");
		if (status && status.ready) break;
		await new Promise((r) => setTimeout(r, 150));
	}

	if (!status || !status.ready) {
		consoleErrors.push("Renderer readiness timed out before initialization completed");
	} else if (!status.ok) {
		consoleErrors.push(`Renderer initialization failed: ${status.error || "unknown error"}`);
	}

	await win.webContents.executeJavaScript("window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('dark')");
	win.setTitleBarOverlay?.(themeOverlayColors("dark"));
	await new Promise((r) => setTimeout(r, 450));
	const darkImg = await win.webContents.capturePage();
	const darkPath = path.join(outDir, "m1-electron-dark.png");
	fs.writeFileSync(darkPath, darkImg.toPNG());

	await win.webContents.executeJavaScript("window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('light')");
	win.setTitleBarOverlay?.(themeOverlayColors("light"));
	await new Promise((r) => setTimeout(r, 450));
	const lightImg = await win.webContents.capturePage();
	const lightPath = path.join(outDir, "m1-electron-light.png");
	fs.writeFileSync(lightPath, lightImg.toPNG());

	await win.webContents.executeJavaScript(
		"window.__RTS_SET_SETTINGS__ && window.__RTS_SET_SETTINGS__(true, 'permissions')",
	);
	await new Promise((r) => setTimeout(r, 350));
	const settingsLightImg = await win.webContents.capturePage();
	const settingsLightPath = path.join(outDir, "m16-settings-light.png");
	fs.writeFileSync(settingsLightPath, settingsLightImg.toPNG());

	await win.webContents.executeJavaScript(
		"window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('dark'); window.__RTS_SET_SETTINGS__ && window.__RTS_SET_SETTINGS__(true, 'general')",
	);
	win.setTitleBarOverlay?.(themeOverlayColors("dark"));
	await new Promise((r) => setTimeout(r, 350));
	const settingsDarkImg = await win.webContents.capturePage();
	const settingsDarkPath = path.join(outDir, "m16-settings-dark.png");
	fs.writeFileSync(settingsDarkPath, settingsDarkImg.toPNG());

	// Verify minimum supported desktop bounds (1024x680) in both dark & light themes
	const inspectMinWidthLayout = () =>
		win.webContents.executeJavaScript(`(() => {
			const docScrollW = document.documentElement.scrollWidth;
			const innerW = window.innerWidth;
			const innerH = window.innerHeight;
			const sendBtn = document.querySelector(".btn-send");
			const sendRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
			const sendVisible = Boolean(
				sendRect &&
				sendRect.width > 0 &&
				sendRect.height > 0 &&
				sendRect.right <= innerW + 1 &&
				sendRect.bottom <= innerH + 1
			);
			const noPageOverflow = docScrollW <= innerW + 1;
			return {
				ok: noPageOverflow && (sendBtn ? sendVisible : true),
				innerW,
				innerH,
				docScrollW,
				sendVisible,
			};
		})()`);

	win.setSize(1024, 680);
	await win.webContents.executeJavaScript(
		"window.__RTS_SET_SETTINGS__ && window.__RTS_SET_SETTINGS__(false); window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('dark')",
	);
	win.setTitleBarOverlay?.(themeOverlayColors("dark"));
	await new Promise((r) => setTimeout(r, 400));
	const minCheckDark = await inspectMinWidthLayout();
	if (!minCheckDark.ok) {
		consoleErrors.push(`1024x680 dark layout check failed: ${JSON.stringify(minCheckDark)}`);
	}
	const minDarkImg = await win.webContents.capturePage();
	const minDarkPath = path.join(outDir, "m161-minwidth-dark.png");
	fs.writeFileSync(minDarkPath, minDarkImg.toPNG());

	await win.webContents.executeJavaScript("window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('light')");
	win.setTitleBarOverlay?.(themeOverlayColors("light"));
	await new Promise((r) => setTimeout(r, 400));
	const minCheckLight = await inspectMinWidthLayout();
	if (!minCheckLight.ok) {
		consoleErrors.push(`1024x680 light layout check failed: ${JSON.stringify(minCheckLight)}`);
	}
	const minLightImg = await win.webContents.capturePage();
	const minLightPath = path.join(outDir, "m161-minwidth-light.png");
	fs.writeFileSync(minLightPath, minLightImg.toPNG());

	// Verify M2 RTS 2.5D Tactical Grid mode at 1440x900 (dark & light) and 1024x680 (dark)
	win.setSize(1440, 900);
	await win.webContents.executeJavaScript(
		"window.__RTS_SET_SETTINGS__ && window.__RTS_SET_SETTINGS__(false); window.__RTS_SET_MODE__ && window.__RTS_SET_MODE__('rts'); window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('dark')",
	);
	win.setTitleBarOverlay?.(themeOverlayColors("dark"));
	await new Promise((r) => setTimeout(r, 450));
	const m2DarkImg = await win.webContents.capturePage();
	const m2DarkPath = path.join(outDir, "m2-rts-dark.png");
	fs.writeFileSync(m2DarkPath, m2DarkImg.toPNG());

	await win.webContents.executeJavaScript("window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('light')");
	win.setTitleBarOverlay?.(themeOverlayColors("light"));
	await new Promise((r) => setTimeout(r, 450));
	const m2LightImg = await win.webContents.capturePage();
	const m2LightPath = path.join(outDir, "m2-rts-light.png");
	fs.writeFileSync(m2LightPath, m2LightImg.toPNG());

	win.setSize(1024, 680);
	await win.webContents.executeJavaScript("window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('dark')");
	win.setTitleBarOverlay?.(themeOverlayColors("dark"));
	await new Promise((r) => setTimeout(r, 400));
	const rtsMinCheck = await inspectMinWidthLayout();
	if (!rtsMinCheck.ok) {
		consoleErrors.push(`1024x680 M2 RTS dark layout check failed: ${JSON.stringify(rtsMinCheck)}`);
	}
	const m2MinDarkImg = await win.webContents.capturePage();
	const m2MinDarkPath = path.join(outDir, "m2-rts-minwidth-dark.png");
	fs.writeFileSync(m2MinDarkPath, m2MinDarkImg.toPNG());

	// Verify M2.6 New Campaign Draft clears old right workbench / iframe artifacts and collapses pane on Frame 1
	win.setSize(1440, 900);
	await win.webContents.executeJavaScript(
		"window.__RTS_SET_THEME__ && window.__RTS_SET_THEME__('dark'); window.__RTS_NEW_DRAFT__ && window.__RTS_NEW_DRAFT__()",
	);
	win.setTitleBarOverlay?.(themeOverlayColors("dark"));
	await new Promise((r) => setTimeout(r, 450));
	const newDraftIsolationCheck = await win.webContents.executeJavaScript(`(() => {
		const workbenchCount = document.querySelectorAll(".workbench-shell").length;
		const iframeCount = document.querySelectorAll("iframe").length;
		const isoTileCount = document.querySelectorAll(".iso-tile-group").length;
		const docScrollW = document.documentElement.scrollWidth;
		const innerW = window.innerWidth;
		const noPageOverflow = docScrollW <= innerW + 1;
		return {
			ok: workbenchCount === 0 && iframeCount === 0 && isoTileCount === 0 && noPageOverflow,
			workbenchCount,
			iframeCount,
			isoTileCount,
			noPageOverflow,
			innerW,
			docScrollW,
		};
	})()`);
	if (!newDraftIsolationCheck.ok) {
		consoleErrors.push(`M2.6 new draft isolation check failed: ${JSON.stringify(newDraftIsolationCheck)}`);
	}
	const newDraftDarkImg = await win.webContents.capturePage();
	const newDraftDarkPath = path.join(outDir, "m26-new-draft-dark.png");
	fs.writeFileSync(newDraftDarkPath, newDraftDarkImg.toPNG());

	const report = {
		ok: Boolean(
			status?.ready &&
				status?.ok &&
				consoleErrors.length === 0 &&
				minCheckDark.ok &&
				minCheckLight.ok &&
				rtsMinCheck.ok &&
				newDraftIsolationCheck.ok,
		),
		status,
		minWidthChecks: { dark: minCheckDark, light: minCheckLight, rtsDark: rtsMinCheck },
		newDraftIsolationCheck,
		consoleErrors,
		screenshots: [
			darkPath,
			lightPath,
			settingsDarkPath,
			settingsLightPath,
			minDarkPath,
			minLightPath,
			m2DarkPath,
			m2LightPath,
			m2MinDarkPath,
			newDraftDarkPath,
		],
	};
	fs.writeFileSync(path.join(outDir, "smoke-report.json"), JSON.stringify(report, null, 2), "utf8");
	await runtimeProbeBridge?.close().catch(() => {});
	await kernelHost?.stop();
	app.exit(report.ok ? 0 : 1);
}

async function runProbeSelftest(selftestDir) {
	const siteDir = path.join(selftestDir, "site");
	const evidenceRoot = path.join(selftestDir, "evidence");
	fs.mkdirSync(evidenceRoot, { recursive: true });
	const cases = JSON.parse(fs.readFileSync(path.join(selftestDir, "cases.json"), "utf8"));
	const mimeByExt = {
		".html": "text/html; charset=utf-8",
		".htm": "text/html; charset=utf-8",
		".svg": "image/svg+xml; charset=utf-8",
		".js": "application/javascript; charset=utf-8",
		".css": "text/css; charset=utf-8",
	};
	const server = http.createServer((req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
		const target = path.resolve(siteDir, rel);
		if (!target.startsWith(path.resolve(siteDir)) || !fs.existsSync(target)) {
			res.statusCode = 404;
			res.end("Not found");
			return;
		}
		const ext = path.extname(target).toLowerCase();
		res.statusCode = 200;
		res.setHeader("Content-Type", mimeByExt[ext] || "application/octet-stream");
		res.end(fs.readFileSync(target));
	});
	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	const results = [];
	try {
		for (const c of cases) {
			const url = `http://127.0.0.1:${port}/${c.entryFile}`;
			const res = await runElectronBrowserProbe(
				{
					url,
					outputDir: path.join(evidenceRoot, c.id),
					probeInteractions: c.probeInteractions,
					probeMotion: c.probeMotion,
					motionDelayMs: c.motionDelayMs,
					timeoutMs: c.timeoutMs,
				},
				{ BrowserWindow, session, evidenceRoot },
			);
			results.push({ id: c.id, ...res });
		}
		fs.writeFileSync(
			path.join(selftestDir, "probe-selftest-report.json"),
			JSON.stringify({ ok: true, results }, null, 2),
			"utf8",
		);
		await new Promise((r) => server.close(() => r()));
		app.exit(0);
	} catch (err) {
		fs.writeFileSync(
			path.join(selftestDir, "probe-selftest-report.json"),
			JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err), results }, null, 2),
			"utf8",
		);
		await new Promise((r) => server.close(() => r()));
		app.exit(1);
	}
}

app.whenReady().then(async () => {
	if (cli.probeSelftestDir) {
		await runProbeSelftest(cli.probeSelftestDir);
		return;
	}
	fs.mkdirSync(dataDir, { recursive: true });
	try {
		runtimeProbeBridge = await startRuntimeProbeBridge({ dataDir, BrowserWindow, session });
	} catch {
		runtimeProbeBridge = null;
	}
	kernelHost = new KernelHost({
		appRoot,
		dataDir,
		vaultFile,
		releaseManifestPath: releaseIdentity.manifestPath,
		...(runtimeProbeBridge
			? { runtimeProbeUrl: runtimeProbeBridge.url, runtimeProbeToken: runtimeProbeBridge.token }
			: {}),
		onThreadEvent: (evt) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("rts:thread-event", evt);
			}
		},
		onThreadStreamStatus: (status) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("rts:thread-stream-status", status);
			}
		},
		onCampaignEvent: (evt) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("rts:campaign-event", evt);
			}
		},
		onCampaignStreamStatus: (status) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("rts:campaign-stream-status", status);
			}
		},
		onConversationEvent: (evt) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("rts:conversation-event", evt);
			}
		},
		onConversationStreamStatus: (status) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send("rts:conversation-stream-status", status);
			}
		},
	});
	try {
		await kernelHost.start();
		const bootPrefs = readPreferences(prefsFile);
		const bootRuntimePayload = {
			visionBridgeEnabled: Boolean(bootPrefs.visionBridgeEnabled),
			visionProviderId: bootPrefs.visionProviderId || null,
			visionModelId: bootPrefs.visionModelId || null,
			includeUserLocalEcosystem: Boolean(bootPrefs.includeUserLocalEcosystem),
			defaultRedProviderId: bootPrefs.defaultRedProviderId || null,
			defaultRedModelId: bootPrefs.defaultRedModelId || null,
			defaultRedThinkingLevel: bootPrefs.defaultRedThinkingLevel,
			redBlueAutoConverge: Boolean(bootPrefs.redBlueAutoConverge),
			redBlueFocusAreas: bootPrefs.redBlueFocusAreas,
		};
		if (typeof bootPrefs.maxConcurrentSubagents === "number") {
			bootRuntimePayload.maxConcurrentSubagents = bootPrefs.maxConcurrentSubagents;
		}
		if (
			bootPrefs.interactionStyle === "claude" ||
			bootPrefs.interactionStyle === "warm" ||
			bootPrefs.interactionStyle === "concise"
		) {
			bootRuntimePayload.interactionStyle = bootPrefs.interactionStyle;
		}
		if (Object.keys(bootRuntimePayload).length > 0) {
			await kernelHost
				.request("POST", "/v1/runtime/settings", bootRuntimePayload)
				.catch(() => {});
		}
	} catch (err) {
		kernelStartupError = err instanceof Error ? err.message : String(err);
	}

	ipcMain.handle("rts:pick-workspace-folder", async (event) => {
		assertTrustedIpcSender(event);
		if (!mainWindow) return { canceled: true };
		const result = await dialog.showOpenDialog(mainWindow, {
			title: "选择本地项目文件夹",
			properties: ["openDirectory"],
		});
		if (result.canceled || result.filePaths.length === 0) {
			return { canceled: true };
		}
		return { canceled: false, path: result.filePaths[0] };
	});

	ipcMain.handle("rts:pick-plugin-bundle", async (event, mode) => {
		assertTrustedIpcSender(event);
		if (!mainWindow) return { canceled: true };
		const isZip = mode === "zip";
		const result = await dialog.showOpenDialog(mainWindow, {
			title: isZip ? "选择插件 ZIP 压缩包" : "选择本地插件目录 / Git 仓库",
			properties: isZip ? ["openFile"] : ["openDirectory"],
			...(isZip ? { filters: [{ name: "插件包 (*.zip)", extensions: ["zip"] }] } : {}),
		});
		if (result.canceled || result.filePaths.length === 0) {
			return { canceled: true };
		}
		return { canceled: false, path: result.filePaths[0] };
	});

	ipcMain.handle("rts:get-app-info", (event) => {
		assertTrustedIpcSender(event);
		const kernelHealth = kernelHost?.kernelHealth ?? null;
		return {
			version: releaseIdentity.version,
			commit: releaseIdentity.commit,
			packaged: releaseIdentity.packaged,
			electronVersion: process.versions.electron || "",
			electronMajor: kernelHealth?.electronMajor ?? releaseIdentity.electronMajor,
			kernelNodeMajor: kernelHealth?.kernelNodeMajor ?? releaseIdentity.kernelNodeMajor,
			artifactDigest: releaseIdentity.artifactDigest,
			kernelHealth,
			platform: process.platform,
			dataDir,
			preferences: readPreferences(prefsFile),
			vaultSummary: listVaultSummary(vaultFile),
			startupError: kernelStartupError,
			syncWarnings: kernelHost?.syncWarnings ?? [],
		};
	});

	ipcMain.handle("rts:set-window-theme", (event, theme) => {
		assertTrustedIpcSender(event);
		const normalized = theme === "light" ? "light" : "dark";
		writePreferences(prefsFile, { theme: normalized });
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.setTitleBarOverlay?.(themeOverlayColors(normalized));
		}
		return { theme: normalized };
	});

	let prefWriteQueue = Promise.resolve();
	ipcMain.handle("rts:save-preferences", (event, patch) => {
		assertTrustedIpcSender(event);
		const run = prefWriteQueue.then(async () => {
			const saved = writePreferences(prefsFile, patch);
			let runtimeSyncWarning;
			const runtimeSyncPayload = {};
			if (typeof patch?.maxConcurrentSubagents === "number") {
				runtimeSyncPayload.maxConcurrentSubagents = saved.maxConcurrentSubagents;
			}
			if (
				patch?.interactionStyle === "claude" ||
				patch?.interactionStyle === "warm" ||
				patch?.interactionStyle === "concise"
			) {
				runtimeSyncPayload.interactionStyle = saved.interactionStyle;
			}
			if (patch && typeof patch === "object") {
				if ("defaultRedProviderId" in patch || "defaultRedModelId" in patch) {
					runtimeSyncPayload.defaultRedProviderId = saved.defaultRedProviderId || null;
					runtimeSyncPayload.defaultRedModelId = saved.defaultRedModelId || null;
				}
				if ("defaultRedThinkingLevel" in patch) {
					runtimeSyncPayload.defaultRedThinkingLevel = saved.defaultRedThinkingLevel;
				}
				if ("visionBridgeEnabled" in patch) {
					runtimeSyncPayload.visionBridgeEnabled = saved.visionBridgeEnabled;
				}
				if ("visionProviderId" in patch || "visionModelId" in patch) {
					runtimeSyncPayload.visionProviderId = saved.visionProviderId || null;
					runtimeSyncPayload.visionModelId = saved.visionModelId || null;
				}
				if ("includeUserLocalEcosystem" in patch) {
					runtimeSyncPayload.includeUserLocalEcosystem = saved.includeUserLocalEcosystem;
				}
				if ("redBlueAutoConverge" in patch) {
					runtimeSyncPayload.redBlueAutoConverge = saved.redBlueAutoConverge;
				}
				if ("redBlueFocusAreas" in patch) {
					runtimeSyncPayload.redBlueFocusAreas = saved.redBlueFocusAreas;
				}
			}
			if (Object.keys(runtimeSyncPayload).length > 0) {
				if (!kernelHost || kernelStartupError) {
					runtimeSyncWarning = "本地已保存运行配置，但运行时内核尚未就绪，重启后生效";
				} else {
					try {
						await kernelHost.request("POST", "/v1/runtime/settings", runtimeSyncPayload);
					} catch (err) {
						runtimeSyncWarning = `本地已保存运行配置，但实时同步内核失败：${err instanceof Error ? err.message : String(err)}`;
					}
				}
			}
			return runtimeSyncWarning ? { ...saved, runtimeSyncWarning } : saved;
		});
		prefWriteQueue = run.catch(() => {});
		return run;
	});

	ipcMain.handle("rts:mutate-preferences", (event, operation) => {
		assertTrustedIpcSender(event);
		const run = prefWriteQueue.then(() => applyPreferenceOperation(prefsFile, operation));
		prefWriteQueue = run.catch(() => {});
		return run;
	});

const SAFE_DIRECT_OPEN_EXTS = new Set([
	".html",
	".htm",
	".svg",
	".png",
	".jpg",
	".jpeg",
	".webp",
	".gif",
	".pdf",
	".md",
	".txt",
	".json",
	".csv",
	".css",
	".xml",
	".yaml",
	".yml",
	".toml",
	".log",
]);

function normalizeLocalCandidate(rawInput) {
	const trimmed = String(rawInput ?? "").trim();
	if (!trimmed) {
		throw new Error("File path must not be empty");
	}
	if (/^file:/i.test(trimmed)) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			return trimmed.replace(/^file:\/+/i, "");
		}
	}
	return trimmed;
}

function isWithinAnyRoot(targetPath, roots) {
	const cmpTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
	for (const root of roots) {
		const cmpRoot = process.platform === "win32" ? root.toLowerCase() : root;
		const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : `${cmpRoot}${path.sep}`;
		if (cmpTarget === cmpRoot || cmpTarget.startsWith(prefix)) {
			return true;
		}
	}
	return false;
}

async function resolveConfinedLocalPath(rawPath, threadId, campaignId) {
	if (!kernelHost || kernelStartupError) {
		throw new Error("Local kernel is not running");
	}
	const hasThread = typeof threadId === "string" && threadId.trim().length > 0;
	const hasCampaign = typeof campaignId === "string" && campaignId.trim().length > 0;
	if (!hasThread && !hasCampaign) {
		throw new Error("A valid threadId or campaignId is required to access workspace files");
	}
	const candidate = normalizeLocalCandidate(rawPath);
	if (candidate.includes("\0") || candidate.startsWith("\\\\") || candidate.startsWith("//")) {
		throw new Error("Network UNC or malformed paths are rejected");
	}

	let baseWorkingDir;
	const candidateRoots = [];
	if (hasCampaign) {
		const snap = await kernelHost.request("GET", `/v1/campaigns/${encodeURIComponent(campaignId.trim())}`);
		const campaign = snap?.campaign;
		if (!campaign?.workspaceDir) {
			throw new Error(`Campaign not found: ${campaignId}`);
		}
		baseWorkingDir = campaign.workspaceDir;
		candidateRoots.push(path.resolve(campaign.workspaceDir));
		if (snap?.source?.kind === "mount" && snap.source.rootPath) {
			candidateRoots.push(path.resolve(snap.source.rootPath));
		}
	} else {
		const snap = await kernelHost.request("GET", `/v1/threads/${encodeURIComponent(threadId.trim())}`);
		const thread = snap?.thread;
		const workspace = snap?.workspace;
		if (!thread?.workingDir) {
			throw new Error(`Thread not found: ${threadId}`);
		}
		baseWorkingDir = thread.workingDir;
		candidateRoots.push(path.resolve(thread.workingDir));
		if (workspace?.rootPath) {
			candidateRoots.push(path.resolve(workspace.rootPath));
		}
	}

	const resolvedPath = path.isAbsolute(candidate)
		? path.resolve(candidate)
		: path.resolve(baseWorkingDir, candidate);

	// Enforce containment BEFORE touching the filesystem so out-of-scope or remote paths are never probed.
	if (!isWithinAnyRoot(resolvedPath, candidateRoots)) {
		throw new Error(`Access denied outside active thread workspace: ${resolvedPath}`);
	}

	if (!fs.existsSync(resolvedPath)) {
		throw new Error(`Target file not found: ${resolvedPath}`);
	}
	const realTarget = fs.realpathSync(resolvedPath);
	const realRoots = [];
	for (const root of candidateRoots) {
		if (fs.existsSync(root)) {
			try {
				realRoots.push(fs.realpathSync(root));
			} catch {
				// ignore
			}
		}
	}
	if (!isWithinAnyRoot(realTarget, realRoots)) {
		throw new Error(`Symlink/junction escape denied outside active thread workspace: ${resolvedPath}`);
	}
	return realTarget;
}

	ipcMain.handle("rts:open-external", (event, rawUrl) => {
		assertTrustedIpcSender(event);
		const url = String(rawUrl ?? "").trim();
		if (!/^https?:\/\//i.test(url)) {
			throw new Error("Only http:// and https:// URLs are allowed");
		}
		return shell.openExternal(url);
	});

	ipcMain.handle("rts:open-local-file", async (event, payload) => {
		assertTrustedIpcSender(event);
		const rawPath = typeof payload === "string" ? payload : payload?.path;
		const threadId = typeof payload === "object" && payload !== null ? payload.threadId : undefined;
		const campaignId = typeof payload === "object" && payload !== null ? payload.campaignId : undefined;
		const realTarget = await resolveConfinedLocalPath(rawPath, threadId, campaignId);
		const stat = fs.statSync(realTarget);
		if (!stat.isFile()) {
			throw new Error("Only files can be opened directly; use reveal in folder for directories");
		}
		const ext = path.extname(realTarget).toLowerCase();
		if (!SAFE_DIRECT_OPEN_EXTS.has(ext)) {
			throw new Error(
				`为安全起见，不支持直接调用系统打开 "${ext || "(无后缀)"}" 类型文件；请点击「打开文件夹」在资源管理器中查看。`,
			);
		}
		const errMsg = await shell.openPath(realTarget);
		if (errMsg) {
			throw new Error(errMsg);
		}
		return { ok: true, path: realTarget };
	});

	ipcMain.handle("rts:reveal-in-explorer", async (event, payload) => {
		assertTrustedIpcSender(event);
		const rawPath = typeof payload === "string" ? payload : payload?.path;
		const threadId = typeof payload === "object" && payload !== null ? payload.threadId : undefined;
		const campaignId = typeof payload === "object" && payload !== null ? payload.campaignId : undefined;
		const realTarget = await resolveConfinedLocalPath(rawPath, threadId, campaignId);
		shell.showItemInFolder(realTarget);
		return { ok: true, path: realTarget };
	});

	ipcMain.handle("rts:open-folder", async (event, target) => {
		assertTrustedIpcSender(event);
		if (!target || typeof target !== "object") {
			throw new Error("Invalid folder target");
		}
		let candidateDir;
		if (target.kind === "dataDir") {
			candidateDir = dataDir;
		} else if (
			target.kind === "workspace" &&
			typeof target.workspaceId === "string" &&
			target.workspaceId.trim()
		) {
			if (!kernelHost || kernelStartupError) {
				throw new Error("Local kernel is not running");
			}
			const res = await kernelHost.request("GET", "/v1/workspaces");
			const found = Array.isArray(res?.workspaces)
				? res.workspaces.find((w) => w.workspaceId === target.workspaceId)
				: undefined;
			if (!found?.rootPath) {
				throw new Error(`Workspace not found: ${target.workspaceId}`);
			}
			candidateDir = found.rootPath;
		} else {
			throw new Error("Unsupported folder target");
		}
		const resolvedDir = path.resolve(candidateDir);
		if (!fs.existsSync(resolvedDir)) {
			throw new Error(`Target folder not found: ${resolvedDir}`);
		}
		const realDir = fs.realpathSync(resolvedDir);
		if (!fs.statSync(realDir).isDirectory()) {
			throw new Error(`Target path is not a directory: ${realDir}`);
		}
		const errMsg = await shell.openPath(realDir);
		if (errMsg) {
			throw new Error(errMsg);
		}
		return { ok: true, path: realDir };
	});

	ipcMain.handle("rts:kernel-api", async (event, { method, reqPath, body }) => {
		assertTrustedIpcSender(event);
		if (kernelStartupError) {
			return { __rtsError: true, status: 503, message: `本地内核启动失败：${kernelStartupError}` };
		}
		const m = String(method ?? "GET").toUpperCase();
		if (m !== "GET" && m !== "POST" && m !== "DELETE") {
			return { __rtsError: true, status: 400, message: `Unsupported HTTP method: ${m}` };
		}
		const p = String(reqPath ?? "");
		if (!isAllowedKernelRoute(m, p)) {
			return { __rtsError: true, status: 403, message: `Blocked IPC API route: ${m} ${p}` };
		}
		try {
			return await kernelHost.request(m, p, body);
		} catch (err) {
			return {
				__rtsError: true,
				status: typeof err?.status === "number" ? err.status : 500,
				message: err instanceof Error ? err.message : String(err),
				payload: err?.payload,
			};
		}
	});

	const SAFE_THREAD_SEG_RE = /^[A-Za-z0-9._-]+$/;
	const MAX_IPC_ATTACHMENT_BYTES = 6 * 1024 * 1024;
	const IMAGE_EXT_MIME_MAP = {
		".png": "image/png",
		".jpg": "image/jpeg",
		".jpeg": "image/jpeg",
		".webp": "image/webp",
	};

	const toIpcError = (err) => ({
		__rtsError: true,
		status: typeof err?.status === "number" ? err.status : 500,
		message: err instanceof Error ? err.message : String(err),
		payload: err?.payload,
	});

	ipcMain.handle("rts:upload-thread-attachment", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (!kernelHost || kernelStartupError) {
			return { __rtsError: true, status: 503, message: `本地内核尚未就绪：${kernelStartupError || "starting"}` };
		}
		const threadId = String(payload?.threadId ?? "").trim();
		if (!threadId || !SAFE_THREAD_SEG_RE.test(threadId)) {
			return { __rtsError: true, status: 400, message: "Invalid threadId" };
		}
		const rawBytes = payload?.bytes;
		let buf;
		if (Buffer.isBuffer(rawBytes)) {
			buf = rawBytes;
		} else if (rawBytes instanceof Uint8Array || ArrayBuffer.isView(rawBytes)) {
			buf = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
		} else if (rawBytes instanceof ArrayBuffer) {
			buf = Buffer.from(rawBytes);
		} else {
			return { __rtsError: true, status: 400, message: "Attachment bytes must be binary data" };
		}
		if (buf.length > MAX_IPC_ATTACHMENT_BYTES) {
			return {
				__rtsError: true,
				status: 413,
				message: "图片文件超过 5 MB 大小上限。",
				payload: { code: "image_too_large" },
			};
		}
		const headers = {
			"Content-Type": typeof payload?.mimeType === "string" && payload.mimeType.trim()
				? payload.mimeType.trim()
				: "application/octet-stream",
		};
		if (typeof payload?.originalName === "string" && payload.originalName.trim()) {
			headers["X-RTS-Attachment-Name"] = encodeURIComponent(path.basename(payload.originalName.trim()).slice(0, 120));
		}
		try {
			return await kernelHost.uploadBinary(
				`/v1/threads/${encodeURIComponent(threadId)}/attachments`,
				buf,
				headers,
			);
		} catch (err) {
			return toIpcError(err);
		}
	});

	ipcMain.handle("rts:pick-and-upload-thread-images", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (!mainWindow) {
			return { canceled: true, attachments: [], errors: [] };
		}
		if (!kernelHost || kernelStartupError) {
			return { __rtsError: true, status: 503, message: `本地内核尚未就绪：${kernelStartupError || "starting"}` };
		}
		const threadId = String(payload?.threadId ?? "").trim();
		if (!threadId || !SAFE_THREAD_SEG_RE.test(threadId)) {
			return { __rtsError: true, status: 400, message: "Invalid threadId" };
		}
		const maxCount = Math.min(4, Math.max(1, Number(payload?.maxCount ?? 4) || 4));
		const result = await dialog.showOpenDialog(mainWindow, {
			title: "选择图片附件（PNG / JPEG / WebP，单张 ≤ 5 MB）",
			properties: ["openFile", "multiSelections"],
			filters: [{ name: "图片文件 (*.png, *.jpg, *.jpeg, *.webp)", extensions: ["png", "jpg", "jpeg", "webp"] }],
		});
		if (result.canceled || result.filePaths.length === 0) {
			return { canceled: true, attachments: [], errors: [] };
		}

		const errors = [];
		const attachments = [];
		const selected = result.filePaths.slice(0, maxCount);
		if (result.filePaths.length > maxCount) {
			errors.push(`本轮最多可再附带 ${maxCount} 张图片，已自动忽略多余文件。`);
		}

		for (const filePath of selected) {
			const base = path.basename(filePath);
			try {
				const st = fs.statSync(filePath);
				if (!st.isFile()) {
					errors.push(`${base}：目标不是有效文件。`);
					continue;
				}
				if (st.size > 5 * 1024 * 1024) {
					errors.push(`${base}：文件大小（${(st.size / (1024 * 1024)).toFixed(1)} MB）超过 5 MB 上限。`);
					continue;
				}
				const buf = fs.readFileSync(filePath);
				const ext = path.extname(filePath).toLowerCase();
				const headers = {
					"Content-Type": IMAGE_EXT_MIME_MAP[ext] || "application/octet-stream",
					"X-RTS-Attachment-Name": encodeURIComponent(base.slice(0, 120)),
				};
				const res = await kernelHost.uploadBinary(
					`/v1/threads/${encodeURIComponent(threadId)}/attachments`,
					buf,
					headers,
				);
				if (res?.attachment) {
					attachments.push(res.attachment);
				}
			} catch (err) {
				errors.push(`${base}：${err instanceof Error ? err.message : String(err)}`);
			}
		}
		return { canceled: false, attachments, errors };
	});

	ipcMain.handle("rts:get-thread-attachment", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (!kernelHost || kernelStartupError) {
			return { __rtsError: true, status: 503, message: `本地内核尚未就绪：${kernelStartupError || "starting"}` };
		}
		const threadId = String(payload?.threadId ?? "").trim();
		const attachmentId = String(payload?.attachmentId ?? "").trim();
		if (!threadId || !SAFE_THREAD_SEG_RE.test(threadId) || !attachmentId || !SAFE_THREAD_SEG_RE.test(attachmentId)) {
			return { __rtsError: true, status: 400, message: "Invalid threadId or attachmentId" };
		}
		try {
			const res = await kernelHost.fetchBinary(
				`/v1/threads/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(attachmentId)}`,
			);
			return { bytes: new Uint8Array(res.bytes), mimeType: res.mimeType };
		} catch (err) {
			return toIpcError(err);
		}
	});

	ipcMain.handle("rts:delete-thread-attachment", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (!kernelHost || kernelStartupError) {
			return { __rtsError: true, status: 503, message: `本地内核尚未就绪：${kernelStartupError || "starting"}` };
		}
		const threadId = String(payload?.threadId ?? "").trim();
		const attachmentId = String(payload?.attachmentId ?? "").trim();
		if (!threadId || !SAFE_THREAD_SEG_RE.test(threadId) || !attachmentId || !SAFE_THREAD_SEG_RE.test(attachmentId)) {
			return { __rtsError: true, status: 400, message: "Invalid threadId or attachmentId" };
		}
		try {
			return await kernelHost.request(
				"DELETE",
				`/v1/threads/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(attachmentId)}`,
			);
		} catch (err) {
			return toIpcError(err);
		}
	});

	ipcMain.handle("rts:read-evidence-image", async (event, rawPath) => {
		assertTrustedIpcSender(event);
		if (typeof rawPath !== "string" || !rawPath.trim()) {
			return { ok: false, error: "Invalid image path" };
		}
		try {
			const baseEvidenceDir = path.join(path.resolve(dataDir), "runtime-evidence");
			if (!fs.existsSync(baseEvidenceDir)) {
				return { ok: false, error: "Runtime evidence directory not found" };
			}
			const realEvidenceRoot = fs.realpathSync(baseEvidenceDir);
			const realTarget = fs.realpathSync(path.resolve(rawPath.trim()));
			if (!isPathInsideDir(realTarget, realEvidenceRoot)) {
				return { ok: false, error: "Access denied outside runtime-evidence directory" };
			}
			const stat = fs.statSync(realTarget);
			if (!stat.isFile() || stat.size <= 0 || stat.size > 8 * 1024 * 1024) {
				return { ok: false, error: "Evidence image missing or exceeds 8 MB limit" };
			}
			const buf = fs.readFileSync(realTarget);
			let mimeType = "";
			if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
				mimeType = "image/png";
			} else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
				mimeType = "image/jpeg";
			} else if (
				buf.length >= 12 &&
				buf.subarray(0, 4).toString("ascii") === "RIFF" &&
				buf.subarray(8, 12).toString("ascii") === "WEBP"
			) {
				mimeType = "image/webp";
			} else {
				return { ok: false, error: "Unsupported evidence image format" };
			}
			return {
				ok: true,
				mimeType,
				dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
			};
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});

	ipcMain.handle("rts:save-provider-key", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (kernelStartupError) {
			throw new Error(`本地内核尚未就绪：${kernelStartupError}`);
		}
		const vaultSnapshot = readVaultRawSnapshot(vaultFile);
		let summary = saveProviderSecret(vaultFile, payload);
		try {
			const effectiveApiKey =
				typeof payload.apiKey === "string" && payload.apiKey.trim()
					? payload.apiKey.trim()
					: getDecryptedProviderKey(vaultFile, payload.providerId);
			await kernelHost.request("POST", "/v1/providers/keys", {
				providerId: payload.providerId,
				apiKey: effectiveApiKey,
				name: payload.name,
				baseUrl: payload.baseUrl,
				modelId: payload.modelId,
				reasoning: payload.reasoning,
				supportsImages: Boolean(payload.supportsImages),
			});
			const registry = await kernelHost.request("GET", "/v1/registry");
			if (payload?.discoverModels === true && effectiveApiKey) {
				const effectiveBaseUrl =
					(typeof payload.baseUrl === "string" && payload.baseUrl.trim()) ||
					BUILTIN_DEFAULT_URLS[payload.providerId];
				if (effectiveBaseUrl) {
					const disc = await discoverProviderModels({
						providerId: payload.providerId,
						apiKey: effectiveApiKey,
						baseUrl: effectiveBaseUrl,
						timeoutMs: 4500,
					});
					if (disc.ok && disc.models.length > 0) {
						summary = saveProviderDiscoveredModels(vaultFile, payload.providerId, disc.models, disc.fetchedAt);
					}
					return {
						vaultSummary: summary,
						registry,
						discoveredCount: disc.ok ? disc.models.length : 0,
						...(disc.ok ? {} : { discoveryError: disc.error }),
					};
				}
			}
			return { vaultSummary: summary, registry };
		} catch (err) {
			restoreVaultSnapshot(vaultFile, vaultSnapshot);
			throw err;
		}
	});

	ipcMain.handle("rts:fetch-provider-models", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (payload?.allConfigured) {
			const { entries } = loadDecryptedProviders(vaultFile);
			const targets = [];
			const seen = new Set();
			for (const entry of entries) {
				if (!entry.apiKey) continue;
				const effectiveUrl = entry.baseUrl || BUILTIN_DEFAULT_URLS[entry.providerId];
				if (!effectiveUrl) continue;
				seen.add(entry.providerId);
				targets.push({ providerId: entry.providerId, apiKey: entry.apiKey, baseUrl: effectiveUrl });
			}
			for (const [pid, envVar] of Object.entries(BUILTIN_ENV_VARS)) {
				if (seen.has(pid)) continue;
				const envKey = process.env[envVar]?.trim();
				if (envKey && BUILTIN_DEFAULT_URLS[pid]) {
					seen.add(pid);
					targets.push({ providerId: pid, apiKey: envKey, baseUrl: BUILTIN_DEFAULT_URLS[pid] });
				}
			}
			if (targets.length === 0) {
				return {
					ok: false,
					totalModels: 0,
					results: [],
					error: "尚未配置任何可用的 API 密钥，请先在「模型与密钥库」中保存密钥",
					vaultSummary: listVaultSummary(vaultFile),
				};
			}
			const results = await Promise.all(
				targets.map(async (t) => {
					const disc = await discoverProviderModels({
						providerId: t.providerId,
						apiKey: t.apiKey,
						baseUrl: t.baseUrl,
						timeoutMs: 6000,
					});
					if (disc.ok && disc.models.length > 0) {
						saveProviderDiscoveredModels(vaultFile, t.providerId, disc.models, disc.fetchedAt);
					}
					return {
						providerId: t.providerId,
						ok: disc.ok,
						count: disc.models.length,
						...(disc.error ? { error: disc.error } : {}),
					};
				}),
			);
			const succeeded = results.filter((r) => r.ok);
			const totalModels = succeeded.reduce((acc, r) => acc + r.count, 0);
			return {
				ok: succeeded.length > 0,
				totalModels,
				results,
				...(succeeded.length === 0
					? { error: results.map((r) => `${r.providerId}: ${r.error || "失败"}`).join("；") }
					: {}),
				vaultSummary: listVaultSummary(vaultFile),
			};
		}

		const pid = String(payload?.providerId ?? "").trim();
		if (!pid) {
			return {
				ok: false,
				models: [],
				error: "providerId is required",
				vaultSummary: listVaultSummary(vaultFile),
			};
		}
		const { entries } = loadDecryptedProviders(vaultFile);
		const existing = entries.find((e) => e.providerId === pid);
		const envVar = BUILTIN_ENV_VARS[pid];
		const envKey = envVar ? process.env[envVar]?.trim() : undefined;
		const explicitKey = typeof payload?.apiKey === "string" && payload.apiKey.trim() ? payload.apiKey.trim() : undefined;
		const apiKey = explicitKey || existing?.apiKey || envKey;
		const explicitUrl = typeof payload?.baseUrl === "string" && payload.baseUrl.trim() ? payload.baseUrl.trim() : undefined;
		const baseUrl = explicitUrl || existing?.baseUrl || BUILTIN_DEFAULT_URLS[pid];

		if (!apiKey || !baseUrl) {
			return {
				ok: false,
				providerId: pid,
				models: [],
				error: !apiKey ? "请先填入并保存有效的 API 密钥" : "缺少接口 Base URL 地址",
				vaultSummary: listVaultSummary(vaultFile),
			};
		}

		const disc = await discoverProviderModels({
			providerId: pid,
			apiKey,
			baseUrl,
			timeoutMs: 8000,
		});
		let nextSummary = listVaultSummary(vaultFile);
		const canPersist = payload?.persist !== false && Boolean(existing || envKey);
		if (disc.ok && disc.models.length > 0 && canPersist) {
			nextSummary = saveProviderDiscoveredModels(vaultFile, pid, disc.models, disc.fetchedAt);
		}
		return {
			ok: disc.ok,
			providerId: pid,
			models: disc.models,
			...(disc.fetchedAt ? { fetchedAt: disc.fetchedAt } : {}),
			...(disc.error ? { error: disc.error } : {}),
			vaultSummary: nextSummary,
		};
	});

	ipcMain.handle("rts:delete-provider-key", async (event, providerId) => {
		assertTrustedIpcSender(event);
		if (kernelStartupError) {
			throw new Error(`本地内核尚未就绪：${kernelStartupError}`);
		}
		const vaultSnapshot = readVaultRawSnapshot(vaultFile);
		const summary = deleteProviderSecret(vaultFile, providerId);
		try {
			await kernelHost.request("DELETE", `/v1/providers/keys/${encodeURIComponent(String(providerId ?? ""))}`);
			const registry = await kernelHost.request("GET", "/v1/registry");
			return { vaultSummary: summary, registry };
		} catch (err) {
			restoreVaultSnapshot(vaultFile, vaultSnapshot);
			throw err;
		}
	});

	ipcMain.handle("rts:get-vault-summary", (event) => {
		assertTrustedIpcSender(event);
		return listVaultSummary(vaultFile);
	});

	ipcMain.handle("rts:resync-vault-keys", async (event) => {
		assertTrustedIpcSender(event);
		if (!kernelHost || kernelStartupError) {
			throw new Error(`本地内核尚未就绪：${kernelStartupError || "starting"}`);
		}
		await kernelHost.syncVaultToKernel();
		const registry = await kernelHost.request("GET", "/v1/registry");
		return {
			vaultSummary: listVaultSummary(vaultFile),
			registry,
			syncWarnings: kernelHost.syncWarnings ?? [],
		};
	});

	ipcMain.handle("rts:subscribe-thread", (event, threadIdOrPayload, maybeAfterSeq) => {
		assertTrustedIpcSender(event);
		const threadId =
			threadIdOrPayload && typeof threadIdOrPayload === "object"
				? String(threadIdOrPayload.threadId ?? "")
				: String(threadIdOrPayload ?? "");
		const rawAfter =
			threadIdOrPayload && typeof threadIdOrPayload === "object" ? threadIdOrPayload.afterSeq : maybeAfterSeq;
		const afterSeq =
			typeof rawAfter === "number" && Number.isFinite(rawAfter) && rawAfter >= 0
				? Math.floor(rawAfter)
				: undefined;
		kernelHost?.subscribeThread(threadId, afterSeq);
		return { ok: true };
	});

	ipcMain.handle("rts:unsubscribe-thread", (event) => {
		assertTrustedIpcSender(event);
		kernelHost?.unsubscribeThread();
		return { ok: true };
	});

	ipcMain.handle("rts:subscribe-campaign", (event, campaignIdOrPayload, maybeAfterSeq) => {
		assertTrustedIpcSender(event);
		const campaignId =
			campaignIdOrPayload && typeof campaignIdOrPayload === "object"
				? String(campaignIdOrPayload.campaignId ?? "")
				: String(campaignIdOrPayload ?? "");
		const rawAfter =
			campaignIdOrPayload && typeof campaignIdOrPayload === "object" ? campaignIdOrPayload.afterSeq : maybeAfterSeq;
		const afterSeq =
			typeof rawAfter === "number" && Number.isFinite(rawAfter) && rawAfter >= 0
				? Math.floor(rawAfter)
				: undefined;
		kernelHost?.subscribeCampaign(campaignId, afterSeq);
		return { ok: true };
	});

	ipcMain.handle("rts:unsubscribe-campaign", (event) => {
		assertTrustedIpcSender(event);
		kernelHost?.unsubscribeCampaign();
		return { ok: true };
	});

	ipcMain.handle("rts:subscribe-conversation", (event, conversationIdOrPayload, maybeAfterSeq) => {
		assertTrustedIpcSender(event);
		const conversationId =
			conversationIdOrPayload && typeof conversationIdOrPayload === "object"
				? String(conversationIdOrPayload.conversationId ?? "")
				: String(conversationIdOrPayload ?? "");
		const rawAfter =
			conversationIdOrPayload && typeof conversationIdOrPayload === "object"
				? conversationIdOrPayload.afterSeq
				: maybeAfterSeq;
		const afterSeq =
			typeof rawAfter === "number" && Number.isFinite(rawAfter) && rawAfter >= 0
				? Math.floor(rawAfter)
				: undefined;
		kernelHost?.subscribeConversation(conversationId, afterSeq);
		return { ok: true };
	});

	ipcMain.handle("rts:unsubscribe-conversation", (event) => {
		assertTrustedIpcSender(event);
		kernelHost?.unsubscribeConversation();
		return { ok: true };
	});

	ipcMain.handle("campaign:rollback-preview", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (!kernelHost) {
			throw new Error("Kernel host unavailable");
		}
		const campaignId = String(payload?.campaignId ?? "");
		return await kernelHost.previewCampaignRollback(campaignId, payload?.firstRevisionId);
	});

	ipcMain.handle("campaign:rollback", async (event, payload) => {
		assertTrustedIpcSender(event);
		if (!kernelHost) {
			throw new Error("Kernel host unavailable");
		}
		const campaignId = String(payload?.campaignId ?? "");
		const previewId = String(payload?.previewId ?? "");
		const operationId = typeof payload?.operationId === "string" ? payload.operationId : undefined;
		return await kernelHost.rollbackCampaign(campaignId, previewId, operationId);
	});

	const win = createWindow();
	if (cli.smokeCaptureDir) {
		win.once("ready-to-show", () => {
			win.showInactive();
		});
		win.webContents.once("did-finish-load", () => {
			void runSmokeCapture(win, cli.smokeCaptureDir);
		});
	}
});

let quitting = false;
app.on("before-quit", (event) => {
	if (quitting) return;
	quitting = true;
	event.preventDefault();
	void (async () => {
		await runtimeProbeBridge?.close().catch(() => {});
		await kernelHost?.stop();
		app.exit(0);
	})();
});

app.on("window-all-closed", () => {
	if (cli.probeSelftestDir || cli.smokeCaptureDir) {
		return;
	}
	if (process.platform !== "darwin") {
		app.quit();
	}
});
