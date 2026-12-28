import { useMemo, useState } from "react";
import type { ToolCall } from "@pocket-code/client-core";
import { computeBoundedLineDiff } from "../lineDiff";
import { tokenizeCodeLine } from "../markdown";

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "runcommand",
  "exec_command",
  "shell",
  "execute_command",
  "terminal",
  "run_command",
]);

const SUMMARY_ARG_KEYS = [
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "command",
  "cmd",
  "description",
  "directory",
  "dir",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeOneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function readString(obj: Record<string, unknown> | undefined, keys: string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

export function isShellToolName(name: string): boolean {
  return SHELL_TOOL_NAMES.has(name.trim().toLowerCase());
}

export function extractShellDetails(tool: ToolCall): {
  command: string | null;
  description: string | null;
} {
  const argsObj = isRecord(tool.args) ? tool.args : undefined;
  const resultObj = isRecord(tool.result) ? tool.result : undefined;
  const source =
    readString(argsObj, ["command", "cmd"]) !== null ||
    readString(argsObj, ["description", "desc"]) !== null
      ? argsObj
      : resultObj;
  return {
    command: readString(source, ["command", "cmd"]),
    description: readString(source, ["description", "desc"]),
  };
}

export function extractToolSummary(tool: ToolCall): string {
  if (isShellToolName(tool.toolName)) {
    const shell = extractShellDetails(tool);
    if (shell.description) return normalizeOneLine(shell.description);
    if (shell.command) {
      const firstLine = shell.command.split(/\r?\n/, 1)[0] || "";
      const normalized = normalizeOneLine(firstLine);
      return normalized ? `$ ${normalized}` : "";
    }
    return "";
  }

  const argsObj = isRecord(tool.args) ? tool.args : undefined;
  if (!argsObj) return "";
  const preferred = readString(argsObj, SUMMARY_ARG_KEYS);
  if (preferred) return normalizeOneLine(preferred);

  for (const value of Object.values(argsObj)) {
    if (typeof value === "string") {
      const normalized = normalizeOneLine(value);
      if (normalized) return normalized;
    }
  }
  return "";
}

export function hasDistinctToolResult(tool: ToolCall): boolean {
  if (tool.result === undefined) return false;
  if (tool.result === "已执行") return false;
  if (tool.result === tool.args) return false;
  if (isRecord(tool.result) && isRecord(tool.args)) {
    try {
      if (JSON.stringify(tool.result) === JSON.stringify(tool.args)) {
        return false;
      }
    } catch {
      return true;
    }
  }
  return true;
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function formatResultText(result: unknown): string {
  const raw = typeof result === "string" ? result : JSON.stringify(result, null, 2);
  return (raw ?? "").slice(0, 1200);
}

function ShellCommandBlock({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => command.split(/\r?\n/), [command]);

  async function copy() {
    let ok: boolean;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
        ok = true;
      } else {
        ok = fallbackCopyText(command);
      }
    } catch {
      ok = fallbackCopyText(command);
    }
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  }

  return (
    <div className="tool-cmd-block">
      <div className="tool-cmd-head">
        <span className="tool-cmd-lang">$ bash</span>
        <button
          type="button"
          className={`md-copy-btn${copied ? " copied" : ""}`}
          onClick={() => void copy()}
        >
          {copied ? "✓ 已复制" : "复制"}
        </button>
      </div>
      <pre className="tool-cmd">
        <code>
          {lines.map((line, idx) => (
            <div key={idx} className="md-code-line">
              {tokenizeCodeLine(line, "sh").map((tok, ti) =>
                tok.kind === "plain" ? (
                  <span key={ti}>{tok.text}</span>
                ) : (
                  <span key={ti} className={`tok-${tok.kind}`}>
                    {tok.text}
                  </span>
                )
              )}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

export default function ToolCard({ tool }: { tool: ToolCall }) {
  const result = tool.result as
    | { success?: boolean; newContent?: string; oldContent?: string; path?: string; isNew?: boolean }
    | undefined;
  const isDiff =
    (tool.toolName === "writeFile" || tool.toolName === "editFile") &&
    result?.success &&
    typeof result.newContent === "string";

  const diff = useMemo(
    () =>
      isDiff
        ? computeBoundedLineDiff(result!.oldContent || "", result!.newContent!)
        : null,
    [isDiff, result]
  );

  const isShell = isShellToolName(tool.toolName);
  const shell = isShell ? extractShellDetails(tool) : { command: null, description: null };
  const summary = extractToolSummary(tool);
  const running = tool.result === undefined;
  const showResult = hasDistinctToolResult(tool);
  const argsEntries = isRecord(tool.args) ? Object.keys(tool.args) : [];

  return (
    <details className="tool-card">
      <summary className="tool-head">
        <span className="tool-name">{tool.toolName}</span>
        {summary && (
          <span className="tool-summary" title={summary}>
            {summary}
          </span>
        )}
        <span className="tool-meta">
          {diff && (
            <span className="diff-meta">
              <span className="stat-add">+{diff.added}</span>{" "}
              <span className="stat-del">-{diff.removed}</span>
            </span>
          )}
          <span className={`tool-status${running ? " running" : ""}`}>
            {running ? "running…" : "done"}
          </span>
        </span>
      </summary>
      <div className={`tool-body${diff ? " tool-body-diff" : ""}`}>
        {diff ? (
          <div className="diff-block">
            <div className="diff-path">
              <span>{result!.path || String(tool.args.path ?? "unknown")}</span>
              <span className="diff-meta">
                <span className="stat-add">+{diff.added}</span>{" "}
                <span className="stat-del">-{diff.removed}</span>
              </span>
            </div>
            {diff.truncated && (
              <div className="diff-truncated-banner">已截断显示前 1500 行</div>
            )}
            <pre>
              {diff.lines.map((l, i) => (
                <div key={i} className={`diff-line ${l.kind}`}>
                  {l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  "}
                  {l.text}
                </div>
              ))}
            </pre>
          </div>
        ) : isShell && shell.command ? (
          <>
            {shell.description && <div className="tool-desc">{shell.description}</div>}
            <ShellCommandBlock command={shell.command} />
            {showResult && (
              <>
                <div className="tool-section-label">输出</div>
                <pre className="tool-result">{formatResultText(tool.result)}</pre>
              </>
            )}
          </>
        ) : (
          <>
            {argsEntries.length > 0 && (
              <>
                <div className="tool-section-label">参数</div>
                <pre className="tool-args-pre">
                  {JSON.stringify(tool.args, null, 2).slice(0, 1200)}
                </pre>
              </>
            )}
            {showResult && (
              <>
                <div className="tool-section-label">输出</div>
                <pre className="tool-result">{formatResultText(tool.result)}</pre>
              </>
            )}
            {argsEntries.length === 0 && !showResult && !running && (
              <div className="tool-empty">已执行</div>
            )}
          </>
        )}
      </div>
    </details>
  );
}
