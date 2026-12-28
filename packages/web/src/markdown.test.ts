import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import MarkdownView from "./components/MarkdownView";
import {
  detectUnclosedCodeFence,
  sanitizeImageUrl,
  sanitizeMarkdownUrl,
  tokenizeCodeLine,
} from "./markdown";

function renderMd(content: string, variant?: "assistant" | "user" | "thinking"): string {
  return renderToStaticMarkup(createElement(MarkdownView, { content, variant }));
}

describe("markdown helpers", () => {
  it("detects unclosed fenced code blocks with backticks and tildes", () => {
    expect(detectUnclosedCodeFence("plain text")).toBe(false);
    expect(detectUnclosedCodeFence("```ts\nconst x = 1;\n```")).toBe(false);
    expect(detectUnclosedCodeFence("```ts\nconst x = 1;")).toBe(true);
    expect(detectUnclosedCodeFence("~~~py\nprint(1)")).toBe(true);
    expect(detectUnclosedCodeFence("~~~py\nprint(1)\n~~~")).toBe(false);
    // 4-backtick outer fence is not closed by 3 backticks inside
    expect(detectUnclosedCodeFence("````md\n```ts\nx\n```")).toBe(true);
    expect(detectUnclosedCodeFence("````md\n```ts\nx\n```\n````")).toBe(false);
    // Inline code with triple backticks is not a block fence
    expect(detectUnclosedCodeFence("```inline``` text")).toBe(false);
  });

  it("sanitizes link and image URLs strictly", () => {
    expect(sanitizeMarkdownUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(sanitizeMarkdownUrl("http://localhost:5173")).toBe("http://localhost:5173");
    expect(sanitizeMarkdownUrl("mailto:test@example.com")).toBe("mailto:test@example.com");
    expect(sanitizeMarkdownUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeMarkdownUrl("data:text/html,<script>x</script>")).toBeNull();
    expect(sanitizeMarkdownUrl("vbscript:msg")).toBeNull();
    expect(sanitizeMarkdownUrl("file:///etc/passwd")).toBeNull();

    expect(sanitizeImageUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(sanitizeImageUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo="
    );
    expect(sanitizeImageUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
    expect(sanitizeImageUrl("data:image/svg+xml,<svg/>")).toBeNull();
    expect(sanitizeImageUrl("javascript:alert(1)")).toBeNull();
  });

  it("tokenizes code lines including diff, sql, and yaml", () => {
    const jsToks = tokenizeCodeLine("const n = 42; // answer", "ts");
    expect(jsToks.some((t) => t.kind === "kw" && t.text === "const")).toBe(true);
    expect(jsToks.some((t) => t.kind === "num" && t.text === "42")).toBe(true);
    expect(jsToks.some((t) => t.kind === "cmt" && t.text === "// answer")).toBe(true);

    expect(tokenizeCodeLine("+added line", "diff")).toEqual([
      { kind: "add", text: "+added line" },
    ]);
    expect(tokenizeCodeLine("-removed line", "diff")).toEqual([
      { kind: "del", text: "-removed line" },
    ]);
    expect(tokenizeCodeLine("@@ -1,2 +1,2 @@", "diff")).toEqual([
      { kind: "kw", text: "@@ -1,2 +1,2 @@" },
    ]);

    const sqlToks = tokenizeCodeLine("SELECT id FROM users -- comment", "sql");
    expect(sqlToks.some((t) => t.kind === "kw" && t.text === "SELECT")).toBe(true);
    expect(sqlToks.some((t) => t.kind === "cmt" && t.text === "-- comment")).toBe(true);

    const yamlToks = tokenizeCodeLine("port: 3000 # relay", "yaml");
    expect(yamlToks.some((t) => t.kind === "cmt" && t.text === "# relay")).toBe(true);
  });
});

describe("MarkdownView rendering", () => {
  it("renders GFM tables inside scrollable wrapper", () => {
    const html = renderMd(
      ["| Name | Role |", "| --- | --- |", "| Alice | Dev |", "| Bob | QA |"].join("\n")
    );
    expect(html).toContain('<div class="md-table-wrap"><table class="md-table">');
    expect(html).toContain("<thead>");
    expect(html).toContain("<tbody>");
    expect(html).toContain("Alice");
    expect(html).toContain("Bob");
  });

  it("renders nested inline formatting, strikethrough, and h1-h6 headings", () => {
    const md = [
      "# H1",
      "## H2",
      "### H3",
      "#### H4",
      "##### H5",
      "###### H6",
      "",
      "**`code`** and [**bold link**](https://example.com) and ~~old~~",
    ].join("\n");
    const html = renderMd(md);
    for (let level = 1; level <= 6; level++) {
      expect(html).toContain(`<h${level} class="md-h${level}">`);
    }
    expect(html).toContain('<strong><code class="md-inline-code">code</code></strong>');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain("<strong>bold link</strong>");
    expect(html).toContain('<del class="md-del">old</del>');
  });

  it("renders task lists and nested sublists", () => {
    const md = [
      "- [x] Done task",
      "- [ ] Open task",
      "  - Nested item",
    ].join("\n");
    const html = renderMd(md);
    expect(html).toContain("contains-task-list");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("checked");
    expect(html).toContain("Nested item");
    expect((html.match(/<ul\b/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it("renders indented fenced code blocks inside list items and flags streaming fences", () => {
    const nested = ["- Example:", "", "  ```ts", "  const x = 1;", "  ```"].join("\n");
    const htmlNested = renderMd(nested);
    expect(htmlNested).toContain('class="md-code-block"');
    expect(htmlNested).toContain('class="tok-kw">const</span>');

    const streaming = "```python\ndef hi():\n  return 'ok'";
    const htmlStream = renderMd(streaming);
    expect(htmlStream).toContain("streaming");
    expect(htmlStream).toContain("输入中…");
  });

  it("neutralizes unsafe links and SVG data images", () => {
    const md =
      "[bad](javascript:alert(1)) ![svg](data:image/svg+xml;base64,PHN2Zz4=) [ok](https://example.com)";
    const html = renderMd(md);
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('src="data:image/svg+xml');
    expect(html).toContain('class="md-link-disabled"');
    expect(html).toContain('href="https://example.com"');
  });

  it("applies user and thinking variant classes", () => {
    expect(renderMd("hi", "user")).toContain('class="md-body md-user"');
    expect(renderMd("hmm", "thinking")).toContain('class="md-body md-thinking"');
    expect(renderMd("yo")).toContain('class="md-body md-assistant"');
  });
});
