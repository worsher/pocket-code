import { useEffect, useState } from "react";
import { useWebAgent } from "../useWebAgent";
import type { CliProvider, WebAgentStore } from "../webAgentStore";

type ScanScope = "all" | "workspace";

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export default function CliSessionsModal({
  store,
  onClose,
}: {
  store: WebAgentStore;
  onClose(): void;
}) {
  const state = useWebAgent(store);
  const [scope, setScope] = useState<ScanScope>("all");
  const [adoptingId, setAdoptingId] = useState<string | null>(null);

  useEffect(() => {
    void store.loadCliSessions(scope);
  }, [store, scope]);

  async function adopt(provider: CliProvider, sessionId: string, workspace?: string) {
    setAdoptingId(`${provider}:${sessionId}`);
    try {
      await store.adoptCliSession(provider, sessionId, {
        ...(workspace ? { workspace } : {}),
        importHistory: true,
      });
      onClose();
    } catch {
      /* error surfaced via store.actionError */
    } finally {
      setAdoptingId(null);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>接管电脑端 CLI 会话</h3>
          <div className="modal-head-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={state.cliSessionsLoading || !state.connected}
              onClick={() => void store.loadCliSessions(scope)}
            >
              刷新
            </button>
            <button type="button" className="btn-secondary" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
        <div className="cli-scope-tabs">
          <button
            type="button"
            className={scope === "all" ? "active" : ""}
            onClick={() => setScope("all")}
          >
            全部本机
          </button>
          <button
            type="button"
            className={scope === "workspace" ? "active" : ""}
            onClick={() => setScope("workspace")}
          >
            当前目录
          </button>
        </div>
        <div className="modal-body">
          {state.cliSessionsLoading && <div className="modal-empty">正在扫描本机 CLI 会话…</div>}
          {!state.cliSessionsLoading && state.cliSessionsError && (
            <div className="file-error">{state.cliSessionsError}</div>
          )}
          {!state.cliSessionsLoading &&
            !state.cliSessionsError &&
            state.cliSessions.length === 0 && (
              <div className="modal-empty">
                未扫描到可接管的本地 CLI 会话（Claude / Codex / Gemini / Antigravity agy）
              </div>
            )}
          {!state.cliSessionsLoading && state.cliSessions.length > 0 && (
            <ul className="cli-session-list">
              {state.cliSessions.map((s) => {
                const key = `${s.provider}:${s.sessionId}`;
                const isActive =
                  state.activeCliSession?.provider === s.provider &&
                  state.activeCliSession?.cliSessionId === s.sessionId;
                return (
                  <li key={key} className={`cli-session-item${isActive ? " active" : ""}`}>
                    <div className="cli-session-info">
                      <div className="cli-session-top">
                        <span className={`cli-badge ${s.provider}`}>{s.provider}</span>
                        <span className="cli-time">{formatRelativeTime(s.updatedAt)}</span>
                      </div>
                      <div className="cli-title">{s.title || s.sessionId}</div>
                      {s.workspace && <div className="cli-workspace">{s.workspace}</div>}
                    </div>
                    <button
                      type="button"
                      className="btn-primary-sm"
                      disabled={adoptingId === key || !state.connected}
                      onClick={() => void adopt(s.provider, s.sessionId, s.workspace)}
                    >
                      {isActive ? "已接管" : adoptingId === key ? "导入中…" : "接管并导入"}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
