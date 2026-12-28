import { useEffect, useState } from "react";
import { maybeRewriteToTunnel, type TunnelInfo } from "@pocket-code/client-core";
import { useWebAgent } from "../useWebAgent";
import type { WebAgentStore } from "../webAgentStore";
import type { WebSettings } from "../webStorage";

const QUICK_PORTS = [3000, 5173, 8080, 4173];

interface Props {
  store: WebAgentStore;
  settings: WebSettings;
  onSaveSettings(patch: Partial<WebSettings>): void;
}

export default function PreviewPanel({ store, settings, onSaveSettings }: Props) {
  const state = useWebAgent(store);
  const [tunnelInfo, setTunnelInfo] = useState<TunnelInfo | undefined>(undefined);
  const [input, setInput] = useState("3000");
  const [tunnelToken, setTunnelToken] = useState(settings.tunnelToken ?? "");
  const [activeUrl, setActiveUrl] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    setTunnelToken(settings.tunnelToken ?? "");
  }, [settings.tunnelToken]);

  useEffect(() => {
    if (settings.mode !== "relay" || !settings.relayUrl) return;
    const httpBase = settings.relayUrl
      .replace(/^ws:\/\//, "http://")
      .replace(/^wss:\/\//, "https://")
      .replace(/\/relay\/?$/, "")
      .replace(/\/$/, "");
    let cancelled = false;
    fetch(`${httpBase}/health`)
      .then((r) => r.json())
      .then((j) => {
        if (!cancelled && j && (j.tunnelMode === "subdomain" || j.tunnelMode === "path")) {
          setTunnelInfo({
            mode: j.tunnelMode,
            baseDomain: j.tunnelBaseDomain ?? null,
          });
        }
      })
      .catch(() => {
        /* fallback silently to path mode */
      });
    return () => {
      cancelled = true;
    };
  }, [settings.mode, settings.relayUrl]);

  function resolveTarget(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    const rewritten = maybeRewriteToTunnel(trimmed, {
      workspaceMode: settings.mode,
      relayServerUrl: settings.relayUrl,
      relayMachineId: settings.relayMachineId,
      relayTunnelMode: tunnelInfo?.mode,
      relayTunnelBaseDomain: tunnelInfo?.baseDomain ?? null,
      tunnelToken,
    });
    if (rewritten) return rewritten;
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
    return `http://${trimmed}`;
  }

  useEffect(() => {
    if (state.previewUrl) {
      setInput(state.previewUrl);
      const next = resolveTarget(state.previewUrl);
      if (next) setActiveUrl(next);
    }
    // Only react when agent emits a new previewUrl.
  }, [state.previewUrl]);

  function loadTarget(rawInput?: string) {
    const nextInput = rawInput ?? input;
    setInput(nextInput);
    onSaveSettings({ tunnelToken });
    const resolved = resolveTarget(nextInput);
    if (!resolved) return;
    setActiveUrl(resolved);
    setReloadNonce((n) => n + 1);
  }

  function clearPathTunnelCookie() {
    window.location.href = "/__pc/exit-tunnel";
  }

  const modeBadge =
    settings.mode !== "relay"
      ? "局域网直连"
      : tunnelInfo?.mode === "subdomain" && tunnelInfo.baseDomain
        ? `子域隧道: *.${tunnelInfo.baseDomain}`
        : "路径隧道: /t/<id>/<port>/";

  return (
    <div className="preview-panel">
      <div className="preview-bar">
        <div className="preview-bar-row">
          <span className="preview-mode-badge">{modeBadge}</span>
          <div className="preview-quick-ports">
            {QUICK_PORTS.map((port) => (
              <button
                key={port}
                type="button"
                className="btn-secondary"
                onClick={() => loadTarget(String(port))}
              >
                :{port}
              </button>
            ))}
          </div>
          {settings.mode === "relay" && tunnelInfo?.mode !== "subdomain" && (
            <button
              type="button"
              className="btn-secondary"
              onClick={clearPathTunnelCookie}
              title="清除路径隧道路由 Cookie 并回到 PWA"
            >
              清除路径隧道 Cookie
            </button>
          )}
        </div>
        <div className="preview-bar-row">
          <input
            className="preview-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") loadTarget();
            }}
            placeholder="输入端口（如 3000）、localhost:5173/app 或完整 URL"
          />
          {settings.mode === "relay" && (
            <input
              type="password"
              className="preview-token-input"
              value={tunnelToken}
              onChange={(e) => {
                setTunnelToken(e.target.value);
                onSaveSettings({ tunnelToken: e.target.value });
              }}
              placeholder="TUNNEL_TOKEN（可选）"
            />
          )}
          <button type="button" className="btn-primary-sm" onClick={() => loadTarget()}>
            加载预览
          </button>
          {activeUrl && (
            <a
              className="btn-secondary preview-open-link"
              href={activeUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              新标签页打开 ↗
            </a>
          )}
        </div>
        <div className="preview-hint">
          提示：若目标服务设置了 <code>X-Frame-Options: DENY</code> 或 CSP 禁止嵌入，请点击「新标签页打开」。
        </div>
      </div>

      <div className="preview-frame-wrap">
        {activeUrl ? (
          <iframe
            key={`${activeUrl}#${reloadNonce}`}
            className="preview-iframe"
            title="远程开发机预览"
            src={activeUrl}
          />
        ) : (
          <div className="geek-preview-empty">
            选择常用端口或输入 <code>localhost:5173</code> 开始穿透预览开发机上的服务。
          </div>
        )}
      </div>
    </div>
  );
}
