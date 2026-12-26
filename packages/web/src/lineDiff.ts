// ── 行级 diff(LCS DP + 超大文件前缀/后缀裁剪与上限保护) ──

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

export interface BoundedDiffResult {
  lines: DiffLine[];
  truncated: boolean;
  added: number;
  removed: number;
}

const DEFAULT_MAX_LINES = 1500;
const MAX_LCS_CELLS = 2_000_000;

function runLcs(a: string[], b: string[]): DiffLine[] {
  const m = a.length;
  const n = b.length;
  if (m === 0) return b.map((text) => ({ kind: "add", text }));
  if (n === 0) return a.map((text) => ({ kind: "del", text }));

  // dp[i][j] = a[i:] 与 b[j:] 的 LCS 长度
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    for (let j = n - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? nextRow[j + 1] + 1 : Math.max(nextRow[j], row[j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: "del", text: a[i] });
      i++;
    } else {
      out.push({ kind: "add", text: b[j] });
      j++;
    }
  }
  while (i < m) out.push({ kind: "del", text: a[i++] });
  while (j < n) out.push({ kind: "add", text: b[j++] });
  return out;
}

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText === "" ? [] : oldText.split("\n");
  const b = newText === "" ? [] : newText.split("\n");
  return runLcs(a, b);
}

export function computeBoundedLineDiff(
  oldText: string,
  newText: string,
  maxLines = DEFAULT_MAX_LINES
): BoundedDiffResult {
  const rawA = oldText === "" ? [] : oldText.split("\n");
  const rawB = newText === "" ? [] : newText.split("\n");

  let truncated = false;
  const a = rawA.length > maxLines ? ((truncated = true), rawA.slice(0, maxLines)) : rawA;
  const b = rawB.length > maxLines ? ((truncated = true), rawB.slice(0, maxLines)) : rawB;

  // Trim shared prefix and suffix so LCS only runs on the changed middle slice.
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix++;
  }

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const midA = a.slice(prefix, aEnd);
  const midB = b.slice(prefix, bEnd);

  let midLines: DiffLine[];
  if (midA.length * midB.length > MAX_LCS_CELLS) {
    truncated = true;
    midLines = [
      ...midA.map((text) => ({ kind: "del" as const, text })),
      ...midB.map((text) => ({ kind: "add" as const, text })),
    ];
  } else {
    midLines = runLcs(midA, midB);
  }

  const lines: DiffLine[] = [
    ...a.slice(0, prefix).map((text) => ({ kind: "same" as const, text })),
    ...midLines,
    ...a.slice(aEnd).map((text) => ({ kind: "same" as const, text })),
  ];

  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added++;
    else if (line.kind === "del") removed++;
  }

  return { lines, truncated, added, removed };
}
