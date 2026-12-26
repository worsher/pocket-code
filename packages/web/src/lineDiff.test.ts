import { describe, expect, it } from "vitest";
import { computeBoundedLineDiff, computeLineDiff } from "./lineDiff";

describe("lineDiff", () => {
  it("computes accurate small line diffs", () => {
    const diff = computeLineDiff("a\nb\nc", "a\nB\nc\nd");
    expect(diff).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
  });

  it("returns exact stats for bounded diff without truncation", () => {
    const res = computeBoundedLineDiff("line1\nline2\nline3", "line1\nupdated\nline3\nline4");
    expect(res.truncated).toBe(false);
    expect(res.added).toBe(2);
    expect(res.removed).toBe(1);
  });

  it("truncates oversized inputs safely without hanging", () => {
    const bigOld = Array.from({ length: 2000 }, (_, i) => `old_${i}`).join("\n");
    const bigNew = Array.from({ length: 2000 }, (_, i) => `new_${i}`).join("\n");
    const res = computeBoundedLineDiff(bigOld, bigNew, 1500);
    expect(res.truncated).toBe(true);
    expect(res.lines.length).toBeGreaterThan(0);
    expect(res.added).toBe(1500);
    expect(res.removed).toBe(1500);
  });
});
