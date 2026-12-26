// ── git 影子快照(发送端/开发机侧) ──────────────────────────
// 把工作区状态快照到私有 ref refs/pocket-code/worktree,绝不触碰用户的
// 分支/HEAD/暂存区。用独立 GIT_INDEX_FILE(置于 .git/pocket-code/ 下)隔离
// 暂存,故同步是"工作区版 Dropbox",用户 git 历史保持纯净。
// 详见 spec 第 4 节。

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  assertWorkspacePathNotSensitive,
  isSensitiveWorkspacePath,
  SENSITIVE_GIT_EXCLUDES,
} from "../sensitiveWorkspacePath.js";

const exec = promisify(execFile);
const SNAP_REF = "refs/pocket-code/worktree";
export const PRE_PUSH_REF = "refs/pocket-code/pre-push";
const MAX_BUFFER = 256 * 1024 * 1024;

// 同步默认忽略:即使工作区没有 .gitignore(如 ensureGitRepo 后的 git init 仓库),
// 也不把 node_modules/dist 等重目录拉进快照,否则 manifest 会有上千文件导致同步卡死。
// 写入 .git/info/exclude(不碰用户 .gitignore,二者叠加生效)。
const DEFAULT_EXCLUDES = [
  "node_modules/",
  ".git/",
  "dist/",
  "build/",
  ".next/",
  ".nuxt/",
  ".cache/",
  ".expo/",
  ".turbo/",
  "coverage/",
  "__pycache__/",
  ".venv/",
  "venv/",
  "*.log",
  ".DS_Store",
  ...SENSITIVE_GIT_EXCLUDES,
];
const EXCLUDE_MARKER = "# pocket-code shadow-snapshot defaults v2";

function shadowGitDir(repoDir: string, stateRoot?: string): string {
  return stateRoot ? join(stateRoot, "shadow-snapshot", ".git") : join(repoDir, ".git");
}

function gitArgs(repoDir: string, args: string[], stateRoot?: string): string[] {
  return stateRoot
    ? [`--git-dir=${shadowGitDir(repoDir, stateRoot)}`, `--work-tree=${repoDir}`, ...args]
    : args;
}

/** 幂等地把默认忽略写入 .git/info/exclude(保留用户已有内容)。 */
async function ensureDefaultExcludes(repoDir: string, stateRoot?: string): Promise<void> {
  const infoDir = join(shadowGitDir(repoDir, stateRoot), "info");
  await mkdir(infoDir, { recursive: true });
  const excludePath = join(infoDir, "exclude");
  let current = "";
  try {
    current = await readFile(excludePath, "utf-8");
  } catch {
    /* 文件不存在,首次写入 */
  }
  if (current.includes(EXCLUDE_MARKER)) return; // 已注入,避免重复追加
  const block = `\n${EXCLUDE_MARKER}\n${DEFAULT_EXCLUDES.join("\n")}\n`;
  await writeFile(excludePath, current + block, "utf-8");
}

// commit-tree 需要提交者身份;注入固定身份,使其在未配 user.name/email 的工作区也能工作。
const IDENTITY_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "Pocket Code",
  GIT_AUTHOR_EMAIL: "pocket@local",
  GIT_COMMITTER_NAME: "Pocket Code",
  GIT_COMMITTER_EMAIL: "pocket@local",
};

async function git(
  repoDir: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  stateRoot?: string
): Promise<string> {
  const { stdout } = await exec("git", gitArgs(repoDir, args, stateRoot), {
    cwd: repoDir,
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: MAX_BUFFER,
  });
  return stdout;
}

async function tryGit(repoDir: string, args: string[], stateRoot?: string): Promise<string | null> {
  try {
    return (await git(repoDir, args, undefined, stateRoot)).trim();
  } catch {
    return null;
  }
}

async function snapshotHistoryContainsSensitivePaths(
  repoDir: string,
  commit: string,
  stateRoot?: string
): Promise<boolean> {
  const output = await git(
    repoDir,
    ["log", "--format=", "--name-only", "-z", commit],
    undefined,
    stateRoot
  );
  return output
    .split("\0")
    .map((path) => path.replace(/^\n+|\n+$/g, ""))
    .filter(Boolean)
    .some(isSensitiveWorkspacePath);
}

export interface SnapshotResult {
  /** 新快照 commit sha */
  commit: string;
  /** 上一快照 sha(增量基准);首次为 null */
  parent: string | null;
}

export type ChangeStatus = "A" | "M" | "D";
export interface ChangedFile {
  path: string;
  status: ChangeStatus;
}

export interface SnapshotManifestFile {
  path: string;
  size: number;
  /** Lower-case MD5 used only for transfer integrity, never for security. */
  digest: string;
}

export interface SnapshotContentManifest {
  snapshot: string;
  files: SnapshotManifestFile[];
}

async function createSnapshotAtRef(
  repoDir: string,
  ref: string,
  message: string,
  stateRoot?: string
): Promise<SnapshotResult> {
  await ensureDefaultExcludes(repoDir, stateRoot);
  const snapDir = join(shadowGitDir(repoDir, stateRoot), "pocket-code");
  await mkdir(snapDir, { recursive: true });
  const snapIdx = join(snapDir, "snapidx");
  // 必须指向不存在的索引(git 自建新索引);清掉可能残留的索引与锁
  await rm(snapIdx, { force: true });
  await rm(`${snapIdx}.lock`, { force: true });
  const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: snapIdx };

  try {
    await git(repoDir, ["add", "-A"], env, stateRoot);
    const tree = (await git(repoDir, ["write-tree"], env, stateRoot)).trim();
    let parent = await tryGit(repoDir, ["rev-parse", "--verify", "-q", ref], stateRoot);
    // A pre-v2 private ref may still point at a plaintext credential.  Make the
    // next ref an orphan instead of keeping the sensitive commit reachable as
    // an ancestor.  sync-file independently enforces the path policy too.
    if (parent && (await snapshotHistoryContainsSensitivePaths(repoDir, parent, stateRoot))) {
      parent = null;
    }
    const commitArgs = ["commit-tree", tree];
    if (parent) commitArgs.push("-p", parent);
    commitArgs.push("-m", message);
    const commit = (await git(repoDir, commitArgs, IDENTITY_ENV, stateRoot)).trim();
    await git(repoDir, ["update-ref", ref, commit], undefined, stateRoot);
    return { commit, parent: parent || null };
  } finally {
    await rm(snapIdx, { force: true });
    await rm(`${snapIdx}.lock`, { force: true });
  }
}

/**
 * 对 repoDir 的当前工作区做零污染快照,提交到 refs/pocket-code/worktree。
 * 捕获已跟踪改动 + 未跟踪非忽略文件;遵守 .gitignore。
 */
export async function createSnapshot(repoDir: string, stateRoot?: string): Promise<SnapshotResult> {
  return createSnapshotAtRef(repoDir, SNAP_REF, "pocket snapshot", stateRoot);
}

/**
 * 在反向 sync-push 写入磁盘前，对开发机当前工作区建立保护性快照
 * refs/pocket-code/pre-push，便于随时无损回滚。
 */
export async function createPrePushSnapshot(
  repoDir: string,
  stateRoot?: string
): Promise<{ ref: string; commit: string; parent: string | null }> {
  const res = await createSnapshotAtRef(
    repoDir,
    PRE_PUSH_REF,
    "pocket pre-push backup snapshot",
    stateRoot
  );
  return { ref: PRE_PUSH_REF, ...res };
}

/**
 * 两快照间的增删改。fromCommit 为 null 时,返回 toCommit 全量文件(均记为 "A")。
 */
export async function changedFiles(
  repoDir: string,
  fromCommit: string | null,
  toCommit: string,
  stateRoot?: string
): Promise<ChangedFile[]> {
  if (!fromCommit) {
    const out = await git(
      repoDir,
      ["ls-tree", "-r", "--name-only", toCommit],
      undefined,
      stateRoot
    );
    return out
      .split("\n")
      .filter(Boolean)
      .filter((path) => !isSensitiveWorkspacePath(path))
      .map((path) => ({ path, status: "A" as const }));
  }
  // -z: NUL 分隔,稳健处理含空格/特殊字符的路径。
  // --no-renames: 现代 git 默认对 --name-status 开启 rename/copy 检测,R<score>/C<score>
  // 记录在 -z 格式下是三段(status\0oldpath\0newpath),会破坏下面按二元组消费的解析循环。
  // 关掉后 rename 恒被拆成 D+A 两条两段式记录,与手机端按 A/M/D 三态 apply 的语义天然等价。
  const out = await git(
    repoDir,
    ["diff", "--name-status", "-z", "--no-renames", fromCommit, toCommit],
    undefined,
    stateRoot
  );
  const parts = out.split("\0").filter(Boolean);
  const result: ChangedFile[] = [];
  // 格式: <status>\0<path>\0<status>\0<path>...
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i];
    const path = parts[i + 1];
    if (isSensitiveWorkspacePath(path)) continue;
    let status: ChangeStatus;
    if (code.startsWith("A")) {
      status = "A";
    } else if (code.startsWith("D")) {
      status = "D";
    } else if (code.startsWith("M")) {
      status = "M";
    } else {
      // 防御未来 git 行为变化(如 T 类型变更等未知状态码):跳过而非静默错位。
      console.warn(`changedFiles: 未知的 git diff 状态码 "${code}",已跳过 path="${path}"`);
      continue;
    }
    result.push({ path, status });
  }
  return result;
}

/** 读取某快照里某文件的内容(二进制安全)。 */
export async function readSnapshotFile(
  repoDir: string,
  commit: string,
  relPath: string,
  stateRoot?: string
): Promise<Buffer> {
  assertWorkspacePathNotSensitive(relPath);
  const { stdout } = await exec(
    "git",
    gitArgs(repoDir, ["show", `${commit}:${relPath}`], stateRoot),
    {
      cwd: repoDir,
      encoding: "buffer",
      maxBuffer: MAX_BUFFER,
    }
  );
  return stdout as Buffer;
}

/**
 * Reads multiple git objects in a single `git cat-file --batch` invocation.
 */
async function readGitBlobsBatch(
  repoDir: string,
  objectIds: string[],
  stateRoot?: string
): Promise<Buffer[]> {
  if (objectIds.length === 0) return [];
  const stdout = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("git", gitArgs(repoDir, ["cat-file", "--batch"], stateRoot), {
      cwd: repoDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", fail);
    child.stdin.on("error", () => {
      // Child may exit early and close stdin; close handler reports the real error.
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString("utf-8").trim();
        reject(new Error(stderr || `git cat-file --batch exited with code ${code}`));
        return;
      }
      resolve(Buffer.concat(outChunks));
    });
    child.stdin.end(`${objectIds.join("\n")}\n`);
  });

  const blobs: Buffer[] = [];
  let offset = 0;
  for (const oid of objectIds) {
    const nl = stdout.indexOf(0x0a, offset);
    if (nl === -1) {
      throw new Error(`Malformed git cat-file --batch header for ${oid}`);
    }
    const header = stdout.subarray(offset, nl).toString("utf-8");
    const parts = header.split(" ");
    if (parts.length !== 3 || parts[1] !== "blob") {
      throw new Error(`Unexpected git cat-file --batch response for ${oid}: ${header}`);
    }
    const size = parseInt(parts[2], 10);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`Invalid blob size in git cat-file --batch response for ${oid}: ${header}`);
    }
    const contentStart = nl + 1;
    const contentEnd = contentStart + size;
    if (contentEnd > stdout.byteLength) {
      throw new Error(`Truncated blob payload in git cat-file --batch response for ${oid}`);
    }
    blobs.push(stdout.subarray(contentStart, contentEnd));
    offset = contentEnd + (stdout[contentEnd] === 0x0a ? 1 : 0);
  }
  return blobs;
}

/**
 * Builds a platform-neutral content snapshot for replica comparison. Git commit
 * IDs cannot be recomputed by the mobile filesystem, so synchronization uses a
 * sorted path/size/MD5 manifest and hashes that manifest with SHA-256.
 */
export async function describeSnapshot(
  repoDir: string,
  commit: string,
  stateRoot?: string
): Promise<SnapshotContentManifest> {
  const output = await git(repoDir, ["ls-tree", "-r", "-z", commit], undefined, stateRoot);
  const entries: Array<{ path: string; object: string }> = [];
  for (const record of output.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const path = record.slice(tabIdx + 1);
    if (meta[1] !== "blob" || !meta[2]) continue;
    if (isSensitiveWorkspacePath(path)) continue;
    entries.push({ path, object: meta[2] });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (entries.length === 0) {
    return {
      snapshot: createHash("sha256").update("[]").digest("hex"),
      files: [],
    };
  }
  const blobs = await readGitBlobsBatch(
    repoDir,
    entries.map((entry) => entry.object),
    stateRoot
  );
  const files: SnapshotManifestFile[] = entries.map((entry, idx) => {
    const content = blobs[idx];
    return {
      path: entry.path,
      size: content.byteLength,
      digest: createHash("md5").update(content).digest("hex"),
    };
  });
  return {
    snapshot: createHash("sha256").update(JSON.stringify(files)).digest("hex"),
    files,
  };
}

/** 删除私有快照 ref(清理同步痕迹,不影响用户分支)。 */
export async function clearSnapshots(repoDir: string, stateRoot?: string): Promise<void> {
  await tryGit(repoDir, ["update-ref", "-d", SNAP_REF], stateRoot);
}
