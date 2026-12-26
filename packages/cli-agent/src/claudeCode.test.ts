import { describe, it, expect } from "vitest";
import { isCliEvent } from "./isCliEvent.js";
import { claudeCodeAdapter } from "./claudeCode.js";

const line = (obj: unknown) => JSON.stringify(obj);

describe("claudeCodeAdapter.parseLine", () => {
  it("returns [] for blank / non-JSON / system lines", () => {
    expect(claudeCodeAdapter.parseLine("")).toEqual([]);
    expect(claudeCodeAdapter.parseLine("   ")).toEqual([]);
    expect(claudeCodeAdapter.parseLine("not json")).toEqual([]);
    expect(
      claudeCodeAdapter.parseLine(line({ type: "system", subtype: "init", model: "claude" }))
    ).toEqual([]);
    expect(claudeCodeAdapter.parseLine(line({ type: "stream_event", event: {} }))).toEqual([]);
  });

  it("maps assistant text block to text-delta", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({ type: "assistant", message: { content: [{ type: "text", text: "hello" }] } })
    );
    expect(evs).toEqual([{ type: "text-delta", text: "hello" }]);
  });

  it("maps assistant thinking block to reasoning-delta", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] } })
    );
    expect(evs).toEqual([{ type: "reasoning-delta", text: "hmm" }]);
  });

  it("skips empty thinking blocks (signature-only)", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "", signature: "x" }] } })
    );
    expect(evs).toEqual([]);
  });

  it("maps tool_use to tool-call with callId/name/args", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "tu_1", name: "runCommand", input: { command: "ls" } }],
        },
      })
    );
    expect(evs).toEqual([
      { type: "tool-call", callId: "tu_1", name: "runCommand", args: { command: "ls" } },
    ]);
  });

  it("emits multiple events for a multi-block assistant message", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "a" },
            { type: "tool_use", id: "tu_2", name: "readFile", input: { path: "x" } },
          ],
        },
      })
    );
    expect(evs).toHaveLength(2);
    expect(evs[0]).toEqual({ type: "text-delta", text: "a" });
    expect(evs[1]).toMatchObject({ type: "tool-call", callId: "tu_2", name: "readFile" });
  });

  it("maps tool_result (array content) to tool-result with tool_use_id as callId", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: "ok" }] },
          ],
        },
      })
    );
    expect(evs).toEqual([{ type: "tool-result", callId: "tu_1", result: "ok", isError: false }]);
  });

  it("maps tool_result with is_error=true and string content", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu_9", content: "boom", is_error: true }],
        },
      })
    );
    expect(evs).toEqual([{ type: "tool-result", callId: "tu_9", result: "boom", isError: true }]);
  });

  it("maps result success with usage to a usage event", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({ type: "result", subtype: "success", usage: { input_tokens: 12, output_tokens: 34 } })
    );
    expect(evs).toEqual([{ type: "usage", inputTokens: 12, outputTokens: 34 }]);
  });

  it("maps result error subtype to an error event", () => {
    const evs = claudeCodeAdapter.parseLine(
      line({ type: "result", subtype: "error_max_turns", errors: ["too many turns"] })
    );
    expect(evs).toHaveLength(1);
    expect(evs[0].type).toBe("error");
    if (evs[0].type === "error") expect(evs[0].message).toContain("too many turns");
  });

  it("every emitted event validates against isCliEvent", () => {
    const samples = [
      line({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } }),
      line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "t" }] } }),
      line({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "i", name: "n", input: {} }] },
      }),
      line({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "i", content: "r" }] },
      }),
      line({ type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 2 } }),
      line({ type: "result", subtype: "error_x", errors: ["e"] }),
    ];
    for (const s of samples) {
      for (const ev of claudeCodeAdapter.parseLine(s)) {
        expect(isCliEvent(ev)).toBe(true);
      }
    }
  });
});

describe("claudeCodeAdapter.buildSpawn", () => {
  it("builds claude spawn spec with stream-json and workspace cwd", () => {
    const spec = claudeCodeAdapter.buildSpawn("do a thing", { workspace: "/ws/proj" });
    expect(spec.cmd).toBe(process.env.CLAUDE_CLI_PATH || "claude");
    expect(spec.cwd).toBe("/ws/proj");
    expect(spec.args).toContain("-p");
    expect(spec.args).toContain("do a thing");
    expect(spec.args).toContain("--output-format");
    expect(spec.args).toContain("stream-json");
    expect(spec.args).not.toContain("--append-system-prompt");
  });

  it("strips ANTHROPIC API key env vars (claude CLI uses its own OAuth)", () => {
    const spec = claudeCodeAdapter.buildSpawn("x", { workspace: "/ws" });
    expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(spec.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(spec.env.ANTHROPIC_MODEL).toBeUndefined();
    expect(spec.env.ANTHROPIC_SMALL_FAST_MODEL).toBeUndefined();
  });

  it("strips Pocket internal secrets and preserves ANTHROPIC_* when CLAUDE_CLI_AUTH_MODE=api-key", () => {
    const saved = {
      JWT_SECRET: process.env.JWT_SECRET,
      RELAY_SECRET: process.env.RELAY_SECRET,
      GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      CLAUDE_CLI_AUTH_MODE: process.env.CLAUDE_CLI_AUTH_MODE,
    };
    process.env.JWT_SECRET = "jwt-s";
    process.env.RELAY_SECRET = "relay-s";
    process.env.GITHUB_CLIENT_SECRET = "gh-s";
    process.env.OPENAI_API_KEY = "oai-s";
    process.env.ANTHROPIC_API_KEY = "ant-s";
    process.env.ANTHROPIC_BASE_URL = "https://proxy.example.com";
    process.env.CLAUDE_CLI_AUTH_MODE = "api-key";
    try {
      const spec = claudeCodeAdapter.buildSpawn("x", { workspace: "/ws" });
      expect(spec.env.JWT_SECRET).toBeUndefined();
      expect(spec.env.RELAY_SECRET).toBeUndefined();
      expect(spec.env.GITHUB_CLIENT_SECRET).toBeUndefined();
      expect(spec.env.OPENAI_API_KEY).toBeUndefined();
      expect(spec.env.ANTHROPIC_API_KEY).toBe("ant-s");
      expect(spec.env.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("appends project system prompt when customPrompt is provided", () => {
    const spec = claudeCodeAdapter.buildSpawn("x", { workspace: "/ws", customPrompt: "use tabs" });
    const i = spec.args.indexOf("--append-system-prompt");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(spec.args[i + 1]).toContain("use tabs");
  });

  it("declares id and resume support", () => {
    expect(claudeCodeAdapter.id).toBe("claude-code");
    expect(claudeCodeAdapter.supportsResume).toBe(true);
  });
});

describe("claudeCodeAdapter parser robustness (P8 修复)", () => {
  it("returns [] for valid JSON that is not an object (null/number/string)", () => {
    for (const line of ["null", "42", "true", "\"str\""]) {
      expect(claudeCodeAdapter.parseLine(line)).toEqual([]);
    }
  });
});

describe("claudeCode extractSessionId", () => {
  it("从 init 消息取 session_id", () => {
    const sid = claudeCodeAdapter.extractSessionId!('{"type":"system","subtype":"init","session_id":"sess_abc"}');
    expect(sid).toBe("sess_abc");
  });
  it("非 init 消息返回 undefined", () => {
    expect(claudeCodeAdapter.extractSessionId!('{"type":"assistant"}')).toBeUndefined();
  });
  it("坏 JSON 安全返回 undefined", () => {
    expect(claudeCodeAdapter.extractSessionId!("not json")).toBeUndefined();
  });
});

describe("claudeCode buildSpawn --resume", () => {
  it("有 resumeSessionId 时 args 含 --resume <id>", () => {
    const spec = claudeCodeAdapter.buildSpawn("hi", { workspace: "/ws", resumeSessionId: "sess_x" });
    const i = spec.args.indexOf("--resume");
    expect(i).toBeGreaterThan(-1);
    expect(spec.args[i + 1]).toBe("sess_x");
  });
  it("无 resumeSessionId 时不含 --resume", () => {
    const spec = claudeCodeAdapter.buildSpawn("hi", { workspace: "/ws" });
    expect(spec.args).not.toContain("--resume");
  });
});
