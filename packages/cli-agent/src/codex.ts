// ── codex 适配器 ────────────────────────────────────────────
// 支持双模式:
// - 缺省/full-auto (或 CODEX_CLI_MODE=exec): 既有 codex exec --json;
// - plan/safe/auto-edit: 官方 codex app-server JSON-RPC 2.0 双向协议,
//   将命令/文件审批桥接给上层审批回调。

import type {
  CliAgentAdapter,
  CliControlContext,
  CliEvent,
  CliSpawnContext,
  CliSpawnSpec,
} from "./types.js";
import { sanitizeCliEnv } from "./env.js";

interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
  changes?: Array<{ path?: string; kind?: string }>;
  server?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
  input?: Record<string, unknown>;
}

interface CodexLine {
  type?: string;
  method?: string;
  params?: Record<string, unknown>;
  item?: CodexItem;
  usage?: { input_tokens?: number; output_tokens?: number };
  message?: string;
  error?: { message?: string };
}

const KIND_TO_CHANGE: Record<string, "created" | "modified" | "deleted"> = {
  add: "created",
  update: "modified",
  delete: "deleted",
};

function codexPolicyParams(mode: CliSpawnContext["approvalMode"]): {
  approvalPolicy: string;
  sandbox: string;
} {
  switch (mode) {
    case "plan":
      return { approvalPolicy: "untrusted", sandbox: "read-only" };
    case "auto-edit":
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
    case "auto":
      return { approvalPolicy: "on-failure", sandbox: "workspace-write" };
    default:
      return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
  }
}

function handleCodexControlLine(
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

  if (
    msg.id !== undefined &&
    (msg.method === "item/commandExecution/requestApproval" ||
      msg.method === "item/fileChange/requestApproval")
  ) {
    const params = (msg.params && typeof msg.params === "object"
      ? msg.params
      : {}) as Record<string, unknown>;
    const isExec = msg.method === "item/commandExecution/requestApproval";
    const toolName = isExec ? "command_execution" : "Edit";
    const args = isExec
      ? { command: params.command ?? params.cmd ?? "" }
      : params;
    controlCtx.pauseIdleTimer();
    const approvePromise = controlCtx.onApproval
      ? controlCtx.onApproval({
          requestId: String(msg.id),
          toolName,
          args,
          ...(forceAsk ? { forceAsk: true } : {}),
        })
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
            result: { decision: decision.allow ? "accept" : "decline" },
          })
        );
      })
      .finally(() => {
        controlCtx.resumeIdleTimer();
      });
    return true;
  }

  if (msg.method === "turn/completed") {
    controlCtx.endStdin();
    return false; // Let parseLine emit usage
  }

  return false;
}

export const codexAdapter = {
  id: "codex",
  supportsResume: true,

  buildSpawn(userMessage: string, ctx: CliSpawnContext): CliSpawnSpec {
    const message = ctx.customPrompt?.trim()
      ? `## Project Instructions\n${ctx.customPrompt.trim()}\n\n${userMessage}`
      : userMessage;
    const env = sanitizeCliEnv(process.env, [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "GEMINI_API_KEY",
    ]);
    const useAppServer =
      !!ctx.approvalMode &&
      ctx.approvalMode !== "full-auto" &&
      process.env.CODEX_CLI_MODE !== "exec";

    const cliModel = ctx.cliModel?.trim() || undefined;
    if (useAppServer) {
      const { approvalPolicy, sandbox } = codexPolicyParams(ctx.approvalMode);
      const threadMsg = ctx.resumeSessionId
        ? {
            jsonrpc: "2.0",
            id: 2,
            method: "thread/resume",
            params: { threadId: ctx.resumeSessionId },
          }
        : {
            jsonrpc: "2.0",
            id: 2,
            method: "thread/start",
            params: {
              cwd: ctx.workspace,
              approvalPolicy,
              sandbox,
              ...(cliModel ? { model: cliModel } : {}),
            },
          };
      return {
        cmd: process.env.CODEX_CLI_PATH || "codex",
        args: ["app-server"],
        env,
        cwd: ctx.workspace,
        keepStdinOpen: true,
        initialStdinLines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { clientInfo: { name: "pocket-code", version: "0.2.0" } },
          }),
          JSON.stringify(threadMsg),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "turn/start",
            params: {
              input: [{ type: "text", text: message }],
              ...(cliModel ? { model: cliModel } : {}),
              ...(ctx.cliEffort ? { effort: ctx.cliEffort } : {}),
            },
          }),
        ],
      };
    }

    const extraArgs: string[] = [];
    if (cliModel) {
      extraArgs.push("-m", cliModel);
    }
    if (ctx.cliEffort) {
      extraArgs.push("-c", `model_reasoning_effort="${ctx.cliEffort}"`);
    }

    const execArgs = ctx.resumeSessionId
      ? [
          "exec",
          "resume",
          "--json",
          "--skip-git-repo-check",
          "--dangerously-bypass-approvals-and-sandbox",
          ...extraArgs,
          ctx.resumeSessionId,
          message,
        ]
      : [
          "exec",
          "--json",
          // workspace 可能不是 git 仓库/不在 codex 信任列表
          "--skip-git-repo-check",
          // 与 claude 路径 --dangerously-skip-permissions 同级信任(个人工具)
          "--dangerously-bypass-approvals-and-sandbox",
          ...extraArgs,
          message,
        ];

    return {
      cmd: process.env.CODEX_CLI_PATH || "codex",
      args: execArgs,
      env,
      cwd: ctx.workspace,
    };
  },

  handleControlLine(line: string, controlCtx: CliControlContext): boolean {
    return handleCodexControlLine(line, controlCtx, false);
  },

  createControlHandler(
    _userMessage: string,
    ctx: CliSpawnContext
  ): (line: string, controlCtx: CliControlContext) => boolean {
    const forceAsk = ctx.approvalMode === "auto";
    return (line, controlCtx) => handleCodexControlLine(line, controlCtx, forceAsk);
  },

  extractSessionId(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed) return undefined;
    try {
      const msg = JSON.parse(trimmed) as {
        type?: string;
        thread_id?: string;
        result?: { thread?: { id?: string } };
      };
      if (msg.type === "thread.started" && typeof msg.thread_id === "string") {
        return msg.thread_id;
      }
      if (typeof msg.result?.thread?.id === "string") {
        return msg.result.thread.id;
      }
    } catch {
      /* ignore non-JSON */
    }
    return undefined;
  },

  parseLine(line: string): CliEvent[] {
    const trimmed = line.trim();
    if (!trimmed) return [];
    let evt: CodexLine;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (!evt || typeof evt !== "object") return [];

    // codex app-server JSON-RPC notifications
    if (typeof evt.method === "string") {
      const params = evt.params ?? {};
      switch (evt.method) {
        case "item/agentMessage/delta":
          return typeof params.delta === "string" && params.delta.length > 0
            ? [{ type: "text-delta", text: params.delta }]
            : [];
        case "item/reasoning/delta":
          return typeof params.delta === "string" && params.delta.length > 0
            ? [{ type: "reasoning-delta", text: params.delta }]
            : [];
        case "turn/completed": {
          const usage = (params as { usage?: { input_tokens?: number; output_tokens?: number } })
            .usage;
          return usage
            ? [
                {
                  type: "usage",
                  inputTokens: usage.input_tokens ?? 0,
                  outputTokens: usage.output_tokens ?? 0,
                },
              ]
            : [];
        }
        default:
          return [];
      }
    }

    switch (evt.type) {
      case "item.started": {
        const item = evt.item;
        if (!item?.id) return [];
        if (item.type === "command_execution") {
          return [{
            type: "tool-call", callId: item.id, name: "runCommand",
            args: { command: item.command ?? "" },
          }];
        }
        if (item.type === "mcp_tool_call") {
          return [{
            type: "tool-call", callId: item.id,
            name: `${item.server ?? "mcp"}.${item.tool ?? "tool"}`,
            args: item.arguments ?? item.input ?? {},
          }];
        }
        return [];
      }

      case "item.completed": {
        const item = evt.item;
        if (!item) return [];
        switch (item.type) {
          case "agent_message":
            return item.text ? [{ type: "text-delta", text: item.text }] : [];
          case "reasoning":
            return item.text ? [{ type: "reasoning-delta", text: item.text }] : [];
          case "command_execution": {
            if (!item.id) return [];
            const exitCode = item.exit_code ?? 0;
            return [{
              type: "tool-result", callId: item.id,
              result: { output: item.aggregated_output ?? "", exitCode },
              ...(exitCode !== 0 ? { isError: true } : {}),
            }];
          }
          case "file_change": {
            const events: CliEvent[] = [];
            for (const c of item.changes ?? []) {
              const changeType = KIND_TO_CHANGE[c.kind ?? ""];
              if (c.path && changeType) {
                events.push({ type: "file-changed", path: c.path, changeType });
              }
            }
            return events;
          }
          case "mcp_tool_call":
            return item.id
              ? [{ type: "tool-result", callId: item.id, result: item }]
              : [];
          default:
            return []; // todo_list/web_search 等:无 UI 消费者
        }
      }

      case "turn.completed": {
        const u = evt.usage;
        return u
          ? [{ type: "usage", inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 }]
          : [];
      }

      case "error":
        return evt.message ? [{ type: "error", message: evt.message }] : [];

      case "turn.failed":
        return [{ type: "error", message: evt.error?.message ?? "codex turn failed" }];

      default:
        return [];
    }
  },
} satisfies CliAgentAdapter;
