// ── 隧道预览 URL 拼装(跨端共享,App 与 Web Preview 共用) ──
// path 模式:<relayHttpBase>/t/<id>/<port>/  ;  subdomain 模式:<id>-<port>.<baseDomain>/

export interface TunnelInfo {
  mode: "subdomain" | "path";
  baseDomain: string | null;
}

export interface TunnelUrlSettings {
  workspaceMode?: string;
  relayServerUrl?: string;
  relayMachineId?: string;
  relayTunnelMode?: "subdomain" | "path";
  relayTunnelBaseDomain?: string | null;
  tunnelToken?: string;
}

function toHttp(wsUrl: string): string {
  return wsUrl.replace(/^ws:\/\//, "http://").replace(/^wss:\/\//, "https://");
}

function appendTunnelToken(url: string, tunnelToken?: string): string {
  const token = tunnelToken?.trim();
  if (!token) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}pc_token=${encodeURIComponent(token)}`;
}

export function buildTunnelUrl(
  relayServerUrl: string,
  machineId: string,
  port: number,
  info?: TunnelInfo,
  tunnelToken?: string
): string {
  const httpBase = toHttp(relayServerUrl);
  const raw =
    info?.mode === "subdomain" && info.baseDomain
      ? `${httpBase.startsWith("https://") ? "https" : "http"}://${machineId}-${port}.${info.baseDomain}/`
      : `${httpBase.replace(/\/$/, "")}/t/${machineId}/${port}/`;
  return appendTunnelToken(raw, tunnelToken);
}

/** 已经是隧道 URL(path 或 subdomain)则不重复改写。 */
function isAlreadyTunnel(input: string, info?: TunnelInfo): boolean {
  if (/\/(?:relay\/)?t\/[^/]+\/\d+/.test(input)) return true;
  if (info?.mode === "subdomain" && info.baseDomain) {
    const esc = info.baseDomain.replace(/[.]/g, "\\.");
    if (new RegExp(`^https?://[0-9a-z]+-\\d+\\.${esc}`, "i").test(input)) return true;
  }
  return false;
}

export function maybeRewriteToTunnel(
  input: string,
  settings: TunnelUrlSettings | undefined
): string | null {
  if (!settings || settings.workspaceMode !== "relay") return null;
  const { relayServerUrl, relayMachineId } = settings;
  if (!relayServerUrl || !relayMachineId) return null;

  const info: TunnelInfo | undefined = settings.relayTunnelMode
    ? { mode: settings.relayTunnelMode, baseDomain: settings.relayTunnelBaseDomain ?? null }
    : undefined;

  if (isAlreadyTunnel(input, info)) return null;

  // 裸端口 "3000"
  const bare = input.match(/^(\d{1,5})$/);
  if (bare) {
    return buildTunnelUrl(
      relayServerUrl,
      relayMachineId,
      parseInt(bare[1], 10),
      info,
      settings.tunnelToken
    );
  }
  // localhost / 127.0.0.1 (+可选 http:// / 端口 / 子路径)
  const loc = input.match(/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?(\/.*)?$/i);
  if (loc) {
    const port = loc[1] ? parseInt(loc[1], 10) : 80;
    const base = buildTunnelUrl(relayServerUrl, relayMachineId, port, info);
    const rest = loc[2] ? loc[2].replace(/^\//, "") : "";
    return appendTunnelToken(base + rest, settings.tunnelToken);
  }
  return null;
}
