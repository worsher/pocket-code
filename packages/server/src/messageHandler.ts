// ── Message Handler ───────────────────────────────────────
// Transport-agnostic message processing logic extracted from index.ts.
// Used by both the direct WebSocket server (index.ts) and the relay daemon.

import { createSession, runAgent, type AgentSession } from "./agent.js";
import { ApprovalCoordinator, defaultApprovalMode } from "./approvalCoordinator.js";
import {
  discoverLocalCliSessions,
  readLocalCliSessionPage,
  readLocalCliSessionUpdates,
  type ImportedCliMessage,
} from "./cli/index.js";
import { getServerV2Root, getWorkspaceHandle, getWorkspaceRoot } from "./tools.js";
import { buildToolRegistry } from "@pocket-code/agent-core";
import { createNodeBackend } from "./nodeBackend.js";
import {
  cleanupLegacyWorkspaceCredentials,
  migrateLegacyGitCredentials,
} from "./gitCredentials.js";
import {
  GitCredentialVaultError,
  getGitCredentialVault,
  normalizeGitCredentialProfile,
  type GitCredentialProfile,
} from "./gitCredentialVault.js";
import {
  atomicCloneGitRepository,
  redactSensitiveText,
  runGitWorkspaceOperation,
  testGitCredential,
  toGitRpcError,
  type GitRpcErrorShape,
} from "./gitRemote.js";
import { assertWorkspacePathNotSensitive } from "./sensitiveWorkspacePath.js";
import { verifyToken, registerAnonymous, type AuthPayload } from "./auth.js";
import { isDockerEnabled, getContainer } from "./docker.js";
import {
  initDb,
  listUserSessions,
  deleteSession,
  claimTurnJournal,
  completeTurnJournal,
  saveSession,
  saveSessionGoal,
  saveSessionCliSessions,
  getWorkspaceAuthorityId,
  getWorkspaceProject,
  deleteWorkspaceProject,
  listWorkspaceProjects,
  updateWorkspaceProjectDisplayName,
  releaseWorkspaceProjectWriter,
  isWorkspaceSessionGenerationCurrent,
  ensureWorkspaceProject,
  commitGitWorkspaceImport,
  type WorkspaceImportSourceRecord,
} from "./db.js";
import { createHash, randomUUID } from "node:crypto";
import { createGoal, goalUpdatedEvent, clearedEvent, type GoalState } from "./goal/types.js";
import { runGoalDriver } from "./goal/driver.js";
import { checkQuota, incrementUsage, getUserQuota } from "./resourceLimits.js";
import {
  WsMessage,
  type AgentEventType,
  type ServerOutboundType,
  type WorkspaceReplicaKindType,
  type WorkspaceSessionScopeType,
} from "@pocket-code/wire";
import { handleSyncPull, handleSyncFile, handleSyncPush } from "./sync/syncHandler.js";
import { bindLinkedDirectory, inspectLinkedDirectorySource } from "./linkedImport.js";
import { deleteSessionStream, getSessionStream, type SessionEventStream } from "./eventBuffer.js";
import { mkdir, rm, stat } from "fs/promises";
import { join } from "path";
import {
  deriveSourceIdentity,
  getManagedWorkspaceRelativeRoots,
  isUuid,
} from "@pocket-code/workspace-core";
import { getServerWorkspaceFeatureFlags } from "./workspaceFeatureFlags.js";
import {
  cleanupLegacyServerWorkspace,
  migrateLegacyServerWorkspace,
} from "./workspaceMigration.js";

const VALID_CLI_PROVIDERS = new Set(["claude-code", "codex", "gemini-cli", "antigravity"]);

type BoundCliProvider = "claude-code" | "codex" | "gemini-cli" | "antigravity";

function pickBoundCliSession(target: {
  modelKey?: string;
  cliSessions?: Record<string, string>;
}): { provider: BoundCliProvider; cliSessionId: string } | null {
  const map = target.cliSessions;
  if (!map) return null;
  if (target.modelKey && VALID_CLI_PROVIDERS.has(target.modelKey) && map[target.modelKey]) {
    return {
      provider: target.modelKey as BoundCliProvider,
      cliSessionId: map[target.modelKey],
    };
  }
  for (const [k, v] of Object.entries(map)) {
    if (VALID_CLI_PROVIDERS.has(k) && typeof v === "string" && v) {
      return { provider: k as BoundCliProvider, cliSessionId: v };
    }
  }
  return null;
}

function extractCoreTextMessages(messages: unknown[], limit = 40): ImportedCliMessage[] {
  const out: ImportedCliMessage[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as { role?: unknown; content?: unknown };
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter(
          (b): b is { type?: string; text: string } =>
            Boolean(b) &&
            typeof b === "object" &&
            (b as { type?: string }).type === "text" &&
            typeof (b as { text?: unknown }).text === "string"
        )
        .map((b) => b.text)
        .join("\n");
    }
    const trimmed = text.trim();
    if (!trimmed) continue;
    out.push({ role: msg.role, content: trimmed });
  }
  return out.slice(-limit);
}

// Shared session store — the same Map is used for all handlers
const sessions = new Map<string, AgentSession>();

// Every transport gets its own MessageHandler, but all handlers can bind the same
// session after reconnect. Keep the turn lane module-global so two sockets cannot
// mutate one AgentSession concurrently.
const sessionTurnTails = new Map<string, Promise<void>>();
const pendingSessionCreates = new Map<string, Promise<AgentSession>>();
// A handler can retain the shared AgentSession after another connection deletes
// it. Mark the shared object so every stale handler rejects its next operation.
const invalidatedSessions = new WeakSet<AgentSession>();

function hashMessageTurnRequest(message: {
  content: string;
  model?: string;
  customPrompt?: string;
  rewindTo?: number;
  images?: Array<{ base64: string; mimeType: string }>;
}): string {
  // Tagged option tuples distinguish an omitted setting (keep session value)
  // from an explicitly supplied empty/zero value. The schema has already
  // stripped unknown keys and normalised null to undefined at this point.
  const optional = <T>(value: T | undefined): [0] | [1, T] =>
    value === undefined ? [0] : [1, value];
  const canonical = [
    "message-turn-v1",
    message.content,
    optional(message.model),
    optional(message.customPrompt),
    optional(message.rewindTo),
    optional(message.images),
  ];
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

async function runInSessionTurnLane<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = sessionTurnTails.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const slot = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => slot);
  sessionTurnTails.set(sessionId, tail);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (sessionTurnTails.get(sessionId) === tail) sessionTurnTails.delete(sessionId);
  }
}

function getOrCreateSharedSession(
  sessionId: string,
  userId: string,
  projectId: string
): Promise<AgentSession> {
  const existing = sessions.get(sessionId);
  if (existing) return Promise.resolve(existing);
  const pending = pendingSessionCreates.get(sessionId);
  if (pending) return pending;

  const creating: Promise<AgentSession> = createSession(sessionId, userId, projectId)
    .then((created) => {
      sessions.set(sessionId, created);
      return created;
    })
    .finally(() => {
      if (pendingSessionCreates.get(sessionId) === creating) {
        pendingSessionCreates.delete(sessionId);
      }
    });
  pendingSessionCreates.set(sessionId, creating);
  return creating;
}

// TTL cleanup: remove sessions idle for more than 30 minutes
const SESSION_TTL_MS = 30 * 60 * 1000;
export function cleanupStaleSessions(now: number = Date.now()): number {
  let removed = 0;
  for (const [id, sess] of sessions) {
    const hasActiveTurn = Boolean(sess.currentAbort) || sessionTurnTails.has(id);
    if (!hasActiveTurn && now - (sess.lastActivity || 0) > SESSION_TTL_MS) {
      invalidatedSessions.add(sess);
      sessions.delete(id);
      removed++;
      console.log(`[Session] Cleaned up stale session: ${id}`);
    }
  }
  return removed;
}

setInterval(
  () => {
    cleanupStaleSessions();
  },
  5 * 60 * 1000
).unref();

export interface MessageHandler {
  onMessage(raw: string | Buffer): Promise<void>;
  onClose(): void;
}

export interface MessageHandlerOptions {
  /** Pre-injected auth (used by Daemon relay mode to bypass token verification) */
  preAuth?: AuthPayload;
  /** Direct server defaults to cloud; relay daemon binds workspaces to a dev machine. */
  replicaKind?: WorkspaceReplicaKindType;
  /** Only a trusted desktop daemon may resolve user-supplied host paths. */
  allowLinkedWorkspaceBinding?: boolean;
  /** Plaintext PATs are accepted only after a secure hop or explicit local development opt-in. */
  allowPlaintextGitCredentials?: boolean;
  /** Optional trusted transport hook. Never persist a sealed envelope itself. */
  resolveSealedGitCredential?: (args: {
    sealedSecret: unknown;
    profile: GitCredentialProfile;
    requestId: string;
  }) => Promise<string>;
}

function credentialRpcError(error: unknown): GitRpcErrorShape {
  if (error instanceof GitCredentialVaultError) {
    if (error.code === "credential_not_found") {
      return { code: "credential_not_found", message: error.message };
    }
    if (error.code === "invalid_profile") {
      return { code: "invalid_request", message: error.message };
    }
    return {
      code: "internal_error",
      message: "Git credential vault is unavailable",
    };
  }
  return toGitRpcError(error);
}

/**
 * Create a transport-agnostic message handler.
 *
 * @param send - Callback to send a response back to the client.
 *               The handler doesn't care if this goes to a direct WS or through a relay.
 *               Typed as ServerOutboundType so every construction site is checked
 *               against the wire contract at compile time.
 * @param options - Optional configuration including pre-injected auth.
 */
export function createMessageHandler(
  send: (data: ServerOutboundType) => void,
  options?: MessageHandlerOptions
): MessageHandler {
  let session: AgentSession | null = null;
  let auth: AuthPayload | null = options?.preAuth || null;
  let activeSessionId: string | null = null;
  let initInFlight: Promise<void> | null = null;
  // P14:本连接订阅的 session 事件流(publish 分配 seq + fan-out;abort 移到 session 级)
  let stream: SessionEventStream | null = null;
  let unsubscribe: (() => void) | null = null;
  const replicaKind = options?.replicaKind ?? "cloud";
  const workspaceFlags = getServerWorkspaceFeatureFlags();
  const credentialVault = getGitCredentialVault();
  const allowPlaintextGitCredentials =
    options?.allowPlaintextGitCredentials ??
    Boolean(options?.preAuth && options?.replicaKind === "dev-binding");
  let workspaceAuthorityId: string | null = null;
  const getAuthorityId = () => (workspaceAuthorityId ??= getWorkspaceAuthorityId());

  const scopeForSession = (value: AgentSession): WorkspaceSessionScopeType | undefined => {
    const handle = value.workspaceHandle;
    if (!handle) return undefined;
    return {
      projectId: handle.projectId,
      replicaId: handle.replicaId,
      sessionId: value.sessionId,
      workspaceGeneration: handle.generation,
      authorityId: getAuthorityId(),
      replicaKind,
    };
  };

  const scopeFileEvent = (value: AgentSession, event: AgentEventType): AgentEventType => {
    if (event.type !== "file-changed") return event;
    const workspaceScope = scopeForSession(value);
    return workspaceScope ? { ...event, workspaceScope } : event;
  };

  const getApprovalCoordinator = (value: AgentSession): ApprovalCoordinator => {
    if (!value.approvalCoordinator) {
      value.approvalCoordinator = new ApprovalCoordinator(defaultApprovalMode());
    }
    return value.approvalCoordinator;
  };

  const hasCurrentWriterGeneration = (value: AgentSession): boolean => {
    const handle = value.workspaceHandle;
    if (!handle) return true;
    return isWorkspaceSessionGenerationCurrent({
      userId: value.userId,
      projectId: handle.projectId,
      replicaId: handle.replicaId,
      generation: handle.generation,
    });
  };

  return {
    async onMessage(raw: string | Buffer) {
      try {
        const raw_msg = JSON.parse(raw.toString());
        const parsed = WsMessage.safeParse(raw_msg);
        if (!parsed.success) {
          const errMsg = parsed.error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; ");
          console.log("[Handler] Validation failed for type:", raw_msg?.type, "errors:", errMsg);
          send({ type: "error", error: `Invalid message: ${errMsg}` });
          return;
        }
        const msg = parsed.data;
        console.log("[Handler] Received:", msg.type);
        if (msg.type !== "init" && initInFlight) await initInFlight;
        if (msg.type !== "init" && session && invalidatedSessions.has(session)) {
          unsubscribe?.();
          unsubscribe = null;
          stream = null;
          session = null;
          activeSessionId = null;
        }

        switch (msg.type) {
          // ── Anonymous registration ─────────────────────
          case "register": {
            console.log("[Handler] Processing register, deviceId:", msg.deviceId);
            const deviceId = msg.deviceId;
            if (!deviceId) {
              send({ type: "error", error: "deviceId is required" });
              return;
            }
            const result = registerAnonymous(deviceId);
            if ("error" in result) {
              send({ type: "error", error: result.error });
              return;
            }
            console.log("[Handler] Register success, userId:", result.userId);
            send({
              type: "auth",
              token: result.token,
              userId: result.userId,
            } satisfies ServerOutboundType);
            break;
          }

          // ── Session init (requires auth) ───────────────
          case "init": {
            const previousInit = initInFlight;
            let releaseInit!: () => void;
            const currentInit = new Promise<void>((resolve) => {
              releaseInit = resolve;
            });
            initInFlight = currentInit;
            try {
              await previousInit;
              console.log(
                "[Handler] Processing init, token present:",
                !!msg.token,
                "sessionId:",
                msg.sessionId,
                "preAuth:",
                !!auth
              );
              // Only verify token if auth is not already pre-injected
              if (msg.token && !auth) {
                auth = verifyToken(msg.token);
              }
              if (!auth) {
                console.log("[Handler] Init failed: invalid or missing token");
                send({
                  type: "error",
                  error: "Invalid or missing token. Send register first.",
                });
                return;
              }
              console.log("[Handler] Auth verified, userId:", auth.userId);

              const sessionId = msg.sessionId || crypto.randomUUID();
              const projectId: string = msg.projectId || "";
              if (
                workspaceFlags.catalogV2 &&
                workspaceFlags.resolverV2 &&
                projectId &&
                isUuid(projectId) &&
                msg.legacyProjectId
              ) {
                try {
                  await migrateLegacyServerWorkspace({
                    userId: auth.userId,
                    legacyProjectId: msg.legacyProjectId,
                    projectId,
                    displayName: msg.projectName,
                  });
                  const cached = sessions.get(sessionId);
                  if (cached?.projectId === msg.legacyProjectId) sessions.delete(sessionId);
                } catch (error: any) {
                  send({
                    type: "error",
                    error: error?.message ?? "Failed to migrate legacy workspace.",
                  });
                  session = null;
                  return;
                }
              }
              if (sessions.has(sessionId)) {
                session = sessions.get(sessionId)!;
                if (session.userId !== auth.userId) {
                  send({
                    type: "error",
                    error: "Session does not belong to this user.",
                  });
                  session = null;
                  return;
                }
                if (projectId && session.projectId && session.projectId !== projectId) {
                  send({
                    type: "error",
                    error: "Session does not belong to this project.",
                  });
                  session = null;
                  return;
                }
              } else {
                try {
                  session = await getOrCreateSharedSession(sessionId, auth.userId, projectId);
                } catch (error: any) {
                  send({ type: "error", error: error?.message ?? "Failed to restore session." });
                  session = null;
                  return;
                }
                if (session.userId !== auth.userId) {
                  send({ type: "error", error: "Session does not belong to this user." });
                  session = null;
                  return;
                }
                if (projectId && session.projectId && session.projectId !== projectId) {
                  send({ type: "error", error: "Session does not belong to this project." });
                  session = null;
                  return;
                }
              }
              activeSessionId = sessionId;
              session.lastActivity = Date.now();
              if (session.workspaceHandle && msg.projectName) {
                updateWorkspaceProjectDisplayName(auth.userId, session.projectId, msg.projectName);
              }

              // Docker isolation
              if (isDockerEnabled() && !session.containerId) {
                try {
                  session.containerId = await getContainer(auth.userId, session.workspace);
                  console.log(`[Handler] Docker container: ${session.containerId.slice(0, 12)}`);
                } catch (err: any) {
                  console.error("[Handler] Failed to create Docker container:", err.message);
                }
              }
              if (msg.model) {
                session.modelKey = msg.model;
              }
              if (msg.cliModel !== undefined) {
                session.cliModel = msg.cliModel.trim() || undefined;
              }
              if (msg.cliEffort !== undefined) {
                session.cliEffort = msg.cliEffort || undefined;
              }
              if (msg.customPrompt !== undefined) {
                session.customPrompt = msg.customPrompt || undefined;
              }
              session.gitCredentialProfileId = msg.gitCredentialProfileId || undefined;
              // Remove plaintext files produced by pre-v2 versions on every
              // session restore.  One-release legacy payload migration is
              // allowed only on a transport already trusted for plaintext.
              try {
                if (msg.gitCredentials?.length && allowPlaintextGitCredentials) {
                  await migrateLegacyGitCredentials({
                    workspace: session.workspace,
                    userId: auth.userId,
                    credentials: msg.gitCredentials,
                    vault: credentialVault,
                  });
                } else {
                  await cleanupLegacyWorkspaceCredentials(session.workspace);
                  if (msg.gitCredentials?.length) {
                    console.warn(
                      "[Handler] Ignored legacy Git credentials on a transport that requires encryption"
                    );
                  }
                }
              } catch {
                console.error("[Handler] Failed to migrate legacy Git credential state");
              }
              // Another authenticated connection may delete this session while
              // init is awaiting restoration or credential cleanup. Never bind
              // a stale object after its cache/database record has been removed.
              if (invalidatedSessions.has(session) || sessions.get(sessionId) !== session) {
                send({ type: "error", error: "Session was deleted during initialization." });
                session = null;
                return;
              }
              // ── P14:订阅事件流 + 发 ack(带游标)+ 补发协商 ──
              // 先订阅后补发(D-P14-5):避免"ack 后、订阅前"的事件真空;
              // 交错产生的重复由客户端 (epoch, seq) 去重兜底(C14-3)。
              stream = getSessionStream(session.sessionId);
              unsubscribe?.();
              unsubscribe = stream.subscribe(send);
              const workspaceScope = scopeForSession(session);
              const workspaceCatalog =
                workspaceFlags.protocolV2 && msg.workspaceProtocolVersion === 2
                  ? listWorkspaceProjects(auth.userId).map((project) => ({
                      projectId: project.projectId,
                      displayName: project.displayName,
                      replicaId: project.replicaId,
                      workspaceGeneration: project.generation,
                      authorityId: getAuthorityId(),
                      replicaKind,
                      updatedAt: project.updatedAt,
                      ...(project.importSource
                        ? {
                            importSource: {
                              ...project.importSource,
                              identity: {
                                ...project.importSource.identity,
                                weakKeys: [...project.importSource.identity.weakKeys],
                              },
                            },
                          }
                        : {}),
                    }))
                  : undefined;
              if (msg.approvalMode) {
                getApprovalCoordinator(session).setMode(msg.approvalMode);
              }
              const boundCli = pickBoundCliSession(session);
              let hydratedMessages: ImportedCliMessage[] = [];
              let cliSessionPayload:
                | {
                    provider: BoundCliProvider;
                    cliSessionId: string;
                    workspace?: string;
                    hasMore?: boolean;
                    nextCursor?: string;
                    tailCursor?: string;
                    desktopActive?: boolean;
                    updatedAt?: number;
                  }
                | undefined;
              if (boundCli) {
                try {
                  const page = await readLocalCliSessionPage(
                    boundCli.provider,
                    boundCli.cliSessionId,
                    { workspace: session.workspace, limit: 30 }
                  );
                  hydratedMessages =
                    page.messages.length > 0
                      ? page.messages
                      : extractCoreTextMessages(session.messages);
                  cliSessionPayload = {
                    provider: boundCli.provider,
                    cliSessionId: boundCli.cliSessionId,
                    workspace: session.workspace,
                    hasMore: page.hasMore,
                    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
                    ...(page.tailCursor ? { tailCursor: page.tailCursor } : {}),
                    desktopActive: Boolean(
                      page.updatedAt && Date.now() - page.updatedAt < 15_000
                    ),
                    ...(page.updatedAt !== undefined ? { updatedAt: page.updatedAt } : {}),
                  };
                } catch {
                  hydratedMessages = extractCoreTextMessages(session.messages);
                  cliSessionPayload = {
                    provider: boundCli.provider,
                    cliSessionId: boundCli.cliSessionId,
                    workspace: session.workspace,
                  };
                }
              } else {
                hydratedMessages = extractCoreTextMessages(session.messages);
              }
              send({
                type: "session",
                ...(workspaceFlags.protocolV2 && msg.workspaceProtocolVersion === 2
                  ? {
                      workspaceProtocolVersion: 2 as const,
                      workspaceCatalog,
                      ...(workspaceScope ? { workspaceScope } : {}),
                    }
                  : {}),
                sessionId: session.sessionId,
                projectId: session.projectId,
                workspace: session.workspace,
                eventEpoch: stream.epoch,
                currentSeq: stream.seq,
                backlogPending: true,
                turnCorrelationVersion: 1,
                approvalMode: getApprovalCoordinator(session).getMode(),
                modelKey: session.modelKey,
                ...(session.cliModel ? { cliModel: session.cliModel } : {}),
                ...(session.cliEffort ? { cliEffort: session.cliEffort } : {}),
                ...(hydratedMessages.length > 0 ? { messages: hydratedMessages } : {}),
                ...(cliSessionPayload ? { cliSession: cliSessionPayload } : {}),
              } satisfies ServerOutboundType);
              let activeGoalSettledInBacklog = false;
              if (msg.lastSeq !== undefined) {
                if (msg.eventEpoch !== stream.epoch) {
                  send({
                    type: "resync-required",
                    reason: "epoch-changed",
                    eventEpoch: stream.epoch,
                    currentSeq: stream.seq,
                  } satisfies ServerOutboundType);
                } else {
                  const backlog = stream.readSince(msg.lastSeq);
                  if (backlog === null) {
                    send({
                      type: "resync-required",
                      reason: "buffer-overflow",
                      eventEpoch: stream.epoch,
                      currentSeq: stream.seq,
                    } satisfies ServerOutboundType);
                  } else {
                    for (const ev of backlog) {
                      if (
                        msg.activeTurnKind === "goal" &&
                        msg.activeTurnId &&
                        ev.type === "goal-updated" &&
                        ev.turnId === msg.activeTurnId &&
                        (ev.change === "completion" || ev.change === "cleared")
                      ) {
                        activeGoalSettledInBacklog = true;
                      }
                      send(ev); // C14-5:ack 后按 seq 升序补齐
                    }
                  }
                }
              }
              // Reconcile an App-side goal turn before declaring the session ready.
              // A Relay may have lost its in-memory tracker, or the original goal
              // frame may never have reached this authority even though WebSocket
              // send() succeeded locally. A correlated lifecycle event keeps a
              // real goal attached; the terminal error releases a phantom turn.
              if (
                workspaceFlags.protocolV2 &&
                msg.workspaceProtocolVersion === 2 &&
                msg.activeTurnKind === "goal" &&
                msg.activeTurnId &&
                !activeGoalSettledInBacklog
              ) {
                if (session.goal?.transportTurnId === msg.activeTurnId) {
                  stream.publish(goalUpdatedEvent(session.goal, "lifecycle"));
                } else {
                  stream.publish({
                    type: "error",
                    code: "goal-recovery-unavailable",
                    message: "The active goal turn was not found on this authority.",
                    turnId: msg.activeTurnId,
                  });
                  // A mismatched client turn can be a resume frame that never
                  // reached this authority. Terminate that phantom turn without
                  // clearing a real parked goal that still exists server-side.
                  if (!session.goal) {
                    stream.publish({
                      type: "goal-updated",
                      status: "paused",
                      change: "cleared",
                      stats: { turns: 0, inputTokens: 0, outputTokens: 0 },
                      turnId: msg.activeTurnId,
                    });
                  }
                  stream.publish({
                    type: "done",
                    stopReason: "error",
                    turnId: msg.activeTurnId,
                  });
                  if (session.goal) {
                    stream.publish(goalUpdatedEvent(session.goal, "lifecycle"));
                  }
                }
              } else if (
                workspaceFlags.protocolV2 &&
                msg.workspaceProtocolVersion === 2 &&
                session.goal &&
                session.goal.status !== "active"
              ) {
                // A restarted process downgrades an active goal to paused. Re-emit
                // persisted parked state for clients that did not retain an active id.
                stream.publish(goalUpdatedEvent(session.goal, "lifecycle"));
              }
              send({
                type: "session-ready",
                sessionId: session.sessionId,
                eventEpoch: stream.epoch,
                currentSeq: stream.seq,
              } satisfies ServerOutboundType);
            } finally {
              releaseInit();
              if (initInFlight === currentInit) initInFlight = null;
            }
            break;
          }

          case "message": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const sess = session;
            const turnAuth = auth;
            const sessStream = stream ?? getSessionStream(sess.sessionId);
            const turnId = msg.turnId ?? `turn_${crypto.randomUUID()}`;
            // Legacy clients have no stable key to retry, so they keep the
            // correlated in-memory path without creating unreplayable journal
            // rows under a server-generated ID.
            const requestHash = msg.turnId ? hashMessageTurnRequest(msg) : undefined;
            await runInSessionTurnLane(sess.sessionId, async () => {
              const decorateTurnEvent = (event: AgentEventType): AgentEventType => ({
                ...scopeFileEvent(sess, event),
                turnId,
              });
              const publishTurn = (event: AgentEventType) => {
                sessStream.publish(decorateTurnEvent(event));
              };

              let claimToken: string | undefined;
              if (requestHash) {
                let claim;
                try {
                  claim = claimTurnJournal<AgentEventType>({
                    sessionId: sess.sessionId,
                    turnId,
                    requestHash,
                  });
                } catch (error: any) {
                  publishTurn({
                    type: "error",
                    code: "turn-journal-unavailable",
                    message: error?.message ?? "Turn journal is unavailable.",
                  });
                  publishTurn({ type: "done", stopReason: "error" });
                  return;
                }

                if (claim.kind === "conflict") {
                  publishTurn({
                    type: "error",
                    code: "turn-id-conflict",
                    message: "This turnId was already used for a different message request.",
                  });
                  publishTurn({ type: "done", stopReason: "error" });
                  return;
                }
                if (claim.kind === "running") {
                  publishTurn({
                    type: "error",
                    code: "turn-in-progress",
                    message:
                      "This turn is already marked as running. It was not re-executed to avoid duplicate side effects.",
                  });
                  publishTurn({ type: "done", stopReason: "error" });
                  return;
                }
                if (claim.kind === "completed") {
                  // Re-publish the logical events so this stream assigns a new
                  // monotonic seq; never replay the original transport cursor.
                  sessStream.publish({ type: "turn-replay-reset", turnId });
                  for (const event of claim.events) sessStream.publish(event);
                  return;
                }
                claimToken = claim.claimToken;
              }

              const journalEvents: AgentEventType[] = [];
              let terminalDone: AgentEventType | undefined;
              let abort: AbortController | undefined;
              const recordAndPublishTurn = (event: AgentEventType) => {
                const decorated = decorateTurnEvent(event);
                journalEvents.push(decorated);
                if (event.type === "done") {
                  terminalDone ??= decorated;
                  // For a durable turn, done is the App's dequeue acknowledgement.
                  // Do not expose it until the completed journal record is on disk.
                  if (!claimToken) sessStream.publish(decorated);
                  return;
                }
                sessStream.publish(decorated);
              };

              try {
                if (!hasCurrentWriterGeneration(sess)) {
                  recordAndPublishTurn({
                    type: "error",
                    message: "Workspace writer generation is stale; reconnect before writing.",
                  });
                  return;
                }
                sess.lastActivity = Date.now();
                if (turnAuth) {
                  const quotaCheck = checkQuota(turnAuth.userId, "api_call");
                  if (!quotaCheck.allowed) {
                    recordAndPublishTurn({
                      type: "error",
                      message: quotaCheck.reason || "Quota exceeded.",
                    });
                    return;
                  }
                  incrementUsage(turnAuth.userId, "api_call");
                }
                if (msg.model) sess.modelKey = msg.model;
                if (msg.cliModel !== undefined) {
                  sess.cliModel = msg.cliModel.trim() || undefined;
                }
                if (msg.cliEffort !== undefined) {
                  sess.cliEffort = msg.cliEffort || undefined;
                }
                if (msg.customPrompt !== undefined) {
                  sess.customPrompt = msg.customPrompt || undefined;
                }
                if (typeof msg.rewindTo === "number" && msg.rewindTo >= 0) {
                  sess.messages = sess.messages.slice(0, msg.rewindTo);
                }

                abort = new AbortController();
                sess.currentAbort = abort;
                sess.currentAbortOwner = "message";
                await runAgent(sess, msg.content, recordAndPublishTurn, abort.signal, msg.images);
              } catch (error: any) {
                recordAndPublishTurn({
                  type: "error",
                  message: error?.message ?? "Agent turn failed",
                });
              } finally {
                if (!terminalDone) {
                  recordAndPublishTurn({ type: "done", stopReason: "error" });
                }
                if (abort && sess.currentAbort === abort) {
                  sess.currentAbort = undefined;
                  sess.currentAbortOwner = undefined;
                }

                if (claimToken && requestHash) {
                  let commitError: string | null = null;
                  try {
                    const completed = completeTurnJournal({
                      sessionId: sess.sessionId,
                      turnId,
                      requestHash,
                      claimToken,
                      events: journalEvents,
                    });
                    if (!completed) {
                      commitError = "Turn journal claim was lost before completion";
                    } else if (terminalDone) {
                      sessStream.publish(terminalDone);
                    }
                  } catch (error: any) {
                    commitError =
                      error?.message ?? "Failed to commit the completed turn journal.";
                  }
                  if (commitError) {
                    publishTurn({
                      type: "error",
                      code: "turn-journal-commit-failed",
                      message: commitError,
                    });
                    publishTurn({ type: "done", stopReason: "error" });
                  }
                }
              }
            });
            break;
          }

          case "get-quota": {
            if (!auth) {
              send({ type: "error", error: "Not authenticated." });
              return;
            }
            const quota = getUserQuota(auth.userId);
            send({
              type: "quota",
              userId: quota.userId,
              tier: quota.tier,
              limits: quota.limits as unknown as Record<string, unknown>,
              usage: quota.usage as unknown as Record<string, unknown>,
            });
            break;
          }

          // ── Provider-neutral Git credentials ──────────
          case "git-credential-upsert": {
            const profileId = msg.profile.id;
            if (!auth) {
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: profileId,
                operation: "upsert",
                success: false,
                error: { code: "auth_required", message: "Not authenticated." },
              } satisfies ServerOutboundType);
              break;
            }
            try {
              const profile = normalizeGitCredentialProfile(msg.profile);
              const supplied =
                Number(msg.secret !== undefined) + Number(msg.sealedSecret !== undefined);
              if (supplied !== 1) {
                throw new GitCredentialVaultError(
                  "invalid_profile",
                  "Provide exactly one Git credential secret"
                );
              }
              let secret: string;
              if (msg.secret !== undefined) {
                if (!allowPlaintextGitCredentials) {
                  send({
                    type: "git-credential-result",
                    _reqId: msg._reqId,
                    credentialProfileId: profileId,
                    operation: "upsert",
                    success: false,
                    error: {
                      code: "encryption_required",
                      message:
                        "Plaintext Git credentials require WSS or explicit local development mode",
                    },
                  } satisfies ServerOutboundType);
                  break;
                }
                secret = msg.secret;
              } else {
                if (!options?.resolveSealedGitCredential) {
                  send({
                    type: "git-credential-result",
                    _reqId: msg._reqId,
                    credentialProfileId: profileId,
                    operation: "upsert",
                    success: false,
                    error: {
                      code: "encryption_required",
                      message:
                        "Encrypted Git credential must be opened by the trusted daemon transport",
                    },
                  } satisfies ServerOutboundType);
                  break;
                }
                if (
                  msg.sealedSecret!.profileId !== profile.id ||
                  msg.sealedSecret!.origin !== profile.origin ||
                  (msg.sealedSecret!.requestId && msg.sealedSecret!.requestId !== msg._reqId)
                ) {
                  send({
                    type: "git-credential-result",
                    _reqId: msg._reqId,
                    credentialProfileId: profileId,
                    operation: "upsert",
                    success: false,
                    error: {
                      code: "encryption_key_mismatch",
                      message: "Encrypted Git credential binding does not match the request",
                    },
                  } satisfies ServerOutboundType);
                  break;
                }
                secret = await options.resolveSealedGitCredential({
                  sealedSecret: msg.sealedSecret,
                  profile,
                  requestId: msg._reqId,
                });
              }
              await credentialVault.upsert(auth.userId, profile, secret);
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: profile.id,
                operation: "upsert",
                success: true,
              } satisfies ServerOutboundType);
            } catch (error) {
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: profileId,
                operation: "upsert",
                success: false,
                error: credentialRpcError(error),
              } satisfies ServerOutboundType);
            }
            break;
          }

          case "git-credential-test": {
            if (!auth) {
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: msg.credentialProfileId,
                operation: "test",
                success: false,
                error: { code: "auth_required", message: "Not authenticated." },
              } satisfies ServerOutboundType);
              break;
            }
            try {
              const credential = await credentialVault.read(auth.userId, msg.credentialProfileId);
              const capabilities = await testGitCredential({
                credential,
                repositoryUrl: msg.repositoryUrl,
                capability: msg.capability,
              });
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: msg.credentialProfileId,
                operation: "test",
                success: true,
                capabilities,
              } satisfies ServerOutboundType);
            } catch (error) {
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: msg.credentialProfileId,
                operation: "test",
                success: false,
                error: credentialRpcError(error),
              } satisfies ServerOutboundType);
            }
            break;
          }

          case "git-credential-delete": {
            if (!auth) {
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: msg.credentialProfileId,
                operation: "delete",
                success: false,
                error: { code: "auth_required", message: "Not authenticated." },
              } satisfies ServerOutboundType);
              break;
            }
            try {
              await credentialVault.delete(auth.userId, msg.credentialProfileId);
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: msg.credentialProfileId,
                operation: "delete",
                success: true,
              } satisfies ServerOutboundType);
            } catch (error) {
              send({
                type: "git-credential-result",
                _reqId: msg._reqId,
                credentialProfileId: msg.credentialProfileId,
                operation: "delete",
                success: false,
                error: credentialRpcError(error),
              } satisfies ServerOutboundType);
            }
            break;
          }

          // ── Explicit remote Git import / operations ───
          case "workspace-import-git": {
            if (!auth) {
              send({
                type: "workspace-import-result",
                _reqId: msg._reqId,
                status: "error",
                error: "[auth_required] Not authenticated.",
              } satisfies ServerOutboundType);
              break;
            }
            const existing = getWorkspaceProject(auth.userId, msg.projectId);
            let created = false;
            let cloned = false;
            let catalogCommitted = false;
            let targetWorkspace: string | undefined;
            try {
              const credential = await credentialVault.read(auth.userId, msg.credentialProfileId);
              const project = existing ?? ensureWorkspaceProject(auth.userId, msg.projectId);
              created = !existing;
              if (project.worktreePath || project.importSource) {
                throw new Error("Git import target is already bound or imported");
              }
              const handle = getWorkspaceHandle({
                sessionId: "",
                userId: auth.userId,
                projectId: msg.projectId,
              });
              targetWorkspace = handle.worktreeRoot;
              const clone = await atomicCloneGitRepository({
                repositoryUrl: msg.repositoryUrl,
                credential,
                targetWorkspace: handle.worktreeRoot,
                branch: msg.branch,
              });
              cloned = true;
              const canonicalLocator = new URL(msg.repositoryUrl).toString();
              const sourceDeviceId = getAuthorityId();
              const identity = deriveSourceIdentity({
                importMode: "git",
                sourceKind: "git",
                sourceDeviceId,
                canonicalLocator,
                gitRemote: canonicalLocator,
                contentFingerprint: clone.head,
              });
              const importSource: WorkspaceImportSourceRecord = {
                mode: "git",
                sourceKind: "git",
                sourceDeviceId,
                canonicalLocator,
                identity,
                importedSnapshot: clone.head,
                importedAt: Date.now(),
                writeBackPolicy: "git",
              };
              const committed = commitGitWorkspaceImport({
                userId: auth.userId,
                projectId: msg.projectId,
                displayName: msg.displayName || project.displayName || "Git project",
                importSource,
              });
              catalogCommitted = true;
              send({
                type: "workspace-import-result",
                _reqId: msg._reqId,
                status: "imported",
                project: {
                  projectId: committed.projectId,
                  displayName: committed.displayName,
                  replicaId: committed.replicaId,
                  workspaceGeneration: committed.generation,
                  authorityId: getAuthorityId(),
                  replicaKind,
                  updatedAt: committed.updatedAt,
                  importSource: {
                    ...importSource,
                    identity: { ...identity, weakKeys: [...identity.weakKeys] },
                  },
                },
                importSource: {
                  ...importSource,
                  identity: { ...identity, weakKeys: [...identity.weakKeys] },
                },
              } satisfies ServerOutboundType);
            } catch (error) {
              if (!catalogCommitted && cloned && targetWorkspace) {
                await rm(targetWorkspace, { recursive: true, force: true }).catch(() => undefined);
                if (!created) {
                  await mkdir(targetWorkspace, { recursive: true }).catch(() => undefined);
                }
              }
              if (!catalogCommitted && created) {
                const createdProject = getWorkspaceProject(auth.userId, msg.projectId);
                if (createdProject) {
                  const roots = getManagedWorkspaceRelativeRoots(createdProject.storageKey);
                  await rm(join(getServerV2Root(), roots.projectRoot), {
                    recursive: true,
                    force: true,
                  }).catch(() => undefined);
                  deleteWorkspaceProject(auth.userId, msg.projectId);
                }
              }
              const failure = credentialRpcError(error);
              send({
                type: "workspace-import-result",
                _reqId: msg._reqId,
                status: "error",
                error: `[${failure.code}] ${failure.message}`,
              } satisfies ServerOutboundType);
            }
            break;
          }

          case "git-workspace-operation": {
            if (!auth) {
              send({
                type: "git-operation-result",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                operation: msg.operation,
                success: false,
                error: { code: "auth_required", message: "Not authenticated." },
              } satisfies ServerOutboundType);
              break;
            }
            try {
              const project = getWorkspaceProject(auth.userId, msg.projectId);
              if (!project) {
                send({
                  type: "git-operation-result",
                  _reqId: msg._reqId,
                  projectId: msg.projectId,
                  operation: msg.operation,
                  success: false,
                  error: { code: "repo_not_found", message: "Git workspace was not found" },
                } satisfies ServerOutboundType);
                break;
              }
              const credential = await credentialVault.read(auth.userId, msg.credentialProfileId);
              const handle = getWorkspaceHandle({
                sessionId: "",
                userId: auth.userId,
                projectId: msg.projectId,
              });
              const result = await runGitWorkspaceOperation({
                workspace: handle.worktreeRoot,
                operation: msg.operation,
                credential,
                commitMessage: msg.commitMessage,
              });
              send({
                type: "git-operation-result",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                operation: msg.operation,
                success: true,
                ...result,
              } satisfies ServerOutboundType);
            } catch (error) {
              send({
                type: "git-operation-result",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                operation: msg.operation,
                success: false,
                error: credentialRpcError(error),
              } satisfies ServerOutboundType);
            }
            break;
          }

          case "workspace-bind-linked": {
            if (!auth) {
              send({
                type: "workspace-import-result",
                _reqId: msg._reqId,
                status: "error",
                error: "Not authenticated.",
              });
              return;
            }
            if (
              !workspaceFlags.importV2 ||
              !options?.allowLinkedWorkspaceBinding ||
              replicaKind !== "dev-binding"
            ) {
              send({
                type: "workspace-import-result",
                _reqId: msg._reqId,
                status: "error",
                error: "Linked workspaces are only available through a trusted daemon.",
              });
              return;
            }
            try {
              const result = await bindLinkedDirectory({
                userId: auth.userId,
                projectId: msg.projectId,
                displayName: msg.displayName,
                path: msg.path,
                allowWeakDuplicate: msg.allowWeakDuplicate,
              });
              if (result.status !== "imported") {
                send({
                  type: "workspace-import-result",
                  _reqId: msg._reqId,
                  status: result.status,
                  existingProjectId: result.existingProjectId,
                });
                break;
              }
              const project = result.committed.project;
              send({
                type: "workspace-import-result",
                _reqId: msg._reqId,
                status: "imported",
                project: {
                  projectId: project.projectId,
                  displayName: project.displayName,
                  replicaId: project.replicaId,
                  workspaceGeneration: project.generation,
                  authorityId: getAuthorityId(),
                  replicaKind,
                  updatedAt: project.updatedAt,
                  importSource: {
                    ...result.committed.importSource,
                    identity: {
                      ...result.committed.importSource.identity,
                      weakKeys: [...result.committed.importSource.identity.weakKeys],
                    },
                  },
                },
                importSource: {
                  ...result.committed.importSource,
                  identity: {
                    ...result.committed.importSource.identity,
                    weakKeys: [...result.committed.importSource.identity.weakKeys],
                  },
                },
              });
            } catch (error: any) {
              send({
                type: "workspace-import-result",
                _reqId: msg._reqId,
                status: "error",
                error: error?.message ?? "Linked workspace binding failed.",
              });
            }
            break;
          }

          case "workspace-source-inspect": {
            if (
              !auth ||
              !workspaceFlags.importV2 ||
              !options?.allowLinkedWorkspaceBinding ||
              replicaKind !== "dev-binding"
            ) {
              send({
                type: "workspace-source-status",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                state: "unsupported",
                checkedAt: Date.now(),
                error: "Linked source inspection requires a trusted daemon.",
              } satisfies ServerOutboundType);
              break;
            }
            const project = getWorkspaceProject(auth.userId, msg.projectId);
            if (!project) {
              send({
                type: "workspace-source-status",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                state: "missing",
                checkedAt: Date.now(),
                error: "Linked project is not registered on this authority.",
              } satisfies ServerOutboundType);
              break;
            }
            send({
              type: "workspace-source-status",
              _reqId: msg._reqId,
              ...(await inspectLinkedDirectorySource(project)),
            } satisfies ServerOutboundType);
            break;
          }

          case "workspace-legacy-cleanup": {
            if (!auth || !workspaceFlags.catalogV2 || !workspaceFlags.resolverV2) {
              send({
                type: "workspace-legacy-cleaned",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                legacyProjectId: msg.legacyProjectId,
                success: false,
                cleaned: false,
                error: "Workspace v2 migration is disabled on this authority.",
              } satisfies ServerOutboundType);
              break;
            }
            try {
              const cleaned = await cleanupLegacyServerWorkspace({
                userId: auth.userId,
                projectId: msg.projectId,
                legacyProjectId: msg.legacyProjectId,
              });
              send({
                type: "workspace-legacy-cleaned",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                legacyProjectId: msg.legacyProjectId,
                success: true,
                cleaned,
              } satisfies ServerOutboundType);
            } catch (error: any) {
              send({
                type: "workspace-legacy-cleaned",
                _reqId: msg._reqId,
                projectId: msg.projectId,
                legacyProjectId: msg.legacyProjectId,
                success: false,
                cleaned: false,
                error: error?.message ?? "Legacy workspace cleanup failed.",
              } satisfies ServerOutboundType);
            }
            break;
          }

          case "workspace-writer-release": {
            if (!auth || !session?.workspaceHandle) {
              send({
                type: "workspace-writer-released",
                projectId: msg.projectId,
                replicaId: msg.replicaId,
                success: false,
                error: "A v2 workspace session is required.",
                _reqId: msg._reqId,
              });
              return;
            }
            const handle = session.workspaceHandle;
            if (
              handle.projectId !== msg.projectId ||
              handle.replicaId !== msg.replicaId ||
              handle.generation !== msg.workspaceGeneration
            ) {
              send({
                type: "workspace-writer-released",
                projectId: msg.projectId,
                replicaId: msg.replicaId,
                success: false,
                error: "Writer release does not match the active session.",
                _reqId: msg._reqId,
              });
              return;
            }
            try {
              const released = releaseWorkspaceProjectWriter({
                userId: auth.userId,
                projectId: msg.projectId,
                replicaId: msg.replicaId,
                expectedGeneration: msg.workspaceGeneration,
              });
              for (const candidate of sessions.values()) {
                if (
                  candidate.userId === auth.userId &&
                  candidate.projectId === msg.projectId &&
                  candidate.workspaceHandle?.generation === msg.workspaceGeneration
                ) {
                  candidate.currentAbort?.abort();
                }
              }
              send({
                type: "workspace-writer-released",
                projectId: released.projectId,
                replicaId: released.replicaId,
                success: true,
                workspaceGeneration: released.generation,
                _reqId: msg._reqId,
              });
            } catch (error) {
              send({
                type: "workspace-writer-released",
                projectId: msg.projectId,
                replicaId: msg.replicaId,
                success: false,
                error: error instanceof Error ? error.message : "Writer release failed.",
                _reqId: msg._reqId,
              });
            }
            break;
          }

          // ── Geek mode: execute a single tool on demand ──
          case "tool-exec": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            if (!hasCurrentWriterGeneration(session)) {
              send({
                type: "tool-result",
                callId: msg.callId ?? "",
                result: {
                  success: false,
                  error: "Workspace writer generation is stale; reconnect before writing.",
                },
              } satisfies ServerOutboundType);
              return;
            }
            const { toolName, args } = msg;
            const callId = msg.callId ?? "";
            const registry = buildToolRegistry(
              createNodeBackend(session.workspaceHandle ?? session.workspace, session.containerId, {
                userId: session.userId,
                credentialProfileId: session.gitCredentialProfileId,
              }),
              session.workspace
            );
            if (!registry.has(toolName)) {
              send({
                type: "tool-result",
                callId,
                result: { success: false, error: `Unknown tool: ${toolName}` },
              } satisfies ServerOutboundType);
              break;
            }
            try {
              const result = await registry.run(toolName, args);
              send({ type: "tool-result", callId, result } satisfies ServerOutboundType);
            } catch (err: any) {
              send({
                type: "tool-result",
                callId,
                result: { success: false, error: err.message },
              } satisfies ServerOutboundType);
            }
            break;
          }

          // ── File operations ──
          case "list-files": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            try {
              assertWorkspacePathNotSensitive(msg.path || ".");
            } catch {
              send({
                type: "file-list",
                path: msg.path || ".",
                _reqId: msg._reqId,
                success: false,
                error: "Sensitive workspace path is not accessible",
              });
              break;
            }
            const listRegistry = buildToolRegistry(
              createNodeBackend(session.workspaceHandle ?? session.workspace, session.containerId),
              session.workspace
            );
            try {
              const result = await listRegistry.run("listFiles", {
                path: msg.path || ".",
              });
              send({
                type: "file-list",
                path: msg.path || ".",
                _reqId: msg._reqId,
                ...(result as Record<string, unknown>),
              } as ServerOutboundType);
            } catch (err: any) {
              send({
                type: "file-list",
                path: msg.path || ".",
                _reqId: msg._reqId,
                success: false,
                error: err.message,
              });
            }
            break;
          }

          case "read-file": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            try {
              assertWorkspacePathNotSensitive(msg.path);
            } catch {
              send({
                type: "file-content",
                path: msg.path,
                _reqId: msg._reqId,
                success: false,
                error: "Sensitive workspace path is not accessible",
              });
              break;
            }
            const readRegistry = buildToolRegistry(
              createNodeBackend(session.workspaceHandle ?? session.workspace, session.containerId),
              session.workspace
            );
            try {
              const result = await readRegistry.run("readFile", {
                path: msg.path,
              });
              send({
                type: "file-content",
                path: msg.path,
                _reqId: msg._reqId,
                ...(result as Record<string, unknown>),
              } as ServerOutboundType);
            } catch (err: any) {
              send({
                type: "file-content",
                path: msg.path,
                _reqId: msg._reqId,
                success: false,
                error: err.message,
              });
            }
            break;
          }

          // ── Code sync (shadow snapshot) ──
          case "sync-pull": {
            if (!workspaceFlags.syncV2) {
              send({
                type: "error",
                error: "Workspace v2 sync is disabled on this authority.",
                _reqId: msg._reqId,
              });
              break;
            }
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            try {
              await handleSyncPull(
                session.workspace,
                msg.sinceCommit ?? null,
                send,
                msg._reqId,
                session.workspaceHandle?.stateRoot
              );
            } catch (err: any) {
              send({
                type: "error",
                error: `sync-pull failed: ${err.message}`,
                _reqId: msg._reqId,
              });
            }
            break;
          }

          case "sync-file": {
            if (!workspaceFlags.syncV2) {
              send({
                type: "error",
                error: "Workspace v2 sync is disabled on this authority.",
                _reqId: msg._reqId,
              });
              break;
            }
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            try {
              assertWorkspacePathNotSensitive(msg.path);
            } catch {
              send({
                type: "sync-file-content",
                path: msg.path,
                error: "Sensitive workspace path is not accessible",
                _reqId: msg._reqId,
              } satisfies ServerOutboundType);
              break;
            }
            try {
              await handleSyncFile(
                session.workspace,
                msg.commit,
                msg.path,
                send,
                msg._reqId,
                session.workspaceHandle?.stateRoot
              );
            } catch (err: any) {
              send({
                type: "error",
                error: `sync-file failed: ${err.message}`,
                _reqId: msg._reqId,
              });
            }
            break;
          }

          case "sync-push": {
            if (!workspaceFlags.syncV2) {
              send({
                type: "sync-push-result",
                status: "error",
                error: "Workspace v2 sync is disabled on this authority.",
                _reqId: msg._reqId,
              } satisfies ServerOutboundType);
              break;
            }
            if (!session) {
              send({
                type: "sync-push-result",
                status: "error",
                error: "No session. Send init first.",
                _reqId: msg._reqId,
              } satisfies ServerOutboundType);
              return;
            }
            if (!hasCurrentWriterGeneration(session)) {
              send({
                type: "sync-push-result",
                status: "error",
                error: "Workspace writer generation is stale; reconnect before pushing.",
                _reqId: msg._reqId,
              } satisfies ServerOutboundType);
              return;
            }
            await handleSyncPush(
              session.workspace,
              {
                baseCommit: msg.baseCommit ?? null,
                baseSnapshot: msg.baseSnapshot ?? null,
                files: msg.files,
                force: msg.force,
              },
              send,
              msg._reqId,
              session.workspaceHandle?.stateRoot
            );
            break;
          }

          // ── Session management ──
          case "list-sessions": {
            if (!auth) {
              send({ type: "error", error: "Not authenticated." });
              return;
            }
            const projectFilter: string | undefined = msg.projectId || undefined;
            const userSessions = listUserSessions(auth.userId, msg.limit || 50, projectFilter);
            const enriched = await Promise.all(
              userSessions.map(async (s) => {
                const bound = pickBoundCliSession(s);
                if (!bound) return s;
                try {
                  const wsPath =
                    s.projectId && isUuid(s.projectId)
                      ? getWorkspaceHandle({
                          sessionId: s.sessionId,
                          projectId: s.projectId,
                          userId: auth!.userId,
                        })?.worktreeRoot
                      : getWorkspaceRoot({
                          sessionId: s.sessionId,
                          projectId: s.projectId || undefined,
                          userId: auth!.userId,
                        });
                  const upd = await readLocalCliSessionUpdates(
                    bound.provider,
                    bound.cliSessionId,
                    { workspace: wsPath, syncCursorOnly: true }
                  );
                  return {
                    ...s,
                    updatedAt: Math.max(s.updatedAt, upd.updatedAt ?? 0),
                    desktopActive: upd.desktopActive,
                  };
                } catch {
                  return s;
                }
              })
            );
            enriched.sort((a, b) => b.updatedAt - a.updatedAt);
            send({
              type: "sessions-list",
              sessions: enriched as unknown as Record<string, unknown>[],
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "delete-session": {
            if (!auth) {
              send({ type: "error", error: "Not authenticated." });
              return;
            }
            const targetSessionId = msg.sessionId;
            const cached = sessions.get(targetSessionId);
            if (cached && cached.userId !== auth.userId) {
              send({
                type: "session-deleted",
                sessionId: targetSessionId,
                success: false,
                ...(msg._reqId ? { _reqId: msg._reqId } : {}),
              } satisfies ServerOutboundType);
              break;
            }
            if (
              pendingSessionCreates.has(targetSessionId) ||
              sessionTurnTails.has(targetSessionId) ||
              Boolean(cached?.currentAbort)
            ) {
              send({
                type: "error",
                error: "Session is active and cannot be deleted until its current turn finishes.",
              });
              break;
            }
            const deleted = deleteSession(targetSessionId, auth.userId);
            if (deleted) {
              if (cached) invalidatedSessions.add(cached);
              sessions.delete(targetSessionId);
              sessionTurnTails.delete(targetSessionId);
              deleteSessionStream(targetSessionId);
              if (session?.sessionId === targetSessionId) {
                invalidatedSessions.add(session);
                unsubscribe?.();
                unsubscribe = null;
                stream = null;
                session = null;
                activeSessionId = null;
              }
            }
            send({
              type: "session-deleted",
              sessionId: targetSessionId,
              success: deleted,
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "delete-project-workspace": {
            if (!auth) {
              send({ type: "error", error: "Not authenticated." });
              return;
            }
            const { projectId: delProjectId } = msg;
            if (!delProjectId) {
              send({ type: "error", error: "projectId is required." });
              return;
            }
            const catalogProject = isUuid(delProjectId)
              ? getWorkspaceProject(auth.userId, delProjectId)
              : null;
            if (catalogProject) {
              const root = getServerV2Root();
              const managed = getManagedWorkspaceRelativeRoots(catalogProject.storageKey);
              try {
                // linked worktrees are external user data. Deleting a v2 project
                // only removes its managed state/cache and catalog binding.
                await rm(join(root, managed.projectRoot), { recursive: true, force: true });
                deleteWorkspaceProject(auth.userId, delProjectId);
                send({
                  type: "project-workspace-deleted",
                  projectId: delProjectId,
                  success: true,
                } satisfies ServerOutboundType);
              } catch (err: any) {
                send({
                  type: "project-workspace-deleted",
                  projectId: delProjectId,
                  success: false,
                  error: err.message,
                } satisfies ServerOutboundType);
              }
              break;
            }
            const projectSessions = listUserSessions(auth.userId, 1, delProjectId);
            if (projectSessions.length === 0) {
              send({
                type: "project-workspace-deleted",
                projectId: delProjectId,
                success: false,
                error: "No sessions found for this project.",
              } satisfies ServerOutboundType);
              return;
            }
            const workspacePath = getWorkspaceRoot({
              sessionId: "",
              projectId: delProjectId,
              userId: auth.userId,
            });
            try {
              await rm(workspacePath, { recursive: true, force: true });
              send({
                type: "project-workspace-deleted",
                projectId: delProjectId,
                success: true,
              } satisfies ServerOutboundType);
            } catch (err: any) {
              send({
                type: "project-workspace-deleted",
                projectId: delProjectId,
                success: false,
                error: err.message,
              } satisfies ServerOutboundType);
            }
            break;
          }

          // ── P16:Goal 模式 ──
          case "goal-create": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const sess = session;
            await runInSessionTurnLane(sess.sessionId, async () => {
              if (!hasCurrentWriterGeneration(sess)) {
                if (msg.turnId) {
                  const goalStream = stream ?? getSessionStream(sess.sessionId);
                  goalStream.publish({
                    type: "error",
                    message: "Workspace writer generation is stale; reconnect before writing.",
                    turnId: msg.turnId,
                  });
                  goalStream.publish({
                    type: "done",
                    stopReason: "error",
                    turnId: msg.turnId,
                  });
                } else {
                  send({
                    type: "error",
                    error: "Workspace writer generation is stale; reconnect before writing.",
                  });
                }
                return;
              }
              if (sess.goal && !msg.replace) {
                send({ type: "error", error: "已有进行中的目标,重复创建需 replace" });
                return;
              }
              sess.lastActivity = Date.now();
              const previousGoal = sess.goal;
              sess.goal = createGoal(msg.content, msg.acceptance, msg.maxTurns, msg.turnId);
              try {
                saveSessionGoal(sess.sessionId, JSON.stringify(sess.goal), {
                  userId: sess.userId,
                  projectId: sess.projectId,
                  messages: sess.messages,
                  modelKey: sess.modelKey,
                });
              } catch (error) {
                sess.goal = previousGoal;
                throw error;
              }
              const goalStream = stream ?? getSessionStream(sess.sessionId);
              // Goal mode emits multiple agent turns for one command. The goal
              // driver keeps every event on its persisted transport turn so strict
              // clients cannot apply delayed goal frames to a later normal message.
              const publishGoal = (event: AgentEventType) => goalStream.publish(event);
              publishGoal(goalUpdatedEvent(sess.goal, "lifecycle"));
              await runGoalDriver(sess, {
                runAgent,
                persistGoal: (sid: string, g: GoalState | null) =>
                  saveSessionGoal(sid, g ? JSON.stringify(g) : null),
                publish: publishGoal,
              });
            });
            break;
          }

          case "goal-control": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const sess = session;
            const ctlStream = stream ?? getSessionStream(sess.sessionId);
            switch (msg.action) {
              case "pause": {
                const g = sess.goal;
                // 先置态后 abort:driver 在 turn 返回后读到 paused 停车并发通告(单一事件源)
                if (g && g.status === "active") {
                  g.status = "paused";
                  g.stopReason = "用户暂停";
                  g.updatedAt = Date.now();
                  saveSessionGoal(sess.sessionId, JSON.stringify(g));
                  if (sess.currentAbortOwner === "goal") sess.currentAbort?.abort();
                }
                break;
              }
              case "resume": {
                await runInSessionTurnLane(sess.sessionId, async () => {
                  if (!hasCurrentWriterGeneration(sess)) {
                    if (msg.turnId) {
                      ctlStream.publish({
                        type: "error",
                        message: "Workspace writer generation is stale; reconnect before writing.",
                        turnId: msg.turnId,
                      });
                      ctlStream.publish({
                        type: "done",
                        stopReason: "error",
                        turnId: msg.turnId,
                      });
                    } else {
                      send({
                        type: "error",
                        error: "Workspace writer generation is stale; reconnect before writing.",
                      });
                    }
                    return;
                  }
                  // Pause/cancel bypass the lane. Re-read after acquiring it so a
                  // queued resume cannot resurrect a goal cancelled while it waited.
                  const g = sess.goal;
                  if (!g || (g.status !== "paused" && g.status !== "blocked")) {
                    if (msg.turnId) {
                      ctlStream.publish({
                        type: "error",
                        code: "goal-resume-unavailable",
                        message: "The goal is no longer paused or blocked and cannot be resumed.",
                        turnId: msg.turnId,
                      });
                      ctlStream.publish({
                        type: "done",
                        stopReason: "error",
                        turnId: msg.turnId,
                      });
                    } else {
                      send({ type: "error", error: "目标当前不可继续" });
                    }
                    return;
                  }
                  sess.lastActivity = Date.now();
                  const previousGoalState = {
                    transportTurnId: g.transportTurnId,
                    status: g.status,
                    stopReason: g.stopReason,
                    updatedAt: g.updatedAt,
                  };
                  g.transportTurnId = msg.turnId;
                  g.status = "active";
                  g.stopReason = undefined; // C16-5:resume 清 stopReason,新的尝试
                  g.updatedAt = Date.now();
                  try {
                    saveSessionGoal(sess.sessionId, JSON.stringify(g));
                  } catch (error) {
                    g.transportTurnId = previousGoalState.transportTurnId;
                    g.status = previousGoalState.status;
                    g.stopReason = previousGoalState.stopReason;
                    g.updatedAt = previousGoalState.updatedAt;
                    throw error;
                  }
                  ctlStream.publish(goalUpdatedEvent(g, "lifecycle"));
                  await runGoalDriver(sess, {
                    runAgent,
                    persistGoal: (sid: string, gg: GoalState | null) =>
                      saveSessionGoal(sid, gg ? JSON.stringify(gg) : null),
                    publish: (ev) => ctlStream.publish(ev),
                  });
                });
                break;
              }
              case "cancel": {
                const g = sess.goal;
                if (g) {
                  if (g.status === "active" && sess.currentAbortOwner === "goal") {
                    sess.currentAbort?.abort();
                  }
                  ctlStream.publish(clearedEvent(g.stats, g.transportTurnId));
                  sess.goal = undefined;
                  saveSessionGoal(sess.sessionId, null);
                }
                break;
              }
            }
            break;
          }

          case "set-approval-policy": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            getApprovalCoordinator(session).setMode(msg.mode);
            send({
              type: "approval-policy-updated",
              mode: msg.mode,
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "approval-response": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const aprStream = stream ?? getSessionStream(session.sessionId);
            const accepted = getApprovalCoordinator(session).resolveApproval(
              msg.requestId,
              msg.decision,
              msg.reason,
              (ev) => aprStream.publish(ev)
            );
            send({
              type: "approval-ack",
              requestId: msg.requestId,
              accepted,
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "list-cli-sessions": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const found = await discoverLocalCliSessions(session.workspace, {
              includeAllWorkspaces: msg.scope === "all",
            });
            send({
              type: "cli-sessions-list",
              sessions: found,
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "adopt-cli-session": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const requestedWorkspace = msg.workspace?.trim() || "";
            let targetProjectId: string | undefined;

            if (
              auth &&
              requestedWorkspace &&
              requestedWorkspace !== session.workspace &&
              workspaceFlags.importV2 &&
              options?.allowLinkedWorkspaceBinding &&
              replicaKind === "dev-binding"
            ) {
              try {
                const info = await stat(requestedWorkspace);
                if (info.isDirectory()) {
                  const bindRes = await bindLinkedDirectory({
                    userId: auth.userId,
                    projectId: randomUUID(),
                    path: requestedWorkspace,
                  });
                  if (bindRes.status === "imported") {
                    targetProjectId = bindRes.committed.project.projectId;
                  } else if (
                    bindRes.status === "confirmation-required" &&
                    bindRes.existingProjectId
                  ) {
                    targetProjectId = bindRes.existingProjectId;
                  }
                }
              } catch {
                /* keep current workspace if requested directory cannot be bound */
              }
            }

            const page =
              msg.importHistory === false
                ? { messages: [] as ImportedCliMessage[], hasMore: false }
                : await readLocalCliSessionPage(msg.provider, msg.cliSessionId, {
                    workspace: requestedWorkspace || session.workspace,
                    limit: 30,
                  });
            const coreMessages = page.messages.map((m) => ({
              role: m.role,
              content:
                m.content ||
                (m.toolCalls && m.toolCalls.length > 0
                  ? `[Tool: ${m.toolCalls.map((t) => t.toolName).join(", ")}]`
                  : m.thinking
                    ? `[Thinking] ${m.thinking.slice(0, 200)}`
                    : ""),
            }));

            if (auth && targetProjectId) {
              const switchedSessionId = randomUUID();
              saveSession(
                switchedSessionId,
                auth.userId,
                coreMessages,
                msg.provider,
                targetProjectId
              );
              saveSessionCliSessions(switchedSessionId, {
                [msg.provider]: msg.cliSessionId,
              });
              send({
                type: "cli-session-adopted",
                provider: msg.provider,
                cliSessionId: msg.cliSessionId,
                messages: page.messages,
                hasMore: page.hasMore,
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
                ...(page.tailCursor ? { tailCursor: page.tailCursor } : {}),
                desktopActive: Boolean(page.updatedAt && Date.now() - page.updatedAt < 15_000),
                workspace: requestedWorkspace,
                switchedProjectId: targetProjectId,
                switchedSessionId,
                ...(msg._reqId ? { _reqId: msg._reqId } : {}),
              } satisfies ServerOutboundType);
              break;
            }

            session.cliSessions = {
              ...(session.cliSessions ?? {}),
              [msg.provider]: msg.cliSessionId,
            };
            session.modelKey = msg.provider;
            if (coreMessages.length > 0 && session.messages.length === 0) {
              session.messages = coreMessages;
              saveSession(
                session.sessionId,
                session.userId,
                session.messages,
                session.modelKey,
                session.projectId
              );
            }
            saveSessionCliSessions(session.sessionId, session.cliSessions);
            send({
              type: "cli-session-adopted",
              provider: msg.provider,
              cliSessionId: msg.cliSessionId,
              messages: page.messages,
              hasMore: page.hasMore,
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              ...(page.tailCursor ? { tailCursor: page.tailCursor } : {}),
              desktopActive: Boolean(page.updatedAt && Date.now() - page.updatedAt < 15_000),
              workspace: session.workspace,
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "load-cli-history": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const page = await readLocalCliSessionPage(msg.provider, msg.cliSessionId, {
              workspace: msg.workspace?.trim() || session.workspace,
              before: msg.before,
              limit: msg.limit ?? 30,
            });
            send({
              type: "cli-history-page",
              provider: msg.provider,
              cliSessionId: msg.cliSessionId,
              messages: page.messages,
              hasMore: page.hasMore,
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "poll-cli-updates": {
            if (!session) {
              send({ type: "error", error: "No session. Send init first." });
              return;
            }
            const update = await readLocalCliSessionUpdates(msg.provider, msg.cliSessionId, {
              workspace: msg.workspace?.trim() || session.workspace,
              after: msg.after,
              syncCursorOnly: msg.syncCursorOnly,
            });
            send({
              type: "cli-updates",
              provider: msg.provider,
              cliSessionId: msg.cliSessionId,
              messages: update.messages,
              ...(update.tailCursor ? { tailCursor: update.tailCursor } : {}),
              desktopActive: update.desktopActive,
              ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}),
              ...(msg._reqId ? { _reqId: msg._reqId } : {}),
            } satisfies ServerOutboundType);
            break;
          }

          case "abort": {
            // session 级 abort:断线前启动的 turn 也能被重连后的新连接停止(D-P14-3)
            session?.approvalCoordinator?.cancelAll(
              "Turn aborted",
              session ? (ev) => (stream ?? getSessionStream(session!.sessionId)).publish(ev) : undefined
            );
            if (session?.currentAbort) {
              session.currentAbort.abort();
            }
            break;
          }

          default: {
            send({
              type: "error",
              error: `Unknown message type: ${(msg as any).type}`,
            });
          }
        }
      } catch (err: any) {
        const message = redactSensitiveText(String(err?.message ?? "Unknown server error"));
        console.error("[Handler] Error:", message);
        send({ type: "error", error: `Server error: ${message}` });
      }
    },

    onClose() {
      // P14 C14-6:transport 断开不再 abort 进行中的 turn——事件继续产出进
      // eventBuffer,重连后经 init 协商补发。abort 仅由显式 abort 消息触发。
      unsubscribe?.();
      unsubscribe = null;
      stream = null;
      session = null;
      auth = null;
      activeSessionId = null;
    },
  };
}
