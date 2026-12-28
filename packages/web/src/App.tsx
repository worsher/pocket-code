import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ConnectPage from "./pages/ConnectPage";
import ChatPage from "./pages/ChatPage";
import FilesPage from "./pages/FilesPage";
import DiffDrawer from "./components/DiffDrawer";
import GeekPanel from "./components/GeekPanel";
import PreviewPanel from "./components/PreviewPanel";
import SettingsModal from "./components/SettingsModal";
import {
  canAutoConnect,
  createSettingsStore,
  mirrorSettingsToIdb,
  removePairedMachine,
  requestPersistentStorage,
  restoreSettingsFromIdb,
  selectPairedMachine,
  updatePairedMachine,
  type WebSettings,
} from "./webStorage";
import { WebAgentStore } from "./webAgentStore";
import { useWebAgent } from "./useWebAgent";
import {
  disableWebNotifications,
  enableWebNotifications,
  isNotificationSupported,
} from "./webNotifications";

type TabKey = "chat" | "diff" | "files" | "preview" | "geek";

export default function App() {
  const settingsStore = useMemo(() => createSettingsStore(window.localStorage), []);
  const [settings, setSettings] = useState<WebSettings>(() => settingsStore.load());
  const [store, setStore] = useState<WebAgentStore | null>(null);
  const [offlineGeek, setOfflineGeek] = useState(false);
  const [tab, setTab] = useState<TabKey>("chat");
  const autoTriedRef = useRef(false);

  const saveSettings = useCallback(
    (patch: Partial<WebSettings>): WebSettings => {
      const next = settingsStore.save(patch);
      setSettings(next);
      void mirrorSettingsToIdb(next);
      if (patch.relayToken || patch.authToken) {
        void requestPersistentStorage();
      }
      return next;
    },
    [settingsStore]
  );

  const openConnection = useCallback(
    (target: WebSettings) => {
      const saved = saveSettings({ ...target, autoConnect: true });
      setOfflineGeek(false);
      const st = new WebAgentStore(saved, (patch) => {
        saveSettings(patch);
      });
      st.connect();
      setStore(st);
    },
    [saveSettings]
  );

  useEffect(() => {
    if (autoTriedRef.current) return;
    autoTriedRef.current = true;
    let cancelled = false;
    const initial = settingsStore.load();

    if (canAutoConnect(initial)) {
      void requestPersistentStorage();
      void mirrorSettingsToIdb(initial);
      openConnection(initial);
      return;
    }

    if (!initial.relayToken && !initial.authToken) {
      void restoreSettingsFromIdb().then((recovered) => {
        if (!recovered) return;
        const hasRelayCreds = Boolean(
          recovered.relayToken && recovered.relayMachineId && recovered.relayUrl
        );
        const hasLanCreds = Boolean(recovered.authToken && recovered.serverUrl);
        if (!hasRelayCreds && !hasLanCreds) return;
        const merged = saveSettings(recovered);
        if (!cancelled && canAutoConnect(merged)) {
          void requestPersistentStorage();
          openConnection(merged);
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [openConnection, saveSettings, settingsStore]);

  const handleSwitchMachine = useCallback(
    (machineId: string) => {
      const patch = selectPairedMachine(settingsStore.load(), machineId);
      if (!patch) return;
      store?.disconnect();
      const next = saveSettings(patch);
      openConnection(next);
    },
    [openConnection, saveSettings, settingsStore, store]
  );

  const handleAddMachine = useCallback(() => {
    store?.disconnect();
    setStore(null);
    saveSettings({ autoConnect: false });
  }, [saveSettings, store]);

  const handleUpdateMachine = useCallback(
    (machineId: string, patch: { machineName?: string; relayUrl?: string }) => {
      const current = settingsStore.load();
      const isActive = current.mode === "relay" && current.relayMachineId === machineId;
      const prevRelayUrl = current.relayUrl;
      const update = updatePairedMachine(current, machineId, patch);
      if (!update) return;
      const next = saveSettings(update);
      if (isActive && next.relayUrl !== prevRelayUrl) {
        store?.disconnect();
        openConnection(next);
      }
    },
    [openConnection, saveSettings, settingsStore, store]
  );

  const handleRemoveMachine = useCallback(
    (machineId: string) => {
      const current = settingsStore.load();
      const wasActive = current.relayMachineId === machineId;
      const patch = removePairedMachine(current, machineId);
      const next = saveSettings(patch);
      if (wasActive) {
        store?.disconnect();
        if (next.relayMachineId && next.relayToken) {
          openConnection(next);
        } else {
          setStore(null);
        }
      }
    },
    [openConnection, saveSettings, settingsStore, store]
  );

  const handleUpdateLanServer = useCallback(
    (serverUrl: string) => {
      const trimmed = serverUrl.trim();
      if (!trimmed) return;
      const next = saveSettings({ mode: "lan", serverUrl: trimmed });
      store?.disconnect();
      openConnection(next);
    },
    [openConnection, saveSettings, store]
  );

  if (offlineGeek && !store) {
    return (
      <div className="app">
        <header className="topbar">
          <div className="brand">
            <span className="conn-dot off" title="离线模式" />
            <span className="brand-name">Pocket Code · 离线 Geek 模式</span>
          </div>
          <div className="topbar-actions">
            <button type="button" onClick={() => setOfflineGeek(false)}>
              返回连接
            </button>
          </div>
        </header>
        <main className="content">
          <div className="tab-pane">
            <GeekPanel store={null} />
          </div>
        </main>
      </div>
    );
  }

  if (!store) {
    return (
      <ConnectPage
        settings={settings}
        onSave={saveSettings}
        onEnterOfflineGeek={() => setOfflineGeek(true)}
        onConnect={(s: WebSettings) => openConnection(s)}
      />
    );
  }
  return (
    <Main
      store={store}
      settings={settings}
      onSaveSettings={saveSettings}
      onSwitchMachine={handleSwitchMachine}
      onUpdateMachine={handleUpdateMachine}
      onRemoveMachine={handleRemoveMachine}
      onAddMachine={handleAddMachine}
      onUpdateLanServer={handleUpdateLanServer}
      tab={tab}
      onTab={setTab}
      onDisconnect={() => {
        store.disconnect();
        setStore(null);
        saveSettings({ autoConnect: false });
      }}
    />
  );
}

function Main({
  store,
  settings,
  onSaveSettings,
  onSwitchMachine,
  onUpdateMachine,
  onRemoveMachine,
  onAddMachine,
  onUpdateLanServer,
  tab,
  onTab,
  onDisconnect,
}: {
  store: WebAgentStore;
  settings: WebSettings;
  onSaveSettings(patch: Partial<WebSettings>): void;
  onSwitchMachine(machineId: string): void;
  onUpdateMachine(machineId: string, patch: { machineName?: string; relayUrl?: string }): void;
  onRemoveMachine(machineId: string): void;
  onAddMachine(): void;
  onUpdateLanServer(serverUrl: string): void;
  tab: TabKey;
  onTab(t: TabKey): void;
  onDisconnect(): void;
}) {
  const state = useWebAgent(store);
  const [notifBusy, setNotifBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const pendingCount = state.pendingApprovals.length;
  const changedCount = Object.keys(state.changedFiles).length;

  async function toggleNotifications() {
    if (notifBusy) return;
    setNotifBusy(true);
    try {
      if (state.notificationsEnabled) {
        await disableWebNotifications(settings.deviceId, settings.relayUrl);
        store.setNotificationsEnabled(false);
      } else {
        const res = await enableWebNotifications(settings.deviceId, settings.relayUrl);
        if (res.granted) {
          store.setNotificationsEnabled(true);
        }
      }
    } finally {
      setNotifBusy(false);
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span
            className={`conn-dot ${state.connected ? "on" : "off"}`}
            title={state.connected ? "已连接" : "已断开"}
          />
          {settings.mode === "relay" && (settings.pairedMachines?.length ?? 0) > 0 ? (
            <>
              <span className="brand-name hide-xs">Pocket Code</span>
              <select
                className="machine-select"
                aria-label="切换设备"
                value={settings.relayMachineId}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "__add__") {
                    onAddMachine();
                  } else if (v && v !== settings.relayMachineId) {
                    onSwitchMachine(v);
                  }
                }}
              >
                {(settings.pairedMachines ?? []).map((m) => (
                  <option key={m.machineId} value={m.machineId}>
                    {m.machineName || m.machineId.slice(0, 8)}
                  </option>
                ))}
                <option value="__add__">+ 配对新设备…</option>
              </select>
            </>
          ) : (
            <span className="brand-name">Pocket Code</span>
          )}
        </div>
        <nav className="desktop-nav">
          <button
            type="button"
            className={tab === "chat" ? "active" : ""}
            onClick={() => onTab("chat")}
          >
            Chat
            {pendingCount > 0 && <span className="nav-badge urgent">{pendingCount}</span>}
          </button>
          <button
            type="button"
            className={tab === "diff" ? "active" : ""}
            onClick={() => onTab("diff")}
          >
            Diff
            {changedCount > 0 && <span className="nav-badge">{changedCount}</span>}
          </button>
          <button
            type="button"
            className={tab === "files" ? "active" : ""}
            onClick={() => onTab("files")}
          >
            Files
          </button>
          <button
            type="button"
            className={tab === "preview" ? "active" : ""}
            onClick={() => onTab("preview")}
          >
            预览
          </button>
          <button
            type="button"
            className={tab === "geek" ? "active" : ""}
            onClick={() => onTab("geek")}
          >
            Geek
          </button>
        </nav>
        <div className="topbar-actions">
          {isNotificationSupported() && (
            <button
              type="button"
              className={`notif-btn${state.notificationsEnabled ? " on" : ""}`}
              title={state.notificationsEnabled ? "关闭后台通知" : "开启后台通知"}
              disabled={notifBusy}
              onClick={() => void toggleNotifications()}
            >
              {state.notificationsEnabled ? "🔔" : "🔕"}
            </button>
          )}
          <button type="button" onClick={() => setSettingsOpen(true)}>
            设置
          </button>
          <button type="button" onClick={onDisconnect}>
            断开
          </button>
        </div>
      </header>
      {state.authError && <div className="auth-error">{state.authError}</div>}
      <main className="content">
        <div className={`tab-pane${tab === "chat" ? "" : " hidden"}`}>
          <ChatPage store={store} />
        </div>
        <div className={`tab-pane${tab === "diff" ? "" : " hidden"}`}>
          <DiffDrawer store={store} />
        </div>
        <div className={`tab-pane${tab === "files" ? "" : " hidden"}`}>
          <FilesPage store={store} />
        </div>
        <div className={`tab-pane${tab === "preview" ? "" : " hidden"}`}>
          <PreviewPanel store={store} settings={settings} onSaveSettings={onSaveSettings} />
        </div>
        <div className={`tab-pane${tab === "geek" ? "" : " hidden"}`}>
          <GeekPanel store={store} />
        </div>
      </main>
      <nav className="mobile-bottom-nav" aria-label="主导航">
        <button
          type="button"
          className={tab === "chat" ? "active" : ""}
          onClick={() => onTab("chat")}
        >
          <span className="nav-label">Chat</span>
          {pendingCount > 0 && <span className="nav-badge urgent">{pendingCount}</span>}
        </button>
        <button
          type="button"
          className={tab === "diff" ? "active" : ""}
          onClick={() => onTab("diff")}
        >
          <span className="nav-label">Diff</span>
          {changedCount > 0 && <span className="nav-badge">{changedCount}</span>}
        </button>
        <button
          type="button"
          className={tab === "files" ? "active" : ""}
          onClick={() => onTab("files")}
        >
          <span className="nav-label">Files</span>
        </button>
        <button
          type="button"
          className={tab === "preview" ? "active" : ""}
          onClick={() => onTab("preview")}
        >
          <span className="nav-label">预览</span>
        </button>
        <button
          type="button"
          className={tab === "geek" ? "active" : ""}
          onClick={() => onTab("geek")}
        >
          <span className="nav-label">Geek</span>
        </button>
      </nav>
      {settingsOpen && (
        <SettingsModal
          settings={settings}
          connected={state.connected}
          onClose={() => setSettingsOpen(false)}
          onSaveSettings={onSaveSettings}
          onUpdateMachine={onUpdateMachine}
          onSwitchMachine={onSwitchMachine}
          onRemoveMachine={onRemoveMachine}
          onAddMachine={onAddMachine}
          onUpdateLanServer={onUpdateLanServer}
        />
      )}
    </div>
  );
}
