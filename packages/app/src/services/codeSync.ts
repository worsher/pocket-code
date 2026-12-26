// ── 代码同步·手机侧编排(拉取/反向推送影子快照) ──────────────
// 从开发机拉取影子快照增量到手机本地工作区,或通过共享 SyncFsAdapter
// 把手机本地 Geek 改动反向 sync-push 回开发机(带 refs/pocket-code/pre-push 保护)。

import { Directory } from "expo-file-system";
import { ServerConnection } from "@pocket-code/client-core";
import {
  applySyncPullToFs,
  base64ToBytes,
  bytesToBase64,
  collectSyncPushChanges,
  isBlockedSyncPath,
  SYNC_IGNORED_DIRECTORIES,
  type SyncFsAdapter,
  type SyncFsFileEntry,
  type WorkspaceHandle,
} from "@pocket-code/workspace-core";
import type { SyncPushResultMsgType } from "@pocket-code/wire";
import { updateSettings, type AppSettings } from "../store/settings";
import type { ProjectSyncEdge, RemoteReplicaCatalogEntry } from "../store/projectCatalog";
import {
  deleteLocalFile,
  getMobileWorkspaceRoot,
  readLocalFileBase64,
  writeLocalFileBase64,
  type MobileWorkspaceTarget,
} from "./localFileSystem";
import {
  pullMobileReplicaTransaction,
  type MobileSyncFileContent as SyncFileContent,
  type MobileSyncManifest as SyncManifest,
} from "./mobileSyncTransaction";
import { recordWorkspaceMetric } from "./workspaceTelemetry";

export type { SyncFileContent, SyncManifest };

export interface PullDeps {
  /** 发送 sync-pull,等待 sync-manifest。 */
  requestSyncPull: (sinceCommit?: string) => Promise<SyncManifest>;
  /** 发送 sync-file,等待 sync-file-content。 */
  requestSyncFile: (commit: string, path: string) => Promise<SyncFileContent>;
  /** 当前项目 id(决定写入哪个工作区);default/空→共享工作区。 */
  projectId?: string;
  workspaceHandle: WorkspaceHandle;
  remoteReplica: RemoteReplicaCatalogEntry;
  edge?: ProjectSyncEdge;
  legacyRemoteRef?: string | null;
  persistEdge(edge: ProjectSyncEdge): Promise<void>;
  forceRemote?: boolean;
  conflictResolution?: "keep-local" | "keep-remote" | "save-copy";
  onProgress?: (msg: string) => void;
}

export interface PullResult {
  success: boolean;
  /** 本次同步到的快照 commit(成功时);供持久化为下次的 sinceCommit。 */
  commit?: string;
  applied: number;
  deleted: number;
  failed: string[];
  error?: string;
  conflict?: ProjectSyncEdge["conflict"];
  edge?: ProjectSyncEdge;
}

/**
 * 从开发机拉取代码到手机本地工作区(带持久化事务日志与冲突检测)。
 */
export async function pullFromDevMachine(deps: PullDeps): Promise<PullResult> {
  try {
    return await pullMobileReplicaTransaction(deps);
  } catch (err: any) {
    await recordWorkspaceMetric("sync-failed").catch(() => undefined);
    return {
      success: false,
      applied: 0,
      deleted: 0,
      failed: [],
      error: err?.message ?? "sync failed",
    };
  }
}

/**
 * 基于 expo-file-system 实现共享 SyncFsAdapter(复用 native 路径越界校验)。
 */
export function createExpoSyncFsAdapter(target: MobileWorkspaceTarget): SyncFsAdapter {
  const rootUri = getMobileWorkspaceRoot(target);
  return {
    async listFiles(): Promise<string[]> {
      const root = new Directory(rootUri);
      if (!root.exists) return [];
      const collected: string[] = [];
      const walk = (dir: Directory, prefix: string): void => {
        for (const entry of dir.list()) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry instanceof Directory) {
            if (!SYNC_IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) {
              walk(entry, rel);
            }
            continue;
          }
          if (!isBlockedSyncPath(rel)) {
            collected.push(rel);
          }
        }
      };
      walk(root, "");
      return collected.sort();
    },
    async readFileBytes(relPath: string): Promise<Uint8Array | null> {
      const res = await readLocalFileBase64(relPath, target);
      if (!res.success || typeof res.content !== "string") return null;
      return base64ToBytes(res.content);
    },
    async writeFileBytes(relPath: string, data: Uint8Array): Promise<void> {
      const res = await writeLocalFileBase64(relPath, bytesToBase64(data), target);
      if (!res.success) throw new Error(res.error ?? `Unable to write ${relPath}`);
    },
    async deleteFile(relPath: string): Promise<void> {
      const res = await deleteLocalFile(relPath, target);
      if (!res.success) throw new Error(res.error ?? `Unable to delete ${relPath}`);
    },
  };
}

/**
 * 替代旧版逐文件 list/read 的 workspaceSync.ts：通过临时 ServerConnection
 * 走影子快照 sync-pull + sync-file 校验拉取到手机本地工作区。
 */
export async function pullRemoteShadowSnapshot(
  settings: AppSettings,
  projectId: string,
  localWorkspaceTarget: MobileWorkspaceTarget,
  onProgress?: (message: string) => void
): Promise<{
  success: boolean;
  fileCount?: number;
  deleted?: number;
  commit?: string;
  error?: string;
}> {
  const hasRelay = Boolean(
    settings.relayToken && settings.relayMachineId && settings.relayServerUrl
  );
  const hasCloud = Boolean(settings.cloudServerUrl);
  const hasTool = Boolean(settings.toolServerUrl);
  if (!hasRelay && !hasCloud && !hasTool) {
    return { success: false, error: "没有可用的远程服务器配置" };
  }

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const timer = setTimeout(() => rejectReady(new Error("会话初始化超时")), 15_000);
  const conn = new ServerConnection(
    {
      getServerUrl: () =>
        hasRelay
          ? settings.relayServerUrl
          : hasCloud
            ? settings.cloudServerUrl
            : settings.toolServerUrl,
      isRelayMode: () => hasRelay,
      getRelayOptions: () => ({
        machineId: settings.relayMachineId || "",
        deviceId: settings.deviceId || `sync_${Date.now()}`,
        token: settings.relayToken,
      }),
      getAuthToken: () => settings.authToken,
      getDeviceId: () => settings.deviceId || `sync_${Date.now()}`,
      buildInitPayload: () => ({
        projectId,
        model: settings.defaultModel || "deepseek-v4-flash",
      }),
      isRelayPaired: () => hasRelay,
      onTokenPersist: (token, machineId) => {
        void updateSettings({ relayToken: token, relayMachineId: machineId });
      },
    },
    {
      onAgentEvent: () => {},
      onAuth: (token) => {
        void updateSettings({ authToken: token });
      },
      onSession: () => {},
      onSessionReady: () => {
        clearTimeout(timer);
        resolveReady();
      },
      onConnected: () => {
        onProgress?.("正在建立同步会话...");
      },
      onDisconnected: () => {},
      onAuthError: (msg) => {
        clearTimeout(timer);
        rejectReady(new Error(msg));
      },
      onFileChanged: () => {},
    }
  );

  try {
    onProgress?.(hasRelay ? "正在通过 Relay 连接到远程..." : "正在连接到远程服务器...");
    conn.connect();
    await readyPromise;

    onProgress?.("正在获取远端影子快照...");
    const manifest = (await conn.syncPull()) as SyncManifest;
    const adapter = createExpoSyncFsAdapter(localWorkspaceTarget);
    const applied = await applySyncPullToFs(
      adapter,
      manifest,
      (commit, path) => conn.syncFile(commit, path),
      onProgress
    );
    return {
      success: true,
      fileCount: applied.applied,
      deleted: applied.deleted,
      commit: manifest.commit,
    };
  } catch (err: any) {
    return { success: false, error: err?.message ?? "影子快照同步失败" };
  } finally {
    clearTimeout(timer);
    conn.disconnect();
  }
}

/**
 * 通过共享 SyncFsAdapter 收集手机本地 Geek 模式改动并反向推送到开发机。
 */
export async function pushToDevMachine(deps: {
  target: MobileWorkspaceTarget;
  baselineFiles: SyncFsFileEntry[];
  baseCommit?: string;
  baseSnapshot?: string;
  force?: boolean;
  requestSyncPush: ServerConnection["syncPush"];
}): Promise<SyncPushResultMsgType> {
  const adapter = createExpoSyncFsAdapter(deps.target);
  const { changes } = await collectSyncPushChanges(adapter, deps.baselineFiles);
  return deps.requestSyncPush({
    baseCommit: deps.baseCommit,
    baseSnapshot: deps.baseSnapshot,
    files: changes,
    force: deps.force,
  });
}
