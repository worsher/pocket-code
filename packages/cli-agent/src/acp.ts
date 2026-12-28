// ── Shared ACP (Agent Client Protocol) JSON-RPC 2.0 helpers ──────────
// Pure zero-dependency helpers shared by gemini-cli (`gemini --acp`)
// and antigravity (`agy acp`) adapters.

import type { CliControlContext, CliEvent } from "./types.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function toCount(v: unknown): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (isRecord(content) && typeof content.text === "string") return content.text;
  if (Array.isArray(content)) {
    return content
      .filter((item): item is { type?: string; text: string } => {
        if (!isRecord(item) || typeof item.text !== "string") return false;
        return item.type === undefined || item.type === "text";
      })
      .map((item) => item.text)
      .join("");
  }
  return "";
}

/**
 * Pick the best "allow" optionId from an ACP `session/request_permission` options array.
 */
export function pickAcpAllowOptionId(options: unknown): string {
  if (!Array.isArray(options)) return "allow_once";
  let fallbackAllow: string | undefined;
  for (const raw of options) {
    if (!isRecord(raw)) continue;
    const optionId =
      typeof raw.optionId === "string"
        ? raw.optionId
        : typeof raw.id === "string"
          ? raw.id
          : undefined;
    if (!optionId) continue;
    const kind = typeof raw.kind === "string" ? raw.kind : "";
    if (kind === "allow_once" || optionId === "allow_once") {
      return optionId;
    }
    if (!fallbackAllow && kind.startsWith("allow")) {
      fallbackAllow = optionId;
    }
  }
  return fallbackAllow ?? "allow_once";
}

/**
 * Handle an ACP `session/request_permission` JSON-RPC request frame.
 * Returns true if the message was consumed as a permission request.
 */
export function handleAcpPermissionRequest(
  msg: Record<string, unknown>,
  controlCtx: CliControlContext,
  opts?: { autoApprove?: boolean; forceAsk?: boolean }
): boolean {
  if (msg.id === undefined || msg.method !== "session/request_permission") {
    return false;
  }

  const params = isRecord(msg.params) ? msg.params : {};
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const toolName = String(toolCall.title ?? toolCall.kind ?? toolCall.name ?? "external");
  const args = isRecord(toolCall.rawInput) ? toolCall.rawInput : toolCall;
  const allowOptionId = pickAcpAllowOptionId(params.options);

  if (opts?.autoApprove) {
    controlCtx.writeStdin(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          outcome: { outcome: "selected", optionId: allowOptionId },
        },
      })
    );
    return true;
  }

  controlCtx.pauseIdleTimer();
  const approvePromise = controlCtx.onApproval
    ? controlCtx.onApproval({
        requestId: String(msg.id),
        toolName,
        args,
        ...(opts?.forceAsk ? { forceAsk: true } : {}),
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
          result: {
            outcome: decision.allow
              ? { outcome: "selected", optionId: allowOptionId }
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

/**
 * Extract `result.sessionId` from an ACP JSON-RPC response line (e.g. `session/new`).
 */
export function extractAcpSessionId(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const evt = JSON.parse(trimmed) as { result?: { sessionId?: unknown } };
    if (typeof evt?.result?.sessionId === "string" && evt.result.sessionId.length > 0) {
      return evt.result.sessionId;
    }
  } catch {
    /* ignore non-JSON */
  }
  return undefined;
}

/**
 * Parse an ACP `session/update` notification into normalized CliEvents.
 * Returns null if `evt` is not a `session/update` notification.
 */
export function parseAcpSessionUpdate(
  evt: Record<string, unknown>,
  nextSynthId: () => string,
  currentSynthId: () => string
): CliEvent[] | null {
  if (evt.method !== "session/update" || !isRecord(evt.params)) {
    return null;
  }
  const update = evt.params.update;
  if (!isRecord(update)) return [];

  const kind = update.sessionUpdate;
  if (kind === "agent_message_chunk") {
    const text = extractTextContent(update.content);
    return text.length > 0 ? [{ type: "text-delta", text }] : [];
  }
  if (kind === "agent_thought_chunk") {
    const text = extractTextContent(update.content);
    return text.length > 0 ? [{ type: "reasoning-delta", text }] : [];
  }
  if (kind === "tool_call") {
    const callId = String(update.toolCallId ?? nextSynthId());
    return [
      {
        type: "tool-call",
        callId,
        name: String(update.title ?? update.kind ?? "tool"),
        args: isRecord(update.rawInput) ? update.rawInput : {},
      },
    ];
  }
  if (
    kind === "tool_call_update" &&
    (update.status === "completed" || update.status === "failed")
  ) {
    return [
      {
        type: "tool-result",
        callId: String(update.toolCallId ?? currentSynthId()),
        result: update.rawOutput ?? update.content ?? {},
        ...(update.status === "failed" ? { isError: true } : {}),
      },
    ];
  }
  return [];
}

/**
 * Parse terminal ACP JSON-RPC error or result usage frames into CliEvents.
 */
export function parseAcpRpcOutcome(
  evt: Record<string, unknown>,
  opts?: { cliLabel?: string; authHint?: string }
): CliEvent[] {
  const cliLabel = opts?.cliLabel ?? "ACP CLI";

  if (evt.error !== undefined) {
    const errObj = isRecord(evt.error) ? evt.error : undefined;
    const code = typeof errObj?.code === "number" ? errObj.code : undefined;
    const rawMessage =
      typeof evt.error === "string"
        ? evt.error
        : typeof errObj?.message === "string"
          ? errObj.message
          : `${cliLabel} ACP error`;

    if (code === -32000 || /auth(entication)? required/i.test(rawMessage)) {
      return [
        {
          type: "error",
          message:
            opts?.authHint ?? `${cliLabel} authentication required. Please sign in and retry.`,
        },
      ];
    }
    return [{ type: "error", message: rawMessage }];
  }

  if (isRecord(evt.result) && isRecord(evt.result.usage)) {
    const usage = evt.result.usage;
    const hasInput = usage.input_tokens !== undefined || usage.inputTokens !== undefined;
    const hasOutput = usage.output_tokens !== undefined || usage.outputTokens !== undefined;
    if (hasInput || hasOutput) {
      return [
        {
          type: "usage",
          inputTokens: toCount(usage.input_tokens ?? usage.inputTokens),
          outputTokens: toCount(usage.output_tokens ?? usage.outputTokens),
        },
      ];
    }
  }

  return [];
}
