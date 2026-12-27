import { useEffect, useMemo, useRef, useState } from "react";
import { RelayClient } from "@pocket-code/client-core";
import type { MachineInfoType } from "@pocket-code/wire";
import {
  removePairedMachine,
  selectPairedMachine,
  upsertPairedMachine,
  type WebSettings,
} from "../webStorage";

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
  const [onlineMachines, setOnlineMachines] = useState<MachineInfoType[]>([]);
  const [loadingOnline, setLoadingOnline] = useState(false);
  const [targetMachineId, setTargetMachineId] = useState("");
  const prevCredsRef = useRef(Boolean(settings.relayToken || settings.authToken));

  const pairedMachines = settings.pairedMachines ?? [];

  useEffect(() => {
    const hasCreds = Boolean(settings.relayToken || settings.authToken);
    setPaired(Boolean(settings.relayToken && settings.relayMachineId));
    if (!prevCredsRef.current && hasCreds) {
      setMode(settings.mode);
      if (settings.relayUrl) setRelayUrl(settings.relayUrl);
      if (settings.serverUrl) setServerUrl(settings.serverUrl);
    }
    prevCredsRef.current = hasCreds;
  }, [
    settings.mode,
    settings.relayToken,
    settings.relayMachineId,
    settings.authToken,
    settings.relayUrl,
    settings.serverUrl,
  ]);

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

  async function withTempRelayClient<T>(
    url: string,
    fn: (client: RelayClient) => Promise<T>
  ): Promise<T> {
    const client = new RelayClient({
      relayUrl: url,
      machineId: "",
      deviceId: settings.deviceId,
      deviceName: "Pocket Code Web",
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
      return await fn(client);
    } finally {
      client.close();
    }
  }

  async function fetchOnline() {
    const trimmed = relayUrl.trim();
    if (!trimmed) return;
    setLoadingOnline(true);
    setStatus("正在查询在线设备…");
    try {
      const machines = await withTempRelayClient(trimmed, (client) => client.getOnlineMachines());
      setOnlineMachines(machines);
      if (machines.length === 0) {
        setStatus("当前没有在线的 Daemon 设备");
      } else {
        setStatus(`找到 ${machines.length} 台在线设备，请选择要配对的目标（或直接输入配对码）`);
        if (machines.length === 1) {
          setTargetMachineId(machines[0].machineId);
        }
      }
    } catch (err) {
      setStatus(`查询失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingOnline(false);
    }
  }

  async function pair() {
    const trimmedRelayUrl = relayUrl.trim();
    const trimmedCode = pairCode.trim();
    if (!trimmedRelayUrl || !trimmedCode) return;

    setPairing(true);
    setStatus("配对中…");
    try {
      const resp = await withTempRelayClient(trimmedRelayUrl, async (client) => {
        if (targetMachineId) {
          return client.pairDevice(trimmedCode, targetMachineId);
        }
        const machines = await client.getOnlineMachines().catch(() => []);
        if (machines.length > 1) {
          const pairedIds = new Set(pairedMachines.map((m) => m.machineId));
          const ordered = [
            ...machines.filter((m) => !pairedIds.has(m.machineId)),
            ...machines.filter((m) => pairedIds.has(m.machineId)),
          ];
          let lastResp = { success: false, error: "配对失败" } as Awaited<
            ReturnType<RelayClient["pairDevice"]>
          >;
          for (const m of ordered) {
            lastResp = await client.pairDevice(trimmedCode, m.machineId);
            if (lastResp.success) return lastResp;
          }
          return lastResp;
        }
        return client.pairDevice(trimmedCode, machines[0]?.machineId);
      });

      if (!resp.success || !resp.token || !resp.machineId) {
        throw new Error(resp.error || "配对失败");
      }

      const patch = upsertPairedMachine(settings, {
        machineId: resp.machineId,
        machineName: resp.machineName || resp.machineId.slice(0, 8),
        relayUrl: trimmedRelayUrl,
        relayToken: resp.token,
        ...(resp.publicKey ? { relayPublicKey: resp.publicKey } : {}),
        ...(resp.keyId ? { relayKeyId: resp.keyId } : {}),
      });
      onSave(patch);
      setPairCode("");
      setPaired(true);
      setStatus(`已配对: ${resp.machineName || resp.machineId}（点击连接即可进入）`);
    } catch (err) {
      setStatus(`配对失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPairing(false);
    }
  }

  function connectMachine(machineId: string) {
    const patch = selectPairedMachine(settings, machineId);
    if (!patch) return;
    const saved = onSave(patch);
    onConnect(saved);
  }

  function deleteMachine(machineId: string) {
    const patch = removePairedMachine(settings, machineId);
    onSave(patch);
    if (targetMachineId === machineId) setTargetMachineId("");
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
          <button
            type="button"
            className={mode === "relay" ? "active" : ""}
            onClick={() => setMode("relay")}
          >
            Relay 中继
          </button>
          <button
            type="button"
            className={mode === "lan" ? "active" : ""}
            onClick={() => setMode("lan")}
          >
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
            {pairedMachines.length > 0 && (
              <div className="paired-machines-section">
                <div className="label-row">
                  <span>已配对设备（{pairedMachines.length}）</span>
                </div>
                <ul className="paired-machine-list">
                  {pairedMachines.map((m) => {
                    const isActive = m.machineId === settings.relayMachineId;
                    return (
                      <li
                        key={m.machineId}
                        className={`paired-machine-item${isActive ? " active" : ""}`}
                      >
                        <div className="paired-machine-meta">
                          <span className="paired-machine-name">
                            {m.machineName || m.machineId.slice(0, 8)}
                          </span>
                          <span className="paired-machine-id">{m.machineId.slice(0, 8)}</span>
                        </div>
                        <div className="paired-machine-actions">
                          <button
                            type="button"
                            className="btn-primary-sm"
                            onClick={() => connectMachine(m.machineId)}
                          >
                            连接
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            onClick={() => deleteMachine(m.machineId)}
                          >
                            移除
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            <label>
              <span className="label-row">
                <span>Relay 地址</span>
                <span className="label-actions">
                  {!relayUrl && suggestedRelayUrl && (
                    <button
                      type="button"
                      className="inline-fill-btn"
                      onClick={() => setRelayUrl(suggestedRelayUrl)}
                    >
                      填入当前站点
                    </button>
                  )}
                  {relayUrl && (
                    <button
                      type="button"
                      className="inline-fill-btn"
                      disabled={loadingOnline}
                      onClick={() => void fetchOnline()}
                    >
                      {loadingOnline ? "查询中…" : "查在线设备"}
                    </button>
                  )}
                </span>
              </span>
              <input
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
                placeholder="wss://relay.example.com"
              />
            </label>

            {onlineMachines.length > 0 && (
              <label>
                目标在线设备
                <select
                  className="connect-select"
                  value={targetMachineId}
                  onChange={(e) => setTargetMachineId(e.target.value)}
                >
                  <option value="">自动匹配（优先未配对设备）</option>
                  {onlineMachines.map((m) => (
                    <option key={m.machineId} value={m.machineId}>
                      {m.machineName || m.machineId.slice(0, 8)} ({m.machineId.slice(0, 8)})
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label>
              配对码（配对新设备）
              <input
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
                placeholder="daemon 显示的 8 位码"
              />
            </label>
            <button
              type="button"
              onClick={() => void pair()}
              disabled={!relayUrl || !pairCode || pairing}
            >
              {pairing ? "配对中…" : pairedMachines.length > 0 ? "配对新设备" : "配对"}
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
