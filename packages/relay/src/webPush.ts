// ── Self-hosted Web Push Subscription Registry ──────────────
// Validates and stores browser PushSubscription records per deviceId
// with SSRF/loopback endpoint rejection and bounded capacity.

import net from "net";

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushSubscriptionRecord extends PushSubscriptionInput {
  deviceId: string;
  updatedAt: number;
}

const DEFAULT_MAX_SUBSCRIPTIONS = 200;

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map((p) => Number.parseInt(p, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVersion === 6) {
    if (host === "::" || host === "::1") return true;
    if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) return true;
    if (host.startsWith("::ffff:")) {
      return isPrivateOrLoopbackHost(host.slice("::ffff:".length));
    }
    return false;
  }
  return false;
}

export class WebPushRegistry {
  private readonly publicKey: string | null;
  private readonly maxSubscriptions: number;
  private readonly records = new Map<string, PushSubscriptionRecord>();

  constructor(options: { publicKey: string | null; maxSubscriptions?: number }) {
    this.publicKey = options.publicKey ? options.publicKey.trim() || null : null;
    this.maxSubscriptions = options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS;
  }

  isEnabled(): boolean {
    return this.publicKey !== null;
  }

  getPublicKey(): string | null {
    return this.publicKey;
  }

  get size(): number {
    return this.records.size;
  }

  subscribe(
    deviceId: string,
    sub: PushSubscriptionInput
  ): { ok: true } | { ok: false; error: string } {
    if (typeof deviceId !== "string") {
      return { ok: false, error: "Invalid deviceId" };
    }
    const trimmedDeviceId = deviceId.trim();
    if (!trimmedDeviceId || trimmedDeviceId.length > 128) {
      return { ok: false, error: "deviceId must be 1-128 characters" };
    }
    if (!sub || typeof sub !== "object") {
      return { ok: false, error: "Invalid subscription object" };
    }
    if (typeof sub.endpoint !== "string" || !sub.endpoint.trim()) {
      return { ok: false, error: "Subscription endpoint is required" };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(sub.endpoint);
    } catch {
      return { ok: false, error: "Subscription endpoint is not a valid URL" };
    }
    if (parsedUrl.protocol !== "https:") {
      return { ok: false, error: "Subscription endpoint must use https://" };
    }
    if (isPrivateOrLoopbackHost(parsedUrl.hostname)) {
      return { ok: false, error: "Subscription endpoint host is not allowed" };
    }

    const p256dh = typeof sub.keys?.p256dh === "string" ? sub.keys.p256dh.trim() : "";
    const auth = typeof sub.keys?.auth === "string" ? sub.keys.auth.trim() : "";
    if (!p256dh || !auth) {
      return { ok: false, error: "Subscription keys (p256dh and auth) are required" };
    }

    // Remove existing entry first so Map insertion order reflects recency.
    this.records.delete(trimmedDeviceId);
    this.records.set(trimmedDeviceId, {
      deviceId: trimmedDeviceId,
      endpoint: parsedUrl.toString(),
      keys: { p256dh, auth },
      updatedAt: Date.now(),
    });

    while (this.records.size > this.maxSubscriptions) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey === undefined) break;
      this.records.delete(oldestKey);
    }

    return { ok: true };
  }

  unsubscribe(deviceId: string): boolean {
    if (typeof deviceId !== "string") return false;
    return this.records.delete(deviceId.trim());
  }

  listSubscriptions(): PushSubscriptionRecord[] {
    return [...this.records.values()];
  }
}
