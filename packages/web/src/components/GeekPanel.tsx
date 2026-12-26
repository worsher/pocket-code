import { useCallback, useEffect, useRef, useState } from "react";
import { buildLocalPreviewDocument } from "@pocket-code/client-core";
import {
  applySyncPullToFs,
  collectSyncPushChanges,
  normalizeWorkspaceRelativePath,
  type SyncFsAdapter,
  type SyncPullManifest,
} from "@pocket-code/workspace-core";
import {
  createOpfsSyncFs,
  loadWebSyncMeta,
  saveWebSyncMeta,
  seedStarterProject,
  type WebSyncMeta,
} from "../opfsSyncFs";
import type { WebAgentStore } from "../webAgentStore";

interface Props {
  store?: WebAgentStore | null;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export default function GeekPanel({ store }: Props) {
  const connectedState = store ? store.getState() : null;
  const [adapter, setAdapter] = useState<SyncFsAdapter | null>(null);
  const [backend, setBackend] = useState<"opfs" | "memory">("opfs");
  const [files, setFiles] = useState<string[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [editorText, setEditorText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [status, setStatus] = useState("就绪");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [meta, setMeta] = useState<WebSyncMeta | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [previewHtml, setPreviewHtml] = useState("");
  const [previewWarnings, setPreviewWarnings] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState("");

  // Subscribe to store connection updates when mounted inside connected shell.
  const [reactiveConnected, setReactiveConnected] = useState(
    () => Boolean(store?.getState().connected)
  );
  useEffect(() => {
    if (!store) {
      setReactiveConnected(false);
      return;
    }
    setReactiveConnected(store.getState().connected);
    return store.subscribe(() => {
      setReactiveConnected(store.getState().connected);
    });
  }, [store]);
  const isConnected = Boolean(store && (reactiveConnected || connectedState?.connected));
  const adapterRef = useRef<SyncFsAdapter | null>(null);

  const persistMeta = useCallback((next: WebSyncMeta) => {
    setMeta(next);
    try {
      saveWebSyncMeta(window.localStorage, next);
    } catch {
      /* ignore quota errors */
    }
  }, []);

  const refreshFilesAndPreview = useCallback(
    async (fsAdapter: SyncFsAdapter, preferredPath?: string | null) => {
      const list = await fsAdapter.listFiles();
      setFiles(list);

      const target =
        preferredPath && list.includes(preferredPath)
          ? preferredPath
          : selectedPath && list.includes(selectedPath)
            ? selectedPath
            : list.includes("index.html")
              ? "index.html"
              : (list[0] ?? null);

      if (target) {
        const bytes = await fsAdapter.readFileBytes(target);
        setSelectedPath(target);
        setEditorText(bytes ? TEXT_DECODER.decode(bytes) : "");
        setDirty(false);
      } else {
        setSelectedPath(null);
        setEditorText("");
        setDirty(false);
      }

      const fileMap: Record<string, string> = {};
      for (const rel of list) {
        const raw = await fsAdapter.readFileBytes(rel);
        if (raw) fileMap[rel] = TEXT_DECODER.decode(raw);
      }
      if (Object.keys(fileMap).length === 0) {
        setPreviewHtml("");
        setPreviewWarnings([]);
        setPreviewError("");
        return;
      }
      const built = buildLocalPreviewDocument(fileMap);
      if (built.ok) {
        setPreviewHtml(built.html);
        setPreviewWarnings(built.warnings);
        setPreviewError("");
      } else {
        setPreviewHtml("");
        setPreviewWarnings([]);
        setPreviewError(built.error);
      }
    },
    [selectedPath]
  );

  useEffect(() => {
    let active = true;
    void (async () => {
      const res = await createOpfsSyncFs("default");
      if (!active) return;
      adapterRef.current = res.adapter;
      setAdapter(res.adapter);
      setBackend(res.backend);
      try {
        setMeta(loadWebSyncMeta(window.localStorage));
      } catch {
        setMeta(null);
      }
      await refreshFilesAndPreview(res.adapter, null);
    })();
    return () => {
      active = false;
    };
  }, []);

  async function selectFile(path: string) {
    if (!adapter) return;
    if (dirty && selectedPath) {
      await adapter.writeFileBytes(selectedPath, TEXT_ENCODER.encode(editorText));
    }
    const bytes = await adapter.readFileBytes(path);
    setSelectedPath(path);
    setEditorText(bytes ? TEXT_DECODER.decode(bytes) : "");
    setDirty(false);
  }

  async function saveCurrentFile() {
    if (!adapter || !selectedPath) return;
    setError("");
    await adapter.writeFileBytes(selectedPath, TEXT_ENCODER.encode(editorText));
    setDirty(false);
    setStatus(`已保存 ${selectedPath}`);
    await refreshFilesAndPreview(adapter, selectedPath);
  }

  async function createFile() {
    if (!adapter) return;
    const raw = newFilePath.trim();
    if (!raw) return;
    try {
      const normalized = normalizeWorkspaceRelativePath(raw);
      if (normalized === ".") throw new Error("请输入合法的文件路径");
      await adapter.writeFileBytes(normalized, TEXT_ENCODER.encode(""));
      setNewFilePath("");
      setError("");
      await refreshFilesAndPreview(adapter, normalized);
      setStatus(`已新建 ${normalized}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function deleteCurrentFile() {
    if (!adapter || !selectedPath) return;
    const doomed = selectedPath;
    await adapter.deleteFile(doomed);
    setStatus(`已删除 ${doomed}`);
    await refreshFilesAndPreview(adapter, null);
  }

  async function initStarter() {
    if (!adapter) return;
    setBusy(true);
    setError("");
    try {
      await seedStarterProject(adapter);
      await refreshFilesAndPreview(adapter, "index.html");
      setStatus("已初始化离线演示项目");
    } finally {
      setBusy(false);
    }
  }

  async function rebuildPreview() {
    if (!adapter) return;
    if (dirty && selectedPath) {
      await adapter.writeFileBytes(selectedPath, TEXT_ENCODER.encode(editorText));
      setDirty(false);
    }
    await refreshFilesAndPreview(adapter, selectedPath);
    setStatus("预览已刷新");
  }

  async function pullShadow(forceFull = false) {
    if (!store || !adapter) return;
    setBusy(true);
    setError("");
    setConflicts([]);
    try {
      setStatus("正在拉取远端影子快照…");
      const manifest = (await store.conn.syncPull(
        forceFull ? undefined : meta?.commit
      )) as SyncPullManifest;
      const result = await applySyncPullToFs(
        adapter,
        manifest,
        (commit, relPath) => store.conn.syncFile(commit, relPath),
        (msg) => setStatus(msg)
      );
      persistMeta({
        commit: manifest.commit,
        snapshot: result.snapshot,
        files: result.files,
        updatedAt: Date.now(),
        prePushRef: meta?.prePushRef,
      });
      await refreshFilesAndPreview(adapter, selectedPath);
      setStatus(`拉取完成：写入 ${result.applied}，删除 ${result.deleted}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("拉取失败");
    } finally {
      setBusy(false);
    }
  }

  async function pushShadow(force = false) {
    if (!store || !adapter) return;
    setBusy(true);
    setError("");
    try {
      if (dirty && selectedPath) {
        await adapter.writeFileBytes(selectedPath, TEXT_ENCODER.encode(editorText));
        setDirty(false);
      }
      setStatus("正在计算本地变更…");
      const { changes, localFiles } = await collectSyncPushChanges(adapter, meta?.files ?? []);
      if (changes.length === 0) {
        setStatus("本地无未推送改动");
        setConflicts([]);
        return;
      }
      setStatus(`正在推送 ${changes.length} 项变更到开发机…`);
      const res = await store.conn.syncPush({
        baseCommit: meta?.commit,
        baseSnapshot: meta?.snapshot,
        files: changes,
        force,
      });
      if (res.status === "conflict") {
        setConflicts(res.conflicts ?? []);
        setStatus("检测到同步冲突，开发机文件未被覆盖");
        return;
      }
      if (res.status === "error") {
        throw new Error(res.error || "推送失败");
      }
      setConflicts([]);
      persistMeta({
        commit: res.commit,
        snapshot: res.snapshot,
        files: localFiles,
        updatedAt: Date.now(),
        prePushRef: res.prePushRef,
      });
      setStatus(
        `推送成功：写入 ${res.applied ?? 0}，删除 ${res.deleted ?? 0}` +
          (res.prePushRef ? `（备份: ${res.prePushRef}）` : "")
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("推送失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="geek-panel">
      <div className="geek-sync-bar">
        <div className="geek-sync-meta">
          <span className={`geek-backend-badge ${backend}`}>
            存储: {backend === "opfs" ? "OPFS 持久" : "内存回退"}
          </span>
          <span className="geek-status-text">{status}</span>
          {meta?.commit && (
            <span className="geek-commit">基线: {meta.commit.slice(0, 8)}</span>
          )}
        </div>
        <div className="geek-sync-actions">
          {store ? (
            <>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || !isConnected || !adapter}
                onClick={() => void pullShadow(false)}
              >
                拉取影子快照
              </button>
              <button
                type="button"
                className="btn-primary-sm"
                disabled={busy || !isConnected || !adapter}
                onClick={() => void pushShadow(false)}
              >
                推送到开发机
              </button>
            </>
          ) : (
            <span className="geek-offline-tag">离线应急模式</span>
          )}
        </div>
      </div>

      {conflicts.length > 0 && (
        <div className="geek-conflict-banner">
          <div>
            <strong>检测到同步冲突：</strong>
            <span>{conflicts.join(", ")}</span>
          </div>
          <div className="geek-conflict-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => void pullShadow(true)}
            >
              拉取最新覆盖本地
            </button>
            <button
              type="button"
              className="btn-deny"
              disabled={busy}
              onClick={() => void pushShadow(true)}
            >
              强制推送（先备份 pre-push）
            </button>
          </div>
        </div>
      )}

      {error && <div className="file-error">{error}</div>}

      <div className="geek-grid">
        <section className="geek-workspace">
          <aside className="geek-file-sidebar">
            <div className="geek-new-file">
              <input
                value={newFilePath}
                onChange={(e) => setNewFilePath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createFile();
                }}
                placeholder="src/new.js"
              />
              <button type="button" className="btn-secondary" onClick={() => void createFile()}>
                + 新建
              </button>
            </div>
            <div className="geek-sidebar-tools">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || !adapter}
                onClick={() => void initStarter()}
              >
                初始化演示项目
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!selectedPath}
                onClick={() => void deleteCurrentFile()}
              >
                删除
              </button>
            </div>
            <ul className="geek-file-list">
              {files.length === 0 && (
                <li className="geek-empty-hint">暂无文件，可拉取快照或初始化演示项目</li>
              )}
              {files.map((rel) => (
                <li key={rel}>
                  <button
                    type="button"
                    className={`entry${selectedPath === rel ? " selected" : ""}`}
                    onClick={() => void selectFile(rel)}
                  >
                    📄 {rel}
                  </button>
                </li>
              ))}
            </ul>
          </aside>

          <div className="geek-editor-pane">
            <div className="geek-pane-head">
              <span className="geek-file-label">
                {selectedPath ? `${selectedPath}${dirty ? " *" : ""}` : "未选择文件"}
              </span>
              <button
                type="button"
                className="btn-secondary"
                disabled={!selectedPath || !dirty}
                onClick={() => void saveCurrentFile()}
              >
                保存
              </button>
            </div>
            <textarea
              className="geek-editor"
              value={editorText}
              disabled={!selectedPath}
              spellCheck={false}
              onChange={(e) => {
                setEditorText(e.target.value);
                setDirty(true);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  void saveCurrentFile();
                }
              }}
              placeholder="选择或新建本地文件开始编辑"
            />
          </div>
        </section>

        <section className="geek-preview-pane">
          <div className="geek-pane-head">
            <span>离线预览（沙盒 iframe）</span>
            <button
              type="button"
              className="btn-secondary"
              disabled={!adapter}
              onClick={() => void rebuildPreview()}
            >
              刷新预览
            </button>
          </div>
          {previewWarnings.length > 0 && (
            <div className="geek-warnings">{previewWarnings.join(" · ")}</div>
          )}
          {previewError ? (
            <div className="geek-preview-empty">{previewError}</div>
          ) : previewHtml ? (
            <iframe
              className="geek-preview-frame"
              title="Geek 离线预览"
              sandbox="allow-scripts"
              srcDoc={previewHtml}
            />
          ) : (
            <div className="geek-preview-empty">
              拉取包含 index.html 的项目，或点击「初始化演示项目」即可离线预览。
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
