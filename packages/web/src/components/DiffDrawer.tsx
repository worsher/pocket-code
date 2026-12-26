import { useMemo, useState } from "react";
import { computeBoundedLineDiff } from "../lineDiff";
import { useWebAgent } from "../useWebAgent";
import type { ChangedFileEntry, WebAgentStore } from "../webAgentStore";

function FileDiffStats({ entry }: { entry: ChangedFileEntry }) {
  const stats = useMemo(() => {
    if (typeof entry.newContent !== "string") return null;
    return computeBoundedLineDiff(entry.oldContent ?? "", entry.newContent);
  }, [entry.oldContent, entry.newContent]);

  if (!stats) return <span className="diff-meta">{entry.changeType}</span>;
  return (
    <span className="diff-meta">
      <span className="stat-add">+{stats.added}</span>{" "}
      <span className="stat-del">-{stats.removed}</span>
    </span>
  );
}

export default function DiffDrawer({ store }: { store: WebAgentStore }) {
  const state = useWebAgent(store);
  const files = useMemo(
    () => Object.values(state.changedFiles).sort((a, b) => b.updatedAt - a.updatedAt),
    [state.changedFiles]
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loadedContent, setLoadedContent] = useState<Record<string, string>>({});
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");

  const activeFile =
    files.find((f) => f.path === selectedPath) ?? (files.length > 0 ? files[0] : null);

  const diff = useMemo(() => {
    if (!activeFile || typeof activeFile.newContent !== "string") return null;
    return computeBoundedLineDiff(activeFile.oldContent ?? "", activeFile.newContent);
  }, [activeFile]);

  async function fetchLatest(path: string) {
    setLoadingPath(path);
    setLoadError("");
    try {
      const resp = await store.conn.readFile(path);
      if (resp.success === false) throw new Error(resp.error || "读取文件失败");
      setLoadedContent((prev) => ({ ...prev, [path]: String(resp.content ?? "") }));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPath(null);
    }
  }

  if (files.length === 0) {
    return (
      <div className="diff-empty">
        <p>当前会话暂无文件变更</p>
        <span className="hint">当 Agent 或 CLI 修改文件后，变更与 Diff 会自动汇总在此。</span>
      </div>
    );
  }

  const fetchedText = activeFile ? loadedContent[activeFile.path] : undefined;

  return (
    <div className="diff-drawer">
      <aside className="diff-file-list">
        <div className="diff-list-head">变更文件 ({files.length})</div>
        <ul>
          {files.map((entry) => (
            <li key={entry.path}>
              <button
                type="button"
                className={`diff-file-item${activeFile?.path === entry.path ? " active" : ""}`}
                onClick={() => setSelectedPath(entry.path)}
              >
                <span className="diff-file-name" title={entry.path}>
                  {entry.path}
                </span>
                <FileDiffStats entry={entry} />
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <section className="diff-detail">
        {activeFile && (
          <>
            <div className="diff-detail-head">
              <span className="diff-detail-path">{activeFile.path}</span>
              <span className={`diff-change-badge ${activeFile.changeType}`}>
                {activeFile.changeType}
              </span>
              {diff && (
                <span className="diff-meta">
                  <span className="stat-add">+{diff.added}</span>{" "}
                  <span className="stat-del">-{diff.removed}</span>
                </span>
              )}
              {typeof activeFile.newContent !== "string" && activeFile.changeType !== "deleted" && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={loadingPath === activeFile.path || !state.connected}
                  onClick={() => void fetchLatest(activeFile.path)}
                >
                  {loadingPath === activeFile.path ? "读取中…" : "读取最新内容"}
                </button>
              )}
            </div>
            {loadError && <div className="file-error">{loadError}</div>}
            {diff ? (
              <div className="diff-block">
                {diff.truncated && (
                  <div className="diff-truncated-banner">
                    文件较大，Diff 已截断显示前 1500 行（防止浏览器卡顿）
                  </div>
                )}
                <pre>
                  {diff.lines.map((line, idx) => (
                    <div key={idx} className={`diff-line ${line.kind}`}>
                      {line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}
                      {line.text}
                    </div>
                  ))}
                </pre>
              </div>
            ) : fetchedText !== undefined ? (
              <pre className="diff-raw-preview">{fetchedText}</pre>
            ) : (
              <div className="diff-no-inline">
                <p>
                  {activeFile.changeType === "deleted"
                    ? "该文件已被删除。"
                    : "该变更来自外部 CLI（无内联 Diff）。点击右上角「读取最新内容」查看当前文件。"}
                </p>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
