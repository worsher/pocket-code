// ── Pure TypeScript Markdown helpers & lightweight syntax highlighter ──
// Zero external deps. Used by MarkdownView alongside react-markdown + remark-gfm.

export type CodeTokenKind = "plain" | "kw" | "str" | "num" | "cmt" | "add" | "del";

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;

/**
 * Returns true when `src` ends inside an unclosed fenced code block
 * (3+ backticks or tildes), so streaming replies can show an indicator.
 */
export function detectUnclosedCodeFence(src: string): boolean {
  if (!src) return false;
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let openChar: "`" | "~" | null = null;
  let openLen = 0;

  for (const line of lines) {
    if (openChar === null) {
      const m = line.match(FENCE_OPEN_RE);
      if (m) {
        const marker = m[1];
        const ch = marker[0] as "`" | "~";
        // Per CommonMark, a backtick info string cannot contain backticks.
        if (ch === "`" && line.slice(m[0].length).includes("`")) {
          continue;
        }
        openChar = ch;
        openLen = marker.length;
      }
    } else {
      const trimmedLeft = line.replace(/^\s{0,3}/, "");
      let count = 0;
      while (count < trimmedLeft.length && trimmedLeft[count] === openChar) {
        count++;
      }
      if (count >= openLen && /^\s*$/.test(trimmedLeft.slice(count))) {
        openChar = null;
        openLen = 0;
      }
    }
  }

  return openChar !== null;
}

/**
 * Allows only `http:`, `https:`, and `mailto:` links.
 * Returns the trimmed URL or `null` for unsafe/invalid schemes.
 */
export function sanitizeMarkdownUrl(rawHref: string | undefined): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    ) {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

const RASTER_DATA_IMAGE_RE =
  /^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * Allows `http:`/`https:` image URLs and base64 raster data URIs.
 * Blocks `data:image/svg+xml` and all other schemes.
 */
export function sanitizeImageUrl(rawSrc: string | undefined): string | null {
  if (!rawSrc) return null;
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  if (RASTER_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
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

const KEYWORDS_SQL = new Set([
  "select", "from", "where", "insert", "into", "values", "update", "set", "delete",
  "create", "table", "alter", "drop", "join", "inner", "left", "right", "full", "outer",
  "on", "group", "by", "order", "having", "limit", "offset", "as", "and", "or", "not",
  "null", "is", "in", "like", "distinct", "union", "all", "count", "sum", "avg", "min",
  "max", "index", "primary", "key", "foreign", "references", "default", "asc", "desc",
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
  if (["yaml", "yml"].includes(lower)) return "yaml";
  if (["sql"].includes(lower)) return "sql";
  if (["diff", "patch"].includes(lower)) return "diff";
  return lower;
}

export function tokenizeCodeLine(line: string, lang?: string): CodeToken[] {
  if (!line) return [{ kind: "plain", text: "" }];
  const norm = normalizeLang(lang);

  if (norm === "diff") {
    if (line.startsWith("@@")) {
      return [{ kind: "kw", text: line }];
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      return [{ kind: "add", text: line }];
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      return [{ kind: "del", text: line }];
    }
    if (line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("+++") || line.startsWith("---")) {
      return [{ kind: "cmt", text: line }];
    }
    return [{ kind: "plain", text: line }];
  }

  const hashComment = norm === "py" || norm === "sh" || norm === "yaml";
  const slashComment = norm === "js" || norm === "go" || norm === "rs" || norm === "css" || norm === "";
  const sqlComment = norm === "sql";

  const tokens: CodeToken[] = [];
  let i = 0;

  while (i < line.length) {
    // Line comments
    if (slashComment && line[i] === "/" && line[i + 1] === "/") {
      tokens.push({ kind: "cmt", text: line.slice(i) });
      break;
    }
    if (sqlComment && line[i] === "-" && line[i + 1] === "-") {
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
      const isKw =
        norm === "json"
          ? word === "true" || word === "false" || word === "null"
          : norm === "sql"
            ? KEYWORDS_SQL.has(word.toLowerCase())
            : KEYWORDS_COMMON.has(word);
      tokens.push({ kind: isKw ? "kw" : "plain", text: word });
      i = j;
      continue;
    }

    // Plain punctuation / whitespace
    let j = i + 1;
    while (j < line.length && !/[A-Za-z0-9_$"'`/#-]/.test(line[j])) j++;
    tokens.push({ kind: "plain", text: line.slice(i, j) });
    i = j;
  }

  return tokens;
}
