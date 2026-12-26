// ── 隧道寻址:从请求解析出目标 machineId+port(两 router 唯一决策点) ──
// 子域模式从 Host 解析 <machineId>-<port>.<baseDomain>;路径模式从 /t/ 或 /relay/t/ 前缀
// 或 pc_tunnel cookie 解析。纯函数:不做 pc_token 剥离/query 拼接/鉴权(调用方负责)。

import type { TunnelMode } from "./config.js";

export interface TunnelTarget {
  machineId: string;
  port: number;
  /** 转发给 daemon 的 path(不含 query)。子域=原样 pathname;路径=剥前缀后的 rest。 */
  forwardPath: string;
}

export type ResolveResult =
  | { kind: "tunnel"; target: TunnelTarget }
  | { kind: "control" } // 非隧道请求(控制通道 /relay,或子域模式的主站/非匹配 Host)
  | { kind: "none" };   // 既非隧道也非控制(HTTP 该 404)

const PATH_TUNNEL_RE = /^\/(?:relay\/)?t\/([^/]+)\/(\d+)(\/.*)?$/;
const PATH_COOKIE_RE = /(?:^|;\s*)pc_tunnel=([^:;]+):(\d+)/;
// machineId(hex)-port,后接 .<baseDomain>。machineId 段限 hex 以贴合纯 hex 生成规则。
const SUB_LABEL_RE = /^([0-9a-f]+)-(\d+)$/i;
const INTERNAL_TUNNEL_COOKIE_NAMES = new Set(["pc_tunnel", "pc_tunnel_token"]);

function parseValidPort(raw: string): number | null {
  const port = parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function isRelayControlOrPwaPath(pathname: string): boolean {
  return (
    pathname === "/api/push" ||
    pathname.startsWith("/api/push/") ||
    pathname === "/__pc" ||
    pathname.startsWith("/__pc/") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/sw.js" ||
    pathname === "/icon.svg"
  );
}

/**
 * Strip Relay-internal routing/auth cookies (`pc_tunnel`, `pc_tunnel_token`)
 * before forwarding Cookie headers to a local dev server.
 */
export function stripInternalTunnelCookies(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const name = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().toLowerCase();
    if (!INTERNAL_TUNNEL_COOKIE_NAMES.has(name)) {
      kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join("; ") : undefined;
}

export function resolveTunnelTarget(
  mode: TunnelMode,
  host: string | undefined,
  pathname: string,
  cookieHeader: string | undefined,
  baseDomain: string | null
): ResolveResult {
  if (mode === "subdomain") {
    if (!host || !baseDomain) return { kind: "control" };
    const hostname = host.split(":")[0]; // 去掉可能的 :port
    const suffix = `.${baseDomain}`;
    if (!hostname.endsWith(suffix)) return { kind: "control" };
    const label = hostname.slice(0, -suffix.length); // <machineId>-<port>
    const m = label.match(SUB_LABEL_RE);
    if (!m) return { kind: "control" };
    const port = parseValidPort(m[2]);
    if (port === null) return { kind: "control" };
    return {
      kind: "tunnel",
      target: { machineId: m[1], port, forwardPath: pathname },
    };
  }

  // path 模式:显式 /t/ 或 /relay/t/ 优先匹配
  const pm = pathname.match(PATH_TUNNEL_RE);
  if (pm) {
    const port = parseValidPort(pm[2]);
    if (port === null) return { kind: "none" };
    return {
      kind: "tunnel",
      target: { machineId: pm[1], port, forwardPath: pm[3] || "/" },
    };
  }
  if (pathname === "/relay" || pathname === "/relay/") return { kind: "control" };
  // Never let pc_tunnel cookie hijack Relay's own PWA/control endpoints.
  if (isRelayControlOrPwaPath(pathname)) return { kind: "none" };
  const cm = (cookieHeader || "").match(PATH_COOKIE_RE);
  if (cm) {
    const port = parseValidPort(cm[2]);
    if (port === null) return { kind: "none" };
    return {
      kind: "tunnel",
      target: { machineId: cm[1], port, forwardPath: pathname },
    };
  }
  return { kind: "none" };
}
