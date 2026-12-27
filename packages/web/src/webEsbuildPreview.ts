// ── Web Geek esbuild-wasm compiler bridge ──
// Reuses shared createBuildSession() from @pocket-code/client-core with a hidden
// same-origin iframe running /preview-builder/builder.html, and returns a
// self-contained HTML string safe for <iframe sandbox="allow-scripts" srcDoc={html}>.

import {
  cacheKeyForUrl,
  createBuildSession,
  type BuilderIo,
} from "@pocket-code/client-core";
import { bytesToBase64, type SyncFsAdapter } from "@pocket-code/workspace-core";

const TEXT_DECODER = new TextDecoder();
const DEP_CACHE_PREFIX = "pc-web-dep:";
const BUILDER_URL = `${import.meta.env.BASE_URL || "/"}preview-builder/builder.html`;
const INIT_TIMEOUT_MS = 20_000;

export type EsbuildCompileResult =
  | { ok: true; html: string; warnings: string[] }
  | { ok: false; error: string };

const TS_JSX_EXT_RE = /\.(?:ts|tsx|jsx)$/i;
const ENTRY_TS_RE = /<script\b[^>]*\bsrc\s*=\s*["'][^"']*\.(?:ts|tsx|jsx)["']/i;
const BARE_IMPORT_RE = /\bfrom\s+["'](?![./]|https?:\/\/)[^"']+["']/;

export function needsEsbuildCompile(files: Record<string, string>): boolean {
  const html = files["index.html"] ?? "";
  if (ENTRY_TS_RE.test(html)) return true;
  for (const [path, content] of Object.entries(files)) {
    if (TS_JSX_EXT_RE.test(path)) return true;
    if (/\.(?:js|mjs)$/i.test(path) && BARE_IMPORT_RE.test(content)) return true;
  }
  return false;
}

function readLocalDepCache(url: string): string | null {
  try {
    return window.localStorage.getItem(`${DEP_CACHE_PREFIX}${cacheKeyForUrl(url)}`);
  } catch {
    return null;
  }
}

function writeLocalDepCache(url: string, content: string): void {
  try {
    // Skip caching huge bundles (> 1 MiB) to protect localStorage quota.
    if (content.length > 1024 * 1024) return;
    window.localStorage.setItem(`${DEP_CACHE_PREFIX}${cacheKeyForUrl(url)}`, content);
  } catch {
    /* ignore quota errors */
  }
}

function inlineDistHtml(dist: Map<string, string>): string {
  let html = dist.get("index.html") ?? "";
  const jsEntry = [...dist.entries()].find(([k]) => k.endsWith(".js"));
  const cssEntry = [...dist.entries()].find(([k]) => k.endsWith(".css"));

  if (cssEntry) {
    const [, cssCode] = cssEntry;
    const safeCss = cssCode.replace(/<\/style/gi, "<\\/style");
    html = html.replace(
      /<link\b[^>]*\brel=["']stylesheet["'][^>]*>/i,
      `<style>\n${safeCss}\n</style>`
    );
  }
  if (jsEntry) {
    const [, jsCode] = jsEntry;
    const safeJs = jsCode.replace(/<\/script/gi, "<\\/script");
    html = html.replace(
      /<script\b[^>]*\btype=["']module["'][^>]*>[\s\S]*?<\/script>/i,
      `<script type="module">\n${safeJs}\n</script>`
    );
  }
  return html;
}

export async function compileWithWebEsbuild(
  adapter: SyncFsAdapter,
  onStatus?: (text: string) => void
): Promise<EsbuildCompileResult> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { ok: false, error: "当前环境不支持浏览器 esbuild-wasm 编译" };
  }

  const dist = new Map<string, string>();
  const warnings: string[] = [];

  const io: BuilderIo = {
    async readTextFile(relPath) {
      const bytes = await adapter.readFileBytes(relPath);
      if (!bytes) return { ok: false, error: `未找到文件: ${relPath}` };
      return { ok: true, content: TEXT_DECODER.decode(bytes) };
    },
    async readBinaryBase64(relPath) {
      const bytes = await adapter.readFileBytes(relPath);
      if (!bytes) return { ok: false, error: `未找到文件: ${relPath}` };
      return { ok: true, base64: bytesToBase64(bytes) };
    },
    async writeDistFile(relPath, content) {
      dist.set(relPath.replace(/^\.\//, ""), content);
      return { ok: true };
    },
    async readCache(url) {
      return readLocalDepCache(url);
    },
    async writeCache(url, content) {
      writeLocalDepCache(url, content);
    },
  };

  onStatus?.("正在加载 esbuild-wasm 构建器…");

  return new Promise<EsbuildCompileResult>((resolve) => {
    const iframe = document.createElement("iframe");
    iframe.src = BUILDER_URL;
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.position = "fixed";
    iframe.style.width = "1px";
    iframe.style.height = "1px";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";

    let settled = false;
    let readyReceived = false;

    const cleanup = () => {
      clearTimeout(initTimer);
      window.removeEventListener("message", onMessage);
      session.cancelled();
      iframe.remove();
    };

    const finish = (result: EsbuildCompileResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const session = createBuildSession(io, {
      sendToWebView(msg) {
        iframe.contentWindow?.postMessage(JSON.stringify(msg), window.location.origin);
      },
      onStatus(text) {
        readyReceived = true;
        onStatus?.(text);
      },
      onSuccess() {
        const html = inlineDistHtml(dist);
        if (!html) {
          finish({ ok: false, error: "编译完成但未生成可预览的 index.html" });
          return;
        }
        finish({ ok: true, html, warnings });
      },
      onError(message) {
        finish({ ok: false, error: message });
      },
    });

    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframe.contentWindow) return;
      if (ev.origin !== window.location.origin) return;
      const raw = typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data);
      void session.handleBuilderMessage(raw);
    };

    const initTimer = setTimeout(() => {
      if (!readyReceived) {
        finish({
          ok: false,
          error: "esbuild-wasm 初始化超时（请确认 /preview-builder/builder.html 已构建托管）",
        });
      }
    }, INIT_TIMEOUT_MS);

    window.addEventListener("message", onMessage);
    document.body.appendChild(iframe);
  });
}
