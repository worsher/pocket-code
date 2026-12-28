import { useEffect, useState } from "react";
import type { PairedMachine, WebSettings } from "../webStorage";

interface Props {
  settings: WebSettings;
  connected: boolean;
  onClose(): void;
  onSaveSettings(patch: Partial<WebSettings>): void;
  onUpdateMachine(machineId: string, patch: { machineName?: string; relayUrl?: string }): void;
  onSwitchMachine(machineId: string): void;
  onRemoveMachine(machineId: string): void;
  onAddMachine(): void;
  onUpdateLanServer(serverUrl: string): void;
}

function MachineSettingsCard({
  machine,
  isActive,
  onSave,
  onSwitch,
  onRemove,
}: {
  machine: PairedMachine;
  isActive: boolean;
  onSave(machineId: string, patch: { machineName?: string; relayUrl?: string }): void;
  onSwitch(machineId: string): void;
  onRemove(machineId: string): void;
}) {
  const [name, setName] = useState(machine.machineName);
  const [relayUrl, setRelayUrl] = useState(machine.relayUrl);
  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    setName(machine.machineName);
    setRelayUrl(machine.relayUrl);
  }, [machine.machineName, machine.relayUrl]);

  const trimmedName = name.trim();
  const trimmedRelayUrl = relayUrl.trim();
  const effectiveName = trimmedName || machine.machineId.slice(0, 8);
  const nameChanged = effectiveName !== machine.machineName;
  const urlChanged = trimmedRelayUrl !== machine.relayUrl;
  const canSave = (nameChanged || urlChanged) && Boolean(trimmedRelayUrl);

  function save() {
    if (!canSave) return;
    onSave(machine.machineId, { machineName: effectiveName, relayUrl: trimmedRelayUrl });
    setFeedback(isActive && urlChanged ? "已保存并重连" : "已保存");
    setTimeout(() => setFeedback(""), 1800);
  }

  return (
    <div className={`settings-machine-card${isActive ? " active" : ""}`}>
      <div className="settings-machine-head">
        <div className="settings-machine-id-wrap">
          <span className="settings-machine-id">{machine.machineId}</span>
          {isActive && <span className="settings-badge-active">当前</span>}
        </div>
        <div className="settings-machine-head-actions">
          {!isActive && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onSwitch(machine.machineId)}
            >
              切换
            </button>
          )}
          <button
            type="button"
            className="btn-secondary"
            onClick={() => onRemove(machine.machineId)}
          >
            移除
          </button>
        </div>
      </div>

      <label className="settings-field">
        <span>连接名称</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={machine.machineId.slice(0, 8)}
        />
      </label>

      <label className="settings-field">
        <span>Relay 地址</span>
        <input
          value={relayUrl}
          onChange={(e) => setRelayUrl(e.target.value)}
          placeholder="wss://relay.example.com/relay"
        />
      </label>

      <div className="settings-actions-row">
        {feedback && <span className="settings-feedback">{feedback}</span>}
        <button
          type="button"
          className="btn-primary-sm"
          disabled={!canSave}
          onClick={save}
        >
          保存
        </button>
      </div>
    </div>
  );
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export default function SettingsModal({
  settings,
  connected,
  onClose,
  onSaveSettings,
  onUpdateMachine,
  onSwitchMachine,
  onRemoveMachine,
  onAddMachine,
  onUpdateLanServer,
}: Props) {
  const [lanUrl, setLanUrl] = useState(settings.serverUrl);
  const [tunnelToken, setTunnelToken] = useState(settings.tunnelToken ?? "");
  const [showToken, setShowToken] = useState(false);
  const [tokenFeedback, setTokenFeedback] = useState("");
  const [copiedDeviceId, setCopiedDeviceId] = useState(false);

  useEffect(() => {
    setLanUrl(settings.serverUrl);
  }, [settings.serverUrl]);

  useEffect(() => {
    setTunnelToken(settings.tunnelToken ?? "");
  }, [settings.tunnelToken]);

  const pairedMachines = settings.pairedMachines ?? [];
  const tokenChanged = tunnelToken !== (settings.tunnelToken ?? "");
  const lanChanged = Boolean(lanUrl.trim()) && lanUrl.trim() !== settings.serverUrl;

  function saveTunnelToken() {
    onSaveSettings({ tunnelToken });
    setTokenFeedback("已保存");
    setTimeout(() => setTokenFeedback(""), 1800);
  }

  async function copyDeviceId() {
    let ok: boolean;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(settings.deviceId);
        ok = true;
      } else {
        ok = fallbackCopyText(settings.deviceId);
      }
    } catch {
      ok = fallbackCopyText(settings.deviceId);
    }
    if (ok) {
      setCopiedDeviceId(true);
      setTimeout(() => setCopiedDeviceId(false), 1600);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>设置</h3>
          <div className="modal-head-actions">
            <button type="button" className="btn-secondary" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
        <div className="modal-body settings-modal-body">
          {settings.mode === "relay" ? (
            <section className="settings-section">
              <div className="settings-section-head">
                <h4>连接与设备管理</h4>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    onClose();
                    onAddMachine();
                  }}
                >
                  + 配对新设备
                </button>
              </div>
              {pairedMachines.length === 0 ? (
                <div className="modal-empty">暂无已配对设备</div>
              ) : (
                <div className="settings-machine-list">
                  {pairedMachines.map((m) => (
                    <MachineSettingsCard
                      key={m.machineId}
                      machine={m}
                      isActive={m.machineId === settings.relayMachineId}
                      onSave={onUpdateMachine}
                      onSwitch={onSwitchMachine}
                      onRemove={onRemoveMachine}
                    />
                  ))}
                </div>
              )}
            </section>
          ) : (
            <section className="settings-section">
              <div className="settings-section-head">
                <h4>局域网直连地址</h4>
              </div>
              <label className="settings-field">
                <span>Daemon 地址</span>
                <input
                  value={lanUrl}
                  onChange={(e) => setLanUrl(e.target.value)}
                  placeholder="ws://192.168.1.10:8787"
                />
              </label>
              <div className="settings-actions-row">
                <button
                  type="button"
                  className="btn-primary-sm"
                  disabled={!lanChanged}
                  onClick={() => onUpdateLanServer(lanUrl)}
                >
                  保存并重连
                </button>
              </div>
            </section>
          )}

          <section className="settings-section">
            <div className="settings-section-head">
              <h4>预览隧道设置</h4>
            </div>
            <label className="settings-field">
              <span>TUNNEL_TOKEN</span>
              <div className="settings-input-row">
                <input
                  type={showToken ? "text" : "password"}
                  value={tunnelToken}
                  onChange={(e) => setTunnelToken(e.target.value)}
                  placeholder="TUNNEL_TOKEN（可选）"
                />
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setShowToken((v) => !v)}
                >
                  {showToken ? "隐藏" : "显示"}
                </button>
              </div>
            </label>
            <div className="settings-actions-row">
              {tokenFeedback && <span className="settings-feedback">{tokenFeedback}</span>}
              <button
                type="button"
                className="btn-primary-sm"
                disabled={!tokenChanged}
                onClick={saveTunnelToken}
              >
                保存
              </button>
            </div>
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <h4>当前设备信息</h4>
            </div>
            <div className="settings-info-grid">
              <span className="settings-info-label">连接模式</span>
              <span className="settings-info-value">
                {settings.mode === "relay" ? "Relay 中继" : "局域网直连"}
              </span>
              <span className="settings-info-label">连接状态</span>
              <span className={`settings-info-value${connected ? " connected" : ""}`}>
                {connected ? "已连接" : "未连接"}
              </span>
              <span className="settings-info-label">deviceId</span>
              <span className="settings-info-value settings-info-mono-row">
                <code>{settings.deviceId}</code>
                <button
                  type="button"
                  className="md-copy-btn"
                  onClick={() => void copyDeviceId()}
                >
                  {copiedDeviceId ? "✓ 已复制" : "复制"}
                </button>
              </span>
              {settings.mode === "relay" && settings.relayMachineId && (
                <>
                  <span className="settings-info-label">machineId</span>
                  <span className="settings-info-value">
                    <code>{settings.relayMachineId}</code>
                  </span>
                </>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
