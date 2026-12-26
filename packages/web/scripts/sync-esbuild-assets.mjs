// Generates packages/web/public/preview-builder/{builder.html,esbuild.wasm}
// from installed esbuild-wasm (gitignored, never commits 11MB binaries).
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, "..");
const outDir = join(webRoot, "public", "preview-builder");

let nodeModulesPath = join(webRoot, "node_modules");
if (!existsSync(join(nodeModulesPath, "esbuild-wasm"))) {
  nodeModulesPath = join(webRoot, "..", "..", "node_modules");
}

const wasmSrc = join(nodeModulesPath, "esbuild-wasm", "esbuild.wasm");
const browserJsSrc = join(nodeModulesPath, "esbuild-wasm", "lib", "browser.js");
const templateSrc = join(here, "builder-template.html");

if (!existsSync(wasmSrc) || !existsSync(browserJsSrc)) {
  console.warn("[web-preview-builder] esbuild-wasm not installed, skipping asset sync");
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });
copyFileSync(wasmSrc, join(outDir, "esbuild.wasm"));

const template = readFileSync(templateSrc, "utf8");
const browserJs = readFileSync(browserJsSrc, "utf8");
if (!template.includes("{{ESBUILD_BROWSER_JS}}")) {
  console.error("[web-preview-builder] template missing {{ESBUILD_BROWSER_JS}}");
  process.exit(1);
}

writeFileSync(
  join(outDir, "builder.html"),
  template.replace(/\{\{ESBUILD_BROWSER_JS\}\}/g, () => browserJs)
);
console.log("[web-preview-builder] synced builder.html + esbuild.wasm");
