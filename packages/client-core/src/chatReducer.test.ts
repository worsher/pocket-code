import { describe, it, expect } from "vitest";
import {
  applyAgentEvent,
  applyApprovalEvent,
  phaseFor,
  truncateCoreHistory,
  storedToCoreMessages,
  type Message,
} from "./chatReducer";
import type { CoreMessage } from "@pocket-code/agent-core";
import type { StoredMessage } from "./types";

const base = (over: Partial<Message> = {}): Message[] => [
  { id: "1", role: "user", content: "hi", timestamp: 1 },
  { id: "2", role: "assistant", content: "", toolCalls: [], timestamp: 2, ...over },
];

describe("applyAgentEvent", () => {
  it("appends text-delta to last assistant content", () => {
    const out = applyAgentEvent(base(), { type: "text-delta", text: "he" });
    const out2 = applyAgentEvent(out, { type: "text-delta", text: "llo" });
    expect(out2[1].content).toBe("hello");
    expect(out2[0]).toBe(out[0]); // 未动的消息保持引用
  });

  it("routes interleaved events to the assistant with the matching turnId", () => {
    const messages: Message[] = [
      { id: "u1", turnId: "turn-1", role: "user", content: "first", timestamp: 1 },
      {
        id: "a1",
        turnId: "turn-1",
        role: "assistant",
        content: "",
        toolCalls: [],
        timestamp: 2,
      },
      { id: "u2", turnId: "turn-2", role: "user", content: "second", timestamp: 3 },
      {
        id: "a2",
        turnId: "turn-2",
        role: "assistant",
        content: "",
        toolCalls: [],
        timestamp: 4,
      },
    ];

    const afterFirst = applyAgentEvent(messages, {
      type: "text-delta",
      turnId: "turn-1",
      text: "A",
    });
    const afterSecond = applyAgentEvent(afterFirst, {
      type: "text-delta",
      turnId: "turn-2",
      text: "B",
    });
    const out = applyAgentEvent(afterSecond, {
      type: "text-delta",
      turnId: "turn-1",
      text: "C",
    });

    expect(out.find((message) => message.id === "a1")?.content).toBe("AC");
    expect(out.find((message) => message.id === "a2")?.content).toBe("B");
    expect(afterFirst[3]).toBe(messages[3]);
  });

  it("does not fall back to another assistant when a turnId has no match", () => {
    const messages = base({ turnId: "known-turn" });
    const out = applyAgentEvent(messages, {
      type: "text-delta",
      turnId: "missing-turn",
      text: "wrong",
    });
    expect(out).toBe(messages);
    expect(out[1].content).toBe("");
  });

  it("resets only a replayed turn before applying its complete durable stream", () => {
    const messages: Message[] = [
      { id: "u1", turnId: "turn-1", role: "user", content: "first", timestamp: 1 },
      {
        id: "a1",
        turnId: "turn-1",
        role: "assistant",
        content: "partial",
        thinking: "partial thought",
        toolCalls: [{ callId: "c1", toolName: "readFile", args: {}, result: "old" }],
        modelUsed: "old-model",
        pending: true,
        timestamp: 2,
      },
      { id: "u2", turnId: "turn-2", role: "user", content: "second", timestamp: 3 },
      {
        id: "a2",
        turnId: "turn-2",
        role: "assistant",
        content: "keep me",
        timestamp: 4,
      },
    ];

    const reset = applyAgentEvent(messages, {
      type: "turn-replay-reset",
      turnId: "turn-1",
    });
    const replayed = applyAgentEvent(reset, {
      type: "text-delta",
      turnId: "turn-1",
      text: "complete",
    });

    expect(replayed[1]).toMatchObject({
      content: "complete",
      thinking: undefined,
      toolCalls: [],
      modelUsed: undefined,
      pending: false,
    });
    expect(replayed[3]).toBe(messages[3]);
  });

  it("keeps the last-assistant fallback for events without turnId", () => {
    const messages: Message[] = [
      { id: "u1", turnId: "turn-1", role: "user", content: "first", timestamp: 1 },
      { id: "a1", turnId: "turn-1", role: "assistant", content: "", timestamp: 2 },
      { id: "u2", turnId: "turn-2", role: "user", content: "second", timestamp: 3 },
      { id: "a2", turnId: "turn-2", role: "assistant", content: "", timestamp: 4 },
    ];
    const out = applyAgentEvent(messages, { type: "text-delta", text: "legacy" });
    expect(out[1].content).toBe("");
    expect(out[3].content).toBe("legacy");
  });

  it("appends reasoning-delta to thinking", () => {
    const out = applyAgentEvent(base(), { type: "reasoning-delta", text: "mm" });
    expect(out[1].thinking).toBe("mm");
  });

  it("records tool-call and pairs tool-result by callId (并发同名工具不错配)", () => {
    let msgs = base();
    msgs = applyAgentEvent(msgs, {
      type: "tool-call",
      callId: "c1",
      name: "readFile",
      args: { path: "a" },
    });
    msgs = applyAgentEvent(msgs, {
      type: "tool-call",
      callId: "c2",
      name: "readFile",
      args: { path: "b" },
    });
    msgs = applyAgentEvent(msgs, { type: "tool-result", callId: "c2", result: "B" });
    const tcs = msgs[1].toolCalls!;
    expect(tcs[0].result).toBeUndefined();
    expect(tcs[1].result).toBe("B");
  });

  it("falls back to first unresolved call when callId unmatched", () => {
    let msgs = base();
    msgs = applyAgentEvent(msgs, { type: "tool-call", callId: "c1", name: "x", args: {} });
    msgs = applyAgentEvent(msgs, { type: "tool-result", callId: "zz", result: 1 });
    expect(msgs[1].toolCalls![0].result).toBe(1);
  });

  it("sets modelUsed on model-selected and appends error text", () => {
    let msgs = base();
    msgs = applyAgentEvent(msgs, {
      type: "model-selected",
      modelKey: "deepseek-v3",
      reason: "simple",
    });
    expect(msgs[1].modelUsed).toBe("deepseek-v3");
    msgs = applyAgentEvent(msgs, { type: "error", message: "boom" });
    expect(msgs[1].content).toContain("Error: boom");
  });

  it("returns same reference for ignored events and when last is not assistant", () => {
    const msgs = base();
    expect(applyAgentEvent(msgs, { type: "done" })).toBe(msgs);
    expect(applyAgentEvent(msgs, { type: "usage", inputTokens: 1, outputTokens: 2 })).toBe(msgs);
    expect(applyAgentEvent(msgs, { type: "file-changed", path: "a", changeType: "modified" })).toBe(
      msgs
    );
    const userOnly: Message[] = [{ id: "1", role: "user", content: "x", timestamp: 1 }];
    expect(applyAgentEvent(userOnly, { type: "text-delta", text: "y" })).toBe(userOnly);
  });

  it("returns same reference when tool-result finds no unresolved call", () => {
    let msgs = applyAgentEvent(
      [
        { id: "1", role: "user", content: "hi", timestamp: 1 },
        { id: "2", role: "assistant", content: "", toolCalls: [], timestamp: 2 },
      ],
      { type: "tool-call", callId: "c1", name: "x", args: {} }
    );
    msgs = applyAgentEvent(msgs, { type: "tool-result", callId: "c1", result: 1 });
    const after = applyAgentEvent(msgs, { type: "tool-result", callId: "c9", result: 2 });
    expect(after).toBe(msgs); // 全部已完成,落空 → 原引用
  });
});

describe("truncateCoreHistory", () => {
  const history: CoreMessage[] = [
    { role: "user", content: "turn1" },
    { role: "assistant", content: "reply1" },
    { role: "user", content: "turn2" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "readFile", args: {} }] },
    { role: "tool", toolCallId: "c1", toolName: "readFile", content: "{}" },
    { role: "assistant", content: "reply2" },
    { role: "user", content: "turn3" },
    { role: "assistant", content: "reply3" },
  ];

  it("keeps everything before the Nth+1 user message", () => {
    const out = truncateCoreHistory(history, 1);
    expect(out).toEqual([
      { role: "user", content: "turn1" },
      { role: "assistant", content: "reply1" },
    ]);
  });

  it("keeps 2 full turns (multi-step turn included) when keepUserTurns=2", () => {
    const out = truncateCoreHistory(history, 2);
    expect(out).toEqual(history.slice(0, 6));
  });

  it("returns empty array when keepUserTurns is 0", () => {
    expect(truncateCoreHistory(history, 0)).toEqual([]);
  });

  it("returns the full history (copy) when keepUserTurns >= total user turns", () => {
    const out = truncateCoreHistory(history, 3);
    expect(out).toEqual(history);
    expect(out).not.toBe(history);
  });

  it("returns empty array for empty history", () => {
    expect(truncateCoreHistory([], 5)).toEqual([]);
  });
});

describe("storedToCoreMessages (I1: loadSession core history reconstruction)", () => {
  it("converts a full user/assistant+toolCalls/images session and preserves shape", () => {
    const stored: StoredMessage[] = [
      {
        id: "1",
        role: "user",
        content: "look at this",
        images: [{ uri: "file://x.png", base64: "aGVsbG8=", mimeType: "image/png" }],
        timestamp: 1,
      },
      {
        id: "2",
        role: "assistant",
        content: "let me check",
        toolCalls: [
          { toolName: "readFile", args: { path: "a.ts" }, result: { success: true, content: "x" } },
          { toolName: "listFiles", args: { path: "." }, result: "plain-string-result" },
        ],
        timestamp: 2,
      },
      {
        id: "3",
        role: "user",
        content: "thanks, now write it",
        timestamp: 3,
      },
      {
        id: "4",
        role: "assistant",
        content: "done!",
        timestamp: 4,
      },
    ];

    const out = storedToCoreMessages(stored);

    expect(out).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image", base64: "aGVsbG8=", mimeType: "image/png" },
        ],
      },
      {
        role: "assistant",
        content: "let me check",
        toolCalls: [
          { id: "stored-1-0", name: "readFile", args: { path: "a.ts" } },
          { id: "stored-1-1", name: "listFiles", args: { path: "." } },
        ],
      },
      {
        role: "tool",
        toolCallId: "stored-1-0",
        toolName: "readFile",
        content: JSON.stringify({ success: true, content: "x" }),
      },
      {
        role: "tool",
        toolCallId: "stored-1-1",
        toolName: "listFiles",
        content: "plain-string-result",
      },
      { role: "user", content: "thanks, now write it" },
      { role: "assistant", content: "done!" },
    ] satisfies CoreMessage[]);
  });

  it("plain user message without images becomes a string-content user message", () => {
    const stored: StoredMessage[] = [{ id: "1", role: "user", content: "hi", timestamp: 1 }];
    expect(storedToCoreMessages(stored)).toEqual([{ role: "user", content: "hi" }]);
  });

  it("assistant with empty toolCalls array is treated as plain text (no toolCalls field)", () => {
    const stored: StoredMessage[] = [
      { id: "1", role: "assistant", content: "ok", toolCalls: [], timestamp: 1 },
    ];
    expect(storedToCoreMessages(stored)).toEqual([{ role: "assistant", content: "ok" }]);
  });

  it("omits pending offline turns from reconstructed model history", () => {
    const stored: StoredMessage[] = [
      {
        id: "u1",
        turnId: "offline-1",
        role: "user",
        content: "queued",
        pending: true,
        timestamp: 1,
      },
      {
        id: "a1",
        turnId: "offline-1",
        role: "assistant",
        content: "",
        pending: true,
        timestamp: 2,
      },
      { id: "u2", role: "user", content: "completed", timestamp: 3 },
    ];
    expect(storedToCoreMessages(stored)).toEqual([{ role: "user", content: "completed" }]);
  });

  it("backfills a synthetic aborted tool message when the stored toolCall has no result yet (parity with agent-core loop.ts abort backfill)", () => {
    const stored: StoredMessage[] = [
      {
        id: "1",
        role: "assistant",
        content: "",
        toolCalls: [{ toolName: "readFile", args: { path: "a.ts" } }],
        timestamp: 1,
      },
    ];
    const out = storedToCoreMessages(stored);
    expect(out).toEqual([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "stored-0-0", name: "readFile", args: { path: "a.ts" } }],
      },
      {
        role: "tool",
        toolCallId: "stored-0-0",
        toolName: "readFile",
        content: JSON.stringify({ success: false, error: "aborted" }),
      },
    ]);
    // toolCallId must line up with the assistant's toolCalls[i].id.
    const assistantMsg = out[0] as { toolCalls: { id: string }[] };
    const toolMsg = out[1] as { toolCallId: string };
    expect(toolMsg.toolCallId).toBe(assistantMsg.toolCalls[0].id);
  });

  it("returns an empty array for an empty session", () => {
    expect(storedToCoreMessages([])).toEqual([]);
  });
});

describe("phaseFor", () => {
  it("maps events to streaming phases", () => {
    expect(phaseFor({ type: "reasoning-delta", text: "" })).toBe("thinking");
    expect(phaseFor({ type: "text-delta", text: "" })).toBe("generating");
    expect(phaseFor({ type: "tool-call", callId: "c", name: "n", args: {} })).toBe("tool-calling");
    expect(phaseFor({ type: "tool-result", callId: "c", result: 1 })).toBe("generating");
    expect(phaseFor({ type: "done" })).toBe("idle");
    expect(phaseFor({ type: "error", message: "e" })).toBe("idle");
    expect(phaseFor({ type: "usage", inputTokens: 0, outputTokens: 0 })).toBeNull();
  });
});

describe("applyApprovalEvent", () => {
  it("upserts idempotently on replay, removes on resolve, and clears on turn-replay-reset", () => {
    const req = {
      type: "approval-request" as const,
      requestId: "apr_1",
      toolName: "runCommand",
      args: { command: "ls" },
      riskLevel: "exec" as const,
      summary: "Run command: ls",
      timeoutMs: 30000,
      turnId: "t1",
    };
    const s1 = applyApprovalEvent([], req, 100);
    expect(s1).toHaveLength(1);
    const s2 = applyApprovalEvent(s1, req, 200);
    expect(s2).toHaveLength(1);
    expect(s2[0].receivedAt).toBe(200);

    const unchanged = applyApprovalEvent(s2, { type: "text-delta", text: "hi" });
    expect(unchanged).toBe(s2);

    const s3 = applyApprovalEvent(s2, { type: "turn-replay-reset", turnId: "t1" });
    expect(s3).toEqual([]);

    const s4 = applyApprovalEvent(s2, {
      type: "approval-resolved",
      requestId: "apr_1",
      decision: "allow-once",
    });
    expect(s4).toEqual([]);
  });
});
