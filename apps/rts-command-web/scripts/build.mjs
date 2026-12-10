import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "..");
const outDir = resolve(appRoot, "dist/web");

mkdirSync(outDir, { recursive: true });

await build({
	entryPoints: [resolve(appRoot, "src/client/main.tsx")],
	bundle: true,
	format: "esm",
	platform: "browser",
	jsx: "automatic",
	target: ["es2022"],
	sourcemap: true,
	minify: false,
	outfile: resolve(outDir, "app.js"),
	loader: {
		".css": "css",
	},
	define: {
		"process.env.NODE_ENV": '"development"',
	},
});

copyFileSync(resolve(appRoot, "public/index.html"), resolve(outDir, "index.html"));
console.log(`[rts-command-web] Built frontend bundle into ${outDir}`);
