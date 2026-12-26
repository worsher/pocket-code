// ── Web Geek OPFS workspace adapter (with in-memory fallback) ──
// Persists synced shadow snapshot files directly in browser OPFS
// (Origin Private File System) for offline backup, editing, and preview.

import {
  createMemorySyncFs,
  normalizeWorkspaceRelativePath,
  type SyncFsAdapter,
  type SyncFsFileEntry,
} from "@pocket-code/workspace-core";

export interface WebSyncMeta {
  commit?: string;
  snapshot?: string;
  files: SyncFsFileEntry[];
  updatedAt: number;
  prePushRef?: string;
}

const META_PREFIX = "pocket-code-web-sync-meta:";

function sanitizeNamespace(ns: string): string {
  const clean = ns.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  return clean || "default";
}

function splitPath(relPath: string): { dirs: string[]; fileName: string } {
  const normalized = normalizeWorkspaceRelativePath(relPath);
  if (normalized === ".") throw new Error("A file path is required");
  const parts = normalized.split("/").filter(Boolean);
  const fileName = parts.pop();
  if (!fileName) throw new Error(`Invalid path: ${relPath}`);
  return { dirs: parts, fileName };
}

type OpfsDirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

async function getSubdir(
  root: FileSystemDirectoryHandle,
  segments: string[],
  create: boolean
): Promise<FileSystemDirectoryHandle | null> {
  let current = root;
  for (const seg of segments) {
    try {
      current = await current.getDirectoryHandle(seg, { create });
    } catch {
      if (!create) return null;
      throw new Error(`Failed to open OPFS directory: ${seg}`);
    }
  }
  return current;
}

function buildOpfsAdapter(rootDir: FileSystemDirectoryHandle): SyncFsAdapter {
  const walk = async (dir: FileSystemDirectoryHandle, prefix: string, out: string[]) => {
    const iterable = dir as OpfsDirectoryHandle;
    for await (const [name, handle] of iterable.entries()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === "directory") {
        await walk(handle as FileSystemDirectoryHandle, rel, out);
      } else {
        out.push(rel);
      }
    }
  };

  return {
    async listFiles(): Promise<string[]> {
      const out: string[] = [];
      await walk(rootDir, "", out);
      return out.sort();
    },
    async readFileBytes(relPath: string): Promise<Uint8Array | null> {
      try {
        const { dirs, fileName } = splitPath(relPath);
        const parent = await getSubdir(rootDir, dirs, false);
        if (!parent) return null;
        const fileHandle = await parent.getFileHandle(fileName, { create: false });
        const file = await fileHandle.getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return null;
      }
    },
    async writeFileBytes(relPath: string, data: Uint8Array): Promise<void> {
      const { dirs, fileName } = splitPath(relPath);
      const parent = await getSubdir(rootDir, dirs, true);
      if (!parent) throw new Error(`Unable to create parent dir for ${relPath}`);
      const fileHandle = await parent.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        await writable.write(copy);
      } finally {
        await writable.close();
      }
    },
    async deleteFile(relPath: string): Promise<void> {
      try {
        const { dirs, fileName } = splitPath(relPath);
        const parent = await getSubdir(rootDir, dirs, false);
        if (!parent) return;
        await parent.removeEntry(fileName);
      } catch {
        /* idempotent delete */
      }
    },
  };
}

export async function createOpfsSyncFs(
  namespace = "default"
): Promise<{ adapter: SyncFsAdapter; backend: "opfs" | "memory" }> {
  const ns = sanitizeNamespace(namespace);
  if (
    typeof navigator !== "undefined" &&
    navigator.storage &&
    typeof navigator.storage.getDirectory === "function"
  ) {
    try {
      const opfsRoot = await navigator.storage.getDirectory();
      const wsDir = await getSubdir(opfsRoot, ["pocket-code", "workspace", ns], true);
      if (wsDir) {
        return { adapter: buildOpfsAdapter(wsDir), backend: "opfs" };
      }
    } catch {
      /* fallback cleanly to memory in private mode or unsupported contexts */
    }
  }
  return { adapter: createMemorySyncFs(), backend: "memory" };
}

export function loadWebSyncMeta(
  storage: Pick<Storage, "getItem">,
  namespace = "default"
): WebSyncMeta | null {
  try {
    const raw = storage.getItem(`${META_PREFIX}${sanitizeNamespace(namespace)}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WebSyncMeta>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.files)) return null;
    return {
      commit: typeof parsed.commit === "string" ? parsed.commit : undefined,
      snapshot: typeof parsed.snapshot === "string" ? parsed.snapshot : undefined,
      files: parsed.files,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      prePushRef: typeof parsed.prePushRef === "string" ? parsed.prePushRef : undefined,
    };
  } catch {
    return null;
  }
}

export function saveWebSyncMeta(
  storage: Pick<Storage, "setItem">,
  meta: WebSyncMeta,
  namespace = "default"
): void {
  storage.setItem(`${META_PREFIX}${sanitizeNamespace(namespace)}`, JSON.stringify(meta));
}

export async function seedStarterProject(adapter: SyncFsAdapter): Promise<void> {
  const encoder = new TextEncoder();
  const files: Record<string, string> = {
    "index.html": `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Pocket Code Geek 离线预览</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <main class="card">
    <h1>Pocket Code Geek 模式</h1>
    <p>当前项目运行在浏览器本地 OPFS + 沙盒 iframe 中，完全离线可用。</p>
    <button id="btn">点击计数：<span id="count">0</span></button>
  </main>
  <script type="module" src="./src/main.js"></script>
</body>
</html>
`,
    "styles.css": `:root { color-scheme: dark; font-family: -apple-system, sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d1117; color: #e6edf3; }
.card { max-width: 420px; padding: 24px; border-radius: 12px; background: #161b22; border: 1px solid #30363d; text-align: center; }
button { margin-top: 12px; padding: 10px 18px; border-radius: 8px; border: none; background: #4f9cf9; color: #071018; font-weight: 600; cursor: pointer; }
`,
    "src/main.js": `import { nextCount } from "./counter.js";

const btn = document.getElementById("btn");
const countEl = document.getElementById("count");
let value = 0;

btn.addEventListener("click", () => {
  value = nextCount(value);
  countEl.textContent = String(value);
});
`,
    "src/counter.js": `export function nextCount(current) {
  return current + 1;
}
`,
  };

  for (const [relPath, content] of Object.entries(files)) {
    await adapter.writeFileBytes(relPath, encoder.encode(content));
  }
}

export async function seedTsxStarterProject(adapter: SyncFsAdapter): Promise<void> {
  const encoder = new TextEncoder();
  const files: Record<string, string> = {
    "package.json": JSON.stringify(
      {
        name: "geek-tsx-demo",
        private: true,
        dependencies: {
          react: "19.1.0",
          "react-dom": "19.1.0",
        },
      },
      null,
      2
    ),
    "index.html": `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>React TSX Geek Preview</title>
</head>
<body style="margin:0;background:#0d1117;color:#e6edf3;font-family:-apple-system,sans-serif;">
  <div id="root"></div>
  <script type="module" src="/src/main.tsx"></script>
</body>
</html>
`,
    "src/main.tsx": `import React, { useState } from "react";
import { createRoot } from "react-dom/client";

function App() {
  const [count, setCount] = useState(0);
  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center" }}>
      <div style={{ padding: 24, borderRadius: 12, background: "#161b22", border: "1px solid #30363d", textAlign: "center" }}>
        <h1 style={{ margin: "0 0 8px" }}>esbuild-wasm TSX 预览</h1>
        <p style={{ color: "#8b949e", margin: "0 0 14px" }}>直接在浏览器 OPFS 中编译运行 React + TypeScript</p>
        <button
          onClick={() => setCount((c) => c + 1)}
          style={{ padding: "10px 18px", borderRadius: 8, border: "none", background: "#4f9cf9", color: "#071018", fontWeight: 600, cursor: "pointer" }}
        >
          点击计数：{count}
        </button>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`,
  };

  for (const [relPath, content] of Object.entries(files)) {
    await adapter.writeFileBytes(relPath, encoder.encode(content));
  }
}
