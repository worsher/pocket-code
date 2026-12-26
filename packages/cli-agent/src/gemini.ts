// ── gemini-cli 适配器 ───────────────────────────────────────
// 支持双模式:
// - 缺省/full-auto (或 GEMINI_CLI_MODE=stream-json): 既有 --prompt --output-format stream-json --yolo;
// - plan/safe/auto-edit: 官方 gemini --acp (JSON-RPC 2.0 over stdio),
//   通过 session/request_permission 桥接手机/Web 端高危审批。

import type {
  CliAgentAdapter,
  CliControlContext,
  CliEvent,
  CliSpawnContext,
  CliSpawnSpec,
} from "./types.js";
import { sanitizeCliEnv } from "./env.js";

/** gemini stream-json 行结构(NDJSON) */
interface GeminiStreamLine {
  type?: "init" | "message" | "tool_use" | "tool_result" | "result" | "error";
  method?: string;
  params?: Record<string, unknown>;
  session_id?: string;
  model?: string;
  role?: "user" | "assistant";
  content?: string;
  tool_name?: string;
  tool_id?: string;
  parameters?: unknown;
  status?: "success" | "error";
  output?: unknown;
  stats?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { type?: string; message?: string } | string;
}

function toCount(v: unknown): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export const geminiAdapter = {
  id: "gemini-cli",
  supportsResume: false,

  buildSpawn(userMessage: string, ctx: CliSpawnContext): CliSpawnSpec {
    const message = ctx.customPrompt?.trim()
      ? `## Project Instructions\n${ctx.customPrompt.trim()}\n\n${userMessage}`
      : userMessage;

    const geminiModel = process.env.GEMINI_CLI_MODEL;
    // 默认不加载用户全局扩展,避免 chrome-devtools 等挂起;
    // 传不存在的名称 = 跳过所有扩展加载。
    const extensions = process.env.GEMINI_CLI_EXTENSIONS?.split(",").filter(Boolean) ?? [];
    const extArgs = ["--extensions", ...(extensions.length > 0 ? extensions : ["__none__"])];

    // 清除 GCP 项目变量与跨厂商/内部密钥,避免干扰 gemini CLI 的项目选择
    const env = sanitizeCliEnv(process.env, [
      "GOOGLE_CLOUD_PROJECT",
      "GCLOUD_PROJECT",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
    ]);

    const useAcp =
      !!ctx.approvalMode &&
      ctx.approvalMode !== "full-auto" &&
      process.env.GEMINI_CLI_MODE !== "stream-json";

    if (useAcp) {
      const args = ["--acp"];
      if (geminiModel) args.push("--model", geminiModel);
      args.push(...extArgs);
      return {
        cmd: process.env.GEMINI_CLI_PATH || "gemini",
        args,
        env,
        cwd: ctx.workspace,
        keepStdinOpen: true,
        initialStdinLines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: 1, clientCapabilities: {} },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "session/new",
            params: { cwd: ctx.workspace, mcpServers: [] },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { prompt: [{ type: "text", text: message }] },
          }),
        ],
      };
    }

    const args = ["--prompt", message, "--output-format", "stream-json", "--yolo"];
    if (geminiModel) args.push("--model", geminiModel);
    args.push(...extArgs);

    return {
      cmd: process.env.GEMINI_CLI_PATH || "gemini",
      args,
      env,
      cwd: ctx.workspace,
    };
  },

  extractSessionId(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed) return undefined;
    try {
      const evt = JSON.parse(trimmed) as {
        type?: string;
        session_id?: string;
        result?: { sessionId?: string };
      };
      if (evt.type === "init" && typeof evt.session_id === "string") {
        return evt.session_id;
      }
      if (typeof evt.result?.sessionId === "string") {
        return evt.result.sessionId;
      }
    } catch {
      /* ignore non-JSON */
    }
    return undefined;
  },

  handleControlLine(line: string, controlCtx: CliControlContext): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (!msg || typeof msg !== "object") return false;

    if (msg.id !== undefined && msg.method === "session/request_permission") {
      const params = (msg.params && typeof msg.params === "object"
        ? msg.params
        : {}) as Record<string, unknown>;
      const toolCall = (params.toolCall && typeof params.toolCall === "object"
        ? params.toolCall
        : {}) as Record<string, unknown>;
      const toolName = String(toolCall.title ?? toolCall.kind ?? toolCall.name ?? "external");
      const args =
        toolCall.rawInput && typeof toolCall.rawInput === "object"
          ? (toolCall.rawInput as Record<string, unknown>)
          : toolCall;
      controlCtx.pauseIdleTimer();
      const approvePromise = controlCtx.onApproval
        ? controlCtx.onApproval({ requestId: String(msg.id), toolName, args })
        : Promise.resolve({ allow: false, reason: "No approval handler configured" });
      void approvePromise
        .catch((err) => ({
          allow: false,
          reason: err instanceof Error ? err.message : String(err),
        }))
        .then((decision) => {
          controlCtx.writeStdin(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                outcome: decision.allow
                  ? { outcome: "selected", optionId: "allow_once" }
                  : { outcome: "cancelled" },
              },
            })
          );
        })
        .finally(() => {
          controlCtx.resumeIdleTimer();
        });
      return true;
    }

    if (msg.id === 3 && msg.result !== undefined) {
      controlCtx.endStdin();
      return true;
    }

    return false;
  },

  createParser(): (line: string) => CliEvent[] {
    let synthCount = 0;
    return (line: string): CliEvent[] => {
      const trimmed = line.trim();
      if (!trimmed) return [];
      let evt: GeminiStreamLine;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        return []; // 非 JSON 行(ANSI 等)忽略
      }
      if (!evt || typeof evt !== "object") return [];

      // ACP session/update notifications
      if (evt.method === "session/update" && evt.params) {
        const update = (evt.params as { update?: Record<string, unknown> }).update;
        if (!update || typeof update !== "object") return [];
        const kind = update.sessionUpdate;
        if (kind === "agent_message_chunk") {
          const content = update.content as { text?: unknown } | undefined;
          return typeof content?.text === "string" && content.text.length > 0
            ? [{ type: "text-delta", text: content.text }]
            : [];
        }
        if (kind === "agent_thought_chunk") {
          const content = update.content as { text?: unknown } | undefined;
          return typeof content?.text === "string" && content.text.length > 0
            ? [{ type: "reasoning-delta", text: content.text }]
            : [];
        }
        if (kind === "tool_call") {
          const callId = String(update.toolCallId ?? `gm_${++synthCount}`);
          return [
            {
              type: "tool-call",
              callId,
              name: String(update.title ?? update.kind ?? "tool"),
              args:
                update.rawInput && typeof update.rawInput === "object"
                  ? (update.rawInput as Record<string, unknown>)
                  : {},
            },
          ];
        }
        if (kind === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
          return [
            {
              type: "tool-result",
              callId: String(update.toolCallId ?? `gm_${synthCount}`),
              result: update.rawOutput ?? update.content ?? {},
              ...(update.status === "failed" ? { isError: true } : {}),
            },
          ];
        }
        return [];
      }

      switch (evt.type) {
        case "init":
          return [];
        case "message":
          return evt.role === "assistant" && evt.content
            ? [{ type: "text-delta", text: evt.content }]
            : [];
        case "tool_use":
          return evt.tool_name
            ? [{
                type: "tool-call",
                callId: evt.tool_id ?? `gm_${++synthCount}`,
                name: evt.tool_name,
                args: (evt.parameters as Record<string, unknown>) ?? {},
              }]
            : [];
        case "tool_result":
          return [{
            type: "tool-result",
            callId: evt.tool_id ?? `gm_${synthCount}`,
            result: evt.output ?? {},
            ...(evt.status === "error" ? { isError: true } : {}),
          }];
        case "result": {
          if (evt.status === "error" && evt.error) {
            const msg = typeof evt.error === "string" ? evt.error : (evt.error.message ?? "Gemini CLI 执行失败");
            return [{ type: "error", message: msg }];
          }
          const stats = evt.stats ?? evt.usage;
          if (stats && (stats.input_tokens !== undefined || stats.output_tokens !== undefined)) {
            return [
              {
                type: "usage",
                inputTokens: toCount(stats.input_tokens),
                outputTokens: toCount(stats.output_tokens),
              },
            ];
          }
          return [];
        }
        case "error":
          return [{
            type: "error",
            message: typeof evt.error === "string" ? evt.error : "Gemini CLI 未知错误",
          }];
        default:
          return [];
      }
    };
  },
} satisfies CliAgentAdapter;
