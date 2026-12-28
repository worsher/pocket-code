// ── Unified 4-tier High-Risk Tool Approval Policy (zero-dependency) ──

export type ApprovalPolicyMode = "plan" | "safe" | "auto-edit" | "auto" | "full-auto";
export type ApprovalRiskLevel = "read" | "write" | "exec" | "git-remote" | "external";

export interface ToolApprovalRequest {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: ApprovalRiskLevel;
  summary: string;
}

export interface ToolApprovalOutcome {
  allow: boolean;
  reason?: string;
}

export type ToolApprovalCallback = (req: ToolApprovalRequest) => Promise<ToolApprovalOutcome>;

const READ_TOOLS = new Set([
  "readFile",
  "listFiles",
  "searchFiles",
  "gitStatus",
  "gitLog",
  "updateGoalStatus",
  // Official CLI read-only tools
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebSearch",
  "TodoWrite",
]);

const WRITE_TOOLS = new Set([
  "writeFile",
  "editFile",
  "gitAdd",
  "gitCommit",
  "gitCheckout",
  // Official CLI workspace edit tools
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

const EXEC_TOOLS = new Set([
  "runCommand",
  "runInBackground",
  "stopProcess",
  // Official CLI shell execution tools
  "Bash",
  "Shell",
  "run_shell_command",
  "command_execution",
]);

const GIT_REMOTE_TOOLS = new Set(["gitClone", "gitPull", "gitPush"]);

export function classifyToolRisk(
  toolName: string,
  args: Record<string, unknown>
): ApprovalRiskLevel {
  if (toolName === "gitBranch") {
    return args.name ? "write" : "read";
  }
  if (READ_TOOLS.has(toolName)) return "read";
  if (WRITE_TOOLS.has(toolName)) return "write";
  if (EXEC_TOOLS.has(toolName)) {
    const cmd = String(args.command ?? args.cmd ?? "");
    if (/\bgit\s+(push|pull|fetch|clone)\b/i.test(cmd)) return "git-remote";
    if (
      /\b(sudo|rm\s+-[^\n]*r[^\n]*f|rm\s+-[^\n]*f[^\n]*r|mkfs|dd\s+if=|chmod\s+777|shutdown|reboot)\b/i.test(
        cmd
      ) ||
      /\b(curl|wget)\b[^|\n]*\|\s*(ba)?sh\b/i.test(cmd)
    ) {
      return "external";
    }
    return "exec";
  }
  if (GIT_REMOTE_TOOLS.has(toolName)) return "git-remote";
  return "external";
}

function clip(value: string, maxLen = 300): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

export function summarizeToolCall(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case "runCommand":
    case "runInBackground":
    case "Bash":
    case "Shell":
    case "run_shell_command":
    case "command_execution":
      return clip(`Run command: ${String(args.command ?? args.cmd ?? "")}`);
    case "writeFile":
    case "Write":
      return clip(`Write file: ${String(args.path ?? args.file_path ?? "")}`);
    case "editFile":
    case "Edit":
    case "MultiEdit":
      return clip(`Edit file: ${String(args.path ?? args.file_path ?? "")}`);
    case "gitPush":
      return clip(`Git push: ${String(args.remote ?? "origin")} ${String(args.branch ?? "")}`);
    case "gitPull":
      return clip(`Git pull: ${String(args.remote ?? "origin")} ${String(args.branch ?? "")}`);
    case "gitClone":
      return clip(`Git clone: ${String(args.url ?? "")}`);
    case "gitCommit":
      return clip(`Git commit: ${String(args.message ?? "")}`);
    default: {
      try {
        return clip(`${toolName}(${JSON.stringify(args)})`);
      } catch {
        return clip(toolName);
      }
    }
  }
}

export function evaluateApprovalPolicy(
  mode: ApprovalPolicyMode,
  riskLevel: ApprovalRiskLevel,
  sessionAllowedTools?: ReadonlySet<string>,
  toolName?: string
): "allow" | "ask" | "deny" {
  if (riskLevel === "read") return "allow";
  if (mode === "full-auto") return "allow";
  if (mode === "plan") return "deny";
  if (mode === "auto-edit" && riskLevel === "write") return "allow";
  if (mode === "auto" && (riskLevel === "write" || riskLevel === "exec")) return "allow";
  if (toolName && sessionAllowedTools?.has(toolName)) return "allow";
  return "ask";
}
