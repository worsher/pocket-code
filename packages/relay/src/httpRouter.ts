// ── HTTP 入口(健康检查 + 反向隧道路由),从 index.ts 抽出可测 ──
// TUNNEL_TOKEN 设置时,隧道入口(显式 /t/ 与 pc_tunnel cookie 路径)强制鉴权:
// 首次 ?pc_token=<v> 校验通过后种 pc_tunnel_token HttpOnly cookie;失败一律 404。

import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { IncomingMessage, ServerResponse } from "http";
import type { TunnelHub } from "./tunnelHub.js";
import type { WebPushRegistry } from "./webPush.js";
import { verifyTunnelToken, type TunnelMode } from "./config.js";
import { resolveTunnelTarget, stripInternalTunnelCookies } from "./tunnelAddress.js";
import { rewriteRedirectHeaders } from "./redirectRewrite.js";

export interface HttpRouterDeps {
  tunnelHub: TunnelHub;
  sendToDaemon: (machineId: string, frame: unknown) => boolean;
  getOnlineMachineCount: () => number;
  port: number;
  /** null=不启用隧道入口鉴权(默认,与现状一致) */
  tunnelToken: string | null;
  /** pc_tunnel_token cookie 是否附加 Secure(TUNNEL_COOKIE_SECURE,默认 true;裸 IP/纯 http 部署关) */
  tunnelCookieSecure: boolean;
  tunnelMode: TunnelMode;
  tunnelBaseDomain: string | null;
  /** Maximum buffered HTTP tunnel request body size in bytes (default 10 MiB). */
  maxBodyBytes?: number;
  /** Compiled Web PWA static directory; null/undefined disables static hosting. */
  webDistDir?: string | null;
  /** Optional Web Push subscription registry for self-hosted VAPID push. */
  webPush?: WebPushRegistry;
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_PUSH_SUBSCRIBE_BYTES = 16 * 1024;
const MAX_PUSH_UNSUBSCRIBE_BYTES = 4 * 1024;
const TUNNEL_TOKEN_COOKIE_RE = /(?:^|;\s*)pc_tunnel_token=([^;]+)/;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

function cacheControlFor(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  if (
    normalized === "index.html" ||
    normalized === "sw.js" ||
    normalized === "manifest.webmanifest"
  ) {
    return "no-cache";
  }
  if (normalized.startsWith("assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=3600";
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  onParsed: (body: unknown) => void
): void {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let aborted = false;
  req.on("data", (c) => {
    if (aborted) return;
    const buf = c as Buffer;
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      aborted = true;
      if (!res.headersSent) {
        sendJson(res, 413, { error: "Payload Too Large" });
      }
      req.destroy();
      return;
    }
    chunks.push(buf);
  });
  req.on("end", () => {
    if (aborted) return;
    let parsed: unknown;
    try {
      const raw = Buffer.concat(chunks).toString("utf-8");
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { error: "Invalid JSON" });
      return;
    }
    onParsed(parsed);
  });
}

export function createHttpHandler(deps: HttpRouterDeps) {
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  let canonicalWebRoot: string | null = null;
  if (deps.webDistDir) {
    try {
      canonicalWebRoot = fs.realpathSync(deps.webDistDir);
    } catch {
      canonicalWebRoot = null;
    }
  }

  return (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url || "", `http://localhost:${deps.port || 80}`);

    if (url.pathname === "/health") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          timestamp: Date.now(),
          machines: deps.getOnlineMachineCount(),
          tunnelMode: deps.tunnelMode,
          tunnelBaseDomain: deps.tunnelBaseDomain,
          webUi: canonicalWebRoot !== null,
          webPush: Boolean(deps.webPush?.isEnabled()),
        })
      );
      return;
    }

    const notFound = () => {
      sendJson(res, 404, { error: "Not Found" });
    };

    // Escape hatch for path-mode preview: clears pc_tunnel routing cookie and returns to PWA.
    if (url.pathname === "/__pc/exit-tunnel") {
      res.writeHead(302, {
        "Set-Cookie": "pc_tunnel=; Path=/; Max-Age=0; SameSite=Lax",
        Location: "/",
      });
      res.end();
      return;
    }

    // ── Web Push API (always handled before tunnel cookie routing) ──
    if (url.pathname.startsWith("/api/push/")) {
      if (url.pathname === "/api/push/vapid-public-key") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        sendJson(res, 200, {
          enabled: Boolean(deps.webPush?.isEnabled()),
          publicKey: deps.webPush?.getPublicKey() ?? null,
        });
        return;
      }
      if (url.pathname === "/api/push/subscribe") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        if (!deps.webPush || !deps.webPush.isEnabled()) {
          sendJson(res, 503, { error: "Web Push is not configured" });
          return;
        }
        const registry = deps.webPush;
        readJsonBody(req, res, MAX_PUSH_SUBSCRIBE_BYTES, (body) => {
          const payload = body as {
            deviceId?: unknown;
            subscription?: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
          };
          const result = registry.subscribe(
            typeof payload?.deviceId === "string" ? payload.deviceId : "",
            {
              endpoint:
                typeof payload?.subscription?.endpoint === "string"
                  ? payload.subscription.endpoint
                  : "",
              keys: {
                p256dh:
                  typeof payload?.subscription?.keys?.p256dh === "string"
                    ? payload.subscription.keys.p256dh
                    : "",
                auth:
                  typeof payload?.subscription?.keys?.auth === "string"
                    ? payload.subscription.keys.auth
                    : "",
              },
            }
          );
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true });
        });
        return;
      }
      if (url.pathname === "/api/push/unsubscribe") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "Method Not Allowed" });
          return;
        }
        readJsonBody(req, res, MAX_PUSH_UNSUBSCRIBE_BYTES, (body) => {
          const payload = body as { deviceId?: unknown };
          const deviceId = typeof payload?.deviceId === "string" ? payload.deviceId : "";
          deps.webPush?.unsubscribe(deviceId);
          sendJson(res, 200, { ok: true });
        });
        return;
      }
      return notFound();
    }

    // ── 隧道入口鉴权(TUNNEL_TOKEN 未设置时恒通过) ──
    const queryToken = url.searchParams.get("pc_token");
    const cookieToken = ((req.headers.cookie || "").match(TUNNEL_TOKEN_COOKIE_RE) || [])[1];
    const tokenOk =
      deps.tunnelToken === null ||
      verifyTunnelToken(deps.tunnelToken, queryToken) ||
      verifyTunnelToken(deps.tunnelToken, cookieToken);

    // pc_token 只用于鉴权,不进转发 path(避免污染目标服务的请求)
    url.searchParams.delete("pc_token");
    const search = url.searchParams.toString() ? `?${url.searchParams.toString()}` : "";

    // 启动一条隧道:收齐请求体后转给 daemon。
    const startTunnel = (
      machineId: string,
      port: number,
      path: string,
      extraHeaders?: Record<string, string | string[]>,
      rewrite?: (h: Record<string, string | string[]>) => Record<string, string | string[]>
    ) => {
      const tunnelId = crypto.randomUUID();
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers[k] = v;
        else if (Array.isArray(v)) headers[k] = v.join(", ");
      }
      const sanitizedCookie = stripInternalTunnelCookies(headers["cookie"]);
      if (sanitizedCookie) {
        headers["cookie"] = sanitizedCookie;
      } else {
        delete headers["cookie"];
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;
      req.on("data", (c) => {
        if (aborted) return;
        const buf = c as Buffer;
        totalBytes += buf.byteLength;
        if (totalBytes > maxBodyBytes) {
          aborted = true;
          if (!res.headersSent) {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Payload Too Large" }));
          }
          req.destroy();
          return;
        }
        chunks.push(buf);
      });
      req.on("end", () => {
        if (aborted) return;
        const body = chunks.length ? Buffer.concat(chunks).toString("base64") : undefined;
        deps.tunnelHub.open(tunnelId, res, machineId, extraHeaders, rewrite);
        res.on("close", () => {
          if (!res.writableEnded) deps.tunnelHub.cancel(tunnelId);
        });
        const ok = deps.sendToDaemon(machineId, {
          type: "tunnel-request", tunnelId, port,
          method: req.method || "GET", path, headers, body,
        });
        if (!ok) deps.tunnelHub.onEnd(tunnelId, `daemon ${machineId} offline`);
      });
    };

    // ── 统一寻址(两模式共用) ──
    const resolved = resolveTunnelTarget(
      deps.tunnelMode,
      req.headers.host,
      url.pathname,
      req.headers.cookie,
      deps.tunnelBaseDomain
    );
    if (resolved.kind !== "tunnel") {
      // ── Static Web PWA hosting ──
      if (!canonicalWebRoot) return notFound();
      if (
        url.pathname === "/t" ||
        url.pathname.startsWith("/t/") ||
        url.pathname === "/relay/t" ||
        url.pathname.startsWith("/relay/t/") ||
        url.pathname === "/relay" ||
        url.pathname.startsWith("/relay/") ||
        url.pathname.startsWith("/api/")
      ) {
        return notFound();
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        sendJson(res, 400, { error: "Bad Request" });
        return;
      }
      if (decodedPath.includes("\0")) {
        sendJson(res, 400, { error: "Bad Request" });
        return;
      }

      const rawRel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
      const rootPrefix = canonicalWebRoot.endsWith(path.sep)
        ? canonicalWebRoot
        : `${canonicalWebRoot}${path.sep}`;
      const candidate = path.resolve(canonicalWebRoot, rawRel);
      if (!candidate.startsWith(rootPrefix)) {
        return notFound();
      }

      const serveFile = (absPath: string, relForHeaders: string): boolean => {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(absPath);
        } catch {
          return false;
        }
        if (!realTarget.startsWith(rootPrefix)) {
          return false;
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(realTarget);
        } catch {
          return false;
        }
        if (!stat.isFile()) return false;
        const ext = path.extname(relForHeaders).toLowerCase();
        const contentType = MIME_TYPES[ext] || "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": cacheControlFor(relForHeaders),
          "Content-Length": stat.size,
        });
        if (req.method === "HEAD") {
          res.end();
          return true;
        }
        const stream = fs.createReadStream(realTarget);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: "Internal Server Error" });
          } else {
            res.destroy();
          }
        });
        stream.pipe(res);
        return true;
      };

      const relPath = path.relative(canonicalWebRoot, candidate);
      if (serveFile(candidate, relPath)) return;
      if (path.extname(relPath) === "") {
        const indexPath = path.join(canonicalWebRoot, "index.html");
        if (serveFile(indexPath, "index.html")) return;
      }
      return notFound();
    }
    const { machineId, port, forwardPath } = resolved.target;
    if (!tokenOk) return notFound();

    // 路径模式且命中隧道:下发 pc_tunnel 路由 cookie(Path=/ 兜底子资源)。
    // 两种模式在首次带 ?pc_token 校验通过时均需种 pc_tunnel_token HttpOnly cookie。
    const setCookies: string[] = [];
    let rewrite: ((h: Record<string, string | string[]>) => Record<string, string | string[]>) | undefined;
    if (deps.tunnelMode === "path") {
      setCookies.push(`pc_tunnel=${machineId}:${port}; Path=/; SameSite=Lax`);
      rewrite = (h) => rewriteRedirectHeaders(h, machineId, port);
    }
    if (deps.tunnelToken !== null && queryToken && verifyTunnelToken(deps.tunnelToken, queryToken)) {
      const secure = deps.tunnelCookieSecure ? "; Secure" : "";
      setCookies.push(`pc_tunnel_token=${queryToken}; Path=/; HttpOnly; SameSite=Lax${secure}`);
    }
    const extraHeaders = setCookies.length > 0 ? { "Set-Cookie": setCookies } : undefined;

    startTunnel(machineId, port, forwardPath + search, extraHeaders, rewrite);
    return;
  };
}
