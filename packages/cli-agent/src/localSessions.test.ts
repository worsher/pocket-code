import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLocalCliSessions } from "./localSessions.js";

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
      `${JSON.stringify({ type: "user", message: { role: "user", content: "Fix login bug" } })}\n`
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
});
