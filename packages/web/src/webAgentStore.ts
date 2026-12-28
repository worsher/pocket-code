// ── Web 端 agent 编排(框架无关,移动端优先 PWA 主力工作台) ──

import {
  ServerConnection,
  applyAgentEvent,
  applyApprovalEvent,
  phaseFor,
  type ConnectionConfig,
  type ConnectionHandlers,
  type ImageAttachment,
  type Message,
  type PendingApproval,
  type StreamingPhase,
} from "@pocket-code/client-core";
import type {
  AgentEventType,
  ApprovalDecisionType,
  ApprovalPolicyModeType,
  CliEffortLevelType,
  WorkspaceProjectCatalogEntryType,
} from "@pocket-code/wire";
import { notifyIfHidden } from "./webNotifications";
import type { WebSettings } from "./webStorage";

export type CliProvider = "claude-code" | "codex" | "gemini-cli" | "antigravity";

export interface ModelOption {
  id: string;
  label: string;
  group: "cli" | "api";
}

export const WEB_MODEL_OPTIONS: ModelOption[] = [
  { id: "claude-code", label: "Claude Code (CLI)", group: "cli" },
  { id: "codex", label: "Codex (CLI)", group: "cli" },
  { id: "gemini-cli", label: "Gemini CLI", group: "cli" },
  { id: "antigravity", label: "Antigravity (CLI)", group: "cli" },
  { id: "claude-sonnet", label: "Claude Sonnet (API)", group: "api" },
  { id: "gpt-4o", label: "GPT-4o (API)", group: "api" },
  { id: "gemini-flash", label: "Gemini Flash (API)", group: "api" },
  { id: "deepseek", label: "DeepSeek (API)", group: "api" },
];

export interface ChangedFileEntry {
  path: string;
  changeType: "created" | "modified" | "deleted";
  oldContent?: string;
  newContent?: string;
  updatedAt: number;
}

export interface LocalCliSession {
  provider: CliProvider;
  sessionId: string;
  title: string;
  updatedAt: number;
  workspace: string;
}

export interface GoalBannerState {
  status: "active" | "paused" | "blocked" | "complete";
  goal?: string;
  stopReason?: string;
  stats: { turns: number; inputTokens: number; outputTokens: number };
  maxTurns?: number;
}

export interface UsageSnapshot {
  inputTokens: number;
  outputTokens: number;
}

export interface ServerSessionSummary {
  sessionId: string;
  projectId: string;
  title: string;
  modelKey: string;
  updatedAt: number;
  messageCount: number;
}

export interface CliHistoryPagination {
  provider: CliProvider;
  cliSessionId: string;
  workspace?: string;
  hasMore: boolean;
  nextCursor?: string;
  tailCursor?: string;
  liveFollow: boolean;
  desktopActive: boolean;
  lastUpdatedAt?: number;
  loading: boolean;
}

export interface AgentState {
  messages: Message[];
  phase: StreamingPhase;
  connected: boolean;
  authError: string | null;
  sessionId: string | null;
  projectId: string | null;
  workspaceCatalog: WorkspaceProjectCatalogEntryType[];
  sessions: ServerSessionSummary[];
  sessionsLoading: boolean;
  sessionsError: string | null;
  model: string;
  cliModel: string;
  cliEffort: CliEffortLevelType | "";
  approvalMode: ApprovalPolicyModeType;
  pendingApprovals: PendingApproval[];
  changedFiles: Record<string, ChangedFileEntry>;
  fileChangeSeq: number;
  goal: GoalBannerState | null;
  stopReason: string | null;
  cliSessions: LocalCliSession[];
  cliSessionsLoading: boolean;
  cliSessionsError: string | null;
  activeCliSession: { provider: CliProvider; cliSessionId: string } | null;
  cliHistory: CliHistoryPagination | null;
  lastUsage: UsageSnapshot | null;
  previewUrl: string | null;
  notificationsEnabled: boolean;
  actionError: string | null;
}

type RawImportedCliMsg = {
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  toolCalls?: Array<{ toolName: string; args: Record<string, unknown> }>;
  modelUsed?: string;
};

function toImportedUiMessages(items: RawImportedCliMsg[], prefix: string): Message[] {
  const now = Date.now();
  return items.map((m, i) => ({
    id: `${prefix}_${i}_${now}`,
    role: m.role,
    content: m.content,
    ...(m.thinking ? { thinking: m.thinking } : {}),
    ...(m.modelUsed ? { modelUsed: m.modelUsed } : {}),
    ...(m.toolCalls && m.toolCalls.length > 0
      ? {
          toolCalls: m.toolCalls.map((tc, idx) => ({
            callId: `${prefix}_${i}_tc_${idx}`,
            toolName: tc.toolName,
            args: tc.args,
            result: Object.keys(tc.args).length > 0 ? tc.args : "已执行",
          })),
        }
      : {}),
    timestamp: now + i,
  }));
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class WebAgentStore {
  private state: AgentState;
  private listeners = new Set<() => void>();
  private toolCallMeta = new Map<string, { name: string; path?: string }>();
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private liveInFlight = false;
  private visibilityListener: (() => void) | null = null;
  readonly conn: ServerConnection;

  constructor(
    private settings: WebSettings,
    private onSettingsPatch?: (patch: Partial<WebSettings>) => void
  ) {
    this.state = {
      messages: [],
      phase: "idle",
      connected: false,
      authError: null,
      sessionId: settings.sessionId ?? null,
      projectId: settings.projectId ?? null,
      workspaceCatalog: [],
      sessions: [],
      sessionsLoading: false,
      sessionsError: null,
      model: settings.model || "claude-code",
      cliModel: settings.cliModel || "",
      cliEffort: settings.cliEffort || "",
      approvalMode: settings.approvalMode || "safe",
      pendingApprovals: [],
      changedFiles: {},
      fileChangeSeq: 0,
      goal: null,
      stopReason: null,
      cliSessions: [],
      cliSessionsLoading: false,
      cliSessionsError: null,
      activeCliSession: null,
      cliHistory: null,
      lastUsage: null,
      previewUrl: null,
      notificationsEnabled: Boolean(settings.notificationsEnabled),
      actionError: null,
    };

    const config: ConnectionConfig = {
      getServerUrl: () => (this.settings.mode === "relay" ? this.settings.relayUrl : this.settings.serverUrl),
      isRelayMode: () => this.settings.mode === "relay",
      getRelayOptions: () => ({
        machineId: this.settings.relayMachineId,
        deviceId: this.settings.deviceId,
        token: this.settings.relayToken,
        publicKey: this.settings.relayPublicKey,
        keyId: this.settings.relayKeyId,
      }),
      getAuthToken: () => this.settings.authToken,
      getDeviceId: () => this.settings.deviceId,
      buildInitPayload: () => ({
        workspaceProtocolVersion: 2,
        ...(this.state.projectId ? { projectId: this.state.projectId } : {}),
        ...(this.state.sessionId ? { sessionId: this.state.sessionId } : {}),
        model: this.state.model,
        ...(this.state.cliModel ? { cliModel: this.state.cliModel } : {}),
        ...(this.state.cliEffort ? { cliEffort: this.state.cliEffort } : {}),
        approvalMode: this.state.approvalMode,
      }),
      isRelayPaired: () => Boolean(this.settings.relayToken && this.settings.relayMachineId),
      onTokenPersist: (token, machineId) => {
        this.persistSettings({ relayToken: token, relayMachineId: machineId });
      },
      onEncryptionKeyPersist: (key) => {
        this.persistSettings({ relayPublicKey: key.publicKey, relayKeyId: key.keyId });
      },
    };

    const handlers: ConnectionHandlers = {
      onAgentEvent: (ev) => this.handleAgentEvent(ev),
      onAuth: (token) => {
        this.persistSettings({ authToken: token });
      },
      onSession: (sessionId, workspaceScope, workspaceCatalog, hydration) => {
        const nextProjectId = workspaceScope?.projectId ?? this.state.projectId;
        const patch: Partial<AgentState> = {
          sessionId,
          projectId: nextProjectId,
          ...(workspaceCatalog ? { workspaceCatalog } : {}),
          actionError: null,
        };
        if (
          this.state.messages.length === 0 &&
          hydration?.messages &&
          hydration.messages.length > 0
        ) {
          patch.messages = toImportedUiMessages(hydration.messages, "sess_hyd");
        }
        let nextModel: string | undefined;
        if (hydration?.cliSession) {
          const cs = hydration.cliSession;
          patch.activeCliSession = {
            provider: cs.provider,
            cliSessionId: cs.cliSessionId,
          };
          patch.model = cs.provider;
          nextModel = cs.provider;
          patch.cliHistory = {
            provider: cs.provider,
            cliSessionId: cs.cliSessionId,
            ...(cs.workspace ? { workspace: cs.workspace } : {}),
            hasMore: Boolean(cs.hasMore),
            ...(cs.nextCursor ? { nextCursor: cs.nextCursor } : {}),
            ...(cs.tailCursor ? { tailCursor: cs.tailCursor } : {}),
            liveFollow: cs.provider !== "antigravity" && Boolean(cs.tailCursor),
            desktopActive: Boolean(cs.desktopActive),
            ...(cs.updatedAt !== undefined ? { lastUpdatedAt: cs.updatedAt } : {}),
            loading: false,
          };
        } else if (hydration?.modelKey && !this.state.activeCliSession) {
          patch.model = hydration.modelKey;
          nextModel = hydration.modelKey;
        }
        if (hydration?.cliModel !== undefined) {
          patch.cliModel = hydration.cliModel;
        }
        if (hydration?.cliEffort !== undefined) {
          patch.cliEffort = hydration.cliEffort;
        }
        this.setState(patch);
        this.persistSettings({
          sessionId,
          ...(nextProjectId ? { projectId: nextProjectId } : {}),
          ...(nextModel ? { model: nextModel } : {}),
          ...(hydration?.cliModel !== undefined ? { cliModel: hydration.cliModel } : {}),
          ...(hydration?.cliEffort !== undefined ? { cliEffort: hydration.cliEffort } : {}),
        });
      },
      onSessionReady: () => {
        this.setState({ connected: true, authError: null });
        this.ensureLiveLoop();
      },
      onConnected: () => this.setState({ connected: false, authError: null }),
      onDisconnected: () => {
        this.stopLiveLoop();
        this.setState({ connected: false });
      },
      onAuthError: (message) => this.setState({ authError: message }),
      onApprovalMode: (mode) => {
        this.setState({ approvalMode: mode });
        this.persistSettings({ approvalMode: mode });
      },
      onFileChanged: () => {
        // Handled in onAgentEvent to avoid double-counting fileChangeSeq and to keep inline diffs.
      },
    };

    this.conn = new ServerConnection(config, handlers);
  }

  getState(): AgentState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  connect(): void {
    this.conn.connect();
  }

  disconnect(): void {
    this.stopLiveLoop();
    this.conn.disconnect();
  }

  clearActionError(): void {
    if (this.state.actionError) this.setState({ actionError: null });
  }

  sendMessage(content: string, images?: ImageAttachment[]): void {
    const trimmed = content.trim();
    if (!trimmed && (!images || images.length === 0)) return;

    const now = Date.now();
    const turnId = `turn_${globalThis.crypto.randomUUID()}`;
    const user: Message = {
      id: `u_${turnId}`,
      turnId,
      role: "user",
      content: trimmed,
      ...(images && images.length > 0 ? { images } : {}),
      timestamp: now,
    };
    const pendingModelLabel = this.state.cliModel
      ? `${this.state.model} · ${this.state.cliModel}${this.state.cliEffort ? ` (${this.state.cliEffort})` : ""}`
      : this.state.cliEffort
        ? `${this.state.model} (${this.state.cliEffort})`
        : this.state.model;

    const pending: Message = {
      id: `a_${turnId}`,
      turnId,
      role: "assistant",
      content: "",
      timestamp: now,
      pending: true,
      modelUsed: pendingModelLabel,
    };

    const payload: Record<string, unknown> = {
      type: "message",
      turnId,
      content: trimmed || "请查看附件图片",
      model: this.state.model,
      cliModel: this.state.cliModel,
      cliEffort: this.state.cliEffort,
    };
    if (images && images.length > 0) {
      payload.images = images.map((img) => ({
        base64: img.base64,
        mimeType: img.mimeType,
      }));
    }

    const sent = this.conn.isReady && this.conn.sendRaw(payload);
    if (!sent) {
      this.setState({
        messages: [
          ...this.state.messages,
          user,
          { ...pending, pending: false, content: "Error: 未连接,消息未发送" },
        ],
        phase: "idle",
      });
      return;
    }

    this.setState({
      messages: [...this.state.messages, user, pending],
      phase: "connecting",
      stopReason: null,
      actionError: null,
    });
  }

  abort(): void {
    if (this.conn.isOpen) {
      this.conn.sendRaw({ type: "abort" });
    }
    this.setState({ phase: "idle", stopReason: "aborted" });
  }

  setModel(model: string): void {
    if (model !== this.state.model) {
      this.setState({ model, cliModel: "", cliEffort: "" });
      this.persistSettings({ model, cliModel: "", cliEffort: "" });
      return;
    }
    this.setState({ model });
    this.persistSettings({ model });
  }

  setCliModel(cliModel: string): void {
    const trimmed = cliModel.trim();
    this.setState({ cliModel: trimmed });
    this.persistSettings({ cliModel: trimmed });
  }

  setCliEffort(cliEffort: CliEffortLevelType | ""): void {
    this.setState({ cliEffort });
    this.persistSettings({ cliEffort });
  }

  async setApprovalPolicy(mode: ApprovalPolicyModeType): Promise<void> {
    const previous = this.state.approvalMode;
    this.setState({ approvalMode: mode, actionError: null });
    this.persistSettings({ approvalMode: mode });
    if (!this.conn.isReady) return;
    try {
      const resp = await this.conn.setApprovalPolicy(mode);
      this.setState({ approvalMode: resp.mode });
      this.persistSettings({ approvalMode: resp.mode });
    } catch (err) {
      this.setState({
        approvalMode: previous,
        actionError: `切换审批策略失败: ${err instanceof Error ? err.message : String(err)}`,
      });
      this.persistSettings({ approvalMode: previous });
    }
  }

  async respondApproval(
    requestId: string,
    decision: ApprovalDecisionType,
    reason?: string
  ): Promise<void> {
    try {
      const resp = await this.conn.sendApprovalResponse(requestId, decision, reason);
      if (resp.accepted) {
        this.setState({
          pendingApprovals: this.state.pendingApprovals.filter((p) => p.requestId !== requestId),
          actionError: null,
        });
      } else {
        this.setState({
          pendingApprovals: this.state.pendingApprovals.filter((p) => p.requestId !== requestId),
          actionError: "该审批请求已失效或超时",
        });
      }
    } catch (err) {
      this.setState({
        actionError: `提交审批失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  async loadCliSessions(scope?: "workspace" | "all"): Promise<void> {
    this.setState({ cliSessionsLoading: true, cliSessionsError: null });
    try {
      const resp = await this.conn.listCliSessions(scope);
      const sorted = [...(resp.sessions ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
      this.setState({ cliSessions: sorted, cliSessionsLoading: false });
    } catch (err) {
      this.setState({
        cliSessionsLoading: false,
        cliSessionsError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async adoptCliSession(
    provider: CliProvider,
    cliSessionId: string,
    opts?: { workspace?: string; importHistory?: boolean }
  ): Promise<void> {
    try {
      const resp = await this.conn.adoptCliSession(provider, cliSessionId, opts);
      const importedMsgs = toImportedUiMessages(resp.messages ?? [], "cli_imp");
      const cliHistory: CliHistoryPagination = {
        provider: resp.provider,
        cliSessionId: resp.cliSessionId,
        ...(resp.workspace ? { workspace: resp.workspace } : {}),
        hasMore: Boolean(resp.hasMore),
        ...(resp.nextCursor ? { nextCursor: resp.nextCursor } : {}),
        ...(resp.tailCursor ? { tailCursor: resp.tailCursor } : {}),
        liveFollow: resp.provider !== "antigravity" && Boolean(resp.tailCursor),
        desktopActive: Boolean(resp.desktopActive),
        loading: false,
      };

      if (resp.switchedProjectId && resp.switchedSessionId) {
        this.stopLiveLoop();
        this.toolCallMeta.clear();
        this.conn.disconnect();
        this.conn.resetSessionCursor();
        this.persistSettings({
          sessionId: resp.switchedSessionId,
          projectId: resp.switchedProjectId,
          model: resp.provider,
        });
        this.setState({
          messages: importedMsgs,
          phase: "idle",
          sessionId: resp.switchedSessionId,
          projectId: resp.switchedProjectId,
          model: resp.provider,
          activeCliSession: { provider: resp.provider, cliSessionId: resp.cliSessionId },
          cliHistory,
          pendingApprovals: [],
          changedFiles: {},
          goal: null,
          stopReason: null,
          previewUrl: null,
          actionError: null,
        });
        this.conn.connect();
        return;
      }

      this.setState({
        activeCliSession: { provider: resp.provider, cliSessionId: resp.cliSessionId },
        cliHistory,
        model: resp.provider,
        ...(importedMsgs.length > 0 && this.state.messages.length === 0
          ? { messages: importedMsgs }
          : {}),
        actionError: null,
      });
      this.persistSettings({ model: resp.provider });
      this.ensureLiveLoop();
    } catch (err) {
      this.setState({
        actionError: `接管 CLI 会话失败: ${err instanceof Error ? err.message : String(err)}`,
      });
      throw err;
    }
  }

  async loadMoreCliHistory(): Promise<number> {
    const h = this.state.cliHistory;
    if (!h || !h.hasMore || !h.nextCursor || h.loading) return 0;
    this.setState({ cliHistory: { ...h, loading: true }, actionError: null });
    try {
      const resp = await this.conn.loadCliHistory({
        provider: h.provider,
        cliSessionId: h.cliSessionId,
        ...(h.workspace ? { workspace: h.workspace } : {}),
        before: h.nextCursor,
        limit: 30,
      });
      const older = toImportedUiMessages(
        resp.messages ?? [],
        `cli_old_${this.state.messages.length}`
      );
      this.setState({
        messages: [...older, ...this.state.messages],
        cliHistory: {
          ...h,
          hasMore: Boolean(resp.hasMore),
          ...(resp.nextCursor ? { nextCursor: resp.nextCursor } : { nextCursor: undefined }),
          loading: false,
        },
      });
      return older.length;
    } catch (err) {
      this.setState({
        cliHistory: { ...h, loading: false },
        actionError: `加载更早对话失败: ${err instanceof Error ? err.message : String(err)}`,
      });
      return 0;
    }
  }

  createGoal(content: string, acceptance?: string): void {
    const trimmed = content.trim();
    if (!trimmed) return;
    const turnId = `goal_${globalThis.crypto.randomUUID()}`;
    const sent =
      this.conn.isReady &&
      this.conn.sendRaw({
        type: "goal-create",
        turnId,
        content: trimmed,
        ...(acceptance ? { acceptance } : {}),
      });
    if (!sent) {
      this.setState({ actionError: "未连接，无法创建 Goal 任务" });
      return;
    }
    this.setState({ actionError: null, phase: "connecting" });
  }

  controlGoal(action: "pause" | "resume" | "cancel"): void {
    const payload: Record<string, unknown> = { type: "goal-control", action };
    if (action === "resume") {
      payload.turnId = `goal_${globalThis.crypto.randomUUID()}`;
    }
    if (!this.conn.isReady || !this.conn.sendRaw(payload)) {
      this.setState({ actionError: "未连接，无法操作 Goal 任务" });
    }
  }

  setCliLiveFollow(enabled: boolean): void {
    const h = this.state.cliHistory;
    if (!h) return;
    this.setState({ cliHistory: { ...h, liveFollow: enabled } });
    if (enabled) {
      this.ensureLiveLoop();
      void this.pollCliUpdatesNow();
    } else {
      this.stopLiveLoop();
    }
  }

  async pollCliUpdatesNow(syncCursorOnly = false): Promise<number> {
    const h = this.state.cliHistory;
    if (!h || !this.state.connected || h.provider === "antigravity" || this.liveInFlight) {
      return 0;
    }
    this.liveInFlight = true;
    try {
      const resp = await this.conn.pollCliUpdates({
        provider: h.provider,
        cliSessionId: h.cliSessionId,
        ...(h.workspace ? { workspace: h.workspace } : {}),
        ...(h.tailCursor ? { after: h.tailCursor } : {}),
        ...(syncCursorOnly ? { syncCursorOnly: true } : {}),
      });
      const current = this.state.cliHistory;
      if (!current || current.cliSessionId !== h.cliSessionId) return 0;
      const appended = syncCursorOnly
        ? []
        : toImportedUiMessages(resp.messages ?? [], `cli_live_${this.state.messages.length}`);
      this.setState({
        ...(appended.length > 0 ? { messages: [...this.state.messages, ...appended] } : {}),
        cliHistory: {
          ...current,
          ...(resp.tailCursor ? { tailCursor: resp.tailCursor } : {}),
          desktopActive: Boolean(resp.desktopActive),
          ...(resp.updatedAt !== undefined ? { lastUpdatedAt: resp.updatedAt } : {}),
        },
      });
      return appended.length;
    } catch {
      /* transient poll errors stay silent; next tick retries */
      return 0;
    } finally {
      this.liveInFlight = false;
    }
  }

  private ensureLiveLoop(): void {
    const h = this.state.cliHistory;
    if (!this.state.connected || !h || !h.liveFollow || h.provider === "antigravity") {
      this.stopLiveLoop();
      return;
    }
    if (
      typeof document !== "undefined" &&
      !this.visibilityListener &&
      typeof document.addEventListener === "function"
    ) {
      this.visibilityListener = () => {
        if (document.visibilityState === "visible" && this.state.cliHistory?.liveFollow) {
          void this.pollCliUpdatesNow();
        }
      };
      document.addEventListener("visibilitychange", this.visibilityListener);
    }
    if (this.liveTimer) return;
    const schedule = () => {
      const cur = this.state.cliHistory;
      if (!this.state.connected || !cur || !cur.liveFollow || cur.provider === "antigravity") {
        this.liveTimer = null;
        return;
      }
      const delay = cur.desktopActive ? 1500 : 3000;
      this.liveTimer = setTimeout(() => {
        this.liveTimer = null;
        const hidden =
          typeof document !== "undefined" && document.visibilityState === "hidden";
        if (!hidden && this.state.phase === "idle") {
          void this.pollCliUpdatesNow().finally(() => schedule());
        } else {
          schedule();
        }
      }, delay);
    };
    schedule();
  }

  private stopLiveLoop(): void {
    if (this.liveTimer) {
      clearTimeout(this.liveTimer);
      this.liveTimer = null;
    }
    if (
      this.visibilityListener &&
      typeof document !== "undefined" &&
      typeof document.removeEventListener === "function"
    ) {
      document.removeEventListener("visibilitychange", this.visibilityListener);
      this.visibilityListener = null;
    }
  }

  startNewSession(): void {
    this.stopLiveLoop();
    this.toolCallMeta.clear();
    this.conn.disconnect();
    this.conn.resetSessionCursor();
    this.persistSettings({ sessionId: undefined });
    this.setState({
      messages: [],
      phase: "idle",
      sessionId: null,
      pendingApprovals: [],
      changedFiles: {},
      goal: null,
      stopReason: null,
      activeCliSession: null,
      cliHistory: null,
      lastUsage: null,
      previewUrl: null,
      actionError: null,
    });
    this.conn.connect();
  }

  setNotificationsEnabled(enabled: boolean): void {
    this.setState({ notificationsEnabled: enabled });
    this.persistSettings({ notificationsEnabled: enabled });
  }

  async loadSessions(projectId?: string): Promise<void> {
    this.setState({ sessionsLoading: true, sessionsError: null });
    try {
      const resp = await this.conn.listSessions(projectId ?? this.state.projectId ?? undefined);
      const parsed: ServerSessionSummary[] = (resp.sessions ?? []).map((raw) => {
        const msgs = raw.messages;
        const rawCount = Number(
          raw.messageCount ??
            raw.message_count ??
            (Array.isArray(msgs) ? msgs.length : 0)
        );
        return {
          sessionId: String(raw.sessionId ?? raw.session_id ?? ""),
          projectId: String(raw.projectId ?? raw.project_id ?? ""),
          title: String(raw.title ?? "未命名会话"),
          modelKey: String(raw.modelKey ?? raw.model_key ?? ""),
          updatedAt: Number(raw.updatedAt ?? raw.updated_at ?? 0),
          messageCount: Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : 0,
        };
      }).filter((s) => Boolean(s.sessionId));
      parsed.sort((a, b) => b.updatedAt - a.updatedAt);
      this.setState({ sessions: parsed, sessionsLoading: false });
    } catch (err) {
      this.setState({
        sessionsLoading: false,
        sessionsError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  switchSession(sessionId: string, projectId?: string): void {
    const nextProjectId = projectId || this.state.projectId;
    this.stopLiveLoop();
    this.toolCallMeta.clear();
    this.conn.disconnect();
    this.conn.resetSessionCursor();
    this.persistSettings({
      sessionId,
      ...(nextProjectId ? { projectId: nextProjectId } : {}),
    });
    this.setState({
      messages: [],
      phase: "idle",
      sessionId,
      projectId: nextProjectId,
      pendingApprovals: [],
      changedFiles: {},
      goal: null,
      stopReason: null,
      cliHistory: null,
      actionError: null,
    });
    this.conn.connect();
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      const resp = await this.conn.deleteSession(sessionId);
      if (!resp.success) {
        this.setState({ actionError: "删除会话失败（可能不存在或无权限）" });
        return;
      }
      this.setState({
        sessions: this.state.sessions.filter((s) => s.sessionId !== sessionId),
      });
      if (this.state.sessionId === sessionId) {
        this.startNewSession();
      }
    } catch (err) {
      this.setState({
        actionError: `删除会话失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  switchProject(projectId: string): void {
    this.stopLiveLoop();
    this.toolCallMeta.clear();
    this.conn.disconnect();
    this.conn.resetSessionCursor();
    this.persistSettings({ projectId, sessionId: undefined });
    this.setState({
      messages: [],
      phase: "idle",
      sessionId: null,
      projectId,
      pendingApprovals: [],
      changedFiles: {},
      goal: null,
      stopReason: null,
      activeCliSession: null,
      cliHistory: null,
      lastUsage: null,
      previewUrl: null,
      sessions: [],
      actionError: null,
    });
    this.conn.connect();
  }

  async bindLinkedProject(path: string, displayName?: string): Promise<void> {
    const trimmed = path.trim();
    if (!trimmed) throw new Error("请输入开发机项目绝对路径");
    const resp = await this.conn.bindLinkedWorkspace({
      projectId: globalThis.crypto.randomUUID(),
      path: trimmed,
      ...(displayName?.trim() ? { displayName: displayName.trim() } : {}),
    });
    if (resp.status === "imported" && resp.project) {
      this.switchProject(resp.project.projectId);
      return;
    }
    throw new Error(resp.error || `绑定状态: ${resp.status}`);
  }

  private handleAgentEvent(ev: AgentEventType): void {
    const messages = applyAgentEvent(this.state.messages, ev);
    const pendingApprovals = applyApprovalEvent(this.state.pendingApprovals, ev);
    const phase = phaseFor(ev) ?? this.state.phase;
    const patch: Partial<AgentState> = { messages, pendingApprovals, phase };

    if (ev.type === "tool-call") {
      const pathArg = typeof ev.args.path === "string" ? ev.args.path : undefined;
      this.toolCallMeta.set(ev.callId, { name: ev.name, path: pathArg });
    } else if (ev.type === "tool-result") {
      const meta = this.toolCallMeta.get(ev.callId);
      const res = ev.result;
      if (
        isObjectRecord(res) &&
        res.success === true &&
        typeof res.newContent === "string" &&
        (meta?.name === "writeFile" || meta?.name === "editFile" || typeof res.oldContent === "string")
      ) {
        const filePath =
          (typeof res.path === "string" && res.path) || meta?.path || "unknown";
        const isNew = res.isNew === true || res.oldContent === undefined;
        patch.changedFiles = {
          ...this.state.changedFiles,
          [filePath]: {
            path: filePath,
            changeType: isNew ? "created" : "modified",
            oldContent: typeof res.oldContent === "string" ? res.oldContent : "",
            newContent: res.newContent,
            updatedAt: Date.now(),
          },
        };
      }
    } else if (ev.type === "file-changed") {
      const existing = this.state.changedFiles[ev.path];
      patch.fileChangeSeq = this.state.fileChangeSeq + 1;
      patch.changedFiles = {
        ...this.state.changedFiles,
        [ev.path]: {
          ...existing,
          path: ev.path,
          changeType: ev.changeType,
          ...(typeof ev.oldContent === "string" ? { oldContent: ev.oldContent } : {}),
          ...(typeof ev.newContent === "string" ? { newContent: ev.newContent } : {}),
          updatedAt: Date.now(),
        },
      };
    } else if (ev.type === "goal-updated") {
      if (ev.change === "cleared") {
        patch.goal = null;
      } else {
        patch.goal = {
          status: ev.status,
          goal: ev.goal ?? this.state.goal?.goal,
          stopReason: ev.stopReason,
          stats: ev.stats,
          maxTurns: ev.maxTurns ?? this.state.goal?.maxTurns,
        };
      }
    } else if (ev.type === "usage") {
      patch.lastUsage = {
        inputTokens: ev.inputTokens,
        outputTokens: ev.outputTokens,
      };
    } else if (ev.type === "preview-available") {
      patch.previewUrl = ev.url;
    } else if (ev.type === "done") {
      patch.stopReason = ev.stopReason ?? "end_turn";
      if (ev.usage) {
        patch.lastUsage = {
          inputTokens: ev.usage.inputTokens,
          outputTokens: ev.usage.outputTokens,
        };
      }
      if (this.state.notificationsEnabled) {
        notifyIfHidden("Pocket Code · 任务已完成", "远程会话已结束本轮执行", "pc-done");
      }
      if (this.state.cliHistory?.liveFollow) {
        void this.pollCliUpdatesNow(true);
      }
    } else if (ev.type === "approval-request") {
      if (this.state.notificationsEnabled) {
        notifyIfHidden(
          "Pocket Code · 需要高危操作审批",
          ev.summary || `${ev.toolName} (${ev.riskLevel})`,
          `pc-apr-${ev.requestId}`
        );
      }
    } else if (ev.type === "error") {
      if (this.state.notificationsEnabled) {
        notifyIfHidden("Pocket Code · 执行出错", ev.message, "pc-error");
      }
    }

    this.setState(patch);
  }

  private persistSettings(patch: Partial<WebSettings>): void {
    this.settings = { ...this.settings, ...patch };
    this.onSettingsPatch?.(patch);
  }

  private setState(patch: Partial<AgentState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}
