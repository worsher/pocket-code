import { useMemo, useState } from "react";
import ConnectPage from "./pages/ConnectPage";
import ChatPage from "./pages/ChatPage";
import FilesPage from "./pages/FilesPage";
import DiffDrawer from "./components/DiffDrawer";
import GeekPanel from "./components/GeekPanel";
import PreviewPanel from "./components/PreviewPanel";
import { createSettingsStore, type WebSettings } from "./webStorage";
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

  const saveSettings = (patch: Partial<WebSettings>): WebSettings => {
    const next = settingsStore.save(patch);
    setSettings(next);
    return next;
  };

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
        onConnect={(s: WebSettings) => {
          setOfflineGeek(false);
          setSettings(s);
          const st = new WebAgentStore(s, (patch) => {
            saveSettings(patch);
          });
          st.connect();
          setStore(st);
        }}
      />
    );
  }
  return (
    <Main
      store={store}
      settings={settings}
      onSaveSettings={saveSettings}
      tab={tab}
      onTab={setTab}
      onDisconnect={() => {
        store.disconnect();
        setStore(null);
      }}
    />
  );
}

function Main({
  store,
  settings,
  onSaveSettings,
  tab,
  onTab,
  onDisconnect,
}: {
  store: WebAgentStore;
  settings: WebSettings;
  onSaveSettings(patch: Partial<WebSettings>): void;
  tab: TabKey;
  onTab(t: TabKey): void;
  onDisconnect(): void;
}) {
  const state = useWebAgent(store);
  const [notifBusy, setNotifBusy] = useState(false);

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
          <span className="brand-name">Pocket Code</span>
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
    </div>
  );
}
