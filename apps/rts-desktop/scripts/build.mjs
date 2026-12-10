import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");

export async function buildRenderer({
	outDir = resolve(appRoot, "dist/renderer"),
	production = process.argv.includes("--production") || process.env.RTS_BUILD_MODE === "production",
} = {}) {
	mkdirSync(outDir, { recursive: true });
	if (production) {
		rmSync(resolve(outDir, "app.js.map"), { force: true });
		rmSync(resolve(outDir, "app.css.map"), { force: true });
	}
	await build({
		entryPoints: [resolve(appRoot, "src/renderer/main.tsx")],
		bundle: true,
		format: "iife",
		platform: "browser",
		jsx: "automatic",
		target: ["es2022"],
		sourcemap: !production,
		minify: production,
		outfile: resolve(outDir, "app.js"),
		loader: {
			".css": "css",
		},
		define: {
			"process.env.NODE_ENV": production ? '"production"' : '"development"',
		},
	});
	copyFileSync(resolve(appRoot, "public/index.html"), resolve(outDir, "index.html"));
	console.log(`[rts-desktop] Built renderer bundle into ${outDir}`);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
	await buildRenderer();
}
