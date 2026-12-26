// ── Pure TypeScript streaming-safe Markdown parser & lightweight highlighter ──
// Zero external deps, zero dangerouslySetInnerHTML.

export type MarkdownBlock =
  | { type: "code"; lang: string; code: string; closed: boolean }
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "blockquote"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "hr" }
  | { type: "paragraph"; text: string };

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; text: string }
  | { type: "italic"; text: string }
  | { type: "link"; label: string; href: string };

export type CodeTokenKind = "plain" | "kw" | "str" | "num" | "cmt";

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const HEADING_RE = /^(#{1,4})\s+(.*)$/;
const HR_RE = /^(?:[-*_]\s*){3,}$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*\d+\.\s+(.*)$/;
const FENCE_RE = /^```([\w.+-]*)\s*$/;

export function parseMarkdownBlocks(src: string): MarkdownBlock[] {
  if (!src) return [];
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line separator
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Fenced code block (tolerates unclosed fence while streaming)
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "";
      const codeLines: string[] = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        if (/^```\s*$/.test(lines[i])) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: "code", lang, code: codeLines.join("\n"), closed });
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line.trim())) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // Heading (h1 - h4)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length as 1 | 2 | 3 | 4,
        text: headingMatch[2],
      });
      i++;
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", text: quoteLines.join("\n") });
      continue;
    }

    // Unordered list
    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(UL_RE);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(OL_RE);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph (stop at next block marker)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (
        cur.trim() === "" ||
        FENCE_RE.test(cur) ||
        HR_RE.test(cur.trim()) ||
        HEADING_RE.test(cur) ||
        cur.trimStart().startsWith(">") ||
        UL_RE.test(cur) ||
        OL_RE.test(cur)
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "paragraph", text: paraLines.join("\n") });
    } else {
      // Defensive advance to prevent any theoretical infinite loop.
      i++;
    }
  }

  return blocks;
}

function isSafeHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

const INLINE_RE =
  /(`[^`]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\(([^)\s]+)\))|(\*[^*\n]+\*)/g;

function pushText(tokens: InlineToken[], text: string): void {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === "text") {
    last.text += text;
  } else {
    tokens.push({ type: "text", text });
  }
}

export function parseInlineTokens(text: string): InlineToken[] {
  if (!text) return [];
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  INLINE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = INLINE_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushText(tokens, text.slice(lastIndex, match.index));
    }
    const full = match[0];
    if (match[1]) {
      tokens.push({ type: "code", text: full.slice(1, -1) });
    } else if (match[2]) {
      tokens.push({ type: "bold", text: full.slice(2, -2) });
    } else if (match[3]) {
      const innerMatch = full.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)$/);
      if (innerMatch && isSafeHref(innerMatch[2])) {
        tokens.push({ type: "link", label: innerMatch[1], href: innerMatch[2].trim() });
      } else {
        // Neutralize unsafe schemes like javascript:/data: as plain text.
        pushText(tokens, full);
      }
    } else if (match[5]) {
      tokens.push({ type: "italic", text: full.slice(1, -1) });
    }
    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    pushText(tokens, text.slice(lastIndex));
  }
  return tokens;
}

const KEYWORDS_COMMON = new Set([
  "const", "let", "var", "function", "return", "if", "else", "for", "while", "do",
  "switch", "case", "break", "continue", "default", "try", "catch", "finally", "throw",
  "new", "class", "extends", "implements", "interface", "type", "import", "export", "from",
  "async", "await", "true", "false", "null", "undefined", "void", "typeof", "instanceof",
  "def", "elif", "except", "pass", "lambda", "with", "as", "in", "is", "not", "and", "or",
  "None", "True", "False", "fn", "pub", "mut", "impl", "struct", "enum", "match", "use",
  "func", "package", "go", "defer", "chan", "select", "range", "echo", "fi", "then", "done",
]);

function normalizeLang(lang?: string): string {
  const lower = (lang || "").trim().toLowerCase();
  if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "mjs", "cjs"].includes(lower)) return "js";
  if (["py", "python"].includes(lower)) return "py";
  if (["sh", "bash", "zsh", "shell"].includes(lower)) return "sh";
  if (["json", "jsonc"].includes(lower)) return "json";
  if (["go", "golang"].includes(lower)) return "go";
  if (["rs", "rust"].includes(lower)) return "rs";
  if (["css", "scss"].includes(lower)) return "css";
  return lower;
}

export function tokenizeCodeLine(line: string, lang?: string): CodeToken[] {
  if (!line) return [{ kind: "plain", text: "" }];
  const norm = normalizeLang(lang);
  const hashComment = norm === "py" || norm === "sh";
  const slashComment = norm === "js" || norm === "go" || norm === "rs" || norm === "css" || norm === "";

  const tokens: CodeToken[] = [];
  let i = 0;

  while (i < line.length) {
    // Line comments
    if (slashComment && line[i] === "/" && line[i + 1] === "/") {
      tokens.push({ kind: "cmt", text: line.slice(i) });
      break;
    }
    if (hashComment && line[i] === "#") {
      tokens.push({ kind: "cmt", text: line.slice(i) });
      break;
    }

    // String literals
    const ch = line[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ kind: "str", text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9._xXa-fA-F]/.test(line[j])) j++;
      tokens.push({ kind: "num", text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j++;
      const word = line.slice(i, j);
      tokens.push({
        kind: norm !== "json" && KEYWORDS_COMMON.has(word) ? "kw" : (word === "true" || word === "false" || word === "null" ? "kw" : "plain"),
        text: word,
      });
      i = j;
      continue;
    }

    // Plain punctuation / whitespace
    let j = i + 1;
    while (j < line.length && !/[A-Za-z0-9_$"''`/#]/.test(line[j])) j++;
    tokens.push({ kind: "plain", text: line.slice(i, j) });
    i = j;
  }

  return tokens;
}
