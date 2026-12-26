import { useEffect, useState } from "react";
import { useWebAgent } from "../useWebAgent";
import type { WebAgentStore } from "../webAgentStore";

function formatTime(ts: number): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

export default function WorkspaceModal({
  store,
  onClose,
}: {
  store: WebAgentStore;
  onClose(): void;
}) {
  const state = useWebAgent(store);
  const [tab, setTab] = useState<"sessions" | "projects">("sessions");
  const [linkPath, setLinkPath] = useState("");
  const [linkName, setLinkName] = useState("");
  const [binding, setBinding] = useState(false);
  const [bindError, setBindError] = useState("");

  useEffect(() => {
    void store.loadSessions();
  }, [store]);

  async function handleBind() {
    setBinding(true);
    setBindError("");
    try {
      await store.bindLinkedProject(linkPath, linkName);
      setLinkPath("");
      setLinkName("");
      onClose();
    } catch (err) {
      setBindError(err instanceof Error ? err.message : String(err));
    } finally {
      setBinding(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="workspace-modal-tabs">
            <button
              type="button"
              className={`btn-secondary${tab === "sessions" ? " active" : ""}`}
              onClick={() => setTab("sessions")}
            >
              历史会话 ({state.sessions.length})
            </button>
            <button
              type="button"
              className={`btn-secondary${tab === "projects" ? " active" : ""}`}
              onClick={() => setTab("projects")}
            >
              工作区项目 ({state.workspaceCatalog.length})
            </button>
          </div>
          <div className="modal-head-actions">
            {tab === "sessions" && (
              <button
                type="button"
                className="btn-secondary"
                disabled={state.sessionsLoading || !state.connected}
                onClick={() => void store.loadSessions()}
              >
                刷新
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>

        <div className="modal-body">
          {tab === "sessions" ? (
            <>
              <div className="workspace-action-row">
                <button
                  type="button"
                  className="btn-primary-sm"
                  onClick={() => {
                    store.startNewSession();
                    onClose();
                  }}
                >
                  + 新建会话
                </button>
              </div>
              {state.sessionsLoading && <div className="modal-empty">正在加载历史会话…</div>}
              {!state.sessionsLoading && state.sessionsError && (
                <div className="file-error">{state.sessionsError}</div>
              )}
              {!state.sessionsLoading && !state.sessionsError && state.sessions.length === 0 && (
                <div className="modal-empty">当前项目暂无历史会话</div>
              )}
              {!state.sessionsLoading && state.sessions.length > 0 && (
                <ul className="cli-session-list">
                  {state.sessions.map((s) => {
                    const isCurrent = state.sessionId === s.sessionId;
                    return (
                      <li key={s.sessionId} className={`cli-session-item${isCurrent ? " active" : ""}`}>
                        <div className="cli-session-info">
                          <div className="cli-session-top">
                            <span className="cli-badge">{s.modelKey || "default"}</span>
                            <span className="cli-time">{formatTime(s.updatedAt)}</span>
                            <span className="cli-time">{s.messageCount} 条</span>
                          </div>
                          <div className="cli-title">{s.title || s.sessionId}</div>
                        </div>
                        <div className="modal-head-actions">
                          <button
                            type="button"
                            className="btn-primary-sm"
                            disabled={isCurrent}
                            onClick={() => {
                              store.switchSession(s.sessionId, s.projectId);
                              onClose();
                            }}
                          >
                            {isCurrent ? "当前" : "切换"}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            onClick={() => void store.deleteSession(s.sessionId)}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          ) : (
            <div className="workspace-projects-pane">
              {state.workspaceCatalog.length === 0 ? (
                <div className="modal-empty">暂无已登记的 Workspace v2 项目</div>
              ) : (
                <ul className="cli-session-list">
                  {state.workspaceCatalog.map((p) => {
                    const isCurrent = state.projectId === p.projectId;
                    return (
                      <li key={p.projectId} className={`cli-session-item${isCurrent ? " active" : ""}`}>
                        <div className="cli-session-info">
                          <div className="cli-session-top">
                            <span className="cli-badge">{p.replicaKind}</span>
                            <span className="cli-time">{formatTime(p.updatedAt)}</span>
                          </div>
                          <div className="cli-title">{p.displayName}</div>
                          <div className="cli-workspace">{p.projectId}</div>
                        </div>
                        <button
                          type="button"
                          className="btn-primary-sm"
                          disabled={isCurrent}
                          onClick={() => {
                            store.switchProject(p.projectId);
                            onClose();
                          }}
                        >
                          {isCurrent ? "当前项目" : "切换项目"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              <div className="workspace-bind-form">
                <h4>绑定开发机本地目录</h4>
                <input
                  value={linkPath}
                  onChange={(e) => setLinkPath(e.target.value)}
                  placeholder="例如 /Users/you/code/my-app"
                />
                <input
                  value={linkName}
                  onChange={(e) => setLinkName(e.target.value)}
                  placeholder="显示名称（可选）"
                />
                {bindError && <div className="file-error">{bindError}</div>}
                <button
                  type="button"
                  className="btn-primary-sm"
                  disabled={binding || !linkPath.trim() || !state.connected}
                  onClick={() => void handleBind()}
                >
                  {binding ? "绑定中…" : "绑定并切换"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
