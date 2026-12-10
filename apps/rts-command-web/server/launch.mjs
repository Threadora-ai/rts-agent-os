#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRtsKernelRuntime, startControlPlaneServer } from "../../../packages/rts-kernel/dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");
const repoRoot = resolve(appRoot, "../..");

function parseArgs(argv) {
	let port = 4318;
	let host = "127.0.0.1";
	let campaignsRoot = resolve(repoRoot, "campaigns");
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--port" && argv[i + 1]) {
			port = Number(argv[++i]);
		} else if (arg === "--host" && argv[i + 1]) {
			host = argv[++i];
		} else if (arg === "--campaigns-root" && argv[i + 1]) {
			campaignsRoot = resolve(argv[++i]);
		}
	}
	return { port, host, campaignsRoot };
}

const args = parseArgs(process.argv.slice(2));
const runtime = createRtsKernelRuntime({
	campaignsRoot: args.campaignsRoot,
	defaultProviderId: "deepseek",
	defaultModelId: "deepseek-chat",
});

const serverHandle = await startControlPlaneServer(
	{
		store: runtime.store,
		publisher: runtime.publisher,
		barracks: runtime.barracks,
		keyStore: runtime.keyStore,
		coordinator: runtime.coordinator,
		decisionGate: runtime.decisionGate,
		previewManager: runtime.previewManager,
	},
	{
		host: args.host,
		port: args.port,
		webStaticDir: resolve(appRoot, "dist/web"),
	},
);

console.log(`RTS-Agent OS Desktop Console running at ${serverHandle.baseUrl}`);
console.log(`Campaign workspace root: ${args.campaignsRoot}`);

let closing = false;
async function shutdown() {
	if (closing) return;
	closing = true;
	await serverHandle.close();
	await runtime.close();
	process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
