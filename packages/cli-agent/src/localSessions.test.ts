import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverLocalCliSessions,
  readLocalCliSessionMessages,
  readLocalCliSessionPage,
  readLocalCliSessionUpdates,
} from "./localSessions.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("discoverLocalCliSessions", () => {
  it("discovers Claude Code and Codex sessions scoped to the target workspace without reading credentials", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pc-cli-home-"));
    dirs.push(fakeHome);
    const workspace = "/Users/dev/my-app";

    // Claude session fixture
    const claudeDir = join(fakeHome, ".claude", "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "cc-sess-1.jsonl"),
      `${JSON.stringify({ type: "user", cwd: workspace, message: { role: "user", content: "Fix login bug" } })}\n`
    );

    // Codex session fixture (one matching, one different cwd)
    const codexDir = join(fakeHome, ".codex", "sessions", "2026", "12");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-match.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "cx-match", cwd: workspace } }),
        JSON.stringify({ type: "user_message", payload: { message: "Add unit tests" } }),
      ].join("\n")
    );
    writeFileSync(
      join(codexDir, "rollout-other.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "cx-other", cwd: "/other/repo" } })
    );

    const sessions = await discoverLocalCliSessions(workspace, { homeDir: fakeHome });
    expect(sessions.map((s) => `${s.provider}:${s.sessionId}`).sort()).toEqual([
      "claude-code:cc-sess-1",
      "codex:cx-match",
    ]);
    expect(sessions.find((s) => s.sessionId === "cc-sess-1")?.title).toBe("Fix login bug");
    expect(sessions.find((s) => s.sessionId === "cx-match")?.title).toBe("Add unit tests");
  });

  it("discovers sessions across all workspaces and parses agy conversations list", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pc-cli-all-"));
    dirs.push(fakeHome);

    const claudeDir = join(fakeHome, ".claude", "projects", "-other-proj");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "cc-other.jsonl"),
      `${JSON.stringify({ type: "user", cwd: "/other/proj", message: { role: "user", content: "Refactor UI" } })}\n`
    );

    const codexDir = join(fakeHome, ".codex", "sessions", "2026", "12");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-other.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "cx-any", cwd: "/repo/two" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Ship v2" } }),
      ].join("\n")
    );

    const geminiDir = join(fakeHome, ".gemini", "tmp", "hash1", "chats");
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(
      join(geminiDir, "session-gem-1.json"),
      JSON.stringify({
        sessionId: "gem-1",
        cwd: "/repo/three",
        messages: [{ type: "user", content: "Check CSS" }],
      })
    );

    const agyOutput = [
      "Saved conversations: 2 (total 35.8 MB)",
      "",
      "ID                                    SIZE     MODIFIED          STATUS  TITLE",
      "3c587aa5-f234-4b1e-9d04-3a1f8c2b9e41  21.6 MB  2026-12-20 14:30  idle    API cleanup",
      "9b2a4c11-e081-4f3d-a516-2e8c4b7d1a93  14.2 MB  2026-12-27 09:15  active  Fix cache miss",
    ].join("\n");

    const sessions = await discoverLocalCliSessions("/current/ws", {
      homeDir: fakeHome,
      includeAllWorkspaces: true,
      execAgyList: async () => agyOutput,
    });

    expect(sessions.map((s) => `${s.provider}:${s.sessionId}`).sort()).toEqual([
      "antigravity:3c587aa5-f234-4b1e-9d04-3a1f8c2b9e41",
      "antigravity:9b2a4c11-e081-4f3d-a516-2e8c4b7d1a93",
      "claude-code:cc-other",
      "codex:cx-any",
      "gemini-cli:gem-1",
    ]);
    expect(sessions.find((s) => s.sessionId === "cc-other")?.workspace).toBe("/other/proj");
    expect(sessions.find((s) => s.sessionId === "gem-1")?.workspace).toBe("/repo/three");
    expect(
      sessions.find((s) => s.sessionId === "9b2a4c11-e081-4f3d-a516-2e8c4b7d1a93")?.title
    ).toBe("Fix cache miss");
  });
});

describe("readLocalCliSessionMessages", () => {
  it("reads Claude, Codex (with dedup), and Gemini transcripts while skipping Antigravity DB and path traversal", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pc-cli-read-"));
    dirs.push(fakeHome);

    // Claude
    const claudeDir = join(fakeHome, ".claude", "projects", "-ws");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "cc-1.jsonl"),
      [
        JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "meta" } }),
        JSON.stringify({ type: "user", message: { role: "user", content: "Hello Claude" } }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "Hi there!" }] },
        }),
      ].join("\n")
    );

    expect(
      await readLocalCliSessionMessages("claude-code", "cc-1", { homeDir: fakeHome })
    ).toEqual([
      { role: "user", content: "Hello Claude" },
      { role: "assistant", content: "Hi there!" },
    ]);

    // Codex with duplicate event_msg + response_item
    const codexDir = join(fakeHome, ".codex", "sessions", "2026");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-cx-1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "cx-1", cwd: "/ws" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Run tests" } }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests" }] },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "All green" }] },
        }),
      ].join("\n")
    );
    expect(await readLocalCliSessionMessages("codex", "cx-1", { homeDir: fakeHome })).toEqual([
      { role: "user", content: "Run tests" },
      { role: "assistant", content: "All green" },
    ]);

    // Gemini
    const geminiDir = join(fakeHome, ".gemini", "tmp", "h", "chats");
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(
      join(geminiDir, "session-gem-1.json"),
      JSON.stringify({
        sessionId: "gem-1",
        messages: [
          { type: "user", content: "Explain ESM" },
          { type: "gemini", content: "ECMAScript Modules..." },
        ],
      })
    );
    expect(
      await readLocalCliSessionMessages("gemini-cli", "gem-1", { homeDir: fakeHome })
    ).toEqual([
      { role: "user", content: "Explain ESM" },
      { role: "assistant", content: "ECMAScript Modules..." },
    ]);

    // Antigravity private DB never read
    expect(
      await readLocalCliSessionMessages("antigravity", "3c587aa5-f234-4b1e-9d04-3a1f8c2b9e41", {
        homeDir: fakeHome,
      })
    ).toEqual([]);

    // Reject path traversal
    expect(
      await readLocalCliSessionMessages("claude-code", "../secret", { homeDir: fakeHome })
    ).toEqual([]);
  });
});

describe("readLocalCliSessionPage", () => {
  it("paginates Claude JSONL backward across multiple pages with thinking/toolCalls and skips tool_result user lines", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pc-cli-page-"));
    dirs.push(fakeHome);

    const claudeDir = join(fakeHome, ".claude", "projects", "-ws");
    mkdirSync(claudeDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Turn 1 user" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan step 1" },
            { type: "tool_use", name: "Read", input: { file_path: "src/index.ts" } },
          ],
        },
      }),
      // Pure tool_result user record must be skipped
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "huge file body" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Turn 1 done" }] },
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Turn 2 user" } }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Turn 2 done" }] },
      }),
    ];
    writeFileSync(join(claudeDir, "cc-paged.jsonl"), `${lines.join("\n")}\n`);

    const p1 = await readLocalCliSessionPage("claude-code", "cc-paged", {
      homeDir: fakeHome,
      limit: 2,
    });
    expect(p1.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      "user:Turn 2 user",
      "assistant:Turn 2 done",
    ]);
    expect(p1.messages[1].modelUsed).toBeUndefined();
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toMatch(/^b:\d+$/);

    const p2 = await readLocalCliSessionPage("claude-code", "cc-paged", {
      homeDir: fakeHome,
      before: p1.nextCursor,
      limit: 2,
    });
    expect(p2.messages).toHaveLength(2);
    expect(p2.messages[0]).toMatchObject({
      role: "assistant",
      content: "",
      thinking: "plan step 1",
      toolCalls: [{ toolName: "Read", args: { file_path: "src/index.ts" } }],
    });
    expect(p2.messages[1]).toMatchObject({
      role: "assistant",
      content: "Turn 1 done",
      modelUsed: "claude-opus-4-6",
    });
    expect(p2.hasMore).toBe(true);

    const p3 = await readLocalCliSessionPage("claude-code", "cc-paged", {
      homeDir: fakeHome,
      before: p2.nextCursor,
      limit: 2,
    });
    expect(p3.messages.map((m) => `${m.role}:${m.content}`)).toEqual(["user:Turn 1 user"]);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeUndefined();
  });

  it("paginates Gemini messages using index cursor", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pc-cli-gem-page-"));
    dirs.push(fakeHome);

    const geminiDir = join(fakeHome, ".gemini", "tmp", "h", "chats");
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(
      join(geminiDir, "session-gem-p.json"),
      JSON.stringify({
        sessionId: "gem-p",
        messages: [
          { type: "user", content: "u1" },
          { type: "gemini", content: "a1" },
          { type: "user", content: "u2" },
          { type: "gemini", content: "a2" },
        ],
      })
    );

    const p1 = await readLocalCliSessionPage("gemini-cli", "gem-p", {
      homeDir: fakeHome,
      limit: 2,
    });
    expect(p1.messages.map((m) => m.content)).toEqual(["u2", "a2"]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe("i:2");

    const p2 = await readLocalCliSessionPage("gemini-cli", "gem-p", {
      homeDir: fakeHome,
      before: p1.nextCursor,
      limit: 2,
    });
    expect(p2.messages.map((m) => m.content)).toEqual(["u1", "a1"]);
    expect(p2.hasMore).toBe(false);
  });
});

describe("readLocalCliSessionUpdates", () => {
  it("tails newly appended Claude lines, defers unterminated partial writes, and supports syncCursorOnly", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "pc-cli-tail-"));
    dirs.push(fakeHome);

    const claudeDir = join(fakeHome, ".claude", "projects", "-ws");
    mkdirSync(claudeDir, { recursive: true });
    const file = join(claudeDir, "cc-live.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ type: "user", message: { role: "user", content: "initial" } })}\n`
    );

    const initial = await readLocalCliSessionPage("claude-code", "cc-live", {
      homeDir: fakeHome,
      limit: 10,
    });
    expect(initial.tailCursor).toMatch(/^b:\d+$/);

    // No new bytes -> empty update
    const idle = await readLocalCliSessionUpdates("claude-code", "cc-live", {
      homeDir: fakeHome,
      after: initial.tailCursor,
      activeWindowMs: 60_000,
    });
    expect(idle.messages).toEqual([]);
    expect(idle.desktopActive).toBe(true);
    expect(idle.tailCursor).toBe(initial.tailCursor);

    // Append partial unterminated line -> deferred
    const nextLine = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "step 2" }] },
    });
    appendFileSync(file, nextLine.slice(0, 20));
    const partial = await readLocalCliSessionUpdates("claude-code", "cc-live", {
      homeDir: fakeHome,
      after: initial.tailCursor,
    });
    expect(partial.messages).toEqual([]);
    expect(partial.tailCursor).toBe(initial.tailCursor);

    // Finish line with newline -> emitted cleanly
    appendFileSync(file, `${nextLine.slice(20)}\n`);
    const ready = await readLocalCliSessionUpdates("claude-code", "cc-live", {
      homeDir: fakeHome,
      after: partial.tailCursor,
    });
    expect(ready.messages).toEqual([{ role: "assistant", content: "step 2" }]);
    expect(ready.tailCursor).not.toBe(partial.tailCursor);

    // syncCursorOnly skips returning messages and jumps cursor to EOF
    appendFileSync(
      file,
      `${JSON.stringify({ type: "user", message: { role: "user", content: "from phone" } })}\n`
    );
    const synced = await readLocalCliSessionUpdates("claude-code", "cc-live", {
      homeDir: fakeHome,
      after: ready.tailCursor,
      syncCursorOnly: true,
    });
    expect(synced.messages).toEqual([]);
    expect(synced.tailCursor).not.toBe(ready.tailCursor);

    // Antigravity never reads private DB
    const agy = await readLocalCliSessionUpdates("antigravity", "3c587aa5-f234-4b1e-9d04-3a1f8c2b9e41", {
      homeDir: fakeHome,
    });
    expect(agy).toEqual({ messages: [], desktopActive: false });
  });
});
