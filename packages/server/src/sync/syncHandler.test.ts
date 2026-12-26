import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureGitRepo, handleSyncPull, handleSyncFile, handleSyncPush } from "./syncHandler.js";
import { PRE_PUSH_REF } from "./shadowSnapshot.js";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf-8" }).trim();
}

let ws: string;
let sent: any[];
const send = (m: unknown) => sent.push(m);

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "pc-sync-"));
  sent = [];
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

describe("syncHandler", () => {
  it("ensureGitRepo initializes a repo when none exists", async () => {
    expect(existsSync(join(ws, ".git"))).toBe(false);
    await ensureGitRepo(ws);
    expect(existsSync(join(ws, ".git"))).toBe(true);
    // idempotent
    await ensureGitRepo(ws);
    expect(existsSync(join(ws, ".git"))).toBe(true);
  });

  it("handleSyncPull on a fresh (non-git) workspace returns a full manifest", async () => {
    writeFileSync(join(ws, "a.txt"), "v1\n");
    writeFileSync(join(ws, "b.txt"), "v2\n");
    await handleSyncPull(ws, null, send);
    expect(sent).toHaveLength(1);
    const m = sent[0];
    expect(m.type).toBe("sync-manifest");
    expect(m.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(m.snapshot).toMatch(/^[0-9a-f]{64}$/);
    expect(m.full).toBe(true);
    expect(m.parent).toBeNull();
    const byPath = Object.fromEntries(m.files.map((f: any) => [f.path, f.status]));
    expect(byPath["a.txt"]).toBe("A");
    expect(byPath["b.txt"]).toBe("A");
  });

  it("handleSyncPull returns incremental changes since a prior commit", async () => {
    writeFileSync(join(ws, "a.txt"), "v1\n");
    await handleSyncPull(ws, null, send);
    const first = sent[0].commit;

    writeFileSync(join(ws, "a.txt"), "v2\n");
    writeFileSync(join(ws, "c.txt"), "new\n");
    sent = [];
    await handleSyncPull(ws, first, send);
    const m = sent[0];
    expect(m.parent).toBe(first);
    const byPath = Object.fromEntries(m.files.map((f: any) => [f.path, f.status]));
    expect(byPath["a.txt"]).toBe("M");
    expect(byPath["c.txt"]).toBe("A");
    expect(m.full).toBe(false);
    expect(m.files.find((file: any) => file.path === "c.txt").digest).toMatch(/^[0-9a-f]{32}$/);
  });

  it("handleSyncPull falls back to full manifest when sinceCommit is unreachable", async () => {
    writeFileSync(join(ws, "a.txt"), "v1\n");
    await handleSyncPull(ws, "0000000000000000000000000000000000000000", send);
    const m = sent[0];
    expect(m.type).toBe("sync-manifest");
    expect(m.full).toBe(true);
    // 回退为全量:a.txt 记为 A
    expect(m.files.some((f: any) => f.path === "a.txt" && f.status === "A")).toBe(true);
  });

  it("handleSyncFile returns base64 content that round-trips", async () => {
    writeFileSync(join(ws, "a.txt"), "hello sync\n");
    await handleSyncPull(ws, null, send);
    const commit = sent[0].commit;
    sent = [];
    await handleSyncFile(ws, commit, "a.txt", send);
    const m = sent[0];
    expect(m.type).toBe("sync-file-content");
    expect(m.path).toBe("a.txt");
    expect(m.encoding).toBe("base64");
    expect(Buffer.from(m.content, "base64").toString("utf-8")).toBe("hello sync\n");
  });

  it("handleSyncFile reports an error for a missing path", async () => {
    writeFileSync(join(ws, "a.txt"), "x\n");
    await handleSyncPull(ws, null, send);
    const commit = sent[0].commit;
    sent = [];
    await handleSyncFile(ws, commit, "does-not-exist.txt", send);
    const m = sent[0];
    expect(m.type).toBe("sync-file-content");
    expect(m.error).toBeTruthy();
  });

  it("echoes _reqId in sync-manifest and sync-file-content (for relay-mode correlation)", async () => {
    writeFileSync(join(ws, "a.txt"), "x\n");
    await handleSyncPull(ws, null, send, "req-1");
    expect(sent[0]._reqId).toBe("req-1");
    const commit = sent[0].commit;

    sent = [];
    await handleSyncFile(ws, commit, "a.txt", send, "req-2");
    expect(sent[0]._reqId).toBe("req-2");

    // 失败响应也回显
    sent = [];
    await handleSyncFile(ws, commit, "nope.txt", send, "req-3");
    expect(sent[0]._reqId).toBe("req-3");
    expect(sent[0].error).toBeTruthy();
  });

  it("handleSyncPush applies A/M/D changes and saves prior state in refs/pocket-code/pre-push", async () => {
    writeFileSync(join(ws, "a.txt"), "orig-a\n");
    writeFileSync(join(ws, "del.txt"), "to-delete\n");
    await handleSyncPull(ws, null, send);
    const { commit: baseCommit, snapshot: baseSnapshot } = sent[0];
    sent = [];

    await handleSyncPush(
      ws,
      {
        baseCommit,
        baseSnapshot,
        files: [
          {
            path: "a.txt",
            status: "M",
            encoding: "base64",
            content: Buffer.from("updated-a\n").toString("base64"),
          },
          {
            path: "sub/new.txt",
            status: "A",
            encoding: "base64",
            content: Buffer.from("hello-new\n").toString("base64"),
          },
          { path: "del.txt", status: "D" },
        ],
      },
      send,
      "push-1"
    );

    const res = sent[0];
    expect(res).toMatchObject({
      type: "sync-push-result",
      status: "applied",
      prePushRef: PRE_PUSH_REF,
      applied: 2,
      deleted: 1,
      _reqId: "push-1",
    });
    expect(readFileSync(join(ws, "a.txt"), "utf-8")).toBe("updated-a\n");
    expect(readFileSync(join(ws, "sub/new.txt"), "utf-8")).toBe("hello-new\n");
    expect(existsSync(join(ws, "del.txt"))).toBe(false);

    // Prior desktop state is preserved at refs/pocket-code/pre-push.
    const backup = git(ws, "show", `${PRE_PUSH_REF}:a.txt`);
    expect(backup).toBe("orig-a");
    const backupDeleted = git(ws, "show", `${PRE_PUSH_REF}:del.txt`);
    expect(backupDeleted).toBe("to-delete");
  });

  it("handleSyncPush detects overlapping conflicts and supports disjoint merge & force override", async () => {
    writeFileSync(join(ws, "shared.txt"), "base\n");
    writeFileSync(join(ws, "other.txt"), "other-base\n");
    await handleSyncPull(ws, null, send);
    const { commit: baseCommit, snapshot: baseSnapshot } = sent[0];

    // Desktop modifies shared.txt after base.
    writeFileSync(join(ws, "shared.txt"), "desktop-edit\n");
    sent = [];

    // 1. Overlapping push -> conflict, disk untouched.
    await handleSyncPush(
      ws,
      {
        baseCommit,
        baseSnapshot,
        files: [
          {
            path: "shared.txt",
            status: "M",
            encoding: "base64",
            content: Buffer.from("mobile-edit\n").toString("base64"),
          },
        ],
      },
      send,
      "push-conflict"
    );
    expect(sent[0]).toMatchObject({
      type: "sync-push-result",
      status: "conflict",
      conflicts: ["shared.txt"],
      _reqId: "push-conflict",
    });
    expect(readFileSync(join(ws, "shared.txt"), "utf-8")).toBe("desktop-edit\n");

    // 2. Disjoint push on other.txt -> cleanly applied.
    sent = [];
    await handleSyncPush(
      ws,
      {
        baseCommit,
        baseSnapshot,
        files: [
          {
            path: "other.txt",
            status: "M",
            encoding: "base64",
            content: Buffer.from("mobile-other\n").toString("base64"),
          },
        ],
      },
      send,
      "push-disjoint"
    );
    expect(sent[0].status).toBe("applied");
    expect(readFileSync(join(ws, "shared.txt"), "utf-8")).toBe("desktop-edit\n");
    expect(readFileSync(join(ws, "other.txt"), "utf-8")).toBe("mobile-other\n");

    // 3. Force push overrides conflict while still snapshotting desktop state to pre-push.
    sent = [];
    await handleSyncPush(
      ws,
      {
        baseCommit,
        baseSnapshot,
        force: true,
        files: [
          {
            path: "shared.txt",
            status: "M",
            encoding: "base64",
            content: Buffer.from("forced-mobile\n").toString("base64"),
          },
        ],
      },
      send,
      "push-force"
    );
    expect(sent[0].status).toBe("applied");
    expect(readFileSync(join(ws, "shared.txt"), "utf-8")).toBe("forced-mobile\n");
    expect(git(ws, "show", `${PRE_PUSH_REF}:shared.txt`)).toBe("desktop-edit");
  });

  it("handleSyncPush rejects sensitive and traversal paths", async () => {
    for (const badPath of [".git/config", ".git-credentials", "../escape.txt"]) {
      sent = [];
      await handleSyncPush(
        ws,
        {
          files: [
            {
              path: badPath,
              status: "A",
              encoding: "base64",
              content: Buffer.from("bad").toString("base64"),
            },
          ],
        },
        send
      );
      expect(sent[0]).toMatchObject({ type: "sync-push-result", status: "error" });
    }
  });
});
