import esbuild from "esbuild";
import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

async function copyPdfWorker() {
  const workerSource = fileURLToPath(new URL("./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url));
  const workerDest = fileURLToPath(new URL("./pdf.worker.mjs", import.meta.url));
  await copyFile(workerSource, workerDest);
}

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  target: "es2020",
  logLevel: "info",
  outfile: "main.js",
  sourcemap: production ? false : "inline",
  loader: {
    ".svg": "text"
  },
  external: [
    "obsidian",
    "electron",
    "@codemirror/state",
    "@codemirror/view",
    "@codemirror/language"
  ]
});

if (watch) {
  await copyPdfWorker();
  await ctx.watch();
  console.log("Watching for changes...");
} else {
  await ctx.rebuild();
  await copyPdfWorker();
  await ctx.dispose();
}
