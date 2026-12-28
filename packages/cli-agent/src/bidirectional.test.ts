import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { claudeCodeAdapter } from "./claudeCode.js";
import { codexAdapter } from "./codex.js";
import { geminiAdapter } from "./gemini.js";
import { runCliAgent } from "./runner.js";
import type { CliEvent } from "./types.js";

function makeBidirectionalFakeProc() {
  const proc: any = new EventEmitter();
  proc.pid = 7777;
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
  return proc;
}

describe("claudeCodeAdapter bidirectional protocol & streaming", () => {
  it("switches to interactive stream-json without --dangerously-skip-permissions for safe/plan/auto-edit", () => {
    const safeSpec = claudeCodeAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "safe" });
    expect(safeSpec.args).not.toContain("--dangerously-skip-permissions");
    expect(safeSpec.args).toContain("--permission-prompt-tool");
    expect(safeSpec.args).toContain("stdio");
    expect(safeSpec.args).toContain("default");
    expect(safeSpec.keepStdinOpen).toBe(true);
    expect(safeSpec.initialStdinLines).toHaveLength(1);

    const planSpec = claudeCodeAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "plan" });
    expect(planSpec.args).toContain("plan");

    const editSpec = claudeCodeAdapter.buildSpawn("hi", {
      workspace: "/ws",
      approvalMode: "auto-edit",
    });
    expect(editSpec.args).toContain("acceptEdits");

    const autoSpec = claudeCodeAdapter.buildSpawn("hi", {
      workspace: "/ws",
      approvalMode: "auto",
    });
    expect(autoSpec.args).not.toContain("--dangerously-skip-permissions");
    expect(autoSpec.args).toContain("--permission-prompt-tool");
    expect(autoSpec.args).toContain("auto");

    const modelSpec = claudeCodeAdapter.buildSpawn("hi", {
      workspace: "/ws",
      approvalMode: "auto",
      cliModel: "opus",
      cliEffort: "high",
    });
    expect(modelSpec.args).toEqual(
      expect.arrayContaining(["--model", "opus", "--effort", "high"])
    );
  });

  it("forwards forceAsk when Claude native auto mode escalates a tool approval", async () => {
    const proc = makeBidirectionalFakeProc();
    const onApproval = vi.fn(async () => ({ allow: true }));
    const run = runCliAgent(
      claudeCodeAdapter,
      "run command",
      { workspace: "/ws", approvalMode: "auto" },
      () => {},
      undefined,
      () => proc,
      onApproval
    );

    proc.pushLine({
      type: "control_request",
      request_id: "req_auto_1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pnpm test" } },
    });
    await vi.waitFor(() => expect(onApproval).toHaveBeenCalledTimes(1));
    expect(onApproval).toHaveBeenCalledWith({
      requestId: "req_auto_1",
      toolName: "Bash",
      args: { command: "pnpm test" },
      forceAsk: true,
    });
    proc.pushLine({ type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 } });
    proc.finish(0);
    await run;
  });

  it("streams stream_event deltas without duplicating full assistant text and emits file-changed", () => {
    const parse = claudeCodeAdapter.createParser();
    expect(
      parse(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } },
        })
      )
    ).toEqual([{ type: "text-delta", text: "Hel" }]);
    expect(
      parse(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } },
        })
      )
    ).toEqual([{ type: "text-delta", text: "lo" }]);
    // Full assistant text is suppressed because stream_event already delivered it,
    // while tool_use is still emitted.
    expect(
      parse(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Hello" },
              { type: "tool_use", id: "w1", name: "Write", input: { file_path: "src/a.ts" } },
            ],
          },
        })
      )
    ).toEqual([
      { type: "tool-call", callId: "w1", name: "Write", args: { file_path: "src/a.ts" } },
    ]);
    // Succeeding tool_result emits file-changed.
    expect(
      parse(
        JSON.stringify({
          type: "user",
          message: {
            content: [{ type: "tool_result", tool_use_id: "w1", content: "ok", is_error: false }],
          },
        })
      )
    ).toEqual([
      { type: "tool-result", callId: "w1", result: "ok", isError: false },
      { type: "file-changed", path: "src/a.ts", changeType: "created" },
    ]);
  });

  it("bridges control_request(can_use_tool) to onApproval and writes control_response", async () => {
    const proc = makeBidirectionalFakeProc();
    const events: CliEvent[] = [];
    const onApproval = vi.fn(async () => ({ allow: true }));

    const run = runCliAgent(
      claudeCodeAdapter,
      "run tests",
      { workspace: "/ws", approvalMode: "safe" },
      (e) => events.push(e),
      undefined,
      () => proc,
      onApproval
    );

    expect(proc.stdinEnded).toBe(false);
    proc.pushLine({
      type: "control_request",
      request_id: "req_1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pnpm test" } },
    });
    await vi.waitFor(() => expect(onApproval).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(proc.written.some((line: string) => line.includes("control_response"))).toBe(true)
    );
    const reply = JSON.parse(proc.written.find((line: string) => line.includes("control_response")));
    expect(reply).toMatchObject({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "req_1",
        response: { behavior: "allow", updatedInput: { command: "pnpm test" } },
      },
    });
    proc.pushLine({ type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 2 } });
    proc.finish(0);
    await run;
    expect(proc.stdinEnded).toBe(true);
  });
});

describe("codexAdapter app-server & mcp args", () => {
  it("extracts mcp_tool_call arguments instead of empty object", () => {
    const evs = codexAdapter.parseLine(
      JSON.stringify({
        type: "item.started",
        item: {
          id: "m1",
          type: "mcp_tool_call",
          server: "fs",
          tool: "read",
          arguments: { path: "README.md" },
        },
      })
    );
    expect(evs).toEqual([
      { type: "tool-call", callId: "m1", name: "fs.read", args: { path: "README.md" } },
    ]);
  });

  it("bridges item/commandExecution/requestApproval in app-server mode", async () => {
    const proc = makeBidirectionalFakeProc();
    const onApproval = vi.fn(async () => ({ allow: false, reason: "no" }));
    const spec = codexAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "safe" });
    expect(spec.args).toEqual(["app-server"]);
    expect(spec.keepStdinOpen).toBe(true);

    const run = runCliAgent(
      codexAdapter,
      "hi",
      { workspace: "/ws", approvalMode: "safe" },
      () => {},
      undefined,
      () => proc,
      onApproval
    );

    proc.pushLine({
      jsonrpc: "2.0",
      id: 42,
      method: "item/commandExecution/requestApproval",
      params: { command: "rm -rf /" },
    });
    await vi.waitFor(() =>
      expect(proc.written.some((line: string) => line.includes('"id":42'))).toBe(true)
    );
    const reply = JSON.parse(proc.written.find((line: string) => line.includes('"id":42')));
    expect(reply).toEqual({ jsonrpc: "2.0", id: 42, result: { decision: "decline" } });

    proc.pushLine({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { usage: { input_tokens: 5, output_tokens: 7 } },
    });
    proc.finish(0);
    await run;
  });

  it("maps auto mode to on-failure + workspace-write and forwards forceAsk", async () => {
    const spec = codexAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "auto" });
    expect(spec.args).toEqual(["app-server"]);
    const threadStart = JSON.parse(spec.initialStdinLines![1]);
    expect(threadStart.params).toMatchObject({
      approvalPolicy: "on-failure",
      sandbox: "workspace-write",
    });

    const appModelSpec = codexAdapter.buildSpawn("hi", {
      workspace: "/ws",
      approvalMode: "auto",
      cliModel: "gpt-5.4",
      cliEffort: "max",
    });
    expect(JSON.parse(appModelSpec.initialStdinLines![1]).params).toMatchObject({
      model: "gpt-5.4",
    });
    expect(JSON.parse(appModelSpec.initialStdinLines![2]).params).toMatchObject({
      model: "gpt-5.4",
      effort: "max",
    });

    const execModelSpec = codexAdapter.buildSpawn("hi", {
      workspace: "/ws",
      approvalMode: "full-auto",
      cliModel: "o3",
      cliEffort: "high",
    });
    expect(execModelSpec.args).toEqual(
      expect.arrayContaining(["-m", "o3", "-c", 'model_reasoning_effort="high"'])
    );

    const proc = makeBidirectionalFakeProc();
    const onApproval = vi.fn(async () => ({ allow: true }));
    const run = runCliAgent(
      codexAdapter,
      "hi",
      { workspace: "/ws", approvalMode: "auto" },
      () => {},
      undefined,
      () => proc,
      onApproval
    );

    proc.pushLine({
      jsonrpc: "2.0",
      id: 43,
      method: "item/commandExecution/requestApproval",
      params: { command: "pnpm test" },
    });
    await vi.waitFor(() => expect(onApproval).toHaveBeenCalledTimes(1));
    expect(onApproval).toHaveBeenCalledWith({
      requestId: "43",
      toolName: "command_execution",
      args: { command: "pnpm test" },
      forceAsk: true,
    });
    proc.pushLine({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { usage: { input_tokens: 1, output_tokens: 1 } },
    });
    proc.finish(0);
    await run;
  });
});

describe("geminiAdapter ACP & stats", () => {
  it("extracts session_id from init and usage stats from result", () => {
    expect(
      geminiAdapter.extractSessionId(JSON.stringify({ type: "init", session_id: "gem_123" }))
    ).toBe("gem_123");
    const parse = geminiAdapter.createParser();
    expect(
      parse(
        JSON.stringify({
          type: "result",
          status: "success",
          stats: { input_tokens: 11, output_tokens: 22 },
        })
      )
    ).toEqual([{ type: "usage", inputTokens: 11, outputTokens: 22 }]);
  });

  it("switches to --acp without --yolo and bridges session/request_permission", async () => {
    const planSpec = geminiAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "plan" });
    expect(planSpec.args).toEqual(expect.arrayContaining(["--acp", "--approval-mode", "plan"]));

    const safeSpec = geminiAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "safe" });
    expect(safeSpec.args).toEqual(expect.arrayContaining(["--acp", "--approval-mode", "default"]));
    expect(safeSpec.args).not.toContain("--yolo");
    expect(safeSpec.keepStdinOpen).toBe(true);

    const editSpec = geminiAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "auto-edit" });
    expect(editSpec.args).toEqual(expect.arrayContaining(["--acp", "--approval-mode", "auto_edit"]));

    const autoSpec = geminiAdapter.buildSpawn("hi", { workspace: "/ws", approvalMode: "auto" });
    expect(autoSpec.args).toEqual(expect.arrayContaining(["--acp", "--approval-mode", "auto_edit"]));

    const prevGeminiModel = process.env.GEMINI_CLI_MODEL;
    process.env.GEMINI_CLI_MODEL = "env-model";
    try {
      const acpOverride = geminiAdapter.buildSpawn("hi", {
        workspace: "/ws",
        approvalMode: "auto",
        cliModel: "gemini-2.5-pro",
      });
      expect(acpOverride.args).toEqual(
        expect.arrayContaining(["--model", "gemini-2.5-pro"])
      );
      const streamOverride = geminiAdapter.buildSpawn("hi", {
        workspace: "/ws",
        approvalMode: "full-auto",
        cliModel: "gemini-2.5-flash",
      });
      expect(streamOverride.args).toEqual(
        expect.arrayContaining(["--model", "gemini-2.5-flash"])
      );
    } finally {
      if (prevGeminiModel === undefined) delete process.env.GEMINI_CLI_MODEL;
      else process.env.GEMINI_CLI_MODEL = prevGeminiModel;
    }

    const proc = makeBidirectionalFakeProc();
    const onApproval = vi.fn(async () => ({ allow: true }));
    const run = runCliAgent(
      geminiAdapter,
      "hi",
      { workspace: "/ws", approvalMode: "safe" },
      () => {},
      undefined,
      () => proc,
      onApproval
    );

    proc.pushLine({
      jsonrpc: "2.0",
      id: 99,
      method: "session/request_permission",
      params: { toolCall: { title: "Shell", rawInput: { command: "ls" } } },
    });
    await vi.waitFor(() =>
      expect(proc.written.some((line: string) => line.includes('"id":99'))).toBe(true)
    );
    const reply = JSON.parse(proc.written.find((line: string) => line.includes('"id":99')));
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    proc.pushLine({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
    proc.finish(0);
    await run;
  });
});
