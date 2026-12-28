/* Pocket Code PWA Service Worker — App Shell cache + Web Push */
const CACHE_NAME = "pocket-code-shell-v5";
const BASE_PATH = new URL("./", self.location.href).pathname;
const INDEX_HTML_URL = `${BASE_PATH}index.html`;
const ICON_URL = `${BASE_PATH}icon.svg`;
const APP_SHELL = [BASE_PATH, INDEX_HTML_URL, `${BASE_PATH}manifest.webmanifest`, ICON_URL];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

function shouldBypass(url) {
  const p = url.pathname;
  return (
    p === "/health" ||
    p === "/relay" ||
    p.startsWith("/relay/") ||
    p === "/t" ||
    p.startsWith("/t/") ||
    p.startsWith("/api/")
  );
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (shouldBypass(url)) return;

  // Navigation / HTML: network-first with cached index.html fallback when offline.
  if (req.mode === "navigate" || req.headers.get("accept")?.includes("text/html")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(INDEX_HTML_URL, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(INDEX_HTML_URL).then((hit) => hit || Response.error()))
    );
    return;
  }

  // Hashed assets: cache-first with background revalidation.
  if (url.pathname.startsWith(`${BASE_PATH}assets/`)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const fetched = fetch(req)
          .then((res) => {
            if (res.ok) {
              const clone = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached || Response.error());
        return cached || fetched;
      })
    );
  }
});

self.addEventListener("push", (event) => {
  let title = "Pocket Code";
  let body = "您有一条新通知";
  let tag = "pocket-code";
  let url = BASE_PATH;

  if (event.data) {
    try {
      const data = event.data.json();
      if (data && typeof data === "object") {
        if (typeof data.title === "string" && data.title) title = data.title;
        if (typeof data.body === "string" && data.body) body = data.body;
        if (typeof data.tag === "string" && data.tag) tag = data.tag;
        if (typeof data.url === "string" && data.url) url = data.url;
      }
    } catch {
      const text = event.data.text();
      if (text) body = text;
    }
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: ICON_URL,
      badge: ICON_URL,
      data: { url },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl =
    (event.notification.data && typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : BASE_PATH) || BASE_PATH;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
