// ── Zero-server offline HTML preview builder (Web Geek OPFS iframe) ──
// Inlines local CSS and JS (including multi-file ES modules via importmap
// data: URLs) into a self-contained HTML string safe for <iframe sandbox="allow-scripts">.

import { isHttpUrl } from "./bareImports";
import { normalizeImport } from "./pathUtils";

export type LocalPreviewResult =
  | { ok: true; html: string; warnings: string[] }
  | { ok: false; error: string };

const LINK_CSS_RE =
  /<link\b[^>]*\brel\s*=\s*["']stylesheet["'][^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi;
const LINK_CSS_REV_RE =
  /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\brel\s*=\s*["']stylesheet["'][^>]*>/gi;
const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const ATTR_SRC_RE = /\bsrc\s*=\s*["']([^"']+)["']/i;
const ATTR_MODULE_RE = /\btype\s*=\s*["']module["']/i;
const REL_IMPORT_RE =
  /((?:import|export)\s+(?:[^"'`]*?\s+from\s+)?|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

const ERROR_OVERLAY_SCRIPT = `<script>
(function(){
  function show(msg){
    var el=document.getElementById("__pc_err");
    if(!el){
      el=document.createElement("pre");
      el.id="__pc_err";
      el.style.cssText="position:fixed;left:8px;right:8px;bottom:8px;margin:0;padding:10px 12px;background:#2b1111;color:#ff9b96;border:1px solid #f85149;border-radius:6px;font:12px/1.4 ui-monospace,monospace;white-space:pre-wrap;max-height:40vh;overflow:auto;z-index:99999;";
      (document.body||document.documentElement).appendChild(el);
    }
    el.textContent=(el.textContent?el.textContent+"\\n":"")+msg;
  }
  window.addEventListener("error",function(e){show("Runtime Error: "+(e.message||e.error));});
  window.addEventListener("unhandledrejection",function(e){show("Unhandled Rejection: "+(e.reason&&e.reason.message?e.reason.message:e.reason));});
})();
</script>`;

function normalizeMap(files: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [rawKey, value] of Object.entries(files)) {
    const clean = normalizeImport("index.html", rawKey.startsWith("/") ? rawKey : `./${rawKey}`);
    if (clean) map.set(clean, value);
  }
  return map;
}

function resolveLocalModulePath(
  fileMap: Map<string, string>,
  importer: string,
  spec: string
): string | null {
  const base = normalizeImport(importer, spec);
  if (!base) return null;
  if (fileMap.has(base)) return base;
  for (const ext of [".js", ".mjs", ".ts", ".tsx", ".jsx"]) {
    if (fileMap.has(`${base}${ext}`)) return `${base}${ext}`;
  }
  for (const idx of ["/index.js", "/index.mjs"]) {
    if (fileMap.has(`${base}${idx}`)) return `${base}${idx}`;
  }
  return null;
}

function escapeScriptClose(code: string): string {
  return code.replace(/<\/script/gi, "<\\/script");
}

function toDataJsUrl(code: string): string {
  return `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`;
}

export function buildLocalPreviewDocument(files: Record<string, string>): LocalPreviewResult {
  const fileMap = normalizeMap(files);
  const warnings: string[] = [];

  let html = fileMap.get("index.html");
  if (html === undefined) {
    const fallbackEntry = ["main.js", "index.js", "app.js", "src/main.js", "src/index.js"].find(
      (candidate) => fileMap.has(candidate)
    );
    if (!fallbackEntry) {
      return { ok: false, error: "未找到 index.html（或可执行的 main.js / app.js 入口）" };
    }
    html = `<!doctype html><html><head><meta charset="utf-8"><title>Preview</title></head><body><div id="app"></div><script type="module" src="./${fallbackEntry}"></script></body></html>`;
    warnings.push(`未找到 index.html，已自动生成以 ${fallbackEntry} 为入口的预览壳`);
  }

  const inlineCss = (match: string, href: string): string => {
    if (isHttpUrl(href) || href.startsWith("data:")) return match;
    const norm = normalizeImport("index.html", href);
    if (!norm) {
      warnings.push(`样式路径越出工作区，已跳过: ${href}`);
      return `<!-- blocked stylesheet: ${href} -->`;
    }
    const css = fileMap.get(norm);
    if (css === undefined) {
      warnings.push(`未找到样式文件: ${norm}`);
      return match;
    }
    return `<style data-pc-src="${norm}">\n${css.replace(/<\/style/gi, "<\\/style")}\n</style>`;
  };

  html = html.replace(LINK_CSS_RE, inlineCss);
  html = html.replace(LINK_CSS_REV_RE, inlineCss);

  // Build importmap for multi-file local ES modules.
  const importsMap: Record<string, string> = {};
  const processedModules = new Set<string>();

  const collectModule = (modulePath: string): string => {
    const rawCode = fileMap.get(modulePath) ?? "";
    if (processedModules.has(modulePath)) return rawCode;
    processedModules.add(modulePath);

    return rawCode.replace(REL_IMPORT_RE, (full, prefix: string, spec: string) => {
      const target = resolveLocalModulePath(fileMap, modulePath, spec);
      if (!target) {
        const attempted = normalizeImport(modulePath, spec);
        warnings.push(
          attempted === null
            ? `模块引用越出工作区，已跳过: ${spec}`
            : `未找到模块文件: ${attempted}（来自 ${modulePath}）`
        );
        return full;
      }
      const key = `pc://mod/${target}`;
      if (!(key in importsMap)) {
        const transformed = collectModule(target);
        importsMap[key] = toDataJsUrl(transformed);
      }
      return `${prefix}"${key}"`;
    });
  };

  html = html.replace(SCRIPT_TAG_RE, (full, attrs: string, inlineBody: string) => {
    const srcMatch = attrs.match(ATTR_SRC_RE);
    const isModule = ATTR_MODULE_RE.test(attrs);
    if (!srcMatch) {
      if (isModule && inlineBody.trim()) {
        const rewritten = inlineBody.replace(REL_IMPORT_RE, (m, prefix: string, spec: string) => {
          const target = resolveLocalModulePath(fileMap, "index.html", spec);
          if (!target) {
            warnings.push(`未找到内联模块依赖: ${spec}`);
            return m;
          }
          const key = `pc://mod/${target}`;
          if (!(key in importsMap)) {
            importsMap[key] = toDataJsUrl(collectModule(target));
          }
          return `${prefix}"${key}"`;
        });
        return `<script${attrs}>${escapeScriptClose(rewritten)}</script>`;
      }
      return full;
    }

    const src = srcMatch[1];
    if (isHttpUrl(src) || src.startsWith("data:")) return full;
    const norm = normalizeImport("index.html", src);
    if (!norm) {
      warnings.push(`脚本路径越出工作区，已跳过: ${src}`);
      return `<!-- blocked script: ${src} -->`;
    }
    const js = fileMap.get(norm);
    if (js === undefined) {
      warnings.push(`未找到脚本文件: ${norm}`);
      return full;
    }

    const finalCode = isModule ? collectModule(norm) : js;
    const cleanAttrs = attrs.replace(ATTR_SRC_RE, "").trim();
    const attrStr = cleanAttrs ? ` ${cleanAttrs}` : "";
    return `<script${attrStr} data-pc-src="${norm}">\n${escapeScriptClose(finalCode)}\n</script>`;
  });

  const headInjections: string[] = [];
  if (Object.keys(importsMap).length > 0) {
    headInjections.push(
      `<script type="importmap">${JSON.stringify({ imports: importsMap })}</script>`
    );
  }
  headInjections.push(ERROR_OVERLAY_SCRIPT);
  const injected = headInjections.join("\n");

  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (tag) => `${tag}\n${injected}`);
  } else {
    html = `${injected}\n${html}`;
  }

  return { ok: true, html, warnings };
}
