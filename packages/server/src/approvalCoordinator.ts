import crypto from "node:crypto";
import {
  classifyToolRisk,
  evaluateApprovalPolicy,
  summarizeToolCall,
  type ApprovalRiskLevel,
} from "@pocket-code/agent-core";
import type {
  AgentEventType,
  ApprovalDecisionType,
  ApprovalPolicyModeType,
} from "@pocket-code/wire";

const VALID_MODES = new Set<ApprovalPolicyModeType>([
  "plan",
  "safe",
  "auto-edit",
  "auto",
  "full-auto",
]);
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export function defaultApprovalMode(): ApprovalPolicyModeType {
  const configured = process.env.DEFAULT_APPROVAL_MODE?.trim() as
    | ApprovalPolicyModeType
    | undefined;
  if (configured && VALID_MODES.has(configured)) return configured;
  // Keep legacy unit/integration tests non-blocking unless they opt in explicitly.
  if (process.env.VITEST === "true") return "full-auto";
  return "safe";
}

function resolveTimeoutMs(): number {
  const parsed = parseInt(process.env.APPROVAL_TIMEOUT_MS || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

export interface PendingApprovalEntry {
  event: Extract<AgentEventType, { type: "approval-request" }>;
  resolve: (outcome: { allow: boolean; reason?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export class ApprovalCoordinator {
  private mode: ApprovalPolicyModeType;
  private sessionAllowedTools = new Set<string>();
  private pending = new Map<string, PendingApprovalEntry>();
  private readonly timeoutMs: number;

  constructor(mode: ApprovalPolicyModeType = defaultApprovalMode(), timeoutMs = resolveTimeoutMs()) {
    this.mode = mode;
    this.timeoutMs = timeoutMs;
  }

  getMode(): ApprovalPolicyModeType {
    return this.mode;
  }

  setMode(mode: ApprovalPolicyModeType): void {
    const switchingToStricter =
      (mode === "plan" || mode === "safe") && mode !== this.mode;
    this.mode = mode;
    if (switchingToStricter) {
      this.sessionAllowedTools.clear();
    }
  }

  listPending(): Array<Extract<AgentEventType, { type: "approval-request" }>> {
    return [...this.pending.values()].map((entry) => entry.event);
  }

  requestApproval(
    req: {
      toolName: string;
      args: Record<string, unknown>;
      riskLevel?: ApprovalRiskLevel;
      summary?: string;
      forceAsk?: boolean;
    },
    publish: (ev: AgentEventType) => void,
    signal?: AbortSignal
  ): Promise<{ allow: boolean; reason?: string }> {
    const riskLevel = req.riskLevel ?? classifyToolRisk(req.toolName, req.args);
    const summary = req.summary ?? summarizeToolCall(req.toolName, req.args);
    let decision = evaluateApprovalPolicy(
      this.mode,
      riskLevel,
      this.sessionAllowedTools,
      req.toolName
    );
    if (req.forceAsk && this.mode !== "full-auto" && decision === "allow") {
      decision = "ask";
    }
    if (decision === "allow") {
      return Promise.resolve({ allow: true });
    }
    if (decision === "deny") {
      return Promise.resolve({
        allow: false,
        reason: "Blocked by plan (read-only) mode",
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        allow: false,
        reason: "Turn aborted before approval",
      });
    }

    const requestId = `apr_${crypto.randomUUID().slice(0, 12)}`;
    const event: Extract<AgentEventType, { type: "approval-request" }> = {
      type: "approval-request",
      requestId,
      toolName: req.toolName,
      args: req.args,
      riskLevel,
      summary,
      timeoutMs: this.timeoutMs,
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        entry.cleanupAbort?.();
        const reason = "Approval timed out (fail-closed)";
        publish({
          type: "approval-resolved",
          requestId,
          decision: "deny",
          reason,
        });
        entry.resolve({ allow: false, reason });
      }, this.timeoutMs);

      const onAbort = () => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        const reason = "Turn aborted";
        publish({
          type: "approval-resolved",
          requestId,
          decision: "deny",
          reason,
        });
        entry.resolve({ allow: false, reason });
      };

      const cleanupAbort = signal
        ? () => signal.removeEventListener("abort", onAbort)
        : undefined;
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(requestId, { event, resolve, timer, cleanupAbort });
      publish(event);
    });
  }

  resolveApproval(
    requestId: string,
    decision: ApprovalDecisionType,
    reason?: string,
    publish?: (ev: AgentEventType) => void
  ): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();

    if (decision === "allow-session") {
      this.sessionAllowedTools.add(entry.event.toolName);
    }

    const denyReason = decision === "deny" ? reason || "Denied by user" : undefined;
    publish?.({
      type: "approval-resolved",
      requestId,
      decision,
      ...(denyReason ? { reason: denyReason } : {}),
    });
    entry.resolve({
      allow: decision !== "deny",
      ...(denyReason ? { reason: denyReason } : {}),
    });
    return true;
  }

  cancelAll(reason = "Session interrupted", publish?: (ev: AgentEventType) => void): void {
    for (const requestId of [...this.pending.keys()]) {
      this.resolveApproval(requestId, "deny", reason, publish);
    }
  }
}
