// ── Web 端设置持久化(localStorage 注入 + 多设备凭证表 + IndexedDB 镜像兜底) ──
import type { ApprovalPolicyModeType, CliEffortLevelType } from "@pocket-code/wire";

const VALID_CLI_EFFORTS = new Set<CliEffortLevelType>(["low", "medium", "high", "xhigh", "max"]);

function sanitizeCliEffort(raw: unknown): CliEffortLevelType | "" | undefined {
  if (raw === "") return "";
  if (typeof raw === "string" && VALID_CLI_EFFORTS.has(raw as CliEffortLevelType)) {
    return raw as CliEffortLevelType;
  }
  return undefined;
}

export interface PairedMachine {
  machineId: string;
  machineName: string;
  relayUrl: string;
  relayToken: string;
  relayPublicKey?: string;
  relayKeyId?: string;
  projectId?: string;
  sessionId?: string;
  model?: string;
  cliModel?: string;
  cliEffort?: CliEffortLevelType | "";
  lastConnectedAt?: number;
}

export interface WebSettings {
  mode: "lan" | "relay";
  /** LAN 直连:ws://开发机IP:端口 */
  serverUrl: string;
  /** LAN 模式匿名注册签发的持久 token */
  authToken?: string;
  /** relay 模式:当前激活设备的 relay 地址(https/wss 均可,client-core 会归一化) */
  relayUrl: string;
  /** relay 当前激活设备的配对产物 */
  relayMachineId: string;
  relayMachineName?: string;
  relayToken?: string;
  relayPublicKey?: string;
  relayKeyId?: string;
  /** 已配对多设备列表 */
  pairedMachines?: PairedMachine[];
  tunnelToken?: string;
  projectId?: string;
  model?: string;
  cliModel?: string;
  cliEffort?: CliEffortLevelType | "";
  approvalMode?: ApprovalPolicyModeType;
  sessionId?: string;
  notificationsEnabled?: boolean;
  /** 是否在打开 PWA/网页时自动重连（手动点“断开”时置为 false） */
  autoConnect?: boolean;
  deviceId: string;
}

const KEY = "pocket-code-web-settings";
const IDB_NAME = "pocket-code-web";
const IDB_STORE = "kv";
const IDB_KEY = "settings";

const DEFAULTS: Omit<WebSettings, "deviceId"> = {
  mode: "relay",
  serverUrl: "ws://localhost:8787",
  relayUrl: "",
  relayMachineId: "",
  pairedMachines: [],
  model: "claude-code",
  approvalMode: "safe",
};

function sanitizePairedMachines(raw: unknown): PairedMachine[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PairedMachine[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Partial<PairedMachine>;
    const machineId = typeof obj.machineId === "string" ? obj.machineId.trim() : "";
    const relayUrl = typeof obj.relayUrl === "string" ? obj.relayUrl.trim() : "";
    const relayToken = typeof obj.relayToken === "string" ? obj.relayToken.trim() : "";
    if (!machineId || !relayUrl || !relayToken || seen.has(machineId)) continue;
    seen.add(machineId);
    out.push({
      machineId,
      machineName:
        typeof obj.machineName === "string" && obj.machineName.trim()
          ? obj.machineName.trim()
          : machineId.slice(0, 8),
      relayUrl,
      relayToken,
      ...(typeof obj.relayPublicKey === "string" && obj.relayPublicKey
        ? { relayPublicKey: obj.relayPublicKey }
        : {}),
      ...(typeof obj.relayKeyId === "string" && obj.relayKeyId ? { relayKeyId: obj.relayKeyId } : {}),
      ...(typeof obj.projectId === "string" && obj.projectId ? { projectId: obj.projectId } : {}),
      ...(typeof obj.sessionId === "string" && obj.sessionId ? { sessionId: obj.sessionId } : {}),
      ...(typeof obj.model === "string" && obj.model ? { model: obj.model } : {}),
      ...(typeof obj.cliModel === "string" && obj.cliModel.trim()
        ? { cliModel: obj.cliModel.trim() }
        : {}),
      ...(sanitizeCliEffort(obj.cliEffort) !== undefined
        ? { cliEffort: sanitizeCliEffort(obj.cliEffort) }
        : {}),
      ...(typeof obj.lastConnectedAt === "number" ? { lastConnectedAt: obj.lastConnectedAt } : {}),
    });
  }
  return out;
}

function withMigratedMachines(settings: WebSettings): WebSettings {
  const list = sanitizePairedMachines(settings.pairedMachines);
  if (
    settings.relayMachineId?.trim() &&
    settings.relayToken?.trim() &&
    settings.relayUrl?.trim() &&
    !list.some((m) => m.machineId === settings.relayMachineId)
  ) {
    list.push({
      machineId: settings.relayMachineId.trim(),
      machineName: settings.relayMachineName?.trim() || settings.relayMachineId.slice(0, 8),
      relayUrl: settings.relayUrl.trim(),
      relayToken: settings.relayToken.trim(),
      ...(settings.relayPublicKey ? { relayPublicKey: settings.relayPublicKey } : {}),
      ...(settings.relayKeyId ? { relayKeyId: settings.relayKeyId } : {}),
      ...(settings.projectId ? { projectId: settings.projectId } : {}),
      ...(settings.sessionId ? { sessionId: settings.sessionId } : {}),
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.cliModel ? { cliModel: settings.cliModel } : {}),
      ...(sanitizeCliEffort(settings.cliEffort) ? { cliEffort: sanitizeCliEffort(settings.cliEffort) } : {}),
    });
  }
  return { ...settings, pairedMachines: list };
}

function snapshotActiveMachine(settings: WebSettings): PairedMachine[] {
  const list = sanitizePairedMachines(withMigratedMachines(settings).pairedMachines);
  if (
    settings.mode !== "relay" ||
    !settings.relayMachineId?.trim() ||
    !settings.relayToken?.trim() ||
    !settings.relayUrl?.trim()
  ) {
    return list;
  }
  const idx = list.findIndex((m) => m.machineId === settings.relayMachineId);
  const existing = idx >= 0 ? list[idx] : undefined;
  const updated: PairedMachine = {
    machineId: settings.relayMachineId.trim(),
    machineName:
      settings.relayMachineName?.trim() ||
      existing?.machineName ||
      settings.relayMachineId.slice(0, 8),
    relayUrl: settings.relayUrl.trim(),
    relayToken: settings.relayToken.trim(),
    ...(settings.relayPublicKey
      ? { relayPublicKey: settings.relayPublicKey }
      : existing?.relayPublicKey
        ? { relayPublicKey: existing.relayPublicKey }
        : {}),
    ...(settings.relayKeyId
      ? { relayKeyId: settings.relayKeyId }
      : existing?.relayKeyId
        ? { relayKeyId: existing.relayKeyId }
        : {}),
    ...(settings.projectId ? { projectId: settings.projectId } : {}),
    ...(settings.sessionId ? { sessionId: settings.sessionId } : {}),
    ...(settings.model ? { model: settings.model } : {}),
    ...(settings.cliModel ? { cliModel: settings.cliModel } : {}),
    ...(sanitizeCliEffort(settings.cliEffort) ? { cliEffort: sanitizeCliEffort(settings.cliEffort) } : {}),
    ...(existing?.lastConnectedAt !== undefined
      ? { lastConnectedAt: existing.lastConnectedAt }
      : {}),
  };
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = updated;
    return next;
  }
  return [...list, updated];
}

export function upsertPairedMachine(
  settings: WebSettings,
  entry: PairedMachine
): Partial<WebSettings> {
  const list = snapshotActiveMachine(settings);
  const idx = list.findIndex((m) => m.machineId === entry.machineId);
  const prev = idx >= 0 ? list[idx] : undefined;
  const merged: PairedMachine = {
    ...prev,
    ...entry,
    machineName:
      entry.machineName?.trim() || prev?.machineName || entry.machineId.slice(0, 8),
    projectId: entry.projectId ?? prev?.projectId,
    sessionId: entry.sessionId ?? prev?.sessionId,
    model: entry.model ?? prev?.model ?? settings.model,
    cliModel: entry.cliModel ?? prev?.cliModel,
    cliEffort: entry.cliEffort ?? prev?.cliEffort,
    lastConnectedAt: Date.now(),
  };
  const nextList = idx >= 0 ? list.map((m, i) => (i === idx ? merged : m)) : [...list, merged];
  return {
    mode: "relay",
    relayUrl: merged.relayUrl,
    relayMachineId: merged.machineId,
    relayMachineName: merged.machineName,
    relayToken: merged.relayToken,
    relayPublicKey: merged.relayPublicKey,
    relayKeyId: merged.relayKeyId,
    projectId: merged.projectId,
    sessionId: merged.sessionId,
    model: merged.model,
    cliModel: merged.cliModel,
    cliEffort: merged.cliEffort,
    pairedMachines: nextList,
  };
}

export function selectPairedMachine(
  settings: WebSettings,
  machineId: string
): Partial<WebSettings> | null {
  const list = snapshotActiveMachine(settings);
  const idx = list.findIndex((m) => m.machineId === machineId);
  if (idx < 0) return null;
  const target = { ...list[idx], lastConnectedAt: Date.now() };
  const nextList = list.map((m, i) => (i === idx ? target : m));
  return {
    mode: "relay",
    relayUrl: target.relayUrl,
    relayMachineId: target.machineId,
    relayMachineName: target.machineName,
    relayToken: target.relayToken,
    relayPublicKey: target.relayPublicKey,
    relayKeyId: target.relayKeyId,
    projectId: target.projectId,
    sessionId: target.sessionId,
    model: target.model || settings.model,
    cliModel: target.cliModel,
    cliEffort: target.cliEffort,
    autoConnect: true,
    pairedMachines: nextList,
  };
}

export function updatePairedMachine(
  settings: WebSettings,
  machineId: string,
  patch: { machineName?: string; relayUrl?: string }
): Partial<WebSettings> | null {
  const list = snapshotActiveMachine(settings);
  const idx = list.findIndex((m) => m.machineId === machineId);
  if (idx < 0) return null;
  const existing = list[idx];
  const nextName =
    patch.machineName !== undefined
      ? patch.machineName.trim() || machineId.slice(0, 8)
      : existing.machineName;
  const nextRelayUrl =
    patch.relayUrl !== undefined && patch.relayUrl.trim()
      ? patch.relayUrl.trim()
      : existing.relayUrl;
  const updated: PairedMachine = {
    ...existing,
    machineName: nextName,
    relayUrl: nextRelayUrl,
  };
  const nextList = list.map((m, i) => (i === idx ? updated : m));
  if (settings.relayMachineId === machineId) {
    return {
      pairedMachines: nextList,
      relayMachineName: nextName,
      relayUrl: nextRelayUrl,
    };
  }
  return { pairedMachines: nextList };
}

export function removePairedMachine(
  settings: WebSettings,
  machineId: string
): Partial<WebSettings> {
  const list = snapshotActiveMachine(settings).filter((m) => m.machineId !== machineId);
  if (settings.relayMachineId !== machineId) {
    return { pairedMachines: list };
  }
  const fallback = list[0];
  if (fallback) {
    return {
      relayUrl: fallback.relayUrl,
      relayMachineId: fallback.machineId,
      relayMachineName: fallback.machineName,
      relayToken: fallback.relayToken,
      relayPublicKey: fallback.relayPublicKey,
      relayKeyId: fallback.relayKeyId,
      projectId: fallback.projectId,
      sessionId: fallback.sessionId,
      model: fallback.model || settings.model,
      autoConnect: false,
      pairedMachines: list,
    };
  }
  return {
    relayMachineId: "",
    relayMachineName: undefined,
    relayToken: undefined,
    relayPublicKey: undefined,
    relayKeyId: undefined,
    projectId: undefined,
    sessionId: undefined,
    autoConnect: false,
    pairedMachines: [],
  };
}

export function canAutoConnect(settings: WebSettings): boolean {
  if (settings.autoConnect === false) return false;
  if (settings.mode === "relay") {
    return Boolean(
      settings.relayUrl.trim() &&
        settings.relayMachineId.trim() &&
        settings.relayToken?.trim()
    );
  }
  if (settings.mode === "lan") {
    return Boolean(settings.serverUrl.trim() && settings.authToken?.trim());
  }
  return false;
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === "undefined") return false;
  try {
    const persist = navigator.storage?.persist;
    if (typeof persist !== "function") return false;
    return await persist.call(navigator.storage);
  } catch {
    return false;
  }
}

function openSettingsIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function mirrorSettingsToIdb(settings: WebSettings): Promise<void> {
  const db = await openSettingsIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(settings, IDB_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function restoreSettingsFromIdb(): Promise<Partial<WebSettings> | null> {
  const db = await openSettingsIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => {
        const val = req.result;
        db.close();
        if (val && typeof val === "object" && !Array.isArray(val)) {
          resolve(val as Partial<WebSettings>);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export function createSettingsStore(storage: Pick<Storage, "getItem" | "setItem">) {
  function load(): WebSettings {
    let parsed: Partial<WebSettings> = {};
    try {
      const raw = JSON.parse(storage.getItem(KEY) || "{}");
      if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw;
    } catch {
      /* 损坏的存档按空处理 */
    }
    const deviceId = parsed.deviceId || `web_${Math.random().toString(36).slice(2, 10)}`;
    const settings = withMigratedMachines({ ...DEFAULTS, ...parsed, deviceId });
    if (!parsed.deviceId) storage.setItem(KEY, JSON.stringify(settings));
    return settings;
  }

  function save(patch: Partial<WebSettings>): WebSettings {
    const merged: WebSettings = { ...load(), ...patch };
    const next =
      patch.pairedMachines !== undefined
        ? { ...merged, pairedMachines: sanitizePairedMachines(patch.pairedMachines) }
        : { ...merged, pairedMachines: snapshotActiveMachine(merged) };
    storage.setItem(KEY, JSON.stringify(next));
    return next;
  }

  return { load, save };
}
