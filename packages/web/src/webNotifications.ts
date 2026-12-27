// ── Browser Notification & Self-Hosted VAPID Web Push helpers ──

export function isNotificationSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

export function resolvePushApiBase(relayUrl?: string): string {
  const raw = relayUrl?.trim();
  if (!raw) return "";
  try {
    const normalized = raw.replace(/^ws:\/\//i, "http://").replace(/^wss:\/\//i, "https://");
    const parsed = new URL(normalized);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
      return pathname;
    }
    return `${parsed.origin}${pathname}`;
  } catch {
    return "";
  }
}

export async function enableWebNotifications(
  deviceId: string,
  relayUrl?: string
): Promise<{ granted: boolean; pushSubscribed: boolean; error?: string }> {
  if (!isNotificationSupported()) {
    return { granted: false, pushSubscribed: false, error: "当前浏览器不支持通知" };
  }

  let permission: NotificationPermission;
  try {
    permission = await Notification.requestPermission();
  } catch (err) {
    return {
      granted: false,
      pushSubscribed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (permission !== "granted") {
    return { granted: false, pushSubscribed: false, error: "未获得通知权限" };
  }

  // Try optional self-hosted VAPID Web Push subscription; fall back cleanly to local Notification.
  let pushSubscribed = false;
  if ("serviceWorker" in navigator && "PushManager" in window) {
    try {
      const apiBase = resolvePushApiBase(relayUrl);
      const resp = await fetch(`${apiBase}/api/push/vapid-public-key`);
      if (resp.ok) {
        const keyInfo = (await resp.json()) as { enabled?: boolean; publicKey?: string | null };
        if (keyInfo.enabled && keyInfo.publicKey) {
          const registration = await navigator.serviceWorker.ready;
          const existing = await registration.pushManager.getSubscription();
          const subscription =
            existing ??
            (await registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: urlBase64ToUint8Array(keyInfo.publicKey),
            }));
          const subResp = await fetch(`${apiBase}/api/push/subscribe`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ deviceId, subscription }),
          });
          pushSubscribed = subResp.ok;
        }
      }
    } catch {
      /* local notifications remain active even without VAPID push */
    }
  }

  return { granted: true, pushSubscribed };
}

export async function disableWebNotifications(deviceId: string, relayUrl?: string): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    if ("serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager?.getSubscription();
      if (sub) await sub.unsubscribe();
    }
    const apiBase = resolvePushApiBase(relayUrl);
    await fetch(`${apiBase}/api/push/unsubscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId }),
    });
  } catch {
    /* best effort cleanup */
  }
}

export function notifyIfHidden(title: string, body: string, tag?: string): void {
  if (!isNotificationSupported()) return;
  if (typeof document === "undefined" || document.visibilityState !== "hidden") return;
  if (Notification.permission !== "granted") return;

  const opts: NotificationOptions = {
    body,
    tag,
    icon: `${import.meta.env.BASE_URL || "/"}icon.svg`,
  };

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker
      .getRegistration()
      .then((reg) => {
        if (reg && typeof reg.showNotification === "function") {
          return reg.showNotification(title, opts);
        }
        new Notification(title, opts);
        return undefined;
      })
      .catch(() => {
        try {
          new Notification(title, opts);
        } catch {
          /* ignore */
        }
      });
    return;
  }

  try {
    new Notification(title, opts);
  } catch {
    /* ignore */
  }
}
