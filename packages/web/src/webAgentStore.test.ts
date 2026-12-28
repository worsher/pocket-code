import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebAgentStore } from "./webAgentStore";
import type { WebSettings } from "./webStorage";

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CLOSED;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  receive(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const SETTINGS: WebSettings = {
  mode: "lan",
  serverUrl: "ws://localhost:8787",
  relayUrl: "",
  relayMachineId: "",
  deviceId: "web_test",
};

function connectReady(store: WebAgentStore): FakeWebSocket {
  store.connect();
  const ws = FakeWebSocket.instances.at(-1)!;
  ws.open();
  ws.receive({ type: "session", sessionId: "s_1", backlogPending: true, approvalMode: "safe" });
  ws.receive({ type: "session-ready", sessionId: "s_1" });
  return ws;
}

describe("WebAgentStore", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("streams a full turn: send → text-delta → tool-call/result → done", () => {
    const store = new WebAgentStore(SETTINGS);
    const seen: string[] = [];
    store.subscribe(() => seen.push(store.getState().phase));
    store.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    expect(store.getState().connected).toBe(false);
    ws.receive({ type: "session", sessionId: "s_1", backlogPending: true });
    expect(store.getState().connected).toBe(false);
    ws.receive({ type: "session-ready", sessionId: "s_1" });
    expect(store.getState().connected).toBe(true);

    store.sendMessage("改一下 README");
    const outbound = JSON.parse(ws.sent.at(-1)!);
    expect(outbound).toMatchObject({ type: "message", content: "改一下 README", model: "claude-code" });
    expect(outbound.turnId).toMatch(/^turn_/);
    expect(store.getState().messages).toHaveLength(2); // user + pending assistant

    ws.receive({ type: "text-delta", text: "好的" });
    ws.receive({ type: "tool-call", callId: "c1", name: "writeFile", args: { path: "README.md" } });
    ws.receive({
      type: "tool-result",
      callId: "c1",
      result: { success: true, path: "README.md", oldContent: "old", newContent: "x" },
    });
    ws.receive({ type: "done", stopReason: "end_turn" });

    const state = store.getState();
    const assistant = state.messages.at(-1)!;
    expect(assistant.content).toBe("好的");
    expect(assistant.toolCalls).toHaveLength(1);
    expect(assistant.toolCalls![0].result).toMatchObject({ success: true });
    expect(state.changedFiles["README.md"]).toMatchObject({
      path: "README.md",
      oldContent: "old",
      newContent: "x",
    });
    expect(state.stopReason).toBe("end_turn");
    expect(state.phase).toBe("idle");
    expect(seen).toContain("generating");
  });

  it("marks pending message as error and resets phase when socket is closed", () => {
    const store = new WebAgentStore(SETTINGS);
    store.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.readyState = FakeWebSocket.CLOSED;

    store.sendMessage("hi");

    expect(ws.sent.some((raw) => JSON.parse(raw).type === "message")).toBe(false);
    const state = store.getState();
    expect(state.messages.at(-1)!.content).toContain("未发送");
    expect(state.phase).toBe("idle");
  });

  it("captures sessionId and surfaces auth errors", () => {
    const store = new WebAgentStore(SETTINGS);
    store.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.receive({ type: "session", sessionId: "s_1" });
    expect(store.getState().sessionId).toBe("s_1");
    ws.receive({ type: "error", error: "Unauthorized device" });
    expect(store.getState().authError).toContain("重新配对");
  });

  it("persists LAN authToken via onSettingsPatch", () => {
    const patches: Partial<WebSettings>[] = [];
    const store = new WebAgentStore(SETTINGS, (patch) => patches.push(patch));
    store.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.receive({ type: "auth", token: "tok_lan_123", userId: "u_1" });
    expect(patches).toContainEqual({ authToken: "tok_lan_123" });
  });

  it("handles approval-request lifecycle and policy switching", async () => {
    const patches: Partial<WebSettings>[] = [];
    const store = new WebAgentStore(SETTINGS, (patch) => patches.push(patch));
    const ws = connectReady(store);

    ws.receive({
      type: "approval-request",
      requestId: "apr_1",
      toolName: "runCommand",
      args: { command: "rm -rf build" },
      riskLevel: "exec",
      summary: "Execute rm -rf build",
      timeoutMs: 300000,
    });
    expect(store.getState().pendingApprovals).toHaveLength(1);

    const respondP = store.respondApproval("apr_1", "allow-once");
    const aprFrame = JSON.parse(ws.sent.at(-1)!);
    expect(aprFrame).toMatchObject({
      type: "approval-response",
      requestId: "apr_1",
      decision: "allow-once",
    });
    ws.receive({ type: "approval-ack", requestId: "apr_1", accepted: true, _reqId: aprFrame._reqId });
    await respondP;
    expect(store.getState().pendingApprovals).toHaveLength(0);

    const policyP = store.setApprovalPolicy("auto-edit");
    const polFrame = JSON.parse(ws.sent.at(-1)!);
    expect(polFrame).toMatchObject({ type: "set-approval-policy", mode: "auto-edit" });
    ws.receive({ type: "approval-policy-updated", mode: "auto-edit", _reqId: polFrame._reqId });
    await policyP;
    expect(store.getState().approvalMode).toBe("auto-edit");
    expect(patches.some((p) => p.approvalMode === "auto-edit")).toBe(true);
  });

  it("supports abort, goal updates, file-changed tracking, and CLI session adoption", async () => {
    const store = new WebAgentStore(SETTINGS);
    const ws = connectReady(store);

    store.sendMessage("long task");
    store.abort();
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "abort" });
    expect(store.getState().phase).toBe("idle");
    expect(store.getState().stopReason).toBe("aborted");

    ws.receive({
      type: "goal-updated",
      status: "active",
      change: "lifecycle",
      goal: "Ship Wave 2C",
      stats: { turns: 1, inputTokens: 100, outputTokens: 50 },
      maxTurns: 10,
    });
    expect(store.getState().goal).toMatchObject({ status: "active", goal: "Ship Wave 2C" });

    ws.receive({ type: "file-changed", path: "src/app.ts", changeType: "modified" });
    expect(store.getState().fileChangeSeq).toBe(1);
    expect(store.getState().changedFiles["src/app.ts"]).toMatchObject({
      path: "src/app.ts",
      changeType: "modified",
    });

    const listP = store.loadCliSessions("all");
    const listFrame = JSON.parse(ws.sent.at(-1)!);
    expect(listFrame).toMatchObject({ type: "list-cli-sessions", scope: "all" });
    ws.receive({
      type: "cli-sessions-list",
      _reqId: listFrame._reqId,
      sessions: [
        {
          provider: "claude-code",
          sessionId: "cli_abc",
          title: "Refactor router",
          updatedAt: 2000,
          workspace: "/repo",
        },
      ],
    });
    await listP;
    expect(store.getState().cliSessions).toHaveLength(1);

    const adoptP = store.adoptCliSession("claude-code", "cli_abc", {
      workspace: "/repo",
      importHistory: true,
    });
    const adoptFrame = JSON.parse(ws.sent.at(-1)!);
    expect(adoptFrame).toMatchObject({
      type: "adopt-cli-session",
      provider: "claude-code",
      cliSessionId: "cli_abc",
      workspace: "/repo",
      importHistory: true,
    });
    ws.receive({
      type: "cli-session-adopted",
      provider: "claude-code",
      cliSessionId: "cli_abc",
      messages: [
        { role: "user", content: "old question" },
        {
          role: "assistant",
          content: "old answer",
          thinking: "checked files",
          toolCalls: [{ toolName: "Read", args: { file_path: "a.ts" } }],
        },
      ],
      hasMore: true,
      nextCursor: "b:1024",
      tailCursor: "b:4096",
      desktopActive: true,
      switchedProjectId: "22222222-2222-4222-8222-222222222222",
      switchedSessionId: "s_switched",
      _reqId: adoptFrame._reqId,
    });
    await adoptP;
    expect(store.getState().activeCliSession).toEqual({
      provider: "claude-code",
      cliSessionId: "cli_abc",
    });
    expect(store.getState().projectId).toBe("22222222-2222-4222-8222-222222222222");
    expect(store.getState().sessionId).toBe("s_switched");
    expect(store.getState().messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      "user:old question",
      "assistant:old answer",
    ]);
    expect(store.getState().messages[1].thinking).toBe("checked files");
    expect(store.getState().messages[1].toolCalls?.[0].toolName).toBe("Read");
    expect(store.getState().cliHistory).toMatchObject({
      hasMore: true,
      nextCursor: "b:1024",
      tailCursor: "b:4096",
      liveFollow: true,
      desktopActive: true,
    });

    // Reconnect opened a new WebSocket for the switched project session.
    const ws2 = FakeWebSocket.instances.at(-1)!;
    ws2.open();
    ws2.receive({ type: "session", sessionId: "s_switched", projectId: "22222222-2222-4222-8222-222222222222" });
    ws2.receive({ type: "session-ready", sessionId: "s_switched" });

    // Poll live desktop updates and verify append + desktopActive toggle
    const pollP = store.pollCliUpdatesNow();
    const pollFrame = JSON.parse(ws2.sent.at(-1)!);
    expect(pollFrame).toMatchObject({
      type: "poll-cli-updates",
      provider: "claude-code",
      cliSessionId: "cli_abc",
      after: "b:4096",
    });
    ws2.receive({
      type: "cli-updates",
      provider: "claude-code",
      cliSessionId: "cli_abc",
      messages: [{ role: "assistant", content: "live update from desktop" }],
      tailCursor: "b:5120",
      desktopActive: false,
      _reqId: pollFrame._reqId,
    });
    expect(await pollP).toBe(1);
    expect(store.getState().messages.at(-1)?.content).toBe("live update from desktop");
    expect(store.getState().cliHistory).toMatchObject({
      tailCursor: "b:5120",
      desktopActive: false,
    });

    store.setCliLiveFollow(false);
    expect(store.getState().cliHistory?.liveFollow).toBe(false);

    // Load older page and verify prepend
    const moreP = store.loadMoreCliHistory();
    const moreFrame = JSON.parse(ws2.sent.at(-1)!);
    expect(moreFrame).toMatchObject({
      type: "load-cli-history",
      provider: "claude-code",
      cliSessionId: "cli_abc",
      before: "b:1024",
      limit: 30,
    });
    ws2.receive({
      type: "cli-history-page",
      provider: "claude-code",
      cliSessionId: "cli_abc",
      messages: [
        { role: "user", content: "earliest q" },
        { role: "assistant", content: "earliest a" },
      ],
      hasMore: false,
      _reqId: moreFrame._reqId,
    });
    expect(await moreP).toBe(2);
    expect(store.getState().messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      "user:earliest q",
      "assistant:earliest a",
      "user:old question",
      "assistant:old answer",
      "assistant:live update from desktop",
    ]);
    expect(store.getState().cliHistory?.hasMore).toBe(false);

    store.startNewSession();
    expect(store.getState().sessionId).toBeNull();
    expect(store.getState().messages).toHaveLength(0);
    expect(store.getState().goal).toBeNull();
    expect(store.getState().activeCliSession).toBeNull();
    expect(store.getState().cliHistory).toBeNull();
  });

  it("captures workspaceCatalog and supports loading, switching, and deleting sessions/projects", async () => {
    const patches: Partial<WebSettings>[] = [];
    const store = new WebAgentStore(SETTINGS, (p) => patches.push(p));
    store.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.receive({
      type: "session",
      sessionId: "s_active",
      projectId: "11111111-1111-4111-8111-111111111111",
      workspaceProtocolVersion: 2,
      workspaceCatalog: [
        {
          projectId: "11111111-1111-4111-8111-111111111111",
          displayName: "Demo Repo",
          replicaId: "22222222-2222-4222-8222-222222222222",
          workspaceGeneration: 1,
          authorityId: "33333333-3333-4333-8333-333333333333",
          replicaKind: "dev-binding",
          updatedAt: 1000,
        },
      ],
    });
    expect(store.getState().workspaceCatalog).toHaveLength(1);
    expect(store.getState().workspaceCatalog[0].displayName).toBe("Demo Repo");

    const pList = store.loadSessions("11111111-1111-4111-8111-111111111111");
    const listReq = JSON.parse(ws.sent.at(-1)!);
    ws.receive({
      type: "sessions-list",
      _reqId: listReq._reqId,
      sessions: [
        {
          sessionId: "s_old",
          projectId: "11111111-1111-4111-8111-111111111111",
          title: "Old turn",
          modelKey: "claude-code",
          updatedAt: 500,
          messages: [{}, {}],
        },
      ],
    });
    await pList;
    expect(store.getState().sessions).toHaveLength(1);
    expect(store.getState().sessions[0].messageCount).toBe(2);

    const pDel = store.deleteSession("s_old");
    const delReq = JSON.parse(ws.sent.at(-1)!);
    ws.receive({ type: "session-deleted", sessionId: "s_old", success: true, _reqId: delReq._reqId });
    await pDel;
    expect(store.getState().sessions).toHaveLength(0);

    store.switchSession("s_other", "11111111-1111-4111-8111-111111111111");
    expect(store.getState().sessionId).toBe("s_other");
    expect(patches.some((p) => p.sessionId === "s_other")).toBe(true);

    store.switchProject("44444444-4444-4444-8444-444444444444");
    expect(store.getState().projectId).toBe("44444444-4444-4444-8444-444444444444");
    expect(store.getState().sessionId).toBeNull();
  });

  it("hydrates messages and live CLI tracking from session ack and reads numeric messageCount", async () => {
    const store = new WebAgentStore(SETTINGS);
    store.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.receive({
      type: "session",
      sessionId: "s_reopen",
      projectId: "11111111-1111-4111-8111-111111111111",
      modelKey: "claude-code",
      messages: [
        { role: "user", content: "reopened prompt" },
        { role: "assistant", content: "reopened reply" },
      ],
      cliSession: {
        provider: "claude-code",
        cliSessionId: "cc_reopen_1",
        workspace: "/repo",
        hasMore: true,
        nextCursor: "b:200",
        tailCursor: "b:900",
        desktopActive: true,
        updatedAt: 999999,
      },
    });
    expect(store.getState().messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      "user:reopened prompt",
      "assistant:reopened reply",
    ]);
    expect(store.getState().activeCliSession).toEqual({
      provider: "claude-code",
      cliSessionId: "cc_reopen_1",
    });
    expect(store.getState().cliHistory).toMatchObject({
      provider: "claude-code",
      cliSessionId: "cc_reopen_1",
      hasMore: true,
      nextCursor: "b:200",
      tailCursor: "b:900",
      liveFollow: true,
      desktopActive: true,
      lastUpdatedAt: 999999,
    });

    const pList = store.loadSessions();
    const listReq = JSON.parse(ws.sent.at(-1)!);
    ws.receive({
      type: "sessions-list",
      _reqId: listReq._reqId,
      sessions: [
        {
          sessionId: "s_reopen",
          projectId: "11111111-1111-4111-8111-111111111111",
          title: "reopened prompt",
          modelKey: "claude-code",
          updatedAt: 999999,
          messageCount: 12,
        },
      ],
    });
    await pList;
    expect(store.getState().sessions[0].messageCount).toBe(12);
    store.disconnect();
  });

  it("sends cliModel/cliEffort, resets on provider switch, and hydrates modelUsed", () => {
    const patches: Array<Partial<WebSettings>> = [];
    const store = new WebAgentStore(SETTINGS, (p) => patches.push(p));
    store.connect();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.receive({
      type: "session",
      sessionId: "s_cli_params",
      projectId: "11111111-1111-4111-8111-111111111111",
      modelKey: "claude-code",
      cliModel: "sonnet",
      cliEffort: "high",
      messages: [
        { role: "assistant", content: "prior reply", modelUsed: "claude-sonnet-4-6" },
      ],
    });
    expect(store.getState().cliModel).toBe("sonnet");
    expect(store.getState().cliEffort).toBe("high");
    expect(store.getState().messages[0].modelUsed).toBe("claude-sonnet-4-6");

    store.setCliModel("opus");
    store.setCliEffort("xhigh");
    store.sendMessage("check params");
    const sentMsg = JSON.parse(ws.sent.at(-1)!);
    expect(sentMsg).toMatchObject({
      type: "message",
      model: "claude-code",
      cliModel: "opus",
      cliEffort: "xhigh",
    });
    expect(store.getState().messages.at(-1)?.modelUsed).toBe("claude-code · opus (xhigh)");

    // Switching providers clears sub-model & effort so they don't leak
    store.setModel("codex");
    expect(store.getState().cliModel).toBe("");
    expect(store.getState().cliEffort).toBe("");
    expect(patches.at(-1)).toMatchObject({ model: "codex", cliModel: "", cliEffort: "" });
    store.disconnect();
  });
});
