import { useEffect, useMemo, useRef, useState } from "react";
import { RelayClient } from "@pocket-code/client-core";
import type { WebSettings } from "../webStorage";

interface Props {
  settings: WebSettings;
  onSave(patch: Partial<WebSettings>): WebSettings;
  onConnect(settings: WebSettings): void;
  onEnterOfflineGeek?(): void;
}

export default function ConnectPage({ settings, onSave, onConnect, onEnterOfflineGeek }: Props) {
  const [mode, setMode] = useState<WebSettings["mode"]>(settings.mode);
  const [serverUrl, setServerUrl] = useState(settings.serverUrl);
  const [relayUrl, setRelayUrl] = useState(settings.relayUrl);
  const [pairCode, setPairCode] = useState("");
  const [status, setStatus] = useState("");
  const [paired, setPaired] = useState(Boolean(settings.relayToken && settings.relayMachineId));
  const [pairing, setPairing] = useState(false);
  const prevCredsRef = useRef(Boolean(settings.relayToken || settings.authToken));

  useEffect(() => {
    const hasCreds = Boolean(settings.relayToken || settings.authToken);
    setPaired(Boolean(settings.relayToken && settings.relayMachineId));
    if (!prevCredsRef.current && hasCreds) {
      setMode(settings.mode);
      if (settings.relayUrl) setRelayUrl(settings.relayUrl);
      if (settings.serverUrl) setServerUrl(settings.serverUrl);
    }
    prevCredsRef.current = hasCreds;
  }, [settings.mode, settings.relayToken, settings.relayMachineId, settings.authToken, settings.relayUrl, settings.serverUrl]);

  const baseUrl = import.meta.env.BASE_URL || "/";
  const suggestedRelayUrl = useMemo(() => {
    const envDefault = import.meta.env.VITE_DEFAULT_RELAY_URL?.trim();
    if (envDefault) return envDefault;
    if (typeof window === "undefined") return "";
    const { protocol, host, hostname } = window.location;
    const suffix = baseUrl !== "/" ? "/relay" : "";
    if (protocol === "https:") return `wss://${host}${suffix}`;
    if (protocol === "http:" && hostname !== "localhost" && hostname !== "127.0.0.1") {
      return `ws://${host}${suffix}`;
    }
    return "";
  }, [baseUrl]);

  async function pair() {
    setPairing(true);
    setStatus("配对中…");
    const saved = onSave({ mode: "relay", relayUrl });
    const client = new RelayClient({
      relayUrl: saved.relayUrl,
      machineId: "",
      deviceId: saved.deviceId,
      deviceName: "Pocket Code Web",
      onTokenPersist: (token, machineId) =>
        onSave({ relayToken: token, relayMachineId: machineId }),
      onEncryptionKeyPersist: (key) =>
        onSave({ relayPublicKey: key.publicKey, relayKeyId: key.keyId }),
    });
    client.connect();
    try {
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error("连接 relay 超时")), 10000);
        client.onopen = () => {
          clearTimeout(timer);
          res();
        };
        client.onerror = (e) => {
          clearTimeout(timer);
          rej(new Error(e.message));
        };
      });
      const resp = await client.pairDevice(pairCode.trim());
      if (!resp.success || !resp.token || !resp.machineId) {
        throw new Error(resp.error || "配对失败");
      }
      client.updateToken(resp.token, resp.machineId);
      setStatus(`已配对: ${resp.machineName || resp.machineId}`);
      setPaired(true);
    } catch (err) {
      setStatus(`配对失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      client.close();
      setPairing(false);
    }
  }

  function connect() {
    const saved = onSave(mode === "lan" ? { mode, serverUrl } : { mode, relayUrl });
    onConnect(saved);
  }

  return (
    <div className="connect-page">
      <div className="connect-card">
        <div className="connect-brand">
          <img src={`${baseUrl}icon.svg`} alt="Pocket Code" width={40} height={40} />
          <h1>Pocket Code</h1>
        </div>
        <div className="mode-switch">
          <button type="button" className={mode === "relay" ? "active" : ""} onClick={() => setMode("relay")}>
            Relay 中继
          </button>
          <button type="button" className={mode === "lan" ? "active" : ""} onClick={() => setMode("lan")}>
            局域网直连
          </button>
        </div>
        {mode === "lan" ? (
          <label>
            Daemon 地址
            <input
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              placeholder="ws://192.168.1.10:8787"
            />
          </label>
        ) : (
          <>
            <label>
              <span className="label-row">
                <span>Relay 地址</span>
                {!relayUrl && suggestedRelayUrl && (
                  <button
                    type="button"
                    className="inline-fill-btn"
                    onClick={() => setRelayUrl(suggestedRelayUrl)}
                  >
                    填入当前站点地址
                  </button>
                )}
              </span>
              <input
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
                placeholder="wss://relay.example.com"
              />
            </label>
            <label>
              配对码
              <input
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
                placeholder="daemon 显示的 8 位码"
              />
            </label>
            <button type="button" onClick={() => void pair()} disabled={!relayUrl || !pairCode || pairing}>
              {pairing ? "配对中…" : "配对"}
            </button>
            {paired && <div className="hint paired-hint">✓ 已有配对凭证，可直接连接</div>}
          </>
        )}
        <button
          type="button"
          className="primary"
          onClick={connect}
          disabled={mode === "relay" && !paired}
        >
          连接
        </button>
        {onEnterOfflineGeek && (
          <button type="button" onClick={onEnterOfflineGeek}>
            离线 Geek 应急模式（本地 OPFS + 预览）
          </button>
        )}
        {status && <div className="status">{status}</div>}
        <p className="hint">
          提示：https 部署下浏览器会阻断 ws:// 局域网直连（mixed-content）；本地 http 开发页或 relay(wss) 不受影响。
        </p>
      </div>
    </div>
  );
}
