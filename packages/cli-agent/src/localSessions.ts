// ── Read-only local CLI session discovery ──────────────────
// Scans session transcript metadata for Claude Code, Codex, and Gemini CLI
// so mobile/web clients can adopt existing desktop sessions.
// Strictly NEVER reads OAuth / credential / auth files.

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir } from "node:os";

export interface LocalCliSessionInfo {
  provider: "claude-code" | "codex" | "gemini-cli" | "antigravity";
  sessionId: string;
  title: string;
  updatedAt: number;
  workspace: string;
}

const MAX_FILES_PER_PROVIDER = 50;
const HEAD_BYTES = 16 * 1024;

function clipTitle(raw: string): string {
  const oneLine = raw.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine || "(untitled session)";
}

async function readHeadText(filePath: string): Promise<string> {
  const content = await readFile(filePath, "utf-8");
  return content.length > HEAD_BYTES ? content.slice(0, HEAD_BYTES) : content;
}

function extractClaudeTitle(head: string): string {
  for (const line of head.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (obj.type !== "user" && obj.message?.role !== "user") continue;
      const content = obj.message?.content;
      if (typeof content === "string" && content.trim()) return clipTitle(content);
      if (Array.isArray(content)) {
        const textBlock = content.find(
          (c) => c && typeof c === "object" && (c as { type?: string }).type === "text"
        ) as { text?: unknown } | undefined;
        if (typeof textBlock?.text === "string" && textBlock.text.trim()) {
          return clipTitle(textBlock.text);
        }
      }
    } catch {
      /* ignore partial line */
    }
  }
  return "(Claude Code session)";
}

async function scanClaudeSessions(
  home: string,
  workspace: string
): Promise<LocalCliSessionInfo[]> {
  const projectsRoot = join(home, ".claude", "projects");
  const encoded = workspace.replace(/[^a-zA-Z0-9]/g, "-");
  const altEncoded = workspace.replace(/[\\/]/g, "-");
  const candidateDirs = [...new Set([join(projectsRoot, encoded), join(projectsRoot, altEncoded)])];

  const results: LocalCliSessionInfo[] = [];
  for (const dir of candidateDirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    const jsonls = entries.filter((name) => name.endsWith(".jsonl")).slice(0, MAX_FILES_PER_PROVIDER);
    for (const file of jsonls) {
      const fullPath = join(dir, file);
      try {
        const info = await stat(fullPath);
        const head = await readHeadText(fullPath);
        results.push({
          provider: "claude-code",
          sessionId: basename(file, ".jsonl"),
          title: extractClaudeTitle(head),
          updatedAt: Math.round(info.mtimeMs),
          workspace,
        });
      } catch {
        /* skip unreadable file */
      }
    }
  }
  return results;
}

async function collectJsonlRecursive(dir: string, depth: number, out: string[]): Promise<void> {
  if (depth < 0 || out.length >= MAX_FILES_PER_PROVIDER) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES_PER_PROVIDER) return;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlRecursive(fullPath, depth - 1, out);
    } else if (entry.name.endsWith(".jsonl")) {
      out.push(fullPath);
    }
  }
}

async function scanCodexSessions(
  home: string,
  workspace: string
): Promise<LocalCliSessionInfo[]> {
  const files: string[] = [];
  await collectJsonlRecursive(join(home, ".codex", "sessions"), 4, files);
  const results: LocalCliSessionInfo[] = [];

  for (const fullPath of files) {
    try {
      const head = await readHeadText(fullPath);
      const lines = head.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) continue;
      let sessionId = basename(fullPath, ".jsonl");
      let cwd: string | undefined;
      let title = "(Codex session)";

      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            id?: string;
            cwd?: string;
            payload?: { id?: string; cwd?: string; message?: string; content?: unknown };
          };
          if (!cwd) {
            cwd = obj.payload?.cwd ?? obj.cwd;
          }
          if (typeof (obj.payload?.id ?? obj.id) === "string") {
            sessionId = String(obj.payload?.id ?? obj.id);
          }
          if (typeof obj.payload?.message === "string" && obj.payload.message.trim()) {
            title = clipTitle(obj.payload.message);
            break;
          }
        } catch {
          /* ignore partial line */
        }
      }

      if (cwd !== workspace) continue;
      const info = await stat(fullPath);
      results.push({
        provider: "codex",
        sessionId,
        title,
        updatedAt: Math.round(info.mtimeMs),
        workspace,
      });
    } catch {
      /* skip unreadable file */
    }
  }
  return results;
}

async function scanGeminiSessions(
  home: string,
  workspace: string
): Promise<LocalCliSessionInfo[]> {
  const tmpRoot = join(home, ".gemini", "tmp");
  let projectDirs: string[];
  try {
    projectDirs = await readdir(tmpRoot);
  } catch {
    return [];
  }

  const results: LocalCliSessionInfo[] = [];
  for (const proj of projectDirs.slice(0, MAX_FILES_PER_PROVIDER)) {
    const chatsDir = join(tmpRoot, proj, "chats");
    let chatFiles: string[];
    try {
      chatFiles = await readdir(chatsDir);
    } catch {
      continue;
    }
    for (const file of chatFiles.filter((f) => f.startsWith("session-") && (f.endsWith(".json") || f.endsWith(".jsonl"))).slice(0, 10)) {
      const fullPath = join(chatsDir, file);
      try {
        const info = await stat(fullPath);
        const head = await readHeadText(fullPath);
        let sessionId = file.replace(/^session-/, "").replace(/\.jsonl?$/, "");
        let title = "(Gemini CLI session)";
        let matchedWorkspace = false;
        try {
          const parsed = JSON.parse(head) as {
            sessionId?: string;
            cwd?: string;
            projectPath?: string;
            messages?: Array<{ type?: string; content?: string }>;
          };
          if (parsed.cwd && parsed.cwd !== workspace && parsed.projectPath !== workspace) {
            continue;
          }
          if (parsed.cwd === workspace || parsed.projectPath === workspace) {
            matchedWorkspace = true;
          }
          if (typeof parsed.sessionId === "string") sessionId = parsed.sessionId;
          const firstUser = parsed.messages?.find((m) => m.type === "user" && typeof m.content === "string");
          if (firstUser?.content) title = clipTitle(firstUser.content);
        } catch {
          /* skip unparseable/partial JSON unless workspace matches */
        }
        if (!matchedWorkspace) continue;
        results.push({
          provider: "gemini-cli",
          sessionId,
          title,
          updatedAt: Math.round(info.mtimeMs),
          workspace,
        });
      } catch {
        /* skip */
      }
    }
  }
  return results;
}

export async function discoverLocalCliSessions(
  workspace: string,
  opts?: { homeDir?: string; limit?: number }
): Promise<LocalCliSessionInfo[]> {
  const home = opts?.homeDir ?? homedir();
  const limit = opts?.limit ?? 20;
  const [claude, codex, gemini] = await Promise.all([
    scanClaudeSessions(home, workspace),
    scanCodexSessions(home, workspace),
    scanGeminiSessions(home, workspace),
  ]);
  return [...claude, ...codex, ...gemini]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}
