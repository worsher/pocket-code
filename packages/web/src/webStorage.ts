// ── Web 端设置持久化(localStorage 注入 + IndexedDB 镜像兜底) ──
import type { ApprovalPolicyModeType } from "@pocket-code/wire";

export interface WebSettings {
  mode: "lan" | "relay";
  /** LAN 直连:ws://开发机IP:端口 */
  serverUrl: string;
  /** LAN 模式匿名注册签发的持久 token */
  authToken?: string;
  /** relay 模式:relay 地址(https/wss 均可,client-core 会归一化) */
  relayUrl: string;
  /** relay 配对产物 */
  relayMachineId: string;
  relayToken?: string;
  relayPublicKey?: string;
  relayKeyId?: string;
  tunnelToken?: string;
  projectId?: string;
  model?: string;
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
  model: "claude-code",
  approvalMode: "safe",
};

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
    const settings: WebSettings = { ...DEFAULTS, ...parsed, deviceId };
    if (!parsed.deviceId) storage.setItem(KEY, JSON.stringify(settings));
    return settings;
  }

  function save(patch: Partial<WebSettings>): WebSettings {
    const next = { ...load(), ...patch };
    storage.setItem(KEY, JSON.stringify(next));
    return next;
  }

  return { load, save };
}
