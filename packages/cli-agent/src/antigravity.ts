// ── Google Antigravity CLI (agy acp) 适配器 ─────────────────
// 通过官方未修改的 `agy acp` (Agent Client Protocol v1 over stdio JSON-RPC 2.0)
// 桥接用户本机 Antigravity CLI 会话。
// 合规边界: 绝不读取/提取/传输任何 OAuth/keyring/凭据文件, 不作为外部 Agent
// 循环的裸模型代理; 仅在单用户本机工作区启动官方 ACP 子进程。

import type {
  CliAgentAdapter,
  CliApprovalMode,
  CliControlContext,
  CliEvent,
  CliSpawnContext,
  CliSpawnSpec,
} from "./types.js";
import { sanitizeCliEnv } from "./env.js";
import {
  extractAcpSessionId,
  handleAcpPermissionRequest,
  parseAcpRpcOutcome,
  parseAcpSessionUpdate,
} from "./acp.js";

const ACP_CLIENT_INFO = { name: "pocket-code", version: "0.3.0" } as const;

const AGY_AUTH_HINT =
  "Antigravity CLI 未登录或凭据已失效，请在本机终端运行 `agy login` 或 `agy acp --login` 后重试";

function formatPrompt(userMessage: string, customPrompt?: string): string {
  return customPrompt?.trim()
    ? `## Project Instructions\n${customPrompt.trim()}\n\n${userMessage}`
    : userMessage;
}

function mapApprovalModeToAcpMode(mode?: CliApprovalMode): string | undefined {
  switch (mode) {
    case "plan":
      return "plan";
    case "auto-edit":
      return "accept-edits";
    case "auto":
      return "auto";
    case "safe":
      return "default";
    default:
      return undefined;
  }
}

function isTruthyEnv(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

function shouldFallbackToNewSession(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; message?: unknown };
  if (err.code === -32002 || err.code === -32601) return true;
  if (typeof err.message === "string" && /not found|unsupported|method/i.test(err.message)) {
    return true;
  }
  return false;
}

export const antigravityAdapter = {
  id: "antigravity",
  supportsResume: true,

  buildSpawn(_userMessage: string, ctx: CliSpawnContext): CliSpawnSpec {
    const args = ["acp"];
    if (ctx.approvalMode === "full-auto") {
      args.push("--dangerously-skip-permissions");
    }
    if (isTruthyEnv(process.env.AGY_CLI_SANDBOX)) {
      args.push("--sandbox");
    }
    if (isTruthyEnv(process.env.AGY_CLI_PROCESS_PER_SESSION)) {
      args.push("--process-per-session");
    }
    const agent = process.env.AGY_CLI_AGENT?.trim();
    if (agent) {
      args.push("--agent", agent);
    }

    // 剥离内部密钥与跨厂商 API Key; 保留 GEMINI_API_KEY / GOOGLE_CLOUD_PROJECT 供官方 agy 认证流程使用。
    const env = sanitizeCliEnv(process.env, [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
    ]);

    const secondRequest = ctx.resumeSessionId
      ? {
          jsonrpc: "2.0",
          id: 2,
          method: "session/resume",
          params: {
            sessionId: ctx.resumeSessionId,
            cwd: ctx.workspace,
            mcpServers: [],
          },
        }
      : {
          jsonrpc: "2.0",
          id: 2,
          method: "session/new",
          params: {
            cwd: ctx.workspace,
            mcpServers: [],
          },
        };

    return {
      cmd: process.env.AGY_CLI_PATH || "agy",
      args,
      env,
      cwd: ctx.workspace,
      keepStdinOpen: true,
      initialStdinLines: [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: ACP_CLIENT_INFO,
          },
        }),
        JSON.stringify(secondRequest),
      ],
    };
  },

  extractSessionId(line: string): string | undefined {
    return extractAcpSessionId(line);
  },

  createControlHandler(
    userMessage: string,
    ctx: CliSpawnContext
  ): (line: string, controlCtx: CliControlContext) => boolean {
    let promptSent = false;
    const resumedAttempt = Boolean(ctx.resumeSessionId);
    let fallbackSent = false;
    let activeSessionId = ctx.resumeSessionId;
    const effectiveMessage = formatPrompt(userMessage, ctx.customPrompt);
    const acpModeId = mapApprovalModeToAcpMode(ctx.approvalMode);
    const modelOverride = ctx.cliModel?.trim() || process.env.AGY_CLI_MODEL?.trim();

    const sendPromptFlow = (sessionId: string, controlCtx: CliControlContext) => {
      promptSent = true;
      if (acpModeId) {
        controlCtx.writeStdin(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 30,
            method: "session/set_mode",
            params: { sessionId, modeId: acpModeId },
          })
        );
      }
      if (modelOverride) {
        controlCtx.writeStdin(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 31,
            method: "session/set_model",
            params: { sessionId, modelId: modelOverride },
          })
        );
      }
      controlCtx.writeStdin(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "session/prompt",
          params: {
            sessionId,
            prompt: [{ type: "text", text: effectiveMessage }],
          },
        })
      );
    };

    return (line: string, controlCtx: CliControlContext): boolean => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
        msg = parsed as Record<string, unknown>;
      } catch {
        return false;
      }

      if (
        handleAcpPermissionRequest(msg, controlCtx, {
          autoApprove: ctx.approvalMode === "full-auto",
          forceAsk: ctx.approvalMode === "auto",
        })
      ) {
        return true;
      }

      if (msg.id === 1) {
        if (msg.error !== undefined) {
          controlCtx.endStdin();
          return false;
        }
        return true;
      }

      if (msg.id === 2) {
        if (msg.error !== undefined) {
          if (resumedAttempt && !fallbackSent && shouldFallbackToNewSession(msg.error)) {
            fallbackSent = true;
            controlCtx.writeStdin(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 21,
                method: "session/new",
                params: { cwd: ctx.workspace, mcpServers: [] },
              })
            );
            return true;
          }
          controlCtx.endStdin();
          return false;
        }
        if (msg.result !== undefined && !promptSent) {
          const resultObj =
            msg.result && typeof msg.result === "object"
              ? (msg.result as { sessionId?: unknown })
              : undefined;
          const sid =
            typeof resultObj?.sessionId === "string" && resultObj.sessionId.length > 0
              ? resultObj.sessionId
              : activeSessionId;
          if (sid) {
            activeSessionId = sid;
            sendPromptFlow(sid, controlCtx);
            return true;
          }
          controlCtx.endStdin();
          return false;
        }
        return true;
      }

      if (msg.id === 21) {
        if (msg.error !== undefined) {
          controlCtx.endStdin();
          return false;
        }
        if (msg.result !== undefined && !promptSent) {
          const resultObj =
            msg.result && typeof msg.result === "object"
              ? (msg.result as { sessionId?: unknown })
              : undefined;
          const sid =
            typeof resultObj?.sessionId === "string" && resultObj.sessionId.length > 0
              ? resultObj.sessionId
              : undefined;
          if (sid) {
            activeSessionId = sid;
            sendPromptFlow(sid, controlCtx);
            return true;
          }
          controlCtx.endStdin();
          return false;
        }
        return true;
      }

      // Silently consume optional session/set_mode and session/set_model responses
      if (msg.id === 30 || msg.id === 31) {
        return true;
      }

      if (msg.id === 3) {
        controlCtx.endStdin();
        return false;
      }

      return false;
    };
  },

  createParser(): (line: string) => CliEvent[] {
    let synthCount = 0;
    return (line: string): CliEvent[] => {
      const trimmed = line.trim();
      if (!trimmed) return [];
      let evt: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
        evt = parsed as Record<string, unknown>;
      } catch {
        return [];
      }

      const updateEvents = parseAcpSessionUpdate(
        evt,
        () => `agy_${++synthCount}`,
        () => `agy_${synthCount}`
      );
      if (updateEvents !== null) {
        return updateEvents;
      }

      return parseAcpRpcOutcome(evt, {
        cliLabel: "Antigravity CLI",
        authHint: AGY_AUTH_HINT,
      });
    };
  },
} satisfies CliAgentAdapter;
