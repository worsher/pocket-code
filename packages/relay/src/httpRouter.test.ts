import { describe, it, expect, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createServer, request as httpRequest, type Server } from "http";
import { createHttpHandler } from "./httpRouter.js";
import { TunnelHub } from "./tunnelHub.js";
import { WebPushRegistry } from "./webPush.js";

interface Ctx { server: Server; port: number; hub: TunnelHub; frames: any[]; }

async function startHttp(
  tunnelToken: string | null,
  tunnelCookieSecure = true,
  tunnelMode: "subdomain" | "path" = "path",
  tunnelBaseDomain: string | null = null,
  maxBodyBytes?: number
): Promise<Ctx> {
  const hub = new TunnelHub();
  const frames: any[] = [];
  const server = createServer(
    createHttpHandler({
      tunnelHub: hub,
      sendToDaemon: (machineId, frame) => { frames.push({ machineId, frame }); return true; },
      getOnlineMachineCount: () => 1,
      port: 0,
      tunnelToken,
      tunnelCookieSecure,
      tunnelMode,
      tunnelBaseDomain,
      maxBodyBytes,
    })
  );
  await new Promise<void>((r) => server.listen(0, () => r()));
  const addr = server.address();
  return { server, hub, frames, port: typeof addr === "object" && addr ? addr.port : 0 };
}

const ctxs: Ctx[] = [];
afterEach(() => { for (const c of ctxs.splice(0)) c.server.close(); });

/**
 * 用 Node 原生 http.request 发起请求,返回一个提供 status/text()/headers.getSetCookie()
 * 的 fetch-Response 兼容外壳。仅供 fetchViaTunnel 在需要自定义 Host 头时使用——
 * fetch()/undici 把 Host 当禁止头处理,静默丢弃覆盖(始终发实际连接 host),
 * 子域寻址测试必须真正改变 Host 才能验证路由,故绕过 fetch 走底层 http.request。
 */
function requestWithHost(port: number, path: string, headers: Record<string, string>): Promise<{
  status: number;
  text: () => Promise<string>;
  headers: { getSetCookie: () => string[] };
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c as Buffer));
      res.on("end", () => {
        const rawSetCookie = res.headers["set-cookie"] || [];
        resolve({
          status: res.statusCode || 0,
          text: async () => Buffer.concat(chunks).toString("utf-8"),
          headers: { getSetCookie: () => rawSetCookie },
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

/** 发起隧道请求并用 hub 以 owner 身份回帧,拿到完整响应 */
async function fetchViaTunnel(ctx: Ctx, path: string, headers: Record<string, string> = {}) {
  // host 头驱动子域寻址:fetch 无法覆盖 Host(undici 禁止头),改走底层 http.request。
  const respP = headers.host
    ? requestWithHost(ctx.port, path, headers)
    : fetch(`http://127.0.0.1:${ctx.port}${path}`, { headers, redirect: "manual" });
  // 等待 tunnel-request 帧到达(鉴权失败时不会到达)
  const t0 = Date.now();
  while (!ctx.frames.length && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  if (ctx.frames.length) {
    const { machineId, frame } = ctx.frames[0];
    ctx.hub.onResponse(frame.tunnelId, 200, { "content-type": "text/plain" }, machineId);
    ctx.hub.onChunk(frame.tunnelId, Buffer.from(`echo:${frame.path}`).toString("base64"), machineId);
    ctx.hub.onEnd(frame.tunnelId, undefined, machineId);
  }
  return respP;
}

describe("createHttpHandler", () => {
  it("health 正常返回", async () => {
    const ctx = await startHttp(null); ctxs.push(ctx);
    const resp = await fetch(`http://127.0.0.1:${ctx.port}/health`);
    expect(resp.status).toBe(200);
    expect((await resp.json()).machines).toBe(1);
  });

  it("token 关闭时 /t/ 路径直通并种 pc_tunnel cookie(现状不变)", async () => {
    const ctx = await startHttp(null); ctxs.push(ctx);
    const resp = await fetchViaTunnel(ctx, "/t/m_1/5173/hello?x=1");
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe("echo:/hello?x=1");
    expect(resp.headers.getSetCookie().join(";")).toContain("pc_tunnel=m_1:5173");
    expect(ctx.frames[0].frame.path).toBe("/hello?x=1");
  });

  it("token 开启:无 token 404 且不转发", async () => {
    const ctx = await startHttp("tok"); ctxs.push(ctx);
    const resp = await fetch(`http://127.0.0.1:${ctx.port}/t/m_1/5173/`);
    expect(resp.status).toBe(404);
    expect(ctx.frames).toHaveLength(0);
  });

  it("token 开启:pc_token 查询参数通过,种 HttpOnly cookie,且 token 不进转发 path", async () => {
    const ctx = await startHttp("tok"); ctxs.push(ctx);
    const resp = await fetchViaTunnel(ctx, "/t/m_1/5173/hello?pc_token=tok&x=1");
    expect(resp.status).toBe(200);
    const cookies = resp.headers.getSetCookie().join(";;");
    expect(cookies).toContain("pc_tunnel=m_1:5173");
    expect(cookies).toContain("pc_tunnel_token=tok");
    expect(cookies).toContain("HttpOnly");
    expect(ctx.frames[0].frame.path).toBe("/hello?x=1"); // pc_token 已剥除
  });

  it("token 开启:cookie 路径带合法 pc_tunnel_token 通过,错误 token 404", async () => {
    const ctx = await startHttp("tok"); ctxs.push(ctx);
    const ok = await fetchViaTunnel(ctx, "/sub.js", { cookie: "pc_tunnel=m_1:5173; pc_tunnel_token=tok" });
    expect(ok.status).toBe(200);
    expect(ctx.frames[0].frame.path).toBe("/sub.js");

    const ctx2 = await startHttp("tok"); ctxs.push(ctx2);
    const bad = await fetch(`http://127.0.0.1:${ctx2.port}/sub.js`, {
      headers: { cookie: "pc_tunnel=m_1:5173; pc_tunnel_token=wrong" },
    });
    expect(bad.status).toBe(404);
    expect(ctx2.frames).toHaveLength(0);
  });

  it("token 开启:Secure 默认附加在 pc_tunnel_token cookie(路由 cookie pc_tunnel 不受影响)", async () => {
    const ctx = await startHttp("tok"); ctxs.push(ctx);
    const resp = await fetchViaTunnel(ctx, "/t/m_1/5173/?pc_token=tok");
    const cookies = resp.headers.getSetCookie();
    const tokenCookie = cookies.find((c) => c.startsWith("pc_tunnel_token="));
    expect(tokenCookie).toContain("; Secure");
    const routeCookie = cookies.find((c) => c.startsWith("pc_tunnel="));
    expect(routeCookie).not.toContain("Secure");
  });

  it("TUNNEL_COOKIE_SECURE=off:pc_tunnel_token 不带 Secure(VPS 裸 IP/纯 http 部署)", async () => {
    const ctx = await startHttp("tok", false); ctxs.push(ctx);
    const resp = await fetchViaTunnel(ctx, "/t/m_1/5173/?pc_token=tok");
    const tokenCookie = resp.headers.getSetCookie().find((c) => c.startsWith("pc_tunnel_token="));
    expect(tokenCookie).toBeDefined();
    expect(tokenCookie).not.toContain("Secure");
  });

  it("/health 暴露 tunnelMode + tunnelBaseDomain", async () => {
    const ctx = await startHttp(null, true, "subdomain", "tunnel.aigc.zj.cn"); ctxs.push(ctx);
    const j = await (await fetch(`http://127.0.0.1:${ctx.port}/health`)).json();
    expect(j.tunnelMode).toBe("subdomain");
    expect(j.tunnelBaseDomain).toBe("tunnel.aigc.zj.cn");
  });

  it("subdomain 模式:Host 驱动路由,forwardPath=pathname,不下发 pc_tunnel", async () => {
    const ctx = await startHttp(null, true, "subdomain", "tunnel.aigc.zj.cn"); ctxs.push(ctx);
    const resp = await fetchViaTunnel(ctx, "/admin", { host: "bda488cfdee21ccc-3000.tunnel.aigc.zj.cn" });
    expect(resp.status).toBe(200);
    expect(ctx.frames[0].frame.path).toBe("/admin");
    expect(ctx.frames[0].machineId).toBe("bda488cfdee21ccc");
    expect(resp.headers.getSetCookie().join(";")).not.toContain("pc_tunnel="); // 子域不下发
  });

  it("subdomain 模式:主站 Host → 隧道不触发(无 tunnel-request 帧)", async () => {
    const ctx = await startHttp(null, true, "subdomain", "tunnel.aigc.zj.cn"); ctxs.push(ctx);
    const resp = await fetch(`http://127.0.0.1:${ctx.port}/whatever`, { headers: { host: "aigc.zj.cn" } });
    expect(resp.status).toBe(404); // control→非 /health→非隧道→404
    expect(ctx.frames).toHaveLength(0);
  });

  it("path 模式:3xx Location 被补前缀,Set-Cookie(pc_tunnel)不被改写", async () => {
    const ctx = await startHttp(null, true, "path"); ctxs.push(ctx);
    // 手动驱动一次隧道,用 hub 回一个 307+Location + 一条应用 Set-Cookie
    const respP = fetch(`http://127.0.0.1:${ctx.port}/t/bda488cfdee21ccc/3000/`, { redirect: "manual" });
    const t0 = Date.now();
    while (!ctx.frames.length && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
    const { machineId, frame } = ctx.frames[0];
    ctx.hub.onResponse(frame.tunnelId, 307, { location: "/admin", "set-cookie": "app=1; Path=/" }, machineId);
    ctx.hub.onEnd(frame.tunnelId, undefined, machineId);
    const resp = await respP;
    expect(resp.status).toBe(307);
    expect(resp.headers.get("location")).toBe("/t/bda488cfdee21ccc/3000/admin");
    // pc_tunnel 路由 cookie 仍 Path=/(下发点),应用 cookie 原样
    const setc = resp.headers.getSetCookie().join(";;");
    expect(setc).toContain("pc_tunnel=bda488cfdee21ccc:3000; Path=/");
    expect(setc).toContain("app=1; Path=/");
  });

  it("subdomain 模式 + TUNNEL_TOKEN: 校验通过后种 HttpOnly pc_tunnel_token 且不注入通配 CORS", async () => {
    const ctx = await startHttp("tok", true, "subdomain", "tunnel.aigc.zj.cn");
    ctxs.push(ctx);
    const resp = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: ctx.port,
          path: "/?pc_token=tok",
          method: "GET",
          headers: { host: "bda488cfdee21ccc-3000.tunnel.aigc.zj.cn" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
        }
      );
      req.on("error", reject);
      req.end();
      const timer = setInterval(() => {
        if (ctx.frames.length > 0) {
          clearInterval(timer);
          const { machineId, frame } = ctx.frames[0];
          ctx.hub.onResponse(frame.tunnelId, 200, { "content-type": "text/plain" }, machineId);
          ctx.hub.onEnd(frame.tunnelId, undefined, machineId);
        }
      }, 10);
    });
    expect(resp.status).toBe(200);
    const setCookies = (resp.headers["set-cookie"] as string[] | undefined) ?? [];
    expect(setCookies.some((c) => c.startsWith("pc_tunnel_token=tok;") && c.includes("HttpOnly"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("pc_tunnel="))).toBe(false);
    expect(resp.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("rejects oversized request bodies with 413 and cancels hub entry on premature close", async () => {
    const ctx = await startHttp(null, true, "path", null, 16);
    ctxs.push(ctx);
    const tooBig = await fetch(`http://127.0.0.1:${ctx.port}/t/m_1/3000/upload`, {
      method: "POST",
      body: "x".repeat(64),
    });
    expect(tooBig.status).toBe(413);
    expect(ctx.frames).toHaveLength(0);
    expect(ctx.hub.size).toBe(0);

    // Premature client disconnect cleans up TunnelHub entry.
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: ctx.port,
      path: "/t/m_1/3000/slow",
      method: "GET",
    });
    req.on("error", () => { /* expected on destroy */ });
    req.end();
    const t0 = Date.now();
    while (!ctx.frames.length && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
    expect(ctx.hub.size).toBe(1);
    req.destroy();
    const t1 = Date.now();
    while (ctx.hub.size > 0 && Date.now() - t1 < 2000) await new Promise((r) => setTimeout(r, 10));
    expect(ctx.hub.size).toBe(0);
  });

  it("serves static Web PWA assets, SPA fallback, and rejects path traversal", async () => {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "pc-relay-web-"));
    const distDir = path.join(tempBase, "dist");
    fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tempBase, "secret.txt"), "top-secret");
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>PC</title>");
    fs.writeFileSync(path.join(distDir, "assets", "app.js"), "console.log('ok');");

    const hub = new TunnelHub();
    const server = createServer(
      createHttpHandler({
        tunnelHub: hub,
        sendToDaemon: () => true,
        getOnlineMachineCount: () => 1,
        port: 0,
        tunnelToken: null,
        tunnelCookieSecure: false,
        tunnelMode: "path",
        tunnelBaseDomain: null,
        webDistDir: distDir,
      })
    );
    await new Promise<void>((r) => server.listen(0, () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    ctxs.push({ server, hub, frames: [], port });

    try {
      const root = await fetch(`http://127.0.0.1:${port}/`);
      expect(root.status).toBe(200);
      expect(root.headers.get("cache-control")).toBe("no-cache");
      expect(await root.text()).toContain("<title>PC</title>");

      const spa = await fetch(`http://127.0.0.1:${port}/chat`);
      expect(spa.status).toBe(200);
      expect(spa.headers.get("cache-control")).toBe("no-cache");
      expect(await spa.text()).toContain("<title>PC</title>");

      const asset = await fetch(`http://127.0.0.1:${port}/assets/app.js`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain("application/javascript");
      expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(await asset.text()).toBe("console.log('ok');");

      const traversalRaw = await requestWithHost(port, "/../secret.txt", { host: "127.0.0.1" });
      expect([400, 404]).toContain(traversalRaw.status);

      const traversalEncoded = await requestWithHost(port, "/%2e%2e/secret.txt", {
        host: "127.0.0.1",
      });
      expect([400, 404]).toContain(traversalEncoded.status);

      const badTunnel = await fetch(`http://127.0.0.1:${port}/t/bad/99999/`);
      expect(badTunnel.status).toBe(404);
    } finally {
      fs.rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it("exposes Web Push VAPID key, validates subscribe endpoint, and handles unsubscribe", async () => {
    const hub = new TunnelHub();
    const webPush = new WebPushRegistry({ publicKey: "BEl6-test-vapid-key" });
    const server = createServer(
      createHttpHandler({
        tunnelHub: hub,
        sendToDaemon: () => true,
        getOnlineMachineCount: () => 1,
        port: 0,
        tunnelToken: null,
        tunnelCookieSecure: false,
        tunnelMode: "path",
        tunnelBaseDomain: null,
        webPush,
      })
    );
    await new Promise<void>((r) => server.listen(0, () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    ctxs.push({ server, hub, frames: [], port });

    const keyResp = await fetch(`http://127.0.0.1:${port}/api/push/vapid-public-key`);
    expect(keyResp.status).toBe(200);
    expect(await keyResp.json()).toEqual({ enabled: true, publicKey: "BEl6-test-vapid-key" });

    const badHttp = await fetch(`http://127.0.0.1:${port}/api/push/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "web_1",
        subscription: {
          endpoint: "http://push.example.com/sub",
          keys: { p256dh: "k1", auth: "a1" },
        },
      }),
    });
    expect(badHttp.status).toBe(400);

    const badLocal = await fetch(`http://127.0.0.1:${port}/api/push/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "web_1",
        subscription: {
          endpoint: "https://localhost/sub",
          keys: { p256dh: "k1", auth: "a1" },
        },
      }),
    });
    expect(badLocal.status).toBe(400);

    const okSub = await fetch(`http://127.0.0.1:${port}/api/push/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "web_1",
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
          keys: { p256dh: "k1", auth: "a1" },
        },
      }),
    });
    expect(okSub.status).toBe(200);
    expect(webPush.size).toBe(1);

    const unsub = await fetch(`http://127.0.0.1:${port}/api/push/unsubscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "web_1" }),
    });
    expect(unsub.status).toBe(200);
    expect(webPush.size).toBe(0);
  });

  it("supports /relay/t/ prefix, strips internal cookies, and prevents pc_tunnel hijacking PWA/push paths", async () => {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "pc-relay-pwa-"));
    fs.writeFileSync(path.join(tempBase, "index.html"), "<title>PWA</title>");
    fs.writeFileSync(path.join(tempBase, "sw.js"), "// sw");
    fs.writeFileSync(path.join(tempBase, "manifest.webmanifest"), "{}");

    const hub = new TunnelHub();
    const frames: any[] = [];
    const webPush = new WebPushRegistry({ publicKey: "BEl6-test" });
    const server = createServer(
      createHttpHandler({
        tunnelHub: hub,
        sendToDaemon: (machineId, frame) => { frames.push({ machineId, frame }); return true; },
        getOnlineMachineCount: () => 1,
        port: 0,
        tunnelToken: "tok",
        tunnelCookieSecure: false,
        tunnelMode: "path",
        tunnelBaseDomain: null,
        webDistDir: tempBase,
        webPush,
      })
    );
    await new Promise<void>((r) => server.listen(0, () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const ctx = { server, hub, frames, port };
    ctxs.push(ctx);

    try {
      // 1. /relay/t/ prefix routes cleanly and strips internal tunnel cookies while preserving app cookies.
      const resp = await fetchViaTunnel(ctx, "/relay/t/m_1/5173/hello?pc_token=tok", {
        cookie: "pc_tunnel=m_1:5173; pc_tunnel_token=tok; sid=app-session-1",
      });
      expect(resp.status).toBe(200);
      expect(ctx.frames[0].frame.path).toBe("/hello");
      expect(ctx.frames[0].frame.headers.cookie).toBe("sid=app-session-1");

      // 2. pc_tunnel cookie must NOT hijack Push API or PWA shell files.
      ctx.frames.length = 0;
      const pushResp = await fetch(`http://127.0.0.1:${port}/api/push/vapid-public-key`, {
        headers: { cookie: "pc_tunnel=m_1:5173; pc_tunnel_token=tok" },
      });
      expect(pushResp.status).toBe(200);
      expect((await pushResp.json()).enabled).toBe(true);
      expect(ctx.frames).toHaveLength(0);

      const swResp = await fetch(`http://127.0.0.1:${port}/sw.js`, {
        headers: { cookie: "pc_tunnel=m_1:5173; pc_tunnel_token=tok" },
      });
      expect(swResp.status).toBe(200);
      expect(await swResp.text()).toBe("// sw");
      expect(ctx.frames).toHaveLength(0);

      const manifestResp = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`, {
        headers: { cookie: "pc_tunnel=m_1:5173; pc_tunnel_token=tok" },
      });
      expect(manifestResp.status).toBe(200);
      expect(ctx.frames).toHaveLength(0);

      // 3. /__pc/exit-tunnel clears pc_tunnel cookie and redirects 302 to /.
      const exitResp = await fetch(`http://127.0.0.1:${port}/__pc/exit-tunnel`, {
        redirect: "manual",
        headers: { cookie: "pc_tunnel=m_1:5173; pc_tunnel_token=tok" },
      });
      expect(exitResp.status).toBe(302);
      expect(exitResp.headers.get("location")).toBe("/");
      expect(exitResp.headers.getSetCookie().join(";")).toContain("pc_tunnel=; Path=/; Max-Age=0");
      expect(ctx.frames).toHaveLength(0);
    } finally {
      fs.rmSync(tempBase, { recursive: true, force: true });
    }
  });
});
