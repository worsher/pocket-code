import { beforeAll, describe, expect, it } from "vitest";
import { getSession, initDb, saveSession, saveSessionCliSessions } from "./db.js";

beforeAll(async () => {
  await initDb();
});

describe("saveSessionCliSessions", () => {
  it("persists and restores per-adapter CLI session IDs across getSession", () => {
    const sid = `cli-sess-${Date.now()}`;
    saveSession(sid, "u_cli", [{ role: "user", content: "hello" }], "claude-code", "");
    expect(getSession(sid)?.cliSessions).toBeUndefined();

    saveSessionCliSessions(sid, { "claude-code": "cc_123", codex: "cx_456" });
    expect(getSession(sid)?.cliSessions).toEqual({
      "claude-code": "cc_123",
      codex: "cx_456",
    });
  });
});
