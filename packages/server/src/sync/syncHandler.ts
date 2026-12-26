// ── sync 服务端 handler(发送端/开发机侧) ───────────────────
// 把影子快照接成同步协议:sync-pull → 快照+增量清单;sync-file → 文件内容。
// 接收 workspace 路径 + send 回调,与 messageHandler/DB/auth 解耦,便于单测。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdir, rm, writeFile } from "node:fs/promises";
import type { ServerOutboundType } from "@pocket-code/wire";
import {
  isBlockedSyncPath,
  normalizeWorkspaceRelativePath,
} from "@pocket-code/workspace-core";
import { assertWorkspacePathNotSensitive } from "../sensitiveWorkspacePath.js";
import { resolveWorkspaceRealPath } from "../workspaceRealPath.js";
import {
  createPrePushSnapshot,
  createSnapshot,
  changedFiles,
  describeSnapshot,
  readSnapshotFile,
  type ChangedFile,
} from "./shadowSnapshot.js";

const exec = promisify(execFile);

/** 工作区不是 git 仓库时,初始化一个(同步需要 git 做快照)。 */
export async function ensureGitRepo(workspace: string, stateRoot?: string): Promise<void> {
  if (stateRoot) {
    const shadowRepo = join(stateRoot, "shadow-snapshot");
    if (!existsSync(join(shadowRepo, ".git"))) {
      await mkdir(stateRoot, { recursive: true });
      await exec("git", ["init", "-q", shadowRepo]);
    }
    return;
  }
  if (!existsSync(join(workspace, ".git"))) {
    await exec("git", ["init", "-q"], { cwd: workspace });
  }
}

/**
 * 处理 sync-pull:对工作区做影子快照,返回相对 sinceCommit 的增量清单。
 * sinceCommit 不可达(如手机记录的旧 commit 已被清理)时回退为全量。
 */
export async function handleSyncPull(
  workspace: string,
  sinceCommit: string | null,
  send: (msg: ServerOutboundType) => void,
  reqId?: string,
  stateRoot?: string
): Promise<void> {
  await ensureGitRepo(workspace, stateRoot);
  const snap = await createSnapshot(workspace, stateRoot);
  let files: ChangedFile[];
  let full = sinceCommit === null;
  try {
    files = await changedFiles(workspace, sinceCommit, snap.commit, stateRoot);
  } catch {
    // sinceCommit 不可达 → 回退全量
    files = await changedFiles(workspace, null, snap.commit, stateRoot);
    full = true;
  }
  const contentManifest = await describeSnapshot(workspace, snap.commit, stateRoot);
  const metadata = new Map(contentManifest.files.map((file) => [file.path, file]));
  // _reqId 回显:relay 模式下 RelayClient 拆信封会丢 requestId,响应须自带 _reqId 供客户端关联。
  send({
    type: "sync-manifest",
    commit: snap.commit,
    snapshot: contentManifest.snapshot,
    parent: snap.parent,
    full,
    files: files.map((file) => ({ ...file, ...(metadata.get(file.path) ?? {}) })),
    _reqId: reqId,
  } satisfies ServerOutboundType);
}

/** 处理 sync-file:返回某快照里某文件的 base64 内容(失败则带 error)。 */
export async function handleSyncFile(
  workspace: string,
  commit: string,
  path: string,
  send: (msg: ServerOutboundType) => void,
  reqId?: string,
  stateRoot?: string
): Promise<void> {
  try {
    const content = await readSnapshotFile(workspace, commit, path, stateRoot);
    send({
      type: "sync-file-content",
      path,
      encoding: "base64",
      content: content.toString("base64"),
      _reqId: reqId,
    } satisfies ServerOutboundType);
  } catch (err: any) {
    send({
      type: "sync-file-content",
      path,
      error: err?.message ?? "read failed",
      _reqId: reqId,
    } satisfies ServerOutboundType);
  }
}

export interface SyncPushFileInput {
  path: string;
  status: "A" | "M" | "D";
  encoding?: "base64";
  content?: string;
}

export interface SyncPushInput {
  baseCommit?: string | null;
  baseSnapshot?: string | null;
  files: SyncPushFileInput[];
  force?: boolean;
}

/**
 * 处理反向 sync-push：
 * 1. 全量校验路径（禁止越界、symlink 逃逸、敏感凭据及重复路径）；
 * 2. 冲突检测（未指定 force 且 baseSnapshot 漂移时，仅当变更集无交集才允许自动合并）；
 * 3. 落盘前先建立 refs/pocket-code/pre-push 保护性快照；
 * 4. 应用 A/M/D 后重新拍摄影子快照并返回新 commit/snapshot。
 */
export async function handleSyncPush(
  workspace: string,
  input: SyncPushInput,
  send: (msg: ServerOutboundType) => void,
  reqId?: string,
  stateRoot?: string
): Promise<void> {
  try {
    const seen = new Set<string>();
    const validated: Array<{
      path: string;
      absPath: string;
      status: "A" | "M" | "D";
      content?: string;
    }> = [];

    for (const file of input.files) {
      const normalizedPath = normalizeWorkspaceRelativePath(file.path);
      if (normalizedPath === ".") {
        throw new Error(`Invalid sync-push path: ${file.path}`);
      }
      if (seen.has(normalizedPath)) {
        throw new Error(`Duplicate sync-push path: ${normalizedPath}`);
      }
      assertWorkspacePathNotSensitive(normalizedPath);
      if (isBlockedSyncPath(normalizedPath)) {
        throw new Error(`Blocked sync-push path: ${normalizedPath}`);
      }
      if (file.status !== "D" && typeof file.content !== "string") {
        throw new Error(`Missing base64 content for ${normalizedPath}`);
      }
      const absPath = await resolveWorkspaceRealPath(workspace, normalizedPath, {
        allowMissing: true,
      });
      seen.add(normalizedPath);
      validated.push({
        path: normalizedPath,
        absPath,
        status: file.status,
        content: file.content,
      });
    }

    await ensureGitRepo(workspace, stateRoot);
    const currentSnap = await createSnapshot(workspace, stateRoot);
    const currentDesc = await describeSnapshot(workspace, currentSnap.commit, stateRoot);

    if (
      !input.force &&
      input.baseSnapshot &&
      input.baseSnapshot.toLowerCase() !== currentDesc.snapshot.toLowerCase()
    ) {
      const pushedPaths = new Set(validated.map((f) => f.path));
      let conflicts: string[] | null = null;

      if (input.baseCommit) {
        try {
          const desktopDiff = await changedFiles(
            workspace,
            input.baseCommit,
            currentSnap.commit,
            stateRoot
          );
          const overlap = desktopDiff
            .map((entry) => entry.path)
            .filter((p) => pushedPaths.has(p))
            .sort();
          if (overlap.length > 0) {
            conflicts = overlap;
          }
        } catch {
          conflicts = validated.map((f) => f.path).sort();
        }
      } else {
        conflicts = validated.map((f) => f.path).sort();
      }

      if (conflicts && conflicts.length > 0) {
        send({
          type: "sync-push-result",
          status: "conflict",
          commit: currentSnap.commit,
          snapshot: currentDesc.snapshot,
          conflicts,
          _reqId: reqId,
        } satisfies ServerOutboundType);
        return;
      }
    }

    const prePush = await createPrePushSnapshot(workspace, stateRoot);
    let applied = 0;
    let deleted = 0;

    for (const file of validated) {
      if (file.status === "D") {
        await rm(file.absPath, { force: true });
        deleted++;
        continue;
      }
      await mkdir(dirname(file.absPath), { recursive: true });
      await writeFile(file.absPath, Buffer.from(file.content!, "base64"));
      applied++;
    }

    const afterSnap = await createSnapshot(workspace, stateRoot);
    const afterDesc = await describeSnapshot(workspace, afterSnap.commit, stateRoot);

    send({
      type: "sync-push-result",
      status: "applied",
      commit: afterSnap.commit,
      snapshot: afterDesc.snapshot,
      prePushRef: prePush.ref,
      applied,
      deleted,
      _reqId: reqId,
    } satisfies ServerOutboundType);
  } catch (err: any) {
    send({
      type: "sync-push-result",
      status: "error",
      error: err?.message ?? "sync-push failed",
      _reqId: reqId,
    } satisfies ServerOutboundType);
  }
}
