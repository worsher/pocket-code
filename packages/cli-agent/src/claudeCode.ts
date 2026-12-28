// ── claude-code 适配器 ─────────────────────────────────────
// 把 claude CLI 的 --output-format stream-json NDJSON 归一化为 AgentEvent。
// 支持双模式:
// - 缺省/full-auto: 保持既有单向非交互 --dangerously-skip-permissions;
// - plan/safe/auto-edit: 双向 stream-json + --permission-prompt-tool stdio,
//   将 can_use_tool 控制请求桥接给上层审批回调。

import type {
  CliAgentAdapter,
  CliControlContext,
  CliEvent,
  CliSpawnContext,
  CliSpawnSpec,
} from "./types.js";
import { sanitizeCliEnv } from "./env.js";

/** 安全转为非负整数,无效值归零。 */
function toCount(v: unknown): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** tool_result.content 可能是字符串或 [{type:"text",text}] 数组,统一取文本。 */
function toolResultText(content: unknown): string {
  if (Array.isArray(content)) {
    return content.map((c: any) => (c?.type === "text" ? String(c.text ?? "") : "")).join("");
  }
  return String(content ?? "");
}

function claudePermissionMode(mode: CliSpawnContext["approvalMode"]): string {
  switch (mode) {
    case "plan":
      return "plan";
    case "auto-edit":
      return "acceptEdits";
    case "auto":
      return "auto";
    default:
      return "default";
  }
}

function handleClaudeControlLine(
  line: string,
  controlCtx: CliControlContext,
  forceAsk: boolean
): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "control_request" && msg.request?.subtype === "can_use_tool") {
    const requestId = String(msg.request_id ?? "");
    const toolName = String(msg.request.tool_name ?? "unknown");
    const input =
      msg.request.input && typeof msg.request.input === "object"
        ? (msg.request.input as Record<string, unknown>)
        : {};
    controlCtx.pauseIdleTimer();
    const approvePromise = controlCtx.onApproval
      ? controlCtx.onApproval({
          requestId,
          toolName,
          args: input,
          ...(forceAsk ? { forceAsk: true } : {}),
        })
      : Promise.resolve({ allow: false, reason: "No approval handler configured" });
    void approvePromise
      .catch((err) => ({
        allow: false,
        reason: err instanceof Error ? err.message : String(err),
      }))
      .then((decision) => {
        const responseBody = decision.allow
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: decision.reason || "Denied by user" };
        controlCtx.writeStdin(
          JSON.stringify({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: responseBody,
            },
          })
        );
      })
      .finally(() => {
        controlCtx.resumeIdleTimer();
      });
    return true;
  }

  if (msg.type === "result") {
    controlCtx.endStdin();
    return false; // Let parseLine emit usage/error
  }

  return false;
}

export const claudeCodeAdapter = {
  id: "claude-code",
  supportsResume: true,

  buildSpawn(userMessage: string, ctx: CliSpawnContext): CliSpawnSpec {
    const interactive = !!ctx.approvalMode && ctx.approvalMode !== "full-auto";
    const args = interactive
      ? [
          "--print",
          "--output-format",
          "stream-json",
          "--input-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
          "--permission-prompt-tool",
          "stdio",
          "--permission-mode",
          claudePermissionMode(ctx.approvalMode),
        ]
      : [
          "-p",
          userMessage,
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
          "--dangerously-skip-permissions",
        ];
    if (ctx.cliModel?.trim()) {
      args.push("--model", ctx.cliModel.trim());
    }
    if (ctx.cliEffort) {
      args.push("--effort", ctx.cliEffort);
    }
    if (ctx.customPrompt?.trim()) {
      args.push(
        "--append-system-prompt",
        `\n\n## Project Instructions\n${ctx.customPrompt.trim()}`
      );
    }
    if (ctx.resumeSessionId) {
      args.unshift("--resume", ctx.resumeSessionId);
    }
    // Default keeps CLI's own OAuth auth and strips ambient ANTHROPIC_* overrides
    // (avoids stale shell vars hijacking CLI). Set CLAUDE_CLI_AUTH_MODE=api-key
    // to preserve ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL.
    const authMode = (process.env.CLAUDE_CLI_AUTH_MODE || "cli-default").trim().toLowerCase();
    const stripKeys = [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "OPENAI_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "GEMINI_API_KEY",
    ];
    if (authMode !== "api-key") {
      stripKeys.push("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL");
    }
    const env = sanitizeCliEnv(process.env, stripKeys);
    return {
      cmd: process.env.CLAUDE_CLI_PATH || "claude",
      args,
      env,
      cwd: ctx.workspace,
      ...(interactive
        ? {
            keepStdinOpen: true,
            initialStdinLines: [
              JSON.stringify({
                type: "user",
                message: { role: "user", content: userMessage },
              }),
            ],
          }
        : {}),
    };
  },

  parseLine(line: string): CliEvent[] {
    const parser = createClaudeParser();
    return parser(line);
  },

  createParser(): (line: string) => CliEvent[] {
    return createClaudeParser();
  },

  handleControlLine(line: string, controlCtx: CliControlContext): boolean {
    return handleClaudeControlLine(line, controlCtx, false);
  },

  createControlHandler(
    _userMessage: string,
    ctx: CliSpawnContext
  ): (line: string, controlCtx: CliControlContext) => boolean {
    const forceAsk = ctx.approvalMode === "auto";
    return (line, controlCtx) => handleClaudeControlLine(line, controlCtx, forceAsk);
  },

  extractSessionId(line: string): string | undefined {
    const t = line.trim();
    if (!t) return undefined;
    try {
      const m = JSON.parse(t);
      if (m?.type === "system" && m?.subtype === "init" && typeof m.session_id === "string") {
        return m.session_id;
      }
    } catch {
      /* 非 JSON 行 */
    }
    return undefined;
  },
} satisfies CliAgentAdapter;

function createClaudeParser(): (line: string) => CliEvent[] {
  let streamedTextInTurn = false;
  let streamedThinkingInTurn = false;
  const pendingFileEdits = new Map<string, { path: string; changeType: "created" | "modified" }>();

  return (line: string): CliEvent[] => {
    const trimmed = line.trim();
    if (!trimmed) return [];
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (!msg || typeof msg !== "object") return [];

    const events: CliEvent[] = [];
    switch (msg?.type) {
      case "stream_event": {
        const inner = msg.event;
        if (inner?.type === "content_block_delta" && inner.delta && typeof inner.delta === "object") {
          if (inner.delta.type === "text_delta" && typeof inner.delta.text === "string" && inner.delta.text.length > 0) {
            streamedTextInTurn = true;
            events.push({ type: "text-delta", text: inner.delta.text });
          } else if (
            inner.delta.type === "thinking_delta" &&
            typeof inner.delta.thinking === "string" &&
            inner.delta.thinking.length > 0
          ) {
            streamedThinkingInTurn = true;
            events.push({ type: "reasoning-delta", text: inner.delta.thinking });
          }
        }
        break;
      }
      case "assistant": {
        const content = msg.message?.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block?.type === "text" && typeof block.text === "string") {
            if (!streamedTextInTurn) {
              events.push({ type: "text-delta", text: block.text });
            }
          } else if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
            if (!streamedThinkingInTurn) {
              events.push({ type: "reasoning-delta", text: block.thinking });
            }
          } else if (block?.type === "tool_use") {
            const callId = typeof block.id === "string" ? block.id : "";
            const name = typeof block.name === "string" ? block.name : "";
            const args = block.input && typeof block.input === "object" ? block.input : {};
            if (
              callId &&
              (name === "Write" || name === "Edit" || name === "MultiEdit") &&
              typeof (args as Record<string, unknown>).file_path === "string"
            ) {
              pendingFileEdits.set(callId, {
                path: String((args as Record<string, unknown>).file_path),
                changeType: name === "Write" ? "created" : "modified",
              });
            }
            events.push({ type: "tool-call", callId, name, args });
          }
        }
        streamedTextInTurn = false;
        streamedThinkingInTurn = false;
        break;
      }
      case "user": {
        const content = msg.message?.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block?.type === "tool_result") {
            const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
            const isError = block.is_error === true;
            events.push({
              type: "tool-result",
              callId,
              result: toolResultText(block.content),
              isError,
            });
            const edit = pendingFileEdits.get(callId);
            if (edit) {
              pendingFileEdits.delete(callId);
              if (!isError) {
                events.push({
                  type: "file-changed",
                  path: edit.path,
                  changeType: edit.changeType,
                });
              }
            }
          }
        }
        break;
      }
      case "result": {
        if (msg.subtype && msg.subtype !== "success") {
          const errMsg = Array.isArray(msg.errors)
            ? msg.errors.join(", ")
            : String(msg.subtype);
          events.push({ type: "error", message: `Claude Code 执行失败: ${errMsg}` });
        } else if (msg.usage && typeof msg.usage === "object") {
          events.push({
            type: "usage",
            inputTokens: toCount(msg.usage.input_tokens),
            outputTokens: toCount(msg.usage.output_tokens),
          });
        }
        break;
      }
    }
    return events;
  };
}
