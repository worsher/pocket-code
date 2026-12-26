import { useEffect, useState } from "react";
import type { PendingApproval } from "@pocket-code/client-core";
import type { ApprovalDecisionType } from "@pocket-code/wire";

const RISK_LABEL: Record<PendingApproval["riskLevel"], string> = {
  read: "读取",
  write: "写入",
  exec: "命令执行",
  "git-remote": "Git 远端",
  external: "外部访问",
};

interface Props {
  approval: PendingApproval;
  onRespond(requestId: string, decision: ApprovalDecisionType, reason?: string): Promise<void>;
}

export default function ApprovalCard({ approval, onRespond }: Props) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const remainingSec = Math.max(
    0,
    Math.ceil((approval.receivedAt + approval.timeoutMs - now) / 1000)
  );
  const mm = Math.floor(remainingSec / 60);
  const ss = String(remainingSec % 60).padStart(2, "0");

  async function decide(decision: ApprovalDecisionType) {
    setSubmitting(true);
    try {
      await onRespond(approval.requestId, decision, decision === "deny" ? reason.trim() || undefined : undefined);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className={`approval-card risk-${approval.riskLevel}`}>
      <div className="approval-head">
        <span className={`risk-badge risk-${approval.riskLevel}`}>
          {RISK_LABEL[approval.riskLevel] || approval.riskLevel}
        </span>
        <strong className="approval-tool">{approval.toolName}</strong>
        <span className={`approval-timer${remainingSec <= 30 ? " urgent" : ""}`}>
          超时拒绝 {mm}:{ss}
        </span>
      </div>
      <div className="approval-summary">{approval.summary}</div>
      <details className="approval-args">
        <summary>查看参数详情</summary>
        <pre>{JSON.stringify(approval.args, null, 2)}</pre>
      </details>
      <input
        className="approval-reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="可选：填写拒绝原因或补充说明"
        disabled={submitting}
      />
      <div className="approval-actions">
        <button
          type="button"
          className="btn-allow"
          disabled={submitting}
          onClick={() => void decide("allow-once")}
        >
          允许一次
        </button>
        <button
          type="button"
          className="btn-session"
          disabled={submitting}
          onClick={() => void decide("allow-session")}
        >
          本会话同类放行
        </button>
        <button
          type="button"
          className="btn-deny"
          disabled={submitting}
          onClick={() => void decide("deny")}
        >
          拒绝
        </button>
      </div>
    </div>
  );
}
