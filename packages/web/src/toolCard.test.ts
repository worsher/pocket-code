import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToolCall } from "@pocket-code/client-core";
import { describe, expect, it } from "vitest";
import ToolCard, {
  extractShellDetails,
  extractToolSummary,
  hasDistinctToolResult,
  isShellToolName,
} from "./components/ToolCard";

function renderTool(tool: ToolCall): string {
  return renderToStaticMarkup(createElement(ToolCard, { tool }));
}

describe("ToolCard helpers", () => {
  it("detects shell tool names case-insensitively", () => {
    expect(isShellToolName("Bash")).toBe(true);
    expect(isShellToolName("runCommand")).toBe(true);
    expect(isShellToolName("exec_command")).toBe(true);
    expect(isShellToolName("shell")).toBe(true);
    expect(isShellToolName("execute_command")).toBe(true);
    expect(isShellToolName("terminal")).toBe(true);
    expect(isShellToolName("run_command")).toBe(true);
    expect(isShellToolName("Read")).toBe(false);
    expect(isShellToolName("editFile")).toBe(false);
  });

  it("extracts shell command and description from args or imported result", () => {
    expect(
      extractShellDetails({
        toolName: "Bash",
        args: { command: "ls -la", description: "列出目录内容" },
      })
    ).toEqual({ command: "ls -la", description: "列出目录内容" });

    expect(
      extractShellDetails({
        toolName: "Bash",
        args: {},
        result: { cmd: "pwd", desc: "查看当前目录" },
      })
    ).toEqual({ command: "pwd", description: "查看当前目录" });
  });

  it("builds concise one-line summaries", () => {
    expect(
      extractToolSummary({
        toolName: "Bash",
        args: { command: "cd /a\nls", description: "查看\n目录" },
      })
    ).toBe("查看 目录");

    expect(
      extractToolSummary({
        toolName: "Bash",
        args: { command: "git status --short\ngit diff" },
      })
    ).toBe("$ git status --short");

    expect(
      extractToolSummary({
        toolName: "Read",
        args: { file_path: "src/components/App.tsx" },
      })
    ).toBe("src/components/App.tsx");
  });

  it("suppresses duplicated args or placeholder results", () => {
    const args = { command: "ls", description: "list" };
    expect(hasDistinctToolResult({ toolName: "Bash", args, result: undefined })).toBe(false);
    expect(hasDistinctToolResult({ toolName: "Bash", args, result: "已执行" })).toBe(false);
    expect(hasDistinctToolResult({ toolName: "Bash", args, result: args })).toBe(false);
    expect(
      hasDistinctToolResult({ toolName: "Bash", args, result: { command: "ls", description: "list" } })
    ).toBe(false);
    expect(hasDistinctToolResult({ toolName: "Bash", args, result: "file1.ts\nfile2.ts" })).toBe(
      true
    );
  });
});

describe("ToolCard rendering", () => {
  it("renders Bash tool collapsed by default without duplicating args as output", () => {
    const args = {
      command: "cd /Users/worsher/code/work/mu-lab && echo ok # check",
      description: "看时长函数与后端的全部运行类型",
    };
    const html = renderTool({
      callId: "c1",
      toolName: "Bash",
      args,
      result: { ...args },
    });
    expect(html).toContain('<details class="tool-card">');
    expect(html).not.toContain('open=""');
    expect(html).toContain('<span class="tool-summary"');
    expect(html).toContain("看时长函数与后端的全部运行类型");
    expect(html).toContain('<span class="tool-cmd-lang">$ bash</span>');
    expect(html).toContain('<pre class="tool-cmd"><code>');
    expect(html).toContain('class="tok-kw">echo</span>');
    expect(html).toContain('class="tok-cmt"># check</span>');
    expect(html).not.toContain('<div class="tool-section-label">输出</div>');
  });

  it("renders Bash command and distinct output when present", () => {
    const html = renderTool({
      callId: "c2",
      toolName: "Bash",
      args: { command: "echo hi" },
      result: "hi\n",
    });
    expect(html).toContain('<span class="tool-cmd-lang">$ bash</span>');
    expect(html).toContain('<div class="tool-section-label">输出</div>');
    expect(html).toContain('<pre class="tool-result">hi\n</pre>');
  });

  it("renders diff tool collapsed with +N/-M stats in header", () => {
    const html = renderTool({
      callId: "c3",
      toolName: "editFile",
      args: { path: "src/app.ts" },
      result: {
        success: true,
        path: "src/app.ts",
        oldContent: "const a = 1;\n",
        newContent: "const a = 2;\nconst b = 3;\n",
      },
    });
    expect(html).toContain('<details class="tool-card">');
    expect(html).toContain('class="tool-body tool-body-diff"');
    expect(html).toContain("stat-add");
    expect(html).toContain("+2");
    expect(html).toContain("stat-del");
    expect(html).toContain("-1");
    expect(html).toContain("src/app.ts");
  });

  it("shows file_path summary for non-shell Read tool", () => {
    const html = renderTool({
      callId: "c4",
      toolName: "Read",
      args: { file_path: "packages/web/src/styles.css" },
      result: { file_path: "packages/web/src/styles.css" },
    });
    expect(html).toContain('<details class="tool-card">');
    expect(html).toContain("packages/web/src/styles.css");
    expect(html).toContain('<div class="tool-section-label">参数</div>');
    expect(html).not.toContain('<div class="tool-section-label">输出</div>');
  });
});
