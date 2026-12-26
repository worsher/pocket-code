import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWebAgent } from "../useWebAgent";
import type { WebAgentStore } from "../webAgentStore";

interface Entry {
  name: string;
  type: "directory" | "file";
}

export default function FilesPage({ store }: { store: WebAgentStore }) {
  const state = useWebAgent(store);
  const [dir, setDir] = useState(".");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState("");
  const [filePath, setFilePath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [copied, setCopied] = useState(false);
  const [mobileShowViewer, setMobileShowViewer] = useState(false);
  const dirGen = useRef(0);
  const fileGen = useRef(0);
  const dirRef = useRef(dir);
  dirRef.current = dir;

  const loadDir = useCallback(
    async (path: string) => {
      const gen = ++dirGen.current;
      setError("");
      try {
        const resp = await store.conn.listFiles(path);
        if (gen !== dirGen.current) return;
        if (resp.success === false) throw new Error(resp.error || "列目录失败");
        setDir(path);
        setEntries((resp.items ?? []) as Entry[]);
      } catch (err) {
        if (gen !== dirGen.current) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [store]
  );

  async function openFile(path: string) {
    const gen = ++fileGen.current;
    setError("");
    try {
      const resp = await store.conn.readFile(path);
      if (gen !== fileGen.current) return;
      if (resp.success === false) throw new Error(resp.error || "读文件失败");
      setFilePath(path);
      setContent(String(resp.content ?? ""));
      setMobileShowViewer(true);
    } catch (err) {
      if (gen !== fileGen.current) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    if (state.connected) {
      void loadDir(dirRef.current);
    }
  }, [state.connected, state.fileChangeSeq, loadDir]);

  const breadcrumbs = useMemo(() => {
    if (dir === ".") return [{ label: "根", path: "." }];
    const parts = dir.split("/");
    return [
      { label: "根", path: "." },
      ...parts.map((part, idx) => ({
        label: part,
        path: parts.slice(0, idx + 1).join("/"),
      })),
    ];
  }, [dir]);

  const lines = useMemo(() => content.split("\n"), [content]);

  async function copyContent() {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  }

  const join = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  const parent = () => (dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : ".");

  return (
    <div className={`files-page${mobileShowViewer ? " show-viewer" : ""}`}>
      <div className="file-tree">
        <div className="dir-bar">
          <button type="button" onClick={() => void loadDir(parent())} disabled={dir === "."}>
            ↑
          </button>
          <div className="breadcrumbs">
            {breadcrumbs.map((crumb, idx) => (
              <span key={crumb.path}>
                {idx > 0 && <span className="crumb-sep">/</span>}
                <button
                  type="button"
                  className="crumb-btn"
                  onClick={() => void loadDir(crumb.path)}
                >
                  {crumb.label}
                </button>
              </span>
            ))}
          </div>
          <button type="button" onClick={() => void loadDir(dir)}>
            刷新
          </button>
        </div>
        {error && <div className="file-error">{error}</div>}
        <ul>
          {entries.map((e) => (
            <li key={e.name}>
              <button
                type="button"
                className={`entry ${e.type}${filePath === join(e.name) ? " selected" : ""}`}
                onClick={() =>
                  e.type === "directory" ? void loadDir(join(e.name)) : void openFile(join(e.name))
                }
              >
                {e.type === "directory" ? "📁" : "📄"} {e.name}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="file-viewer">
        {filePath ? (
          <>
            <div className="viewer-path">
              <button
                type="button"
                className="mobile-back-btn"
                onClick={() => setMobileShowViewer(false)}
              >
                ← 返回目录
              </button>
              <span className="viewer-path-text">{filePath}</span>
              <button type="button" className="btn-secondary" onClick={() => void copyContent()}>
                {copied ? "已复制" : "复制"}
              </button>
            </div>
            <div className="code-viewer">
              <table className="code-table">
                <tbody>
                  {lines.map((line, idx) => (
                    <tr key={idx}>
                      <td className="line-num">{idx + 1}</td>
                      <td className="line-text">{line || " "}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <div className="viewer-empty">选择文件查看内容</div>
        )}
      </div>
    </div>
  );
}
