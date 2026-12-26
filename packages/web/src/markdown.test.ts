import { describe, expect, it } from "vitest";
import { parseInlineTokens, parseMarkdownBlocks, tokenizeCodeLine } from "./markdown";

describe("markdown parser", () => {
  it("parses headings, lists, blockquotes, hr, and paragraphs", () => {
    const src = [
      "# Title",
      "",
      "Intro paragraph",
      "",
      "> quoted line",
      "",
      "- one",
      "- two",
      "",
      "1. first",
      "2. second",
      "",
      "---",
    ].join("\n");

    const blocks = parseMarkdownBlocks(src);
    expect(blocks).toEqual([
      { type: "heading", level: 1, text: "Title" },
      { type: "paragraph", text: "Intro paragraph" },
      { type: "blockquote", text: "quoted line" },
      { type: "list", ordered: false, items: ["one", "two"] },
      { type: "list", ordered: true, items: ["first", "second"] },
      { type: "hr" },
    ]);
  });

  it("parses closed and unclosed streaming fenced code blocks", () => {
    const closed = parseMarkdownBlocks("```ts\nconst x = 1;\n```");
    expect(closed).toEqual([{ type: "code", lang: "ts", code: "const x = 1;", closed: true }]);

    const streaming = parseMarkdownBlocks("```python\ndef hi():\n  return 'ok'");
    expect(streaming).toEqual([
      { type: "code", lang: "python", code: "def hi():\n  return 'ok'", closed: false },
    ]);
  });

  it("parses inline formatting and neutralizes unsafe javascript: links", () => {
    const tokens = parseInlineTokens(
      "Use `npm` with **bold** and *italic* [safe](https://example.com) and [xss](javascript:alert(1))"
    );
    expect(tokens).toEqual([
      { type: "text", text: "Use " },
      { type: "code", text: "npm" },
      { type: "text", text: " with " },
      { type: "bold", text: "bold" },
      { type: "text", text: " and " },
      { type: "italic", text: "italic" },
      { type: "text", text: " " },
      { type: "link", label: "safe", href: "https://example.com" },
      { type: "text", text: " and [xss](javascript:alert(1))" },
    ]);
  });

  it("tokenizes code lines into keywords, strings, numbers, and comments", () => {
    const toks = tokenizeCodeLine("const n = 42; // answer", "ts");
    expect(toks.some((t) => t.kind === "kw" && t.text === "const")).toBe(true);
    expect(toks.some((t) => t.kind === "num" && t.text === "42")).toBe(true);
    expect(toks.some((t) => t.kind === "cmt" && t.text === "// answer")).toBe(true);
  });
});
