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

export interface ImportedCliToolCall {
  toolName: string;
  args: Record<string, unknown>;
}

export interface ImportedCliMessage {
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  toolCalls?: ImportedCliToolCall[];
  modelUsed?: string;
}

export interface CliHistoryPage {
  messages: ImportedCliMessage[];
  hasMore: boolean;
  nextCursor?: string;
  tailCursor?: string;
  updatedAt?: number;
}

export interface CliHistoryUpdate {
  messages: ImportedCliMessage[];
  tailCursor?: string;
  desktopActive: boolean;
  updatedAt?: number;
}

export interface DiscoverLocalCliSessionsOptions {
  homeDir?: string;
  limit?: number;
  includeAllWorkspaces?: boolean;
  /** Optional injection for unit tests instead of spawning system `agy`. */
  execAgyList?: () => Promise<string>;
}

export interface ReadLocalCliSessionPageOptions {
  workspace?: string;
  homeDir?: string;
  before?: string;
  limit?: number;
}

export interface ReadLocalCliSessionUpdatesOptions {
  workspace?: string;
  homeDir?: string;
  after?: string;
  syncCursorOnly?: boolean;
  activeWindowMs?: number;
}

export interface ReadLocalCliSessionMessagesOptions {
  workspace?: string;
  homeDir?: string;
  maxMessages?: number;
}

const MAX_FILES_PER_PROVIDER = 50;
const HEAD_BYTES = 16 * 1024;
const CHUNK_BYTES = 1024 * 1024; // 1 MiB backward scan chunks
const MAX_SCAN_BYTES = 24 * 1024 * 1024; // safety cap per page request
const MAX_CARRY_BYTES = 8 * 1024 * 1024; // cap single huge JSONL line in memory
const MAX_MESSAGE_CHARS = 8000;
const MAX_THINKING_CHARS = 2000;
const MAX_TOOL_ARG_CHARS = 300;
const MAX_TOOL_ARG_KEYS = 6;
const DEFAULT_PAGE_LIMIT = 30;
const DEFAULT_MAX_MESSAGES = 40;
const DEFAULT_ACTIVE_WINDOW_MS = 15_000;
const MAX_TAIL_UPDATE_BYTES = 4 * 1024 * 1024; // cap single incremental read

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

function clipText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

function compactToolArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  const entries = Object.entries(raw as Record<string, unknown>).slice(0, MAX_TOOL_ARG_KEYS);
  for (const [k, v] of entries) {
    if (typeof v === "string") {
      out[k] = v.length > MAX_TOOL_ARG_CHARS ? `${v.slice(0, MAX_TOOL_ARG_CHARS)}…` : v;
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else {
      try {
        const s = JSON.stringify(v);
        out[k] = s.length > MAX_TOOL_ARG_CHARS ? `${s.slice(0, MAX_TOOL_ARG_CHARS)}…` : v;
      } catch {
        out[k] = "[unserializable]";
      }
    }
  }
  return out;
}

function messageDedupKey(msg: ImportedCliMessage): string {
  const tools = msg.toolCalls?.map((t) => t.toolName).join(",") ?? "";
  return `${msg.role}\0${msg.content}\0${tools}`;
}

function parseByteCursor(before: string | undefined, fileSize: number): number {
  if (!before || !before.startsWith("b:")) return fileSize;
  const n = Number.parseInt(before.slice(2), 10);
  if (!Number.isFinite(n) || n < 0) return fileSize;
  return Math.min(n, fileSize);
}

function parseIndexCursor(before: string | undefined, length: number): number {
  if (!before || !before.startsWith("i:")) return length;
  const n = Number.parseInt(before.slice(2), 10);
  if (!Number.isFinite(n) || n < 0) return length;
  return Math.min(n, length);
}

async function readJsonlPageBackward(
  filePath: string,
  parseLine: (line: string) => ImportedCliMessage | null,
  opts: { before?: string; limit: number }
): Promise<CliHistoryPage> {
  const info = await stat(filePath);
  const endOffset = parseByteCursor(opts.before, info.size);
  if (endOffset <= 0) {
    return { messages: [], hasMore: false };
  }

  const fh = await open(filePath, "r");
  const collected: Array<{ msg: ImportedCliMessage; lineStartOffset: number }> = [];
  let cursorPos = endOffset;
  let totalScanned = 0;
  let carry = Buffer.alloc(0);
  let lastKey = "";

  try {
    while (cursorPos > 0 && collected.length < opts.limit && totalScanned < MAX_SCAN_BYTES) {
      const readSize = Math.min(CHUNK_BYTES, cursorPos);
      const readStart = cursorPos - readSize;
      const chunk = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await fh.read(chunk, 0, readSize, readStart);
      if (bytesRead <= 0) break;

      totalScanned += bytesRead;
      cursorPos = readStart;

      const slice = bytesRead < readSize ? chunk.subarray(0, bytesRead) : chunk;
      const combined = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;
      const lines: Array<{ buf: Buffer; startOffset: number }> = [];

      let segEnd = combined.length;
      while (segEnd > 0) {
        const nlIdx = combined.lastIndexOf(0x0a, segEnd - 1);
        const segStart = nlIdx + 1;
        if (segEnd > segStart) {
          lines.push({
            buf: combined.subarray(segStart, segEnd),
            startOffset: readStart + segStart,
          });
        }
        if (nlIdx < 0) break;
        segEnd = nlIdx;
      }

      // If we haven't reached byte 0, the very oldest segment (last element in `lines`)
      // may be a partial line split across chunk boundaries — keep it in `carry`.
      if (cursorPos > 0 && lines.length > 0) {
        const partial = lines.pop()!;
        carry =
          partial.buf.length > MAX_CARRY_BYTES
            ? Buffer.alloc(0) // drop oversized single line (e.g. huge base64 dump)
            : Buffer.from(partial.buf);
      } else {
        carry = Buffer.alloc(0);
      }

      // `lines` is ordered newest -> oldest.
      for (const item of lines) {
        const text = item.buf.toString("utf-8").trim();
        if (!text) continue;
        const msg = parseLine(text);
        if (!msg) continue;
        const key = messageDedupKey(msg);
        if (key === lastKey) continue;
        lastKey = key;
        collected.push({ msg, lineStartOffset: item.startOffset });
        if (collected.length >= opts.limit) break;
      }
    }
  } finally {
    await fh.close();
  }

  // Handle any final remaining line at byte 0 if loop stopped without reaching it via chunk loop.
  if (cursorPos === 0 && carry.length > 0 && collected.length < opts.limit) {
    const text = carry.toString("utf-8").trim();
    if (text) {
      const msg = parseLine(text);
      if (msg) {
        const key = messageDedupKey(msg);
        if (key !== lastKey) {
          collected.push({ msg, lineStartOffset: 0 });
        }
      }
    }
  }

  collected.reverse();
  const oldestOffset =
    collected.length > 0 ? collected[0].lineStartOffset : cursorPos;
  const hitScanCap = collected.length < opts.limit && cursorPos > 0;
  const nextOffset = hitScanCap ? cursorPos : oldestOffset;
  const hasMore = nextOffset > 0;

  let tailCursor: string | undefined;
  if (!opts.before) {
    let tailOffset = info.size;
    if (info.size > 0) {
      const checkFh = await open(filePath, "r");
      try {
        const lastByte = Buffer.allocUnsafe(1);
        const { bytesRead } = await checkFh.read(lastByte, 0, 1, info.size - 1);
        if (bytesRead === 1 && lastByte[0] !== 0x0a) {
          // Exclude unterminated trailing partial line so next poll picks it up once complete.
          const scanLen = Math.min(info.size, CHUNK_BYTES);
          const scanBuf = Buffer.allocUnsafe(scanLen);
          const start = info.size - scanLen;
          const r = await checkFh.read(scanBuf, 0, scanLen, start);
          const nlIdx = scanBuf.subarray(0, r.bytesRead).lastIndexOf(0x0a);
          tailOffset = nlIdx >= 0 ? start + nlIdx + 1 : start;
        }
      } finally {
        await checkFh.close();
      }
    }
    tailCursor = `b:${tailOffset}`;
  }

  return {
    messages: collected.map((c) => c.msg),
    hasMore,
    ...(hasMore ? { nextCursor: `b:${nextOffset}` } : {}),
    ...(tailCursor ? { tailCursor } : {}),
    updatedAt: Math.round(info.mtimeMs),
  };
}

function parseClaudeJsonlLine(line: string): ImportedCliMessage | null {
  try {
    const obj = JSON.parse(line) as {
      type?: string;
      isMeta?: boolean;
      message?: { role?: string; content?: unknown; model?: unknown };
    };
    if (obj.isMeta) return null;
    const role =
      obj.type === "user" || obj.message?.role === "user"
        ? "user"
        : obj.type === "assistant" || obj.message?.role === "assistant"
          ? "assistant"
          : null;
    if (!role) return null;
    const rawModel =
      role === "assistant" && typeof obj.message?.model === "string"
        ? obj.message.model.trim()
        : "";
    const modelUsed = rawModel && rawModel !== "<synthetic>" ? rawModel : undefined;

    const rawContent = obj.message?.content;
    if (typeof rawContent === "string") {
      const text = clipText(rawContent, MAX_MESSAGE_CHARS);
      return text ? { role, content: text, ...(modelUsed ? { modelUsed } : {}) } : null;
    }
    if (!Array.isArray(rawContent)) return null;

    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const toolCalls: ImportedCliToolCall[] = [];

    for (const item of rawContent) {
      if (typeof item === "string") {
        textParts.push(item);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const block = item as {
        type?: unknown;
        text?: unknown;
        thinking?: unknown;
        name?: unknown;
        input?: unknown;
      };
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (role === "assistant" && block.type === "thinking" && typeof block.thinking === "string") {
        thinkingParts.push(block.thinking);
      } else if (role === "assistant" && block.type === "tool_use" && typeof block.name === "string") {
        toolCalls.push({ toolName: block.name, args: compactToolArgs(block.input) });
      }
    }

    const content = clipText(textParts.join("\n"), MAX_MESSAGE_CHARS);
    const thinking =
      thinkingParts.length > 0 ? clipText(thinkingParts.join("\n"), MAX_THINKING_CHARS) : undefined;

    if (role === "user") {
      return content ? { role, content } : null;
    }
    if (!content && !thinking && toolCalls.length === 0) return null;
    return {
      role,
      content,
      ...(thinking ? { thinking } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(modelUsed ? { modelUsed } : {}),
    };
  } catch {
    return null;
  }
}

function parseCodexJsonlLine(line: string): ImportedCliMessage | null {
  try {
    const obj = JSON.parse(line) as {
      type?: string;
      payload?: { type?: string; role?: string; message?: unknown; content?: unknown; model?: unknown };
      item?: { type?: string; text?: unknown; command?: unknown };
    };
    const codexModel =
      typeof obj.payload?.model === "string" && obj.payload.model.trim()
        ? obj.payload.model.trim()
        : undefined;
    if (obj.type === "user_message" && typeof obj.payload?.message === "string") {
      const content = clipText(obj.payload.message, MAX_MESSAGE_CHARS);
      return content ? { role: "user", content } : null;
    }
    if (obj.type === "agent_message" && typeof obj.payload?.message === "string") {
      const content = clipText(obj.payload.message, MAX_MESSAGE_CHARS);
      return content ? { role: "assistant", content, ...(codexModel ? { modelUsed: codexModel } : {}) } : null;
    }
    if (obj.type === "event_msg" && obj.payload) {
      if (obj.payload.type === "user_message" && typeof obj.payload.message === "string") {
        const content = clipText(obj.payload.message, MAX_MESSAGE_CHARS);
        return content ? { role: "user", content } : null;
      }
      if (obj.payload.type === "agent_message" && typeof obj.payload.message === "string") {
        const content = clipText(obj.payload.message, MAX_MESSAGE_CHARS);
        return content ? { role: "assistant", content, ...(codexModel ? { modelUsed: codexModel } : {}) } : null;
      }
    }
    if (
      obj.type === "response_item" &&
      obj.payload?.type === "message" &&
      (obj.payload.role === "user" || obj.payload.role === "assistant")
    ) {
      const content = clipText(extractTextFromContent(obj.payload.content), MAX_MESSAGE_CHARS);
      return content
        ? {
            role: obj.payload.role,
            content,
            ...(obj.payload.role === "assistant" && codexModel ? { modelUsed: codexModel } : {}),
          }
        : null;
    }
    if (obj.type === "item.completed" && obj.item) {
      if (obj.item.type === "agent_message" && typeof obj.item.text === "string") {
        const content = clipText(obj.item.text, MAX_MESSAGE_CHARS);
        return content ? { role: "assistant", content } : null;
      }
      if (obj.item.type === "reasoning" && typeof obj.item.text === "string") {
        const thinking = clipText(obj.item.text, MAX_THINKING_CHARS);
        return thinking ? { role: "assistant", content: "", thinking } : null;
      }
      if (obj.item.type === "command_execution" && typeof obj.item.command === "string") {
        return {
          role: "assistant",
          content: "",
          toolCalls: [
            { toolName: "runCommand", args: compactToolArgs({ command: obj.item.command }) },
          ],
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function readClaudePage(
  home: string,
  sessionId: string,
  opts: { workspace?: string; before?: string; limit: number }
): Promise<CliHistoryPage> {
  const filePath = await findClaudeSessionFile(home, sessionId, opts.workspace);
  if (!filePath) return { messages: [], hasMore: false };
  return readJsonlPageBackward(filePath, parseClaudeJsonlLine, {
    before: opts.before,
    limit: opts.limit,
  });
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

async function readCodexPage(
  home: string,
  sessionId: string,
  opts: { before?: string; limit: number }
): Promise<CliHistoryPage> {
  const filePath = await findCodexSessionFile(home, sessionId);
  if (!filePath) return { messages: [], hasMore: false };
  return readJsonlPageBackward(filePath, parseCodexJsonlLine, {
    before: opts.before,
    limit: opts.limit,
  });
}

async function readGeminiPage(
  home: string,
  sessionId: string,
  opts: { before?: string; limit: number }
): Promise<CliHistoryPage> {
  const tmpRoot = join(home, ".gemini", "tmp");
  let projectDirs: string[];
  try {
    projectDirs = await readdir(tmpRoot);
  } catch {
    return { messages: [], hasMore: false };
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
        const raw = await readFile(fullPath, "utf-8");
        const parsed = JSON.parse(raw) as {
          sessionId?: string;
          messages?: Array<{ type?: string; content?: unknown }>;
        };
        if (parsed.sessionId !== sessionId && idFromName !== sessionId) continue;
        const all: ImportedCliMessage[] = [];
        for (const msg of parsed.messages ?? []) {
          const role =
            msg.type === "user"
              ? "user"
              : msg.type === "gemini" || msg.type === "assistant" || msg.type === "model"
                ? "assistant"
                : null;
          if (!role) continue;
          const content = clipText(extractTextFromContent(msg.content), MAX_MESSAGE_CHARS);
          if (!content) continue;
          const last = all.at(-1);
          if (last && last.role === role && last.content === content) continue;
          all.push({ role, content });
        }
        const endIdx = parseIndexCursor(opts.before, all.length);
        const startIdx = Math.max(0, endIdx - opts.limit);
        const hasMore = startIdx > 0;
        const info = await stat(fullPath);
        return {
          messages: all.slice(startIdx, endIdx),
          hasMore,
          ...(hasMore ? { nextCursor: `i:${startIdx}` } : {}),
          ...(!opts.before ? { tailCursor: `i:${all.length}` } : {}),
          updatedAt: Math.round(info.mtimeMs),
        };
      } catch {
        /* skip non-matching or malformed JSON */
      }
    }
  }
  return { messages: [], hasMore: false };
}

async function readJsonlUpdatesAfter(
  filePath: string,
  parseLine: (line: string) => ImportedCliMessage | null,
  opts: { after?: string; syncCursorOnly?: boolean; activeWindowMs: number }
): Promise<CliHistoryUpdate> {
  const info = await stat(filePath);
  const updatedAt = Math.round(info.mtimeMs);
  const desktopActive = Date.now() - info.mtimeMs < opts.activeWindowMs;

  if (opts.syncCursorOnly || !opts.after) {
    return {
      messages: [],
      tailCursor: `b:${info.size}`,
      desktopActive,
      updatedAt,
    };
  }

  const afterOffset = parseByteCursor(opts.after, info.size);
  if (info.size <= afterOffset) {
    return {
      messages: [],
      tailCursor: `b:${info.size}`,
      desktopActive,
      updatedAt,
    };
  }

  const readStart = Math.max(afterOffset, info.size - MAX_TAIL_UPDATE_BYTES);
  const readSize = info.size - readStart;
  const fh = await open(filePath, "r");
  let buf: Buffer;
  try {
    buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await fh.read(buf, 0, readSize, readStart);
    buf = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }

  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) {
    // Wait until the trailing line finishes writing with '\n'.
    return {
      messages: [],
      tailCursor: `b:${afterOffset}`,
      desktopActive,
      updatedAt,
    };
  }

  const sliceStart = readStart > afterOffset ? buf.indexOf(0x0a) + 1 : 0;
  const completeText =
    sliceStart <= lastNl ? buf.subarray(sliceStart, lastNl).toString("utf-8") : "";
  const messages: ImportedCliMessage[] = [];
  let lastKey = "";
  for (const rawLine of completeText.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const msg = parseLine(trimmed);
    if (!msg) continue;
    const key = messageDedupKey(msg);
    if (key === lastKey) continue;
    lastKey = key;
    messages.push(msg);
  }

  return {
    messages,
    tailCursor: `b:${readStart + lastNl + 1}`,
    desktopActive,
    updatedAt,
  };
}

async function readGeminiUpdatesAfter(
  home: string,
  sessionId: string,
  opts: { after?: string; syncCursorOnly?: boolean; activeWindowMs: number }
): Promise<CliHistoryUpdate> {
  const tmpRoot = join(home, ".gemini", "tmp");
  let projectDirs: string[];
  try {
    projectDirs = await readdir(tmpRoot);
  } catch {
    return { messages: [], desktopActive: false };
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
        const raw = await readFile(fullPath, "utf-8");
        const parsed = JSON.parse(raw) as {
          sessionId?: string;
          messages?: Array<{ type?: string; content?: unknown }>;
        };
        if (parsed.sessionId !== sessionId && idFromName !== sessionId) continue;
        const info = await stat(fullPath);
        const updatedAt = Math.round(info.mtimeMs);
        const desktopActive = Date.now() - info.mtimeMs < opts.activeWindowMs;
        const all: ImportedCliMessage[] = [];
        for (const msg of parsed.messages ?? []) {
          const role =
            msg.type === "user"
              ? "user"
              : msg.type === "gemini" || msg.type === "assistant" || msg.type === "model"
                ? "assistant"
                : null;
          if (!role) continue;
          const content = clipText(extractTextFromContent(msg.content), MAX_MESSAGE_CHARS);
          if (!content) continue;
          const last = all.at(-1);
          if (last && last.role === role && last.content === content) continue;
          all.push({ role, content });
        }
        if (opts.syncCursorOnly || !opts.after) {
          return { messages: [], tailCursor: `i:${all.length}`, desktopActive, updatedAt };
        }
        const afterIdx = parseIndexCursor(opts.after, all.length);
        return {
          messages: all.slice(afterIdx),
          tailCursor: `i:${all.length}`,
          desktopActive,
          updatedAt,
        };
      } catch {
        /* skip */
      }
    }
  }
  return { messages: [], desktopActive: false };
}

/**
 * Read-only incremental tail poll of newly appended desktop CLI messages.
 * Strictly never reads OAuth / auth / keyring files or private Antigravity DB files.
 */
export async function readLocalCliSessionUpdates(
  provider: LocalCliSessionInfo["provider"],
  sessionId: string,
  opts?: ReadLocalCliSessionUpdatesOptions
): Promise<CliHistoryUpdate> {
  if (!isSafeSessionId(sessionId)) return { messages: [], desktopActive: false };
  const home = opts?.homeDir ?? homedir();
  const activeWindowMs = opts?.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS;

  try {
    switch (provider) {
      case "claude-code": {
        const filePath = await findClaudeSessionFile(home, sessionId, opts?.workspace);
        if (!filePath) return { messages: [], desktopActive: false };
        return await readJsonlUpdatesAfter(filePath, parseClaudeJsonlLine, {
          after: opts?.after,
          syncCursorOnly: opts?.syncCursorOnly,
          activeWindowMs,
        });
      }
      case "codex": {
        const filePath = await findCodexSessionFile(home, sessionId);
        if (!filePath) return { messages: [], desktopActive: false };
        return await readJsonlUpdatesAfter(filePath, parseCodexJsonlLine, {
          after: opts?.after,
          syncCursorOnly: opts?.syncCursorOnly,
          activeWindowMs,
        });
      }
      case "gemini-cli":
        return await readGeminiUpdatesAfter(home, sessionId, {
          after: opts?.after,
          syncCursorOnly: opts?.syncCursorOnly,
          activeWindowMs,
        });
      case "antigravity":
        return { messages: [], desktopActive: false };
    }
  } catch {
    return { messages: [], desktopActive: false };
  }
}

/**
 * Backward-chunked paginated read of local CLI session transcripts.
 * Handles 150+ MB JSONL files without loading them into memory.
 * Strictly never reads OAuth / auth / keyring files or private Antigravity DB files.
 */
export async function readLocalCliSessionPage(
  provider: LocalCliSessionInfo["provider"],
  sessionId: string,
  opts?: ReadLocalCliSessionPageOptions
): Promise<CliHistoryPage> {
  if (!isSafeSessionId(sessionId)) return { messages: [], hasMore: false };
  const home = opts?.homeDir ?? homedir();
  const limit = Math.max(1, Math.min(100, opts?.limit ?? DEFAULT_PAGE_LIMIT));

  try {
    switch (provider) {
      case "claude-code":
        return await readClaudePage(home, sessionId, {
          workspace: opts?.workspace,
          before: opts?.before,
          limit,
        });
      case "codex":
        return await readCodexPage(home, sessionId, { before: opts?.before, limit });
      case "gemini-cli":
        return await readGeminiPage(home, sessionId, { before: opts?.before, limit });
      case "antigravity":
        // Never touch Antigravity's private conversation DB files.
        return { messages: [], hasMore: false };
    }
  } catch {
    return { messages: [], hasMore: false };
  }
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
  const page = await readLocalCliSessionPage(provider, sessionId, {
    workspace: opts?.workspace,
    homeDir: opts?.homeDir,
    limit: opts?.maxMessages ?? DEFAULT_MAX_MESSAGES,
  });
  return page.messages;
}
