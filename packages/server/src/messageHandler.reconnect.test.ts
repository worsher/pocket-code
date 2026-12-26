// ── P14 集成:断线续跑 + 重连补发(spec C14-4/5/6,D-P14-1/3/5) ──
// runAgent 全程 mock 为手动驱动的发射器:测试可在 turn 进行中触发 onClose、
// 继续发事件、再以新 handler(新连接)init 协商补发。

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ServerOutboundType } from "@pocket-code/wire";
import { getSessionStream, _resetStreams, _MAX_EVENTS } from "./eventBuffer.js";

// ── Mocks(messageHandler 的依赖面;auth 走 preAuth 免 mock)──
interface RunHandle {
  onEvent: (e: unknown) => void;
  signal?: AbortSignal;
  finish: () => void;
}
let currentRun: RunHandle | null = null;
const PROJECT_A = "10ed836e-ae48-4d67-9e26-a74cbf55a52e";
const PROJECT_B = "018f00d2-8931-7bc0-aad1-1ec83b13f982";
const REPLICA_ID = "0f3d985e-0a3a-458e-932d-c89dbbf671c6";
const AUTHORITY_ID = "ce393574-d077-4ddf-a34a-bd9746277f97";

const journalMock = vi.hoisted(() => {
  type Row = {
    requestHash: string;
    status: "running" | "completed";
    claimToken: string;
    events: unknown[];
  };
  const rows = new Map<string, Row>();
  const key = (sessionId: string, turnId: string) => `${sessionId}\u0000${turnId}`;
  const claim = vi.fn((args: { sessionId: string; turnId: string; requestHash: string }) => {
    const existing = rows.get(key(args.sessionId, args.turnId));
    if (existing) {
      if (existing.requestHash !== args.requestHash) return { kind: "conflict" as const };
      return existing.status === "completed"
        ? { kind: "completed" as const, events: existing.events }
        : { kind: "running" as const };
    }
    const claimToken = `claim-${rows.size + 1}`;
    rows.set(key(args.sessionId, args.turnId), {
      requestHash: args.requestHash,
      status: "running",
      claimToken,
      events: [],
    });
    return { kind: "claimed" as const, claimToken };
  });
  const complete = vi.fn(
    (args: {
      sessionId: string;
      turnId: string;
      requestHash: string;
      claimToken: string;
      events: unknown[];
    }) => {
      const row = rows.get(key(args.sessionId, args.turnId));
      if (
        !row ||
        row.status !== "running" ||
        row.requestHash !== args.requestHash ||
        row.claimToken !== args.claimToken
      ) {
        return false;
      }
      row.status = "completed";
      row.events = args.events;
      return true;
    }
  );
  return { rows, key, claim, complete };
});
const deleteSessionMock = vi.hoisted(() => vi.fn(() => true));

const runAgentMock = vi.fn(
  (_session: unknown, _content: string, onEvent: (e: unknown) => void, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      currentRun = { onEvent, signal, finish: () => resolve() };
    })
);

vi.mock("./agent.js", () => ({
  createSession: vi.fn(async (sessionId: string, userId: string, projectId = "") => {
    const workspace = "/tmp/ws";
    return {
      sessionId,
      userId,
      projectId,
      workspace,
      workspaceHandle: projectId
        ? {
            projectId,
            replicaId: REPLICA_ID,
            generation: 2,
            worktreeRoot: workspace,
          }
        : undefined,
      messages: [],
      modelKey: "deepseek-v4-flash",
      lastActivity: Date.now(),
    };
  }),
  runAgent: (...args: unknown[]) =>
    runAgentMock(
      args[0],
      args[1] as string,
      args[2] as (e: unknown) => void,
      args[3] as AbortSignal
    ),
}));

vi.mock("./db.js", () => ({
  initDb: vi.fn(async () => {}),
  claimTurnJournal: journalMock.claim,
  completeTurnJournal: journalMock.complete,
  listUserSessions: vi.fn(() => []),
  deleteSession: deleteSessionMock,
  getWorkspaceAuthorityId: vi.fn(() => AUTHORITY_ID),
  updateWorkspaceProjectDisplayName: vi.fn(),
  isWorkspaceSessionGenerationCurrent: vi.fn(() => true),
  releaseWorkspaceProjectWriter: vi.fn(() => ({
    userId: "u1",
    projectId: PROJECT_A,
    replicaId: REPLICA_ID,
    storageKey: "ws_0f3d985e0a3a458e932dc89dbbf671c6",
    displayName: "Remote A",
    generation: 3,
    createdAt: 1,
    updatedAt: 3,
  })),
  listWorkspaceProjects: vi.fn(() => [
    {
      userId: "u1",
      projectId: PROJECT_A,
      replicaId: REPLICA_ID,
      storageKey: "ws_0f3d985e0a3a458e932dc89dbbf671c6",
      displayName: "Remote A",
      generation: 2,
      createdAt: 1,
      updatedAt: 2,
    },
  ]),
}));

vi.mock("./docker.js", () => ({
  isDockerEnabled: () => false,
  getContainer: vi.fn(),
}));

vi.mock("./resourceLimits.js", () => ({
  checkQuota: () => ({ allowed: true }),
  incrementUsage: vi.fn(),
  getUserQuota: vi.fn(() => ({ userId: "u1", tier: "free", limits: {}, usage: {} })),
}));

vi.mock("./gitCredentials.js", () => ({
  cleanupLegacyWorkspaceCredentials: vi.fn(async () => 0),
  migrateLegacyGitCredentials: vi.fn(async () => []),
}));
vi.mock("./nodeBackend.js", () => ({ createNodeBackend: vi.fn(() => ({})) }));
vi.mock("./sync/syncHandler.js", () => ({
  handleSyncPull: vi.fn(),
  handleSyncFile: vi.fn(),
  handleSyncPush: vi.fn(),
}));

const { createSession: createSessionMock } = await import("./agent.js");
const { createMessageHandler } = await import("./messageHandler.js");

function makeHandler() {
  const sent: ServerOutboundType[] = [];
  const handler = createMessageHandler((data) => sent.push(data), {
    preAuth: { userId: "u1", deviceId: "d1" } as any,
  });
  return { sent, handler };
}

const msg = (obj: Record<string, unknown>) => JSON.stringify(obj);

beforeEach(() => {
  _resetStreams();
  journalMock.rows.clear();
  journalMock.claim.mockClear();
  journalMock.complete.mockClear();
  deleteSessionMock.mockReset();
  deleteSessionMock.mockReturnValue(true);
  vi.mocked(createSessionMock).mockClear();
  currentRun = null;
  runAgentMock.mockReset();
  runAgentMock.mockImplementation(
    (
      _session: unknown,
      _content: string,
      onEvent: (event: unknown) => void,
      signal?: AbortSignal
    ) =>
      new Promise<void>((resolve) => {
        currentRun = { onEvent, signal, finish: resolve };
      })
  );
});

describe("messageHandler — P14 事件流", () => {
  it("negotiates an authoritative v2 scope and scopes file events", async () => {
    const { sent, handler } = makeHandler();
    await handler.onMessage(
      msg({
        type: "init",
        workspaceProtocolVersion: 2,
        sessionId: "scope-v2",
        projectId: PROJECT_A,
      })
    );
    expect(sent.find((event) => event.type === "session")).toMatchObject({
      workspaceProtocolVersion: 2,
      workspaceScope: {
        projectId: PROJECT_A,
        replicaId: REPLICA_ID,
        sessionId: "scope-v2",
        workspaceGeneration: 2,
        authorityId: AUTHORITY_ID,
        replicaKind: "cloud",
      },
      workspaceCatalog: [
        expect.objectContaining({
          projectId: PROJECT_A,
          displayName: "Remote A",
          replicaId: REPLICA_ID,
        }),
      ],
    });

    const turn = handler.onMessage(msg({ type: "message", content: "change file" }));
    await vi.waitFor(() => expect(currentRun).not.toBeNull());
    currentRun!.onEvent({ type: "file-changed", path: "a.ts", changeType: "modified" });
    currentRun!.finish();
    await turn;
    expect(sent.find((event) => event.type === "file-changed")).toMatchObject({
      workspaceScope: {
        projectId: PROJECT_A,
        replicaId: REPLICA_ID,
        workspaceGeneration: 2,
      },
    });
  });

  it("rejects reusing one in-memory session id across projects", async () => {
    const { sent, handler } = makeHandler();
    await handler.onMessage(
      msg({ type: "init", sessionId: "cross-project", projectId: PROJECT_A })
    );
    await handler.onMessage(
      msg({ type: "init", sessionId: "cross-project", projectId: PROJECT_B })
    );
    expect(sent.at(-1)).toEqual({
      type: "error",
      error: "Session does not belong to this project.",
    });
  });

  it("releases the remote writer with generation CAS and aborts an active turn", async () => {
    const { sent, handler } = makeHandler();
    await handler.onMessage(
      msg({
        type: "init",
        workspaceProtocolVersion: 2,
        sessionId: "writer-release",
        projectId: PROJECT_A,
      })
    );
    const turn = handler.onMessage(msg({ type: "message", content: "keep working" }));
    await vi.waitFor(() => expect(currentRun).not.toBeNull());
    await handler.onMessage(
      msg({
        type: "workspace-writer-release",
        projectId: PROJECT_A,
        replicaId: REPLICA_ID,
        workspaceGeneration: 2,
        _reqId: "release-1",
      })
    );
    expect(currentRun!.signal?.aborted).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      type: "workspace-writer-released",
      success: true,
      workspaceGeneration: 3,
      _reqId: "release-1",
    });
    currentRun!.finish();
    await turn;
  });

  it("① events carry strictly increasing seq; session ack carries eventEpoch/currentSeq", async () => {
    const { sent, handler } = makeHandler();
    await handler.onMessage(msg({ type: "init", sessionId: "p14-a" }));
    const ack = sent.find((m) => m.type === "session") as any;
    expect(ack.eventEpoch).toMatch(/^ep_/);
    expect(ack.currentSeq).toBe(0);

    const turn = handler.onMessage(msg({ type: "message", content: "go" }));
    await vi.waitFor(() => expect(currentRun).not.toBeNull());
    currentRun!.onEvent({ type: "text-delta", text: "a" });
    currentRun!.onEvent({ type: "tool-call", callId: "c1", name: "listFiles", args: {} });
    currentRun!.onEvent({ type: "done", stopReason: "end_turn" });
    currentRun!.finish();
    await turn;

    const evs = sent.filter(
      (m: any) => typeof m.seq === "number" && m.type !== "session-ready"
    ) as any[];
    expect(evs.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(evs.map((e) => e.type)).toEqual(["text-delta", "tool-call", "done"]);
  });

  it("signals session-ready only after buffered reconnect events are delivered", async () => {
    const stream = getSessionStream("ready-after-backlog");
    stream.publish({ type: "text-delta", text: "buffered" });
    const { sent, handler } = makeHandler();
    await handler.onMessage(
      msg({
        type: "init",
        sessionId: "ready-after-backlog",
        eventEpoch: stream.epoch,
        lastSeq: 0,
      })
    );
    expect(sent.map((event) => event.type)).toEqual(["session", "text-delta", "session-ready"]);
    expect(sent[0]).toMatchObject({ backlogPending: true });
  });

  it("correlates every event to its turn and serializes overlapping messages", async () => {
    const { sent, handler } = makeHandler();
    await handler.onMessage(msg({ type: "init", sessionId: "serialized-turns" }));

    const first = handler.onMessage(msg({ type: "message", turnId: "turn-1", content: "first" }));
    await vi.waitFor(() => expect(runAgentMock).toHaveBeenCalledTimes(1));
    const firstRun = currentRun!;

    const second = handler.onMessage(msg({ type: "message", turnId: "turn-2", content: "second" }));
    await Promise.resolve();
    expect(runAgentMock).toHaveBeenCalledTimes(1);

    firstRun.onEvent({ type: "text-delta", text: "one" });
    firstRun.onEvent({ type: "done", stopReason: "end_turn" });
    firstRun.finish();
    await first;

    await vi.waitFor(() => expect(runAgentMock).toHaveBeenCalledTimes(2));
    const secondRun = currentRun!;
    secondRun.onEvent({ type: "text-delta", text: "two" });
    secondRun.onEvent({ type: "done", stopReason: "end_turn" });
    secondRun.finish();
    await second;

    const events = sent.filter((event: any) => event.turnId) as any[];
    expect(events.map((event) => [event.type, event.turnId])).toEqual([
      ["text-delta", "turn-1"],
      ["done", "turn-1"],
      ["text-delta", "turn-2"],
      ["done", "turn-2"],
    ]);
  });

  it("durably replays every completed turn event with fresh stream sequence numbers", async () => {
    const { sent, handler } = makeHandler();
    await handler.onMessage(msg({ type: "init", sessionId: "journal-replay" }));

    const first = handler.onMessage(
      msg({ type: "message", turnId: "stable-replay", content: "run once" })
    );
    await vi.waitFor(() => expect(runAgentMock).toHaveBeenCalledTimes(1));
    currentRun!.onEvent({ type: "text-delta", text: "answer" });
    currentRun!.onEvent({ type: "usage", inputTokens: 4, outputTokens: 2 });
    currentRun!.onEvent({ type: "done", stopReason: "end_turn" });
    currentRun!.finish();
    await first;

    await handler.onMessage(msg({ type: "message", turnId: "stable-replay", content: "run once" }));
    expect(runAgentMock).toHaveBeenCalledTimes(1);

    const events = sent.filter((event: any) => event.turnId === "stable-replay") as any[];
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const logical = events.map(({ seq: _seq, ...event }) => event);
    expect(logical[3]).toEqual({ type: "turn-replay-reset", turnId: "stable-replay" });
    expect(logical.slice(4)).toEqual(logical.slice(0, 3));
    expect(logical.slice(0, 3).map((event) => event.type)).toEqual(["text-delta", "usage", "done"]);
  });

  it("does not acknowledge a durable turn before the completed journal commit", async () => {
    journalMock.complete.mockImplementationOnce(() => false);
    const { sent, handler } = makeHandler();
    await handler.onMessage(msg({ type: "init", sessionId: "journal-commit-failure" }));
    const turn = handler.onMessage(
      msg({ type: "message", turnId: "commit-failure", content: "persist before done" })
    );
    await vi.waitFor(() => expect(runAgentMock).toHaveBeenCalledTimes(1));
    currentRun!.onEvent({ type: "text-delta", text: "answer" });
    currentRun!.onEvent({ type: "done", stopReason: "end_turn" });
    currentRun!.finish();
    await turn;

    const events = sent.filter((event: any) => event.turnId === "commit-failure") as any[];
    expect(events.map((event) => [event.type, event.stopReason, event.code])).toEqual([
      ["text-delta", undefined, undefined],
      ["error", undefined, "turn-journal-commit-failed"],
      ["done", "error", undefined],
    ]);
  });

  it("rejects a reused turnId when any execution input changes", async () => {
    runAgentMock.mockImplementation(
      async (
        _session: unknown,
        _content: string,
        onEvent: (event: unknown) => void
      ): Promise<void> => {
        onEvent({ type: "done", stopReason: "end_turn" });
      }
    );
    const base = {
      type: "message",
      content: "same content",
      model: "model-a",
      customPrompt: "prompt-a",
      rewindTo: 0,
      images: [{ base64: "image-a", mimeType: "image/png" }],
    };
    const variants = [
      { ...base, content: "changed content" },
      { ...base, model: "model-b" },
      { ...base, customPrompt: "prompt-b" },
      { ...base, rewindTo: 1 },
      { ...base, images: [{ base64: "image-b", mimeType: "image/png" }] },
      { ...base, images: [{ base64: "image-a", mimeType: "image/jpeg" }] },
    ];

    for (const [index, variant] of variants.entries()) {
      const { sent, handler } = makeHandler();
      const sessionId = `journal-conflict-${index}`;
      const turnId = `stable-conflict-${index}`;
      await handler.onMessage(msg({ type: "init", sessionId }));
      await handler.onMessage(msg({ ...base, turnId }));
      const callsAfterFirst = runAgentMock.mock.calls.length;
      await handler.onMessage(msg({ ...variant, turnId }));
      expect(runAgentMock).toHaveBeenCalledTimes(callsAfterFirst);
      expect(sent.slice(-2)).toMatchObject([
        { type: "error", code: "turn-id-conflict", turnId },
        { type: "done", stopReason: "error", turnId },
      ]);
    }
  });

  it("does not execute a durable turn left running by another process", async () => {
    journalMock.claim.mockImplementationOnce(() => ({ kind: "running" }));
    const { sent, handler } = makeHandler();
    await handler.onMessage(msg({ type: "init", sessionId: "journal-running" }));
    await handler.onMessage(
      msg({ type: "message", turnId: "uncertain-turn", content: "do not repeat" })
    );

    expect(runAgentMock).not.toHaveBeenCalled();
    expect(sent.slice(-2)).toMatchObject([
      { type: "error", code: "turn-in-progress", turnId: "uncertain-turn" },
      { type: "done", stopReason: "error", turnId: "uncertain-turn" },
    ]);
  });

  it("keeps legacy messages without turnId out of the durable journal", async () => {
    const { handler } = makeHandler();
    await handler.onMessage(msg({ type: "init", sessionId: "legacy-no-journal" }));
    const turn = handler.onMessage(msg({ type: "message", content: "legacy" }));
    await vi.waitFor(() => expect(runAgentMock).toHaveBeenCalledTimes(1));
    currentRun!.onEvent({ type: "done", stopReason: "end_turn" });
    currentRun!.finish();
    await turn;

    expect(journalMock.claim).not.toHaveBeenCalled();
    expect(journalMock.complete).not.toHaveBeenCalled();
  });

  it("② disconnect mid-turn: turn keeps running (no abort), events buffer, new handler replays gap then joins live (C14-2/5/6)", async () => {
    const { sent: sentA, handler: A } = makeHandler();
    await A.onMessage(msg({ type: "init", sessionId: "p14-b" }));
    const epoch = (sentA.find((m) => m.type === "session") as any).eventEpoch;

    const turn = A.onMessage(msg({ type: "message", content: "long task" }));
    await vi.waitFor(() => expect(currentRun).not.toBeNull());
    const run = currentRun!;
    run.onEvent({ type: "text-delta", text: "1" });
    run.onEvent({ type: "text-delta", text: "2" });
    run.onEvent({ type: "text-delta", text: "3" });
    expect((sentA as any[]).filter((m) => typeof m.seq === "number").length).toBe(3);

    A.onClose();
    expect(run.signal?.aborted).toBe(false); // C14-6:断开不中断 turn

    run.onEvent({ type: "text-delta", text: "4" });
    run.onEvent({ type: "text-delta", text: "5" });
    run.onEvent({ type: "done", stopReason: "end_turn" });
    // 断线后 A 不再收到
    expect((sentA as any[]).filter((m) => typeof m.seq === "number").length).toBe(3);

    const { sent: sentB, handler: B } = makeHandler();
    await B.onMessage(msg({ type: "init", sessionId: "p14-b", lastSeq: 3, eventEpoch: epoch }));

    const ackIdx = sentB.findIndex((m) => m.type === "session");
    const replayed = (sentB as any[]).slice(ackIdx + 1).filter((m) => typeof m.seq === "number");
    expect(replayed.map((e) => e.seq)).toEqual([4, 5, 6]); // C14-5:ack 后按 seq 升序补齐
    // C14-2:补发与缓冲存储逐字段相等(同一对象)
    const backlog = getSessionStream("p14-b").readSince(3)!;
    expect(replayed).toEqual(backlog);

    // 补发后仍在线:后续实时事件继续到达 B
    run.onEvent({ type: "text-delta", text: "post" });
    expect((sentB as any[]).filter((m) => typeof m.seq === "number").map((e) => e.seq)).toEqual([
      4, 5, 6, 7,
    ]);
    run.finish();
    await turn;
  });

  it("③ epoch mismatch → resync-required(epoch-changed)", async () => {
    getSessionStream("p14-c").publish({ type: "text-delta", text: "x" });
    const { sent, handler } = makeHandler();
    await handler.onMessage(
      msg({ type: "init", sessionId: "p14-c", lastSeq: 1, eventEpoch: "ep_stale" })
    );
    const resync = sent.find((m) => m.type === "resync-required") as any;
    expect(resync).toMatchObject({ reason: "epoch-changed", currentSeq: 1 });
    expect(resync.eventEpoch).toMatch(/^ep_/);
  });

  it("④ evicted gap → resync-required(buffer-overflow)", async () => {
    const s = getSessionStream("p14-d");
    for (let i = 0; i < _MAX_EVENTS + 5; i++) s.publish({ type: "text-delta", text: `e${i}` });
    const { sent, handler } = makeHandler();
    await handler.onMessage(
      msg({ type: "init", sessionId: "p14-d", lastSeq: 1, eventEpoch: s.epoch })
    );
    expect(sent.find((m) => m.type === "resync-required")).toMatchObject({
      reason: "buffer-overflow",
      currentSeq: _MAX_EVENTS + 5,
    });
  });

  it("⑤ session-scoped abort: reconnected handler can stop a turn started on the dead connection (D-P14-3)", async () => {
    const { handler: A } = makeHandler();
    await A.onMessage(msg({ type: "init", sessionId: "p14-e" }));
    const turn = A.onMessage(msg({ type: "message", content: "long task" }));
    await vi.waitFor(() => expect(currentRun).not.toBeNull());
    const run = currentRun!;
    A.onClose();
    expect(run.signal?.aborted).toBe(false);

    const { handler: B } = makeHandler();
    await B.onMessage(msg({ type: "init", sessionId: "p14-e" }));
    await B.onMessage(msg({ type: "abort" }));
    expect(run.signal?.aborted).toBe(true);
    run.finish();
    await turn;
  });

  it("rejects deletion while a session turn is active without touching its DB or journal", async () => {
    const { sent, handler } = makeHandler();
    const sessionId = "delete-active-session";
    await handler.onMessage(msg({ type: "init", sessionId }));

    const turn = handler.onMessage(
      msg({ type: "message", turnId: "delete-active-turn", content: "still running" })
    );
    await vi.waitFor(() => expect(currentRun).not.toBeNull());
    expect(journalMock.rows.get(journalMock.key(sessionId, "delete-active-turn"))).toMatchObject({
      status: "running",
    });

    await handler.onMessage(msg({ type: "delete-session", sessionId }));

    expect(sent.at(-1)).toEqual({
      type: "error",
      error: "Session is active and cannot be deleted until its current turn finishes.",
    });
    expect(deleteSessionMock).not.toHaveBeenCalled();
    expect(journalMock.rows.get(journalMock.key(sessionId, "delete-active-turn"))).toMatchObject({
      status: "running",
    });

    currentRun!.onEvent({ type: "done", stopReason: "end_turn" });
    currentRun!.finish();
    await turn;
  });

  it("deletes an idle session cache and stream so the same id restores a fresh session", async () => {
    const sessionId = "delete-idle-session";
    const original = makeHandler();
    await original.handler.onMessage(msg({ type: "init", sessionId }));
    const oldAck = original.sent.find((event) => event.type === "session") as any;

    // A second live handler shares the same cached AgentSession before deletion.
    const stalePeer = makeHandler();
    await stalePeer.handler.onMessage(msg({ type: "init", sessionId }));
    expect(vi.mocked(createSessionMock).mock.calls.filter(([id]) => id === sessionId)).toHaveLength(
      1
    );

    await original.handler.onMessage(msg({ type: "delete-session", sessionId }));
    expect(deleteSessionMock).toHaveBeenCalledWith(sessionId, "u1");
    expect(original.sent.at(-1)).toEqual({
      type: "session-deleted",
      sessionId,
      success: true,
    });

    // Other connections holding the deleted shared object must not resurrect it.
    await stalePeer.handler.onMessage(msg({ type: "message", content: "must be rejected" }));
    expect(stalePeer.sent.at(-1)).toEqual({
      type: "error",
      error: "No session. Send init first.",
    });
    expect(runAgentMock).not.toHaveBeenCalled();

    const replacement = makeHandler();
    await replacement.handler.onMessage(msg({ type: "init", sessionId }));
    const newAck = replacement.sent.find((event) => event.type === "session") as any;
    expect(newAck.eventEpoch).not.toBe(oldAck.eventEpoch);
    expect(newAck.currentSeq).toBe(0);
    expect(vi.mocked(createSessionMock).mock.calls.filter(([id]) => id === sessionId)).toHaveLength(
      2
    );
  });
});
