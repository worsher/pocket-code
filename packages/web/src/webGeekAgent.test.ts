import { describe, expect, it, vi } from "vitest";
import { createMemorySyncFs } from "@pocket-code/workspace-core";
import {
  createOpenAiBrowserModelClient,
  createOpfsRuntimeBackend,
} from "./webGeekAgent";
import { needsEsbuildCompile } from "./webEsbuildPreview";

function makeSseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${ev}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("webGeekAgent", () => {
  it("supports OPFS RuntimeBackend read/write/list and blocks sensitive paths & shell exec", async () => {
    const fs = createMemorySyncFs({
      "index.html": "<h1>hi</h1>",
      "src/app.js": "console.log(1);",
    });
    const backend = createOpfsRuntimeBackend(fs);

    const root = await backend.listFiles(".");
    expect(root).toEqual([
      { name: "index.html", type: "file" },
      { name: "src", type: "dir" },
    ]);
    expect(await backend.readFile("src/app.js")).toBe("console.log(1);");

    const written = await backend.writeFile("src/new.js", "export const x = 1;");
    expect(written).toEqual({ isNew: true });
    expect(await backend.readFile("src/new.js")).toBe("export const x = 1;");

    await expect(backend.readFile(".git-credentials")).rejects.toThrow(/blocked/i);
    const execRes = await backend.exec("ls");
    expect(execRes.exitCode).toBe(126);
  });

  it("parses OpenAI-compatible SSE stream into text and tool-call deltas", async () => {
    const fetchMock = vi.fn(async () =>
      makeSseResponse([
        JSON.stringify({ choices: [{ delta: { content: "好的" } }] }),
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_1", function: { name: "writeFile", arguments: '{"path":' } },
                ],
              },
            },
          ],
        }),
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"a.txt","content":"hi"}' } }],
              },
            },
          ],
        }),
      ])
    );

    const client = createOpenAiBrowserModelClient(
      { baseUrl: "https://api.example.com/v1", apiKey: "sk-test", model: "gpt-4o" },
      fetchMock as unknown as typeof fetch
    );

    const deltas = [];
    for await (const d of client.streamStep({
      system: "sys",
      messages: [{ role: "user", content: "edit" }],
      tools: [],
    })) {
      deltas.push(d);
    }

    expect(deltas).toEqual([
      { type: "text", text: "好的" },
      {
        type: "tool-call",
        id: "call_1",
        name: "writeFile",
        args: { path: "a.txt", content: "hi" },
      },
    ]);
  });

  it("detects when projects require esbuild-wasm compilation", () => {
    expect(needsEsbuildCompile({ "index.html": "<script src='./a.js'></script>" })).toBe(false);
    expect(needsEsbuildCompile({ "src/App.tsx": "export const App = () => null;" })).toBe(true);
    expect(
      needsEsbuildCompile({
        "index.html": '<script type="module" src="/src/main.ts"></script>',
      })
    ).toBe(true);
  });
});
