import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { antigravityAdapter } from "./antigravity.js";
import { isCliEvent } from "./isCliEvent.js";
import { runCliAgent } from "./runner.js";
import type { CliEvent } from "./types.js";

function makeFakeAcpProc() {
  const proc: any = new EventEmitter();
  proc.pid = 9191;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.written = [] as string[];
  proc.stdinEnded = false;
  proc.stdin = {
    write: vi.fn((chunk: string) => {
      proc.written.push(chunk);
    }),
    end: vi.fn(() => {
      proc.stdinEnded = true;
    }),
  };
  proc.kill = vi.fn();
  proc.pushLine = (obj: unknown) =>
    proc.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
  proc.finish = (code = 0) => proc.emit("close", code);
  proc.parsedWritten = () =>
    proc.written.flatMap((chunk: string) =>
      chunk
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    );
  return proc;
}

describe("antigravityAdapter.buildSpawn", () => {
  it("uses agy acp by default with initialize + session/new and optional flags", () => {
    const saved = {
      AGY_CLI_PATH: process.env.AGY_CLI_PATH,
      AGY_CLI_SANDBOX: process.env.AGY_CLI_SANDBOX,
      AGY_CLI_PROCESS_PER_SESSION: process.env.AGY_CLI_PROCESS_PER_SESSION,
      AGY_CLI_AGENT: process.env.AGY_CLI_AGENT,
    };
    delete process.env.AGY_CLI_PATH;
    delete process.env.AGY_CLI_SANDBOX;
    delete process.env.AGY_CLI_PROCESS_PER_SESSION;
    delete process.env.AGY_CLI_AGENT;

    try {
      const safeSpec = antigravityAdapter.buildSpawn("hi", {
        workspace: "/ws",
        approvalMode: "safe",
      });
      expect(safeSpec.cmd).toBe("agy");
      expect(safeSpec.args).toEqual(["acp"]);
      expect(safeSpec.keepStdinOpen).toBe(true);
      expect(safeSpec.initialStdinLines).toHaveLength(2);
      expect(JSON.parse(safeSpec.initialStdinLines![0])).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1 },
      });
      expect(JSON.parse(safeSpec.initialStdinLines![1])).toEqual({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: "/ws", mcpServers: [] },
      });

      const fullAutoSpec = antigravityAdapter.buildSpawn("hi", {
        workspace: "/ws",
        approvalMode: "full-auto",
      });
      expect(fullAutoSpec.args).toContain("--dangerously-skip-permissions");

      process.env.AGY_CLI_PATH = "/opt/bin/agy";
      process.env.AGY_CLI_SANDBOX = "1";
      process.env.AGY_CLI_PROCESS_PER_SESSION = "true";
      process.env.AGY_CLI_AGENT = "reviewer";
      const customSpec = antigravityAdapter.buildSpawn("hi", {
        workspace: "/ws",
        resumeSessionId: "agy-prev-1",
      });
      expect(customSpec.cmd).toBe("/opt/bin/agy");
      expect(customSpec.args).toEqual([
        "acp",
        "--sandbox",
        "--process-per-session",
        "--agent",
        "reviewer",
      ]);
      expect(JSON.parse(customSpec.initialStdinLines![1])).toEqual({
        jsonrpc: "2.0",
        id: 2,
        method: "session/resume",
        params: { sessionId: "agy-prev-1", cwd: "/ws", mcpServers: [] },
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("strips internal and cross-vendor secrets while keeping GEMINI_API_KEY and GOOGLE_CLOUD_PROJECT", () => {
    const saved = {
      JWT_SECRET: process.env.JWT_SECRET,
      RELAY_SECRET: process.env.RELAY_SECRET,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
    };
    process.env.JWT_SECRET = "jwt-secret";
    process.env.RELAY_SECRET = "relay-secret";
    process.env.ANTHROPIC_API_KEY = "ant-key";
    process.env.ANTHROPIC_AUTH_TOKEN = "ant-tok";
    process.env.OPENAI_API_KEY = "oai-key";
    process.env.GEMINI_API_KEY = "gem-key";
    process.env.GOOGLE_CLOUD_PROJECT = "my-gcp-proj";
    try {
      const spec = antigravityAdapter.buildSpawn("hi", { workspace: "/ws" });
      expect(spec.env.JWT_SECRET).toBeUndefined();
      expect(spec.env.RELAY_SECRET).toBeUndefined();
      expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(spec.env.OPENAI_API_KEY).toBeUndefined();
      expect(spec.env.GEMINI_API_KEY).toBe("gem-key");
      expect(spec.env.GOOGLE_CLOUD_PROJECT).toBe("my-gcp-proj");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("antigravityAdapter ACP runtime", () => {
  it("runs full ACP turn with set_mode, set_model, streaming updates, permission allow/deny, and usage", async () => {
    const prevModel = process.env.AGY_CLI_MODEL;
    process.env.AGY_CLI_MODEL = "gemini-2.5-pro";
    try {
      const proc = makeFakeAcpProc();
      const events: CliEvent[] = [];
      let approveCount = 0;
      const onApproval = vi.fn(async () => {
        approveCount += 1;
        return approveCount === 1 ? { allow: true } : { allow: false, reason: "denied" };
      });

      const run = runCliAgent(
        antigravityAdapter,
        "fix tests",
        { workspace: "/ws", customPrompt: "be concise", approvalMode: "safe" },
        (e) => events.push(e),
        undefined,
        () => proc,
        onApproval
      );

      proc.pushLine({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
      proc.pushLine({ jsonrpc: "2.0", id: 2, result: { sessionId: "agy-s1" } });

      await vi.waitFor(() =>
        expect(proc.parsedWritten().some((m: any) => m.id === 3)).toBe(true)
      );
      const sent = proc.parsedWritten();
      expect(sent.find((m: any) => m.id === 30)).toEqual({
        jsonrpc: "2.0",
        id: 30,
        method: "session/set_mode",
        params: { sessionId: "agy-s1", modeId: "default" },
      });
      expect(sent.find((m: any) => m.id === 31)).toEqual({
        jsonrpc: "2.0",
        id: 31,
        method: "session/set_model",
        params: { sessionId: "agy-s1", modelId: "gemini-2.5-pro" },
      });
      expect(sent.find((m: any) => m.id === 3)).toEqual({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: {
          sessionId: "agy-s1",
          prompt: [{ type: "text", text: "## Project Instructions\nbe concise\n\nfix tests" }],
        },
      });

      // Rejected optional mode/model calls should not break the turn
      proc.pushLine({ jsonrpc: "2.0", id: 30, error: { code: -32601, message: "unsupported" } });
      proc.pushLine({ jsonrpc: "2.0", id: 31, error: { code: -32601, message: "unsupported" } });

      // Stream thought, message, tool call & result
      proc.pushLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "thinking..." },
          },
        },
      });
      proc.pushLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: [{ type: "text", text: "Hello " }, { type: "text", text: "world" }],
          },
        },
      });
      proc.pushLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "Run tests",
            rawInput: { command: "pnpm test" },
          },
        },
      });

      // Permission 1: allow with dynamic optionId
      proc.pushLine({
        jsonrpc: "2.0",
        id: 101,
        method: "session/request_permission",
        params: {
          toolCall: { title: "Shell", rawInput: { command: "pnpm test" } },
          options: [
            { optionId: "deny-it", kind: "reject_once" },
            { optionId: "approve-once-dyn", kind: "allow_once" },
          ],
        },
      });
      await vi.waitFor(() =>
        expect(proc.parsedWritten().some((m: any) => m.id === 101)).toBe(true)
      );
      expect(proc.parsedWritten().find((m: any) => m.id === 101)).toEqual({
        jsonrpc: "2.0",
        id: 101,
        result: { outcome: { outcome: "selected", optionId: "approve-once-dyn" } },
      });

      // Permission 2: deny -> cancelled
      proc.pushLine({
        jsonrpc: "2.0",
        id: 102,
        method: "session/request_permission",
        params: {
          toolCall: { title: "Shell", rawInput: { command: "rm -rf /tmp/x" } },
          options: [{ optionId: "allow_once", kind: "allow_once" }],
        },
      });
      await vi.waitFor(() =>
        expect(proc.parsedWritten().some((m: any) => m.id === 102)).toBe(true)
      );
      expect(proc.parsedWritten().find((m: any) => m.id === 102)).toEqual({
        jsonrpc: "2.0",
        id: 102,
        result: { outcome: { outcome: "cancelled" } },
      });

      proc.pushLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
            rawOutput: { exitCode: 0 },
          },
        },
      });
      proc.pushLine({
        jsonrpc: "2.0",
        id: 3,
        result: { stopReason: "end_turn", usage: { input_tokens: 15, output_tokens: 9 } },
      });
      proc.finish(0);

      const res = await run;
      expect(proc.stdinEnded).toBe(true);
      expect(res).toEqual({ fullText: "Hello world", cliSessionId: "agy-s1" });
      for (const ev of events) expect(isCliEvent(ev)).toBe(true);
      expect(events).toEqual([
        { type: "reasoning-delta", text: "thinking..." },
        { type: "text-delta", text: "Hello world" },
        { type: "tool-call", callId: "tc-1", name: "Run tests", args: { command: "pnpm test" } },
        { type: "tool-result", callId: "tc-1", result: { exitCode: 0 } },
        { type: "usage", inputTokens: 15, outputTokens: 9 },
        { type: "done" },
      ]);
    } finally {
      if (prevModel === undefined) delete process.env.AGY_CLI_MODEL;
      else process.env.AGY_CLI_MODEL = prevModel;
    }
  });

  it("maps plan, auto-edit, and auto approval modes to ACP modeIds", async () => {
    for (const [approvalMode, expectedMode] of [
      ["plan", "plan"],
      ["auto-edit", "accept-edits"],
      ["auto", "auto"],
    ] as const) {
      const proc = makeFakeAcpProc();
      const onApproval = vi.fn(async () => ({ allow: true }));
      const run = runCliAgent(
        antigravityAdapter,
        "hello",
        { workspace: "/ws", approvalMode },
        () => {},
        undefined,
        () => proc,
        onApproval
      );
      proc.pushLine({ jsonrpc: "2.0", id: 2, result: { sessionId: `sid-${approvalMode}` } });
      await vi.waitFor(() =>
        expect(proc.parsedWritten().some((m: any) => m.id === 30)).toBe(true)
      );
      expect(proc.parsedWritten().find((m: any) => m.id === 30)).toMatchObject({
        method: "session/set_mode",
        params: { sessionId: `sid-${approvalMode}`, modeId: expectedMode },
      });
      if (approvalMode === "auto") {
        proc.pushLine({
          jsonrpc: "2.0",
          id: 77,
          method: "session/request_permission",
          params: { toolCall: { title: "Bash", rawInput: { command: "pnpm test" } } },
        });
        await vi.waitFor(() => expect(onApproval).toHaveBeenCalledTimes(1));
        expect(onApproval).toHaveBeenCalledWith({
          requestId: "77",
          toolName: "Bash",
          args: { command: "pnpm test" },
          forceAsk: true,
        });
      }
      proc.pushLine({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
      proc.finish(0);
      await run;
    }
  });

  it("prefers ctx.cliModel over AGY_CLI_MODEL for session/set_model", async () => {
    const prevModel = process.env.AGY_CLI_MODEL;
    process.env.AGY_CLI_MODEL = "env-agy-model";
    try {
      const proc = makeFakeAcpProc();
      const run = runCliAgent(
        antigravityAdapter,
        "hi",
        { workspace: "/ws", approvalMode: "safe", cliModel: "gemini-4-neon-xhigh" },
        () => {},
        undefined,
        () => proc
      );
      proc.pushLine({ jsonrpc: "2.0", id: 2, result: { sessionId: "sid-model" } });
      await vi.waitFor(() =>
        expect(proc.parsedWritten().some((m: any) => m.id === 31)).toBe(true)
      );
      expect(proc.parsedWritten().find((m: any) => m.id === 31)).toMatchObject({
        method: "session/set_model",
        params: { sessionId: "sid-model", modelId: "gemini-4-neon-xhigh" },
      });
      proc.pushLine({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
      proc.finish(0);
      await run;
    } finally {
      if (prevModel === undefined) delete process.env.AGY_CLI_MODEL;
      else process.env.AGY_CLI_MODEL = prevModel;
    }
  });

  it("falls back from failed session/resume (-32002) to session/new (id 21)", async () => {
    const proc = makeFakeAcpProc();
    const events: CliEvent[] = [];
    const run = runCliAgent(
      antigravityAdapter,
      "continue work",
      { workspace: "/ws", resumeSessionId: "stale-sid", approvalMode: "safe" },
      (e) => events.push(e),
      undefined,
      () => proc
    );

    proc.pushLine({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
    proc.pushLine({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32002, message: "Session not found" },
    });

    await vi.waitFor(() =>
      expect(proc.parsedWritten().some((m: any) => m.id === 21)).toBe(true)
    );
    expect(proc.parsedWritten().find((m: any) => m.id === 21)).toEqual({
      jsonrpc: "2.0",
      id: 21,
      method: "session/new",
      params: { cwd: "/ws", mcpServers: [] },
    });

    proc.pushLine({ jsonrpc: "2.0", id: 21, result: { sessionId: "agy-fresh-1" } });
    await vi.waitFor(() =>
      expect(proc.parsedWritten().some((m: any) => m.id === 3)).toBe(true)
    );
    expect(proc.parsedWritten().find((m: any) => m.id === 3)).toMatchObject({
      method: "session/prompt",
      params: { sessionId: "agy-fresh-1" },
    });

    proc.pushLine({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: { sessionUpdate: "agent_message_chunk", content: { text: "recovered" } },
      },
    });
    proc.pushLine({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
    proc.finish(0);

    const res = await run;
    expect(res).toEqual({ fullText: "recovered", cliSessionId: "agy-fresh-1" });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("emits clear login hint on auth required (-32000) and closes stdin", async () => {
    const proc = makeFakeAcpProc();
    const events: CliEvent[] = [];
    const run = runCliAgent(
      antigravityAdapter,
      "hi",
      { workspace: "/ws", approvalMode: "safe" },
      (e) => events.push(e),
      undefined,
      () => proc
    );

    proc.pushLine({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32000, message: "Authentication required" },
    });
    proc.finish(1);

    await run;
    expect(proc.stdinEnded).toBe(true);
    const errEvent = events.find((e) => e.type === "error") as Extract<CliEvent, { type: "error" }>;
    expect(errEvent).toBeDefined();
    expect(errEvent.message).toContain("agy login");
  });

  it("keeps concurrent runs isolated with separate control handlers", async () => {
    const procA = makeFakeAcpProc();
    const procB = makeFakeAcpProc();
    const spawnMap = [procA, procB];
    let idx = 0;

    const runA = runCliAgent(
      antigravityAdapter,
      "prompt-A",
      { workspace: "/ws-a", approvalMode: "safe" },
      () => {},
      undefined,
      () => spawnMap[idx++]
    );
    const runB = runCliAgent(
      antigravityAdapter,
      "prompt-B",
      { workspace: "/ws-b", approvalMode: "safe" },
      () => {},
      undefined,
      () => spawnMap[idx++]
    );

    procA.pushLine({ jsonrpc: "2.0", id: 2, result: { sessionId: "sid-A" } });
    procB.pushLine({ jsonrpc: "2.0", id: 2, result: { sessionId: "sid-B" } });

    await vi.waitFor(() => {
      expect(procA.parsedWritten().some((m: any) => m.id === 3)).toBe(true);
      expect(procB.parsedWritten().some((m: any) => m.id === 3)).toBe(true);
    });

    expect(procA.parsedWritten().find((m: any) => m.id === 3)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: "sid-A", prompt: [{ type: "text", text: "prompt-A" }] },
    });
    expect(procB.parsedWritten().find((m: any) => m.id === 3)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: "sid-B", prompt: [{ type: "text", text: "prompt-B" }] },
    });

    procA.pushLine({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
    procB.pushLine({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
    procA.finish(0);
    procB.finish(0);

    expect(await runA).toMatchObject({ cliSessionId: "sid-A" });
    expect(await runB).toMatchObject({ cliSessionId: "sid-B" });
  });
});
