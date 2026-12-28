import { describe, expect, it, vi } from "vitest";
import {
  classifyToolRisk,
  evaluateApprovalPolicy,
  summarizeToolCall,
} from "./approval.js";
import { runAgentLoop } from "./loop.js";
import type { ModelClient, ModelDelta, RuntimeBackend } from "./types.js";

function scriptedClient(steps: ModelDelta[][]): ModelClient {
  let i = 0;
  return {
    async *streamStep() {
      const step = steps[i++] ?? [];
      for (const d of step) yield d;
    },
  };
}

describe("approval policy helpers", () => {
  it("classifies tool risk across built-in and official CLI tool names", () => {
    expect(classifyToolRisk("readFile", { path: "a.ts" })).toBe("read");
    expect(classifyToolRisk("gitBranch", {})).toBe("read");
    expect(classifyToolRisk("gitBranch", { name: "feat/x" })).toBe("write");
    expect(classifyToolRisk("Write", { file_path: "a.ts" })).toBe("write");
    expect(classifyToolRisk("runCommand", { command: "rm -rf /tmp/x" })).toBe("external");
    expect(classifyToolRisk("Bash", { command: "git push origin main" })).toBe("git-remote");
    expect(classifyToolRisk("Bash", { command: "pnpm test" })).toBe("exec");
    expect(classifyToolRisk("Bash", { command: "ls" })).toBe("exec");
    expect(classifyToolRisk("gitPush", {})).toBe("git-remote");
    expect(classifyToolRisk("mcp.custom.tool", {})).toBe("external");
  });

  it("evaluates all 4 policy modes and session allowlist", () => {
    const allowed = new Set(["runCommand"]);
    expect(evaluateApprovalPolicy("plan", "read")).toBe("allow");
    expect(evaluateApprovalPolicy("plan", "write")).toBe("deny");
    expect(evaluateApprovalPolicy("plan", "exec")).toBe("deny");

    expect(evaluateApprovalPolicy("safe", "read")).toBe("allow");
    expect(evaluateApprovalPolicy("safe", "write")).toBe("ask");
    expect(evaluateApprovalPolicy("safe", "exec", allowed, "runCommand")).toBe("allow");
    expect(evaluateApprovalPolicy("safe", "git-remote", allowed, "gitPush")).toBe("ask");

    expect(evaluateApprovalPolicy("auto-edit", "write")).toBe("allow");
    expect(evaluateApprovalPolicy("auto-edit", "exec")).toBe("ask");

    expect(evaluateApprovalPolicy("auto", "read")).toBe("allow");
    expect(evaluateApprovalPolicy("auto", "write")).toBe("allow");
    expect(evaluateApprovalPolicy("auto", "exec")).toBe("allow");
    expect(evaluateApprovalPolicy("auto", "git-remote")).toBe("ask");
    expect(evaluateApprovalPolicy("auto", "external")).toBe("ask");

    expect(evaluateApprovalPolicy("full-auto", "exec")).toBe("allow");
    expect(evaluateApprovalPolicy("full-auto", "git-remote")).toBe("allow");
  });

  it("summarizes tool calls concisely", () => {
    expect(summarizeToolCall("runCommand", { command: "pnpm test" })).toBe("Run command: pnpm test");
    expect(summarizeToolCall("writeFile", { path: "src/a.ts" })).toBe("Write file: src/a.ts");
    expect(summarizeToolCall("gitPush", { remote: "origin", branch: "main" })).toBe(
      "Git push: origin main"
    );
  });

  it("skips tool execution when confirmToolCall denies in runAgentLoop", async () => {
    const writeFile = vi.fn(async () => ({ isNew: false }));
    const backend: RuntimeBackend = {
      readFile: vi.fn(async () => "content"),
      writeFile,
      listFiles: vi.fn(async () => []),
      exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
    };
    const events: any[] = [];
    const confirmToolCall = vi.fn(async () => ({ allow: false, reason: "User denied" }));
    const client = scriptedClient([
      [{ type: "tool-call", id: "c1", name: "writeFile", args: { path: "a.ts", content: "x" } }],
      [{ type: "text", text: "Understood." }],
    ]);

    const res = await runAgentLoop({
      modelClient: client,
      backend,
      workspace: "/ws",
      system: "sys",
      history: [],
      userMessage: "edit",
      onEvent: (ev) => events.push(ev),
      confirmToolCall,
    });

    expect(res.stopReason).toBe("end_turn");
    expect(confirmToolCall).toHaveBeenCalledTimes(1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === "tool-result")).toMatchObject({
      callId: "c1",
      isError: true,
      result: { success: false, denied: true, error: "User denied" },
    });
  });
});
