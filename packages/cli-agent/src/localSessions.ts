// ── Read-only local CLI session discovery & transcript reader ────────
// Scans session transcript metadata for Claude Code, Codex, Gemini CLI, and
// Antigravity (`agy conversations list`) so mobile/web clients can discover,
// adopt, and preview existing desktop conversations.
// Strictly NEVER reads OAuth / credential / auth / keyring files or private
// Antigravity conversation DB files.

import { execFile as nodeExecFile } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { sanitizeCliEnv } from "./env.js";

const execFileAsync = promisify(nodeExecFile);

export interface LocalCliSessionInfo {
  provider: "claude-code" | "codex" | "gemini-cli" | "antigravity";
  sessionId: string;
  title: string;
  updatedAt: number;
  workspace: string;
}

export interface ImportedCliMessage {
  role: "user" | "assistant";
  content: string;
}

export interface DiscoverLocalCliSessionsOptions {
  homeDir?: string;
  limit?: number;
  includeAllWorkspaces?: boolean;
  /** Optional injection for unit tests instead of spawning system `agy`. */
  execAgyList?: () => Promise<string>;
}

export interface ReadLocalCliSessionMessagesOptions {
  workspace?: string;
  homeDir?: string;
  maxMessages?: number;
}

const MAX_FILES_PER_PROVIDER = 50;
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 512 * 1024;
const MAX_MESSAGE_CHARS = 8000;
const DEFAULT_MAX_MESSAGES = 40;

const AGY_LIST_ROW_RE =
  /^\s*([0-9a-f-]{8,64})\s+[\d.]+\s*[KMGT]?i?B\s+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?)\s+\S+\s+(.*)$/i;

function isSafeSessionId(sessionId: string): boolean {
  if (!sessionId || sessionId.length > 256) return false;
  if (sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..")) {
    return false;
  }
  if (sessionId.includes("\0")) return false;
  return true;
}

function clipTitle(raw: string): string {
  const oneLine = raw.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine || "(untitled session)";
}

function clipMessageContent(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > MAX_MESSAGE_CHARS
    ? `${trimmed.slice(0, MAX_MESSAGE_CHARS)}…`
    : trimmed;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
        continue;
      }
      if (item && typeof item === "object") {
        const block = item as { type?: unknown; text?: unknown };
        if (
          (block.type === undefined ||
            block.type === "text" ||
            block.type === "input_text" ||
            block.type === "output_text") &&
          typeof block.text === "string"
        ) {
          parts.push(block.text);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

async function readHeadText(filePath: string): Promise<string> {
  const content = await readFile(filePath, "utf-8");
  return content.length > HEAD_BYTES ? content.slice(0, HEAD_BYTES) : content;
}

async function readTailText(filePath: string, maxBytes: number = TAIL_BYTES): Promise<string> {
  const info = await stat(filePath);
  if (info.size <= maxBytes) {
    return readFile(filePath, "utf-8");
  }
  const fh = await open(filePath, "r");
  try {
    const start = info.size - maxBytes;
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buffer, 0, maxBytes, start);
    const raw = buffer.subarray(0, bytesRead).toString("utf-8");
    const firstNewline = raw.indexOf("\n");
    return firstNewline >= 0 ? raw.slice(firstNewline + 1) : raw;
  } finally {
    await fh.close();
  }
}

function extractClaudeMeta(head: string): { title: string; cwd?: string } {
  let cwd: string | undefined;
  let title = "(Claude Code session)";
  let foundTitle = false;

  for (const line of head.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        cwd?: unknown;
        isMeta?: boolean;
        message?: { role?: string; content?: unknown };
      };
      if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
        cwd = obj.cwd.trim();
      }
      if (!foundTitle && !obj.isMeta && (obj.type === "user" || obj.message?.role === "user")) {
        const text = extractTextFromContent(obj.message?.content).trim();
        if (text) {
          title = clipTitle(text);
          foundTitle = true;
        }
      }
      if (cwd && foundTitle) break;
    } catch {
      /* ignore partial line */
    }
  }
  return { title, ...(cwd ? { cwd } : {}) };
}

async function scanClaudeSessions(
  home: string,
  workspace: string,
  includeAllWorkspaces: boolean
): Promise<LocalCliSessionInfo[]> {
  const projectsRoot = join(home, ".claude", "projects");
  let candidateDirs: string[];

  if (includeAllWorkspaces) {
    try {
      const entries = await readdir(projectsRoot, { withFileTypes: true });
      candidateDirs = entries.filter((e) => e.isDirectory()).map((e) => join(projectsRoot, e.name));
    } catch {
      return [];
    }
  } else {
    const encoded = workspace.replace(/[^a-zA-Z0-9]/g, "-");
    const altEncoded = workspace.replace(/[\\/]/g, "-");
    candidateDirs = [...new Set([join(projectsRoot, encoded), join(projectsRoot, altEncoded)])];
  }

  const fileCandidates: Array<{ fullPath: string; mtimeMs: number }> = [];
  for (const dir of candidateDirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const file of entries.filter((name) => name.endsWith(".jsonl"))) {
      const fullPath = join(dir, file);
      try {
        const info = await stat(fullPath);
        fileCandidates.push({ fullPath, mtimeMs: info.mtimeMs });
      } catch {
        /* skip unreadable file */
      }
    }
  }

  fileCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: LocalCliSessionInfo[] = [];

  for (const { fullPath, mtimeMs } of fileCandidates.slice(0, MAX_FILES_PER_PROVIDER)) {
    try {
      const head = await readHeadText(fullPath);
      const meta = extractClaudeMeta(head);
      results.push({
        provider: "claude-code",
        sessionId: basename(fullPath, ".jsonl"),
        title: meta.title,
        updatedAt: Math.round(mtimeMs),
        workspace: includeAllWorkspaces ? meta.cwd ?? "" : meta.cwd ?? workspace,
      });
    } catch {
      /* skip unreadable file */
    }
  }
  return results;
}

async function collectJsonlRecursive(
  dir: string,
  depth: number,
  out: Array<{ fullPath: string; mtimeMs: number }>
): Promise<void> {
  if (depth < 0 || out.length >= MAX_FILES_PER_PROVIDER * 4) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES_PER_PROVIDER * 4) return;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlRecursive(fullPath, depth - 1, out);
    } else if (entry.name.endsWith(".jsonl")) {
      try {
        const info = await stat(fullPath);
        out.push({ fullPath, mtimeMs: info.mtimeMs });
      } catch {
        /* skip unreadable file */
      }
    }
  }
}

async function scanCodexSessions(
  home: string,
  workspace: string,
  includeAllWorkspaces: boolean
): Promise<LocalCliSessionInfo[]> {
  const files: Array<{ fullPath: string; mtimeMs: number }> = [];
  await collectJsonlRecursive(join(home, ".codex", "sessions"), 4, files);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: LocalCliSessionInfo[] = [];

  for (const { fullPath, mtimeMs } of files.slice(0, MAX_FILES_PER_PROVIDER)) {
    try {
      const head = await readHeadText(fullPath);
      const lines = head
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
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
            payload?: {
              type?: string;
              role?: string;
              id?: string;
              cwd?: string;
              message?: string;
              content?: unknown;
            };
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
          if (obj.type === "response_item" && obj.payload?.role === "user") {
            const text = extractTextFromContent(obj.payload.content).trim();
            if (text) {
              title = clipTitle(text);
              break;
            }
          }
        } catch {
          /* ignore partial line */
        }
      }

      if (!includeAllWorkspaces && cwd !== workspace) continue;
      results.push({
        provider: "codex",
        sessionId,
        title,
        updatedAt: Math.round(mtimeMs),
        workspace: cwd ?? "",
      });
    } catch {
      /* skip unreadable file */
    }
  }
  return results;
}

async function scanGeminiSessions(
  home: string,
  workspace: string,
  includeAllWorkspaces: boolean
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
    for (const file of chatFiles
      .filter((f) => f.startsWith("session-") && (f.endsWith(".json") || f.endsWith(".jsonl")))
      .slice(0, 10)) {
      const fullPath = join(chatsDir, file);
      try {
        const info = await stat(fullPath);
        const head = await readHeadText(fullPath);
        let sessionId = file.replace(/^session-/, "").replace(/\.jsonl?$/, "");
        let title = "(Gemini CLI session)";
        let matchedWorkspace = false;
        let resolvedWorkspace = "";
        try {
          const parsed = JSON.parse(head) as {
            sessionId?: string;
            cwd?: string;
            projectPath?: string;
            messages?: Array<{ type?: string; content?: string }>;
          };
          resolvedWorkspace = parsed.cwd || parsed.projectPath || "";
          if (
            !includeAllWorkspaces &&
            parsed.cwd &&
            parsed.cwd !== workspace &&
            parsed.projectPath !== workspace
          ) {
            continue;
          }
          if (includeAllWorkspaces || parsed.cwd === workspace || parsed.projectPath === workspace) {
            matchedWorkspace = true;
          }
          if (typeof parsed.sessionId === "string") sessionId = parsed.sessionId;
          const firstUser = parsed.messages?.find(
            (m) => m.type === "user" && typeof m.content === "string"
          );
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
          workspace: resolvedWorkspace,
        });
      } catch {
        /* skip */
      }
    }
  }
  return results;
}

export function parseAgyConversationsListOutput(stdout: string): LocalCliSessionInfo[] {
  const results: LocalCliSessionInfo[] = [];
  for (const line of stdout.split("\n")) {
    const match = line.match(AGY_LIST_ROW_RE);
    if (!match) continue;
    const [, sessionId, timestamp, rawTitle] = match;
    if (!sessionId || !isSafeSessionId(sessionId)) continue;
    const parsedTs = Date.parse(timestamp.replace(" ", "T"));
    results.push({
      provider: "antigravity",
      sessionId,
      title: clipTitle(rawTitle || "(Antigravity conversation)"),
      updatedAt: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
      workspace: "",
    });
  }
  return results;
}

async function scanAntigravitySessions(
  opts?: DiscoverLocalCliSessionsOptions
): Promise<LocalCliSessionInfo[]> {
  // Hermetic test guard: fake-home unit tests never spawn system `agy`.
  if (opts?.homeDir && !opts?.execAgyList) {
    return [];
  }

  try {
    let stdout: string;
    if (opts?.execAgyList) {
      stdout = await opts.execAgyList();
    } else {
      const cmd = process.env.AGY_CLI_PATH || "agy";
      const env = sanitizeCliEnv(process.env, [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "OPENAI_API_KEY",
      ]);
      const res = await execFileAsync(cmd, ["conversations", "list", "--limit", "30"], {
        timeout: 4000,
        env,
      });
      stdout = res.stdout;
    }
    return parseAgyConversationsListOutput(stdout);
  } catch {
    return [];
  }
}

export async function discoverLocalCliSessions(
  workspace: string,
  opts?: DiscoverLocalCliSessionsOptions
): Promise<LocalCliSessionInfo[]> {
  const home = opts?.homeDir ?? homedir();
  const includeAllWorkspaces = Boolean(opts?.includeAllWorkspaces);
  const limit = opts?.limit ?? (includeAllWorkspaces ? 30 : 20);
  const [claude, codex, gemini, antigravity] = await Promise.all([
    scanClaudeSessions(home, workspace, includeAllWorkspaces),
    scanCodexSessions(home, workspace, includeAllWorkspaces),
    scanGeminiSessions(home, workspace, includeAllWorkspaces),
    scanAntigravitySessions(opts),
  ]);
  return [...claude, ...codex, ...gemini, ...antigravity]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

function pushDedupMessage(out: ImportedCliMessage[], role: "user" | "assistant", raw: string): void {
  const content = clipMessageContent(raw);
  if (!content) return;
  const last = out.at(-1);
  if (last && last.role === role && last.content === content) return;
  out.push({ role, content });
}

async function findClaudeSessionFile(
  home: string,
  sessionId: string,
  workspace?: string
): Promise<string | null> {
  const projectsRoot = join(home, ".claude", "projects");
  if (workspace) {
    const encoded = workspace.replace(/[^a-zA-Z0-9]/g, "-");
    const altEncoded = workspace.replace(/[\\/]/g, "-");
    for (const dirName of [...new Set([encoded, altEncoded])]) {
      const candidate = join(projectsRoot, dirName, `${sessionId}.jsonl`);
      try {
        await stat(candidate);
        return candidate;
      } catch {
        /* continue searching */
      }
    }
  }
  let subdirs: string[];
  try {
    subdirs = await readdir(projectsRoot);
  } catch {
    return null;
  }
  for (const sub of subdirs.slice(0, MAX_FILES_PER_PROVIDER)) {
    const candidate = join(projectsRoot, sub, `${sessionId}.jsonl`);
    try {
      await stat(candidate);
      return candidate;
    } catch {
      /* continue */
    }
  }
  return null;
}

async function readClaudeMessages(
  home: string,
  sessionId: string,
  workspace?: string
): Promise<ImportedCliMessage[]> {
  const filePath = await findClaudeSessionFile(home, sessionId, workspace);
  if (!filePath) return [];
  const text = await readTailText(filePath);
  const out: ImportedCliMessage[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        isMeta?: boolean;
        message?: { role?: string; content?: unknown };
      };
      if (obj.isMeta) continue;
      const role =
        obj.type === "user" || obj.message?.role === "user"
          ? "user"
          : obj.type === "assistant" || obj.message?.role === "assistant"
            ? "assistant"
            : null;
      if (!role) continue;
      const content = extractTextFromContent(obj.message?.content);
      pushDedupMessage(out, role, content);
    } catch {
      /* skip partial line */
    }
  }
  return out;
}

async function findCodexSessionFile(home: string, sessionId: string): Promise<string | null> {
  const files: Array<{ fullPath: string; mtimeMs: number }> = [];
  await collectJsonlRecursive(join(home, ".codex", "sessions"), 4, files);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const byName = files.find((f) => basename(f.fullPath).includes(sessionId));
  if (byName) return byName.fullPath;

  for (const { fullPath } of files.slice(0, MAX_FILES_PER_PROVIDER)) {
    try {
      const head = await readHeadText(fullPath);
      const firstLine = head.split("\n").find((l) => l.trim().length > 0);
      if (!firstLine) continue;
      const obj = JSON.parse(firstLine) as { id?: string; payload?: { id?: string } };
      if (obj.payload?.id === sessionId || obj.id === sessionId) {
        return fullPath;
      }
    } catch {
      /* skip */
    }
  }
  return null;
}

async function readCodexMessages(home: string, sessionId: string): Promise<ImportedCliMessage[]> {
  const filePath = await findCodexSessionFile(home, sessionId);
  if (!filePath) return [];
  const text = await readTailText(filePath);
  const out: ImportedCliMessage[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        payload?: { type?: string; role?: string; message?: unknown; content?: unknown };
        item?: { type?: string; text?: unknown };
      };
      if (obj.type === "user_message" && typeof obj.payload?.message === "string") {
        pushDedupMessage(out, "user", obj.payload.message);
        continue;
      }
      if (obj.type === "agent_message" && typeof obj.payload?.message === "string") {
        pushDedupMessage(out, "assistant", obj.payload.message);
        continue;
      }
      if (obj.type === "event_msg" && obj.payload) {
        if (obj.payload.type === "user_message" && typeof obj.payload.message === "string") {
          pushDedupMessage(out, "user", obj.payload.message);
          continue;
        }
        if (obj.payload.type === "agent_message" && typeof obj.payload.message === "string") {
          pushDedupMessage(out, "assistant", obj.payload.message);
          continue;
        }
      }
      if (
        obj.type === "response_item" &&
        obj.payload?.type === "message" &&
        (obj.payload.role === "user" || obj.payload.role === "assistant")
      ) {
        pushDedupMessage(out, obj.payload.role, extractTextFromContent(obj.payload.content));
        continue;
      }
      if (
        obj.type === "item.completed" &&
        obj.item?.type === "agent_message" &&
        typeof obj.item.text === "string"
      ) {
        pushDedupMessage(out, "assistant", obj.item.text);
      }
    } catch {
      /* skip partial line */
    }
  }
  return out;
}

async function readGeminiMessages(home: string, sessionId: string): Promise<ImportedCliMessage[]> {
  const tmpRoot = join(home, ".gemini", "tmp");
  let projectDirs: string[];
  try {
    projectDirs = await readdir(tmpRoot);
  } catch {
    return [];
  }

  for (const proj of projectDirs.slice(0, MAX_FILES_PER_PROVIDER)) {
    const chatsDir = join(tmpRoot, proj, "chats");
    let chatFiles: string[];
    try {
      chatFiles = await readdir(chatsDir);
    } catch {
      continue;
    }
    for (const file of chatFiles.filter(
      (f) => f.startsWith("session-") && (f.endsWith(".json") || f.endsWith(".jsonl"))
    )) {
      const fullPath = join(chatsDir, file);
      const idFromName = file.replace(/^session-/, "").replace(/\.jsonl?$/, "");
      try {
        const raw = await readTailText(fullPath);
        const parsed = JSON.parse(raw) as {
          sessionId?: string;
          messages?: Array<{ type?: string; content?: unknown }>;
        };
        if (parsed.sessionId !== sessionId && idFromName !== sessionId) continue;
        const out: ImportedCliMessage[] = [];
        for (const msg of parsed.messages ?? []) {
          const role =
            msg.type === "user"
              ? "user"
              : msg.type === "gemini" || msg.type === "assistant" || msg.type === "model"
                ? "assistant"
                : null;
          if (!role) continue;
          pushDedupMessage(out, role, extractTextFromContent(msg.content));
        }
        return out;
      } catch {
        /* skip non-matching or malformed JSON */
      }
    }
  }
  return [];
}

/**
 * Read-only import of recent user/assistant turns from a local CLI session transcript.
 * Strictly never reads OAuth / auth / keyring files or private Antigravity DB files.
 */
export async function readLocalCliSessionMessages(
  provider: LocalCliSessionInfo["provider"],
  sessionId: string,
  opts?: ReadLocalCliSessionMessagesOptions
): Promise<ImportedCliMessage[]> {
  if (!isSafeSessionId(sessionId)) return [];
  const home = opts?.homeDir ?? homedir();
  const maxMessages = opts?.maxMessages ?? DEFAULT_MAX_MESSAGES;

  let messages: ImportedCliMessage[] = [];
  try {
    switch (provider) {
      case "claude-code":
        messages = await readClaudeMessages(home, sessionId, opts?.workspace);
        break;
      case "codex":
        messages = await readCodexMessages(home, sessionId);
        break;
      case "gemini-cli":
        messages = await readGeminiMessages(home, sessionId);
        break;
      case "antigravity":
        // Never touch Antigravity's private conversation DB files.
        return [];
    }
  } catch {
    return [];
  }

  return messages.slice(-maxMessages);
}
