// Test process hosting the desktop team's unmodified authenticated Chromium probe.
const { app, BrowserWindow, session } = require("electron");
const { startRuntimeProbeBridge } = require("../../../../apps/rts-desktop/electron/runtime-probe.cjs");
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
	const bridge = await startRuntimeProbeBridge({ dataDir: process.argv[2], BrowserWindow, session });
	process.stdout.write(JSON.stringify({ url: bridge.url, token: bridge.token }) + "\n");
	const timer = setInterval(async () => {
		if (!require("node:fs").existsSync(require("node:path").join(process.argv[2], "stop-host"))) return;
		clearInterval(timer);
		await bridge.close();
		app.quit();
	}, 100);
}).catch(error => { console.error(error); app.exit(1); });
