import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type { ImageAttachment, Message } from "@pocket-code/client-core";
import type { ApprovalPolicyModeType, CliEffortLevelType } from "@pocket-code/wire";
import { useWebAgent } from "../useWebAgent";
import { WEB_MODEL_OPTIONS, type WebAgentStore } from "../webAgentStore";
import MarkdownView from "../components/MarkdownView";
import ToolCard from "../components/ToolCard";
import ApprovalCard from "../components/ApprovalCard";
import CliSessionsModal from "../components/CliSessionsModal";
import WorkspaceModal from "../components/WorkspaceModal";

const PHASE_LABEL: Record<string, string> = {
  connecting: "连接中…",
  thinking: "正在思考…",
  generating: "正在回复…",
  "tool-calling": "准备执行工具…",
  "tool-running": "执行中…",
};

const POLICY_OPTIONS: Array<{ value: ApprovalPolicyModeType; label: string }> = [
  { value: "plan", label: "Plan 只读" },
  { value: "safe", label: "Safe 安全(默认)" },
  { value: "auto-edit", label: "Auto-Edit 自动改码" },
  { value: "auto", label: "Auto 智能自动" },
  { value: "full-auto", label: "Full-Auto 全自动" },
];

const CLI_PROVIDERS = new Set(["claude-code", "codex", "gemini-cli", "antigravity"]);

const CLI_MODEL_PRESETS: Record<string, Array<{ value: string; label: string }>> = {
  "claude-code": [
    { value: "opus", label: "opus" },
    { value: "sonnet", label: "sonnet" },
    { value: "haiku", label: "haiku" },
  ],
  codex: [
    { value: "gpt-6-astra", label: "gpt-6-astra" },
    { value: "gpt-5.4", label: "gpt-5.4" },
    { value: "o3", label: "o3" },
  ],
  "gemini-cli": [
    { value: "gemini-2.5-pro", label: "gemini-2.5-pro" },
    { value: "gemini-2.5-flash", label: "gemini-2.5-flash" },
  ],
  antigravity: [
    { value: "gemini-4-neon-high", label: "Gemini Neon (High)" },
    { value: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
    { value: "gemini-4-carbon-high", label: "Gemini Carbon (High)" },
    { value: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    { value: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  ],
};

const CLI_EFFORT_OPTIONS: Array<{ value: CliEffortLevelType; label: string }> = [
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

const CUSTOM_MODEL_SENTINEL = "__custom__";

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as new () => SpeechRecognitionLike) : null;
}

export default function ChatPage({ store }: { store: WebAgentStore }) {
  const state = useWebAgent(store);
  const [input, setInput] = useState("");
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [cliModalOpen, setCliModalOpen] = useState(false);
  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [listening, setListening] = useState(false);
  const [pendingConflictConfirm, setPendingConflictConfirm] = useState<{
    content: string;
    images?: ImageAttachment[];
  } | null>(null);
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState("");

  const messagesRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const speechSupported = useMemo(() => getSpeechRecognitionCtor() !== null, []);
  const isCliProvider = CLI_PROVIDERS.has(state.model);
  const supportsEffort = state.model === "claude-code" || state.model === "codex";
  const modelPresets = CLI_MODEL_PRESETS[state.model] ?? [];
  const hasCustomModelValue =
    Boolean(state.cliModel) && !modelPresets.some((p) => p.value === state.cliModel);
  const detectedModel = useMemo(() => {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i];
      if (m.role !== "assistant" || !m.modelUsed) continue;
      if (CLI_PROVIDERS.has(m.modelUsed)) continue;
      return m.modelUsed;
    }
    return null;
  }, [state.messages]);

  function onScrollMessages() {
    const el = messagesRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 120;
    nearBottomRef.current = near;
    setShowScrollBottom(!near);
  }

  function scrollToBottom(behavior: ScrollBehavior = "smooth") {
    bottomRef.current?.scrollIntoView({ behavior });
    nearBottomRef.current = true;
    setShowScrollBottom(false);
  }

  async function handleLoadMoreHistory() {
    const el = messagesRef.current;
    const prevHeight = el?.scrollHeight ?? 0;
    const prevTop = el?.scrollTop ?? 0;
    nearBottomRef.current = false;
    const added = await store.loadMoreCliHistory();
    if (added > 0 && el) {
      requestAnimationFrame(() => {
        el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
      });
    }
  }

  useEffect(() => {
    if (nearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [state.messages, state.pendingApprovals.length, state.phase]);

  useEffect(() => {
    return () => {
      recognitionRef.current?.stop();
    };
  }, []);

  function dispatchSend(content: string, imgs?: ImageAttachment[]) {
    if (content.startsWith("/goal ") && (!imgs || imgs.length === 0)) {
      store.createGoal(content.slice(6).trim());
    } else {
      store.sendMessage(content, imgs && imgs.length > 0 ? imgs : undefined);
    }
    setInput("");
    setImages([]);
    setPendingConflictConfirm(null);
    nearBottomRef.current = true;
  }

  function send() {
    const content = input.trim();
    if ((!content && images.length === 0) || !state.connected) return;
    if (state.cliHistory?.desktopActive) {
      setPendingConflictConfirm({
        content,
        ...(images.length > 0 ? { images } : {}),
      });
      return;
    }
    dispatchSend(content, images.length > 0 ? images : undefined);
  }

  function handleImageSelect(e: ChangeEvent<HTMLInputElement>) {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList).slice(0, 4);
    for (const file of files) {
      const mimeType: "image/jpeg" | "image/png" =
        file.type === "image/png" ? "image/png" : "image/jpeg";
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const commaIdx = result.indexOf(",");
        const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
        if (!base64) return;
        setImages((prev) => [...prev, { uri: result, base64, mimeType }].slice(0, 4));
      };
      reader.readAsDataURL(file);
    }
    e.target.value = "";
  }

  function toggleVoiceInput() {
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = "zh-CN";
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (ev) => {
      const chunk = ev.results?.[0]?.[0]?.transcript || "";
      if (chunk) {
        setInput((prev) => (prev ? `${prev} ${chunk}` : chunk));
      }
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  }

  return (
    <div className="chat-page">
      <div className="chat-toolbar">
        <select
          className="toolbar-select"
          aria-label="选择模型"
          value={state.model}
          onChange={(e) => store.setModel(e.target.value)}
        >
          <optgroup label="托管 CLI">
            {WEB_MODEL_OPTIONS.filter((m) => m.group === "cli").map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </optgroup>
          <optgroup label="BYOK API">
            {WEB_MODEL_OPTIONS.filter((m) => m.group === "api").map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </optgroup>
        </select>

        <select
          className={`toolbar-select policy-${state.approvalMode}`}
          aria-label="审批策略"
          value={state.approvalMode}
          onChange={(e) => void store.setApprovalPolicy(e.target.value as ApprovalPolicyModeType)}
        >
          {POLICY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <button
          type="button"
          className={`btn-secondary${state.activeCliSession ? " active" : ""}`}
          disabled={!state.connected}
          onClick={() => setCliModalOpen(true)}
        >
          {state.activeCliSession ? `CLI: ${state.activeCliSession.provider}` : "接管 CLI"}
        </button>

        <button
          type="button"
          className="btn-secondary"
          disabled={!state.connected}
          onClick={() => setWorkspaceModalOpen(true)}
        >
          项目 / 会话
          {state.projectId
            ? `: ${
                state.workspaceCatalog.find((p) => p.projectId === state.projectId)?.displayName ||
                state.projectId.slice(0, 8)
              }`
            : ""}
        </button>

        <button
          type="button"
          className="btn-secondary"
          onClick={() => store.startNewSession()}
        >
          新会话
        </button>
      </div>

      {isCliProvider && (
        <div className="cli-params-bar">
          <select
            className="cli-param-select"
            aria-label="CLI 子模型"
            value={customModelOpen ? CUSTOM_MODEL_SENTINEL : state.cliModel}
            onChange={(e) => {
              const val = e.target.value;
              if (val === CUSTOM_MODEL_SENTINEL) {
                setCustomModelDraft(state.cliModel);
                setCustomModelOpen(true);
              } else {
                setCustomModelOpen(false);
                store.setCliModel(val);
              }
            }}
          >
            <option value="">模型: 默认(CLI)</option>
            {modelPresets.map((p) => (
              <option key={p.value} value={p.value}>
                模型: {p.label}
              </option>
            ))}
            {hasCustomModelValue && (
              <option value={state.cliModel}>模型: {state.cliModel}</option>
            )}
            <option value={CUSTOM_MODEL_SENTINEL}>自定义模型…</option>
          </select>

          {supportsEffort && (
            <select
              className="cli-param-select"
              aria-label="CLI 思考强度"
              value={state.cliEffort}
              onChange={(e) => store.setCliEffort(e.target.value as CliEffortLevelType | "")}
            >
              <option value="">思考: 默认(CLI)</option>
              {CLI_EFFORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  思考: {opt.label}
                </option>
              ))}
            </select>
          )}

          {customModelOpen ? (
            <span className="cli-custom-model-row">
              <input
                className="cli-custom-model-input"
                value={customModelDraft}
                onChange={(e) => setCustomModelDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    store.setCliModel(customModelDraft);
                    setCustomModelOpen(false);
                  } else if (e.key === "Escape") {
                    setCustomModelOpen(false);
                  }
                }}
                placeholder="输入模型 ID"
              />
              <button
                type="button"
                className="btn-primary-sm"
                onClick={() => {
                  store.setCliModel(customModelDraft);
                  setCustomModelOpen(false);
                }}
              >
                确定
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setCustomModelOpen(false)}
              >
                取消
              </button>
            </span>
          ) : state.cliModel ? (
            <span className="cli-param-pill override">
              指定: {state.cliModel}
              {state.cliEffort ? ` (${state.cliEffort})` : ""}
            </span>
          ) : detectedModel ? (
            <span className="cli-param-pill" title="从会话记录识别到的实际模型">
              实测模型: {detectedModel}
            </span>
          ) : null}
        </div>
      )}

      {state.previewUrl && (
        <div className="preview-banner">
          <span>预览隧道已就绪</span>
          <a href={state.previewUrl} target="_blank" rel="noopener noreferrer">
            打开预览 →
          </a>
        </div>
      )}

      {state.goal && (
        <div className={`goal-banner status-${state.goal.status}`}>
          <div className="goal-info">
            <span className="goal-badge">Goal · {state.goal.status}</span>
            <span className="goal-text">{state.goal.goal || "自治任务"}</span>
            <span className="goal-stats">
              {state.goal.stats.turns}
              {state.goal.maxTurns ? `/${state.goal.maxTurns}` : ""} 轮
            </span>
          </div>
          <div className="goal-actions">
            {state.goal.status === "active" && (
              <button type="button" className="btn-secondary" onClick={() => store.controlGoal("pause")}>
                暂停
              </button>
            )}
            {(state.goal.status === "paused" || state.goal.status === "blocked") && (
              <button type="button" className="btn-secondary" onClick={() => store.controlGoal("resume")}>
                继续
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={() => store.controlGoal("cancel")}>
              取消
            </button>
          </div>
        </div>
      )}

      {state.actionError && (
        <div className="action-error-bar">
          <span>{state.actionError}</span>
          <button type="button" onClick={() => store.clearActionError()}>×</button>
        </div>
      )}

      {state.cliHistory && state.cliHistory.provider !== "antigravity" && (
        <div
          className={`cli-live-bar${
            state.cliHistory.desktopActive
              ? " active"
              : state.cliHistory.liveFollow
                ? " watching"
                : " paused"
          }`}
        >
          <span className="cli-live-status">
            <span
              className={`cli-live-dot${
                state.cliHistory.desktopActive
                  ? " active"
                  : state.cliHistory.liveFollow
                    ? " on"
                    : " off"
              }`}
            />
            {state.cliHistory.desktopActive
              ? "电脑端写入中（实时跟踪）"
              : state.cliHistory.liveFollow
                ? "实时跟踪电脑端 · 空闲"
                : "已暂停实时跟踪"}
          </span>
          <div className="cli-live-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={!state.connected}
              onClick={() => void store.pollCliUpdatesNow()}
            >
              刷新
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => store.setCliLiveFollow(!state.cliHistory?.liveFollow)}
            >
              {state.cliHistory.liveFollow ? "暂停" : "开启"}
            </button>
          </div>
        </div>
      )}

      <div className="messages-wrap">
        <div className="messages" ref={messagesRef} onScroll={onScrollMessages}>
          {state.cliHistory?.hasMore && (
            <div className="load-more-bar">
              <button
                type="button"
                className="btn-secondary"
                disabled={state.cliHistory.loading || !state.connected}
                onClick={() => void handleLoadMoreHistory()}
              >
                {state.cliHistory.loading ? "正在加载更早记录…" : "↑ 加载更早的 CLI 对话记录"}
              </button>
            </div>
          )}
          {state.messages.length === 0 && (
            <div className="chat-empty">
              <h2>Pocket Code 远程工作台</h2>
              <p>连接已就绪。直接发送开发指令，或输入 <code>/goal 任务描述</code> 启动多轮自治任务。</p>
            </div>
          )}
          {state.messages.map((m) => (
            <MessageRow key={m.id} message={m} />
          ))}
          {state.phase !== "idle" && (
            <div className="phase-indicator">{PHASE_LABEL[state.phase] || state.phase}</div>
          )}
          <div ref={bottomRef} />
        </div>
        {showScrollBottom && (
          <button type="button" className="scroll-bottom-btn" onClick={() => scrollToBottom()}>
            ↓ 回到底部
          </button>
        )}
      </div>

      {state.pendingApprovals.length > 0 && (
        <div className="approval-stack">
          {state.pendingApprovals.map((apr) => (
            <ApprovalCard
              key={apr.requestId}
              approval={apr}
              onRespond={(reqId, decision, reason) => store.respondApproval(reqId, decision, reason)}
            />
          ))}
        </div>
      )}

      <div className="composer-wrap">
        {pendingConflictConfirm && (
          <div className="conflict-warn-bar">
            <span>检测到电脑端正在写入此会话，并发发送可能导致代码冲突或对话分叉</span>
            <div className="conflict-warn-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setPendingConflictConfirm(null)}
              >
                继续观战
              </button>
              <button
                type="button"
                className="btn-primary-sm"
                onClick={() =>
                  dispatchSend(pendingConflictConfirm.content, pendingConflictConfirm.images)
                }
              >
                仍要发送
              </button>
            </div>
          </div>
        )}
        {images.length > 0 && (
          <div className="composer-images">
            {images.map((img, i) => (
              <div key={i} className="img-chip">
                <img src={img.uri} alt={`attachment-${i + 1}`} />
                <button
                  type="button"
                  onClick={() => setImages((prev) => prev.filter((_, idx) => idx !== i))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="composer">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg"
            multiple
            hidden
            onChange={handleImageSelect}
          />
          <button
            type="button"
            className="btn-icon"
            title="附加图片"
            onClick={() => fileInputRef.current?.click()}
            disabled={!state.connected}
          >
            📎
          </button>
          {speechSupported && (
            <button
              type="button"
              className={`btn-icon${listening ? " recording" : ""}`}
              title={listening ? "停止语音输入" : "语音输入"}
              onClick={toggleVoiceInput}
            >
              🎤
            </button>
          )}
          <textarea
            value={input}
            rows={1}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            placeholder={state.connected ? "输入消息…（/goal 多轮任务）" : "未连接"}
          />
          {state.phase !== "idle" ? (
            <button type="button" className="btn-stop" onClick={() => store.abort()}>
              中止
            </button>
          ) : (
            <button
              type="button"
              className="btn-send"
              onClick={send}
              disabled={!state.connected || (!input.trim() && images.length === 0)}
            >
              发送
            </button>
          )}
        </div>
        {(state.lastUsage || state.stopReason) && (
          <div className="composer-meta">
            {state.lastUsage && (
              <span>Tokens: {state.lastUsage.inputTokens} in / {state.lastUsage.outputTokens} out</span>
            )}
            {state.stopReason && <span>结束: {state.stopReason}</span>}
          </div>
        )}
      </div>

      {cliModalOpen && <CliSessionsModal store={store} onClose={() => setCliModalOpen(false)} />}
      {workspaceModalOpen && (
        <WorkspaceModal store={store} onClose={() => setWorkspaceModalOpen(false)} />
      )}
    </div>
  );
}

function MessageRow({ message }: { message: Message }) {
  return (
    <div className={`msg ${message.role}`}>
      {message.thinking && (
        <details className="thinking">
          <summary>思考过程</summary>
          <div className="thinking-body">
            <MarkdownView content={message.thinking} variant="thinking" />
          </div>
        </details>
      )}
      {message.toolCalls?.map((tc, i) => (
        <ToolCard key={tc.callId ?? i} tool={tc} />
      ))}
      {message.images && message.images.length > 0 && (
        <div className="msg-images">
          {message.images.map((img, i) => (
            <img key={i} src={img.uri} alt={`user-img-${i + 1}`} />
          ))}
        </div>
      )}
      {message.content && (
        <div className="bubble">
          <MarkdownView
            content={message.content}
            variant={message.role === "assistant" ? "assistant" : "user"}
          />
        </div>
      )}
      {message.modelUsed && <span className="msg-model">{message.modelUsed}</span>}
    </div>
  );
}
