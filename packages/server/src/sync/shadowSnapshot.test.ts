import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSnapshot,
  changedFiles,
  readSnapshotFile,
  describeSnapshot,
  clearSnapshots,
} from "./shadowSnapshot.js";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf-8" }).trim();
}

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "pc-snap-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t.co");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "a.txt"), "v1\n");
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "b.txt"), "nested\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("shadowSnapshot", () => {
  it("captures working-tree changes without polluting branch/HEAD/index/status", async () => {
    // dirty the tree: modify tracked, add untracked, add ignored
    writeFileSync(join(repo, "a.txt"), "modified\n");
    writeFileSync(join(repo, "c.txt"), "new\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "x.js"), "junk\n");

    const headBefore = git(repo, "rev-parse", "HEAD");
    const branchBefore = git(repo, "rev-parse", "refs/heads/main");
    const statusBefore = git(repo, "status", "--porcelain");
    const stagedBefore = git(repo, "diff", "--cached", "--name-only"); // 暂存区内容(应为空)

    const snap = await createSnapshot(repo);
    expect(snap.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(snap.parent).toBeNull();

    // ── zero pollution ──
    expect(git(repo, "rev-parse", "HEAD")).toBe(headBefore);
    expect(git(repo, "rev-parse", "refs/heads/main")).toBe(branchBefore);
    // 工作区状态与暂存区内容均未被快照改变(不依赖 index 文件 mtime,避免 git status 刷新 stat-cache 造成 flaky)
    expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe(stagedBefore);
    // private ref exists
    expect(git(repo, "rev-parse", "refs/pocket-code/worktree")).toBe(snap.commit);

    // ── snapshot tree content (gitignore respected, no stray index/lock) ──
    const tree = git(repo, "ls-tree", "-r", "--name-only", snap.commit).split("\n").sort();
    expect(tree).toEqual([".gitignore", "a.txt", "c.txt", "sub/b.txt"]);
  });

  it("computes incremental changes between two snapshots", async () => {
    const s1 = await createSnapshot(repo);

    writeFileSync(join(repo, "a.txt"), "changed\n"); // modify
    writeFileSync(join(repo, "new.txt"), "added\n"); // add
    rmSync(join(repo, "sub", "b.txt")); // delete
    const s2 = await createSnapshot(repo);

    expect(s2.parent).toBe(s1.commit);

    const changes = await changedFiles(repo, s1.commit, s2.commit);
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c.status]));
    expect(byPath["a.txt"]).toBe("M");
    expect(byPath["new.txt"]).toBe("A");
    expect(byPath["sub/b.txt"]).toBe("D");
    expect(Object.keys(byPath).sort()).toEqual(["a.txt", "new.txt", "sub/b.txt"]);
  });

  it("treats a git-detected rename as D(old)+A(new), no corrupted entries", async () => {
    // rename 检测需要相似度:写入 >=50 行相同内容,保证 git 判定为 rename 而非 add+delete
    const bigContent = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n") + "\n";
    writeFileSync(join(repo, "big-old.txt"), bigContent);
    // 需要先入真实索引/HEAD,"git mv" 才能识别该文件受版本控制(快照用的是独立 GIT_INDEX_FILE)
    git(repo, "add", "big-old.txt");
    git(repo, "commit", "-qm", "add big-old.txt");
    const s1 = await createSnapshot(repo);

    // git mv 触发 rename 检测(工作区文件移动 + git 侧识别相似度)
    git(repo, "mv", "big-old.txt", "big-new.txt");
    const s2 = await createSnapshot(repo);

    // 确认底层 git diff 确实检测到了 rename(验证测试前提有效)
    const rawDiff = git(repo, "diff", "--name-status", s1.commit, s2.commit);
    expect(rawDiff).toMatch(/^R\d+\s/);

    const changes = await changedFiles(repo, s1.commit, s2.commit);
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c.status]));

    expect(byPath["big-old.txt"]).toBe("D");
    expect(byPath["big-new.txt"]).toBe("A");
    expect(Object.keys(byPath).sort()).toEqual(["big-new.txt", "big-old.txt"]);
    expect(changes.length).toBe(2);

    // 无假条目:所有 path 都应真实存在于两快照之一
    const s1Tree = git(repo, "ls-tree", "-r", "--name-only", s1.commit).split("\n");
    const s2Tree = git(repo, "ls-tree", "-r", "--name-only", s2.commit).split("\n");
    for (const c of changes) {
      expect(s1Tree.includes(c.path) || s2Tree.includes(c.path)).toBe(true);
    }
  });

  it("lists all files as added when fromCommit is null", async () => {
    const s1 = await createSnapshot(repo);
    const all = await changedFiles(repo, null, s1.commit);
    expect(all.every((c) => c.status === "A")).toBe(true);
    expect(all.map((c) => c.path).sort()).toEqual([".gitignore", "a.txt", "sub/b.txt"]);
  });

  it("reads a file's content from a snapshot (text + binary-safe)", async () => {
    writeFileSync(join(repo, "a.txt"), "hello snapshot\n");
    const bin = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
    writeFileSync(join(repo, "blob.bin"), bin);
    const snap = await createSnapshot(repo);

    const text = await readSnapshotFile(repo, snap.commit, "a.txt");
    expect(text.toString("utf-8")).toBe("hello snapshot\n");

    const back = await readSnapshotFile(repo, snap.commit, "blob.bin");
    expect(Buffer.compare(back, bin)).toBe(0);
  });

  it("describes a snapshot with stable cross-platform content digests", async () => {
    const snap = await createSnapshot(repo);
    const first = await describeSnapshot(repo, snap.commit);
    const second = await describeSnapshot(repo, snap.commit);

    expect(first).toEqual(second);
    expect(first.snapshot).toMatch(/^[0-9a-f]{64}$/);
    expect(first.files.find((file) => file.path === "a.txt")).toMatchObject({
      size: 3,
      digest: "4f98f59e877ecb84ff75ef0fab45bac5",
    });
  });

  it("describeSnapshot handles empty trees, binary payloads with NUL/LF, and excludes sensitive paths", async () => {
    const { createHash } = await import("node:crypto");
    const emptyRepo = mkdtempSync(join(tmpdir(), "pc-empty-"));
    try {
      git(emptyRepo, "init", "-q", "-b", "main");
      const emptySnap = await createSnapshot(emptyRepo);
      const emptyManifest = await describeSnapshot(emptyRepo, emptySnap.commit);
      expect(emptyManifest.files).toEqual([]);
      expect(emptyManifest.snapshot).toBe(createHash("sha256").update("[]").digest("hex"));
    } finally {
      rmSync(emptyRepo, { recursive: true, force: true });
    }

    const bin = Buffer.from([0x00, 0x0a, 0x0d, 0x00, 0xff, 0xfe, 0x0a]);
    writeFileSync(join(repo, "raw.bin"), bin);
    writeFileSync(join(repo, "multi line.txt"), "line1\nline2\nline3");
    writeFileSync(join(repo, ".git-credentials"), "https://user:secret@example.com\n");
    git(repo, "add", "-f", "raw.bin", "multi line.txt", ".git-credentials");
    git(repo, "commit", "-qm", "with binary and sensitive");
    const headWithSensitive = git(repo, "rev-parse", "HEAD");
    rmSync(join(repo, ".git-credentials"));

    const manifest = await describeSnapshot(repo, headWithSensitive);
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toContain("raw.bin");
    expect(paths).toContain("multi line.txt");
    expect(paths).not.toContain(".git-credentials");
    expect(manifest.files.find((f) => f.path === "raw.bin")).toEqual({
      path: "raw.bin",
      size: bin.byteLength,
      digest: createHash("md5").update(bin).digest("hex"),
    });
    expect(manifest.files.find((f) => f.path === "multi line.txt")).toEqual({
      path: "multi line.txt",
      size: Buffer.byteLength("line1\nline2\nline3"),
      digest: createHash("md5").update("line1\nline2\nline3").digest("hex"),
    });
  });

  it("clearSnapshots removes the private ref and leaves the repo pristine", async () => {
    await createSnapshot(repo);
    expect(git(repo, "rev-parse", "refs/pocket-code/worktree")).toMatch(/^[0-9a-f]{40}$/);
    await clearSnapshots(repo);
    // ref gone
    const refs = git(repo, "for-each-ref", "refs/pocket-code/");
    expect(refs).toBe("");
    // branch/HEAD untouched
    expect(git(repo, "rev-parse", "HEAD")).toMatch(/^[0-9a-f]{40}$/);
  });

  it("works on a repo with NO user.name/email configured (injects identity)", async () => {
    // 新建一个完全未配置身份的仓库
    const bare = mkdtempSync(join(tmpdir(), "pc-noid-"));
    try {
      git(bare, "init", "-q", "-b", "main");
      writeFileSync(join(bare, "f.txt"), "hi\n");
      // 注意:不设置 user.email / user.name
      const snap = await createSnapshot(bare);
      expect(snap.commit).toMatch(/^[0-9a-f]{40}$/);
      const tree = git(bare, "ls-tree", "-r", "--name-only", snap.commit);
      expect(tree).toBe("f.txt");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("excludes node_modules/dist by default even when the repo has NO .gitignore", async () => {
    // 全新 git 仓库,没有 .gitignore(模拟 ensureGitRepo 后的工作区)
    const fresh = mkdtempSync(join(tmpdir(), "pc-nm-"));
    try {
      git(fresh, "init", "-q", "-b", "main");
      writeFileSync(join(fresh, "src.ts"), "code\n");
      mkdirSync(join(fresh, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(fresh, "node_modules", "pkg", "index.js"), "junk\n");
      mkdirSync(join(fresh, "dist"));
      writeFileSync(join(fresh, "dist", "out.js"), "built\n");
      writeFileSync(join(fresh, "app.log"), "log\n");

      const snap = await createSnapshot(fresh);
      const files = git(fresh, "ls-tree", "-r", "--name-only", snap.commit).split("\n");
      expect(files).toContain("src.ts");
      expect(files.some((f) => f.startsWith("node_modules/"))).toBe(false);
      expect(files.some((f) => f.startsWith("dist/"))).toBe(false);
      expect(files).not.toContain("app.log");
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("orphans a legacy sensitive history and hard-rejects old snapshot reads", async () => {
    writeFileSync(join(repo, ".git-credentials"), "https://user:sentinel@example.com\n");
    git(repo, "add", "-f", ".git-credentials");
    git(repo, "commit", "-qm", "legacy sensitive snapshot");
    const legacyCommit = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "refs/pocket-code/worktree", legacyCommit);
    rmSync(join(repo, ".git-credentials"));

    const sanitized = await createSnapshot(repo);
    expect(sanitized.parent).toBeNull();
    expect(git(repo, "rev-list", "--count", sanitized.commit)).toBe("1");
    expect(git(repo, "ls-tree", "-r", "--name-only", sanitized.commit)).not.toContain(
      ".git-credentials"
    );
    await expect(readSnapshotFile(repo, legacyCommit, ".git-credentials")).rejects.toThrow(
      "Sensitive workspace path"
    );
  });
});
