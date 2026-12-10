import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRtsKernelRuntime, startControlPlaneServer } from "@rts/kernel";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");

function loadReleaseInfo() {
	const candidates = [
		process.env.RTS_RELEASE_MANIFEST_PATH?.trim() || "",
		resolve(appRoot, "..", "..", "release-manifest.json"),
		resolve(appRoot, "release-manifest.json"),
	].filter(Boolean);
	for (const candidate of candidates) {
		try {
			if (!existsSync(candidate)) continue;
			const manifest = JSON.parse(readFileSync(candidate, "utf8"));
			return {
				version: typeof manifest.version === "string" && manifest.version.trim() ? manifest.version.trim() : "0.1.0-beta.1",
				...(typeof manifest.commit === "string" && manifest.commit.trim() ? { commit: manifest.commit.trim() } : {}),
				...(typeof manifest.electronMajor === "number" ? { electronMajor: manifest.electronMajor } : {}),
				...(typeof manifest.kernelNodeMajor === "number" ? { kernelNodeMajor: manifest.kernelNodeMajor } : {}),
				...(typeof manifest.artifactDigest === "string" && manifest.artifactDigest.trim()
					? { artifactDigest: manifest.artifactDigest.trim() }
					: {}),
				packaged: true,
			};
		} catch {
			// Fall back to next candidate or package.json.
		}
	}
	try {
		const pkg = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8"));
		return {
			version: typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.1.0-beta.1",
			packaged: false,
		};
	} catch {
		return { version: "0.1.0-beta.1", packaged: false };
	}
}

function parseArgs(argv) {
	let dataDir = process.env.LOCALAPPDATA
		? join(process.env.LOCALAPPDATA, "RTS-Agent-OS", "data")
		: join(homedir(), ".rts-agent-os", "data");

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--data-dir" && argv[i + 1]) {
			dataDir = resolve(argv[i + 1]);
			i += 1;
		}
	}
	return { dataDir };
}

const { dataDir } = parseArgs(process.argv.slice(2));
const authToken = process.env.RTS_DESKTOP_TOKEN?.trim() || undefined;
const rawRetention = Number(process.env.RTS_EVENT_RETENTION_CAP ?? "");
const eventRetentionCap = Number.isInteger(rawRetention) && rawRetention > 0 ? rawRetention : undefined;
const ecosystemUserHomeDir = process.env.RTS_ECOSYSTEM_USER_HOME?.trim() || undefined;

const runtime = createRtsKernelRuntime({
	campaignsRoot: dataDir,
	...(eventRetentionCap !== undefined ? { eventRetentionCap } : {}),
	...(ecosystemUserHomeDir ? { ecosystemUserHomeDir } : {}),
});

const releaseInfo = loadReleaseInfo();

const serverHandle = await startControlPlaneServer(
	{
		store: runtime.store,
		publisher: runtime.publisher,
		barracks: runtime.barracks,
		keyStore: runtime.keyStore,
		coordinator: runtime.coordinator,
		campaignEventLog: runtime.campaignEventLog,
		conversationEventLog: runtime.conversationEventLog,
		threadRuntime: runtime.threadRuntime,
		decisionGate: runtime.decisionGate,
		previewManager: runtime.previewManager,
		ecosystemRegistry: runtime.ecosystemRegistry,
		ecosystemStore: runtime.ecosystemStore,
		bundlesRoot: join(dataDir, "ecosystem", "bundles"),
	},
	{
		host: "127.0.0.1",
		port: 0,
		authToken,
		releaseInfo,
	},
);

process.stdout.write(`RTS_KERNEL_READY ${serverHandle.port}\n`);

let closing = false;
async function shutdown(code = 0) {
	if (closing) return;
	closing = true;
	try {
		await serverHandle.close();
	} catch {
		// ignore close race
	}
	try {
		await runtime.close();
	} catch {
		// ignore close race
	}
	process.exit(code);
}

process.on("SIGINT", () => {
	void shutdown(0);
});
process.on("SIGTERM", () => {
	void shutdown(0);
});
process.stdin.resume();
process.stdin.on("end", () => {
	void shutdown(0);
});
