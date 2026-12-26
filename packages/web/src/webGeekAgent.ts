// ── Web Geek offline BYOK agent (isomorphic @pocket-code/agent-core on OPFS) ──

import {
  runAgentLoop,
  type CoreMessage,
  type ModelClient,
  type ModelDelta,
  type RuntimeBackend,
  type RunAgentResult,
} from "@pocket-code/agent-core";
import type { AgentEventType } from "@pocket-code/wire";
import {
  isBlockedSyncPath,
  normalizeWorkspaceRelativePath,
  type SyncFsAdapter,
} from "@pocket-code/workspace-core";

export interface GeekByokConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export function createOpfsRuntimeBackend(adapter: SyncFsAdapter): RuntimeBackend {
  const normalizeSafe = (input: string): string => {
    const normalized = normalizeWorkspaceRelativePath(input);
    if (normalized !== "." && isBlockedSyncPath(normalized)) {
      throw new Error(`Access blocked for path: ${normalized}`);
    }
    return normalized;
  };

  return {
    async readFile(path: string): Promise<string> {
      const normalized = normalizeSafe(path);
      if (normalized === ".") throw new Error("A file path is required");
      const bytes = await adapter.readFileBytes(normalized);
      if (bytes === null) throw new Error(`File not found: ${normalized}`);
      return TEXT_DECODER.decode(bytes);
    },

    async writeFile(path: string, content: string): Promise<{ isNew: boolean }> {
      const normalized = normalizeSafe(path);
      if (normalized === ".") throw new Error("A file path is required");
      const existing = await adapter.readFileBytes(normalized);
      await adapter.writeFileBytes(normalized, TEXT_ENCODER.encode(content));
      return { isNew: existing === null };
    },

    async listFiles(path: string): Promise<{ name: string; type: "file" | "dir" }[]> {
      const normalized = normalizeSafe(path || ".");
      const prefix = normalized === "." ? "" : `${normalized}/`;
      const all = await adapter.listFiles();
      const seen = new Map<string, "file" | "dir">();

      for (const rel of all) {
        if (prefix && !rel.startsWith(prefix)) continue;
        const rest = prefix ? rel.slice(prefix.length) : rel;
        if (!rest) continue;
        const slashIdx = rest.indexOf("/");
        if (slashIdx >= 0) {
          seen.set(rest.slice(0, slashIdx), "dir");
        } else {
          seen.set(rest, "file");
        }
      }
      return [...seen.entries()]
        .map(([name, type]) => ({ name, type }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async exec() {
      return {
        stdout: "",
        stderr: "离线 Geek 模式不支持本机 Shell，请连接开发机 Daemon 执行命令",
        exitCode: 126,
      };
    },
  };
}

function toOpenAiMessages(system: string, messages: CoreMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      if (typeof m.content === "string") {
        out.push({ role: "user", content: m.content });
      } else {
        out.push({
          role: "user",
          content: m.content.map((part) =>
            part.type === "text"
              ? { type: "text", text: part.text }
              : {
                  type: "image_url",
                  image_url: { url: `data:${part.mimeType};base64,${part.base64}` },
                }
          ),
        });
      }
    } else if (m.role === "assistant") {
      const msg: Record<string, unknown> = { role: "assistant", content: m.content || null };
      if (m.toolCalls && m.toolCalls.length > 0) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        }));
      }
      out.push(msg);
    } else if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    }
  }
  return out;
}

class HttpStatusError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

export function createOpenAiBrowserModelClient(
  cfg: GeekByokConfig,
  fetchImpl: typeof fetch = fetch
): ModelClient {
  const endpoint = `${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`;

  return {
    classifyError(error) {
      if (error instanceof HttpStatusError) {
        if (error.status === 429 || error.status >= 500) return "retryable";
        if (error.status === 413) return "too-large";
      }
      return "fatal";
    },

    async *streamStep({ system, messages, tools, signal }): AsyncIterable<ModelDelta> {
      const resp = await fetchImpl(endpoint, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: cfg.model,
          stream: true,
          messages: toOpenAiMessages(system, messages),
          tools: tools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          })),
        }),
      });

      if (!resp.ok || !resp.body) {
        const text = await resp.text().catch(() => "");
        throw new HttpStatusError(resp.status, text || `HTTP ${resp.status}`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const toolAccum = new Map<number, { id: string; name: string; args: string }>();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;

          let parsed: any;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }

          if (parsed.usage) {
            yield {
              type: "usage",
              inputTokens: Number(parsed.usage.prompt_tokens ?? 0),
              outputTokens: Number(parsed.usage.completion_tokens ?? 0),
            };
          }

          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
            yield { type: "reasoning", text: delta.reasoning_content };
          }
          if (typeof delta.content === "string" && delta.content) {
            yield { type: "text", text: delta.content };
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = Number(tc.index ?? 0);
              const existing = toolAccum.get(idx) ?? {
                id: tc.id || `tc_${idx}`,
                name: "",
                args: "",
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.args += tc.function.arguments;
              toolAccum.set(idx, existing);
            }
          }
        }
      }

      for (const [, tc] of [...toolAccum.entries()].sort((a, b) => a[0] - b[0])) {
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tc.args || "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          args = {};
        }
        yield { type: "tool-call", id: tc.id, name: tc.name, args };
      }
    },
  };
}

export async function runWebGeekTurn(params: {
  adapter: SyncFsAdapter;
  cfg: GeekByokConfig;
  history: CoreMessage[];
  userMessage: string;
  signal?: AbortSignal;
  onEvent: (ev: AgentEventType) => void;
}): Promise<RunAgentResult> {
  const backend = createOpfsRuntimeBackend(params.adapter);
  const modelClient = createOpenAiBrowserModelClient(params.cfg);

  return runAgentLoop({
    modelClient,
    backend,
    workspace: ".",
    system:
      "你是 Pocket Code 离线 Geek 模式助手。当前工作区位于浏览器本地 OPFS 中。" +
      "请仅使用 listFiles、readFile、writeFile 工具读写本地项目文件；不支持本机 Shell 或 Git 远端操作。",
    history: params.history,
    userMessage: params.userMessage,
    maxSteps: 10,
    signal: params.signal,
    onEvent: params.onEvent,
  });
}
