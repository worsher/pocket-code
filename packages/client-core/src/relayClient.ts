// Define local events so useAgent can listen to them
import type { MachineInfoType } from "@pocket-code/wire";
import type { DaemonEncryptionKey } from "./credentialCrypto";

export type RelayEvent =
  | { type: "open" }
  | { type: "close"; code: number; reason: string }
  | { type: "error"; error: Error }
  | { type: "message"; data: string }; // The unwrapped inner payload

export interface RelayClientOptions {
  relayUrl: string;
  machineId: string;
  deviceId: string;
  deviceName: string;
  /** Long-lived device JWT */
  token?: string;
  /** 配对成功后由宿主持久化 token(RN: updateSettings 包装;Web: localStorage) */
  onTokenPersist?: (token: string, machineId: string) => void;
  /** TOFU pin loaded from secure settings; key changes require explicit re-pairing. */
  pinnedEncryptionKey?: DaemonEncryptionKey;
  onEncryptionKeyPersist?: (key: DaemonEncryptionKey, machineId: string) => void;
}

export interface PairDeviceResult {
  success: boolean;
  token?: string;
  error?: string;
  machineId?: string;
  machineName?: string;
  publicKey?: string;
  keyId?: string;
}

/**
 * A wrapper around WebSocket that transparently handles the Relay Envelope protocol.
 * To the consumer (useAgent.ts), this looks just like a normal WebSocket connection
 * directly to the Daemon.
 */
export class RelayClient {
  private ws: WebSocket | null = null;
  private pendingRequests = new Map<
    string,
    {
      resolve: (val: any) => void;
      reject: (err: any) => void;
      timer: ReturnType<typeof setTimeout>;
      pairRequestId?: string;
    }
  >();
  private inFlightMachinesPromise: Promise<MachineInfoType[]> | null = null;

  public onopen?: () => void;
  public onmessage?: (event: { data: string }) => void;
  public onclose?: (event: { code: number; reason: string }) => void;
  public onerror?: (event: { message: string }) => void;

  /** True if the underlying socket is open */
  public get readyState() {
    return this.ws ? this.ws.readyState : WebSocket.CLOSED;
  }

  constructor(private opts: RelayClientOptions) {}

  /** Connect to the VPS Relay Server */
  public connect() {
    const relayUrl = toWebSocketUrl(this.opts.relayUrl);
    console.log(`[RelayClient] Connecting to relay: ${relayUrl}`);
    this.ws = new WebSocket(relayUrl);

    this.ws.onopen = () => {
      console.log("[RelayClient] WebSocket connected");
      this.onopen?.();
    };

    this.ws.onmessage = (event) => {
      try {
        const raw = JSON.parse(event.data);

        switch (raw.type) {
          // Inner business message passed through the envelope
          case "relay-response":
          case "relay-stream": {
            // Unpack and emit as though it was a direct message
            const payload = raw.payload as Record<string, unknown>;
            const correlatedPayload =
              payload?.type === "error" &&
              typeof payload.error === "string" &&
              payload.turnId === undefined
                ? { ...payload, turnId: raw.requestId }
                : payload;
            this.onmessage?.({ data: JSON.stringify(correlatedPayload) });
            break;
          }

          // Pairing flow messages
          case "pair-response": {
            const req = this.pendingRequests.get("pairing");
            if (req) {
              if (
                req.pairRequestId &&
                typeof raw.pairRequestId === "string" &&
                raw.pairRequestId !== req.pairRequestId
              ) {
                break;
              }
              clearTimeout(req.timer);
              this.pendingRequests.delete("pairing");
              try {
                this.pinPairingKey(raw as PairDeviceResult);
                req.resolve(raw);
              } catch (error) {
                req.reject(error);
              }
            }
            break;
          }

          case "machines-list": {
            const req = this.pendingRequests.get("machines");
            if (req) {
              clearTimeout(req.timer);
              this.pendingRequests.delete("machines");
              this.inFlightMachinesPromise = null;
              req.resolve(raw.machines);
            }
            break;
          }

          case "error": {
            console.error("[RelayClient] Relay level error:", raw.error);
            this.rejectAllPending(new Error(raw.error || "Relay error"));
            this.onerror?.({ message: raw.error });
            break;
          }
        }
      } catch (err) {
        console.error("[RelayClient] Message parse error:", err);
      }
    };

    this.ws.onclose = (event) => {
      console.log(`[RelayClient] Closed. Code=${event.code}`);
      this.rejectAllPending(new Error(`Relay connection closed (code ${event.code})`));
      this.onclose?.({ code: event.code, reason: event.reason });
    };

    this.ws.onerror = (event) => {
      console.error("[RelayClient] Error.");
      this.onerror?.({ message: "Network error" });
    };
  }

  /**
   * relay 的 error/close 消息不携带 requestId,无法定位到具体请求;
   * 挂起的只有 pairing/machines 两类且不会并发进行,全部拒绝是有意为之。
   */
  private rejectAllPending(error: Error) {
    this.inFlightMachinesPromise = null;
    for (const [key, req] of this.pendingRequests) {
      clearTimeout(req.timer);
      this.pendingRequests.delete(key);
      req.reject(error);
    }
  }

  public close() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Transparently wrap the business message in a RelayEnvelope and send it.
   */
  public send(data: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn("[RelayClient] Cannot send: socket not open");
      return false;
    }

    if (!this.opts.token || !this.opts.machineId) {
      console.error("[RelayClient] Cannot send: missing token or machineId. Must pair first.");
      return false;
    }

    try {
      const payload = JSON.parse(data);

      // Use the requestId from the payload if it has one (like tool-exec),
      // otherwise generate a transient one for tracking.
      const requestId =
        payload.turnId ||
        payload.activeTurnId ||
        payload.callId ||
        payload._reqId ||
        `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const envelope = {
        type: "relay-request",
        token: this.opts.token,
        machineId: this.opts.machineId,
        requestId,
        payload,
      };

      this.ws.send(JSON.stringify(envelope));
      return true;
    } catch (err) {
      console.error("[RelayClient] Failed to prepare envelope:", err);
      return false;
    }
  }

  // ── Specific Protocol Commands ──────────────────────────────────────────

  /** Fetch online machines from relay */
  public getOnlineMachines(): Promise<MachineInfoType[]> {
    if (this.inFlightMachinesPromise) {
      return this.inFlightMachinesPromise;
    }
    const promise = new Promise<MachineInfoType[]>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error("Socket not open"));
      }

      const timer = setTimeout(() => {
        if (this.pendingRequests.has("machines")) {
          this.pendingRequests.delete("machines");
          this.inFlightMachinesPromise = null;
          reject(new Error("Timeout fetching machines list"));
        }
      }, 5000);

      this.pendingRequests.set("machines", { resolve, reject, timer });

      this.ws.send(JSON.stringify({ type: "list-machines" }));
    });
    this.inFlightMachinesPromise = promise.finally(() => {
      if (this.inFlightMachinesPromise === promise) {
        this.inFlightMachinesPromise = null;
      }
    });
    return this.inFlightMachinesPromise;
  }

  /** Initiate pairing flow */
  public pairDevice(pairingCode: string, targetMachineId?: string): Promise<PairDeviceResult> {
    if (this.pendingRequests.has("pairing")) {
      return Promise.reject(new Error("A pairing request is already in progress"));
    }
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error("Socket not open"));
      }

      const pairRequestId = `pair_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const timer = setTimeout(() => {
        if (this.pendingRequests.has("pairing")) {
          this.pendingRequests.delete("pairing");
          reject(new Error("Pairing request timed out. Make sure the daemon is online."));
        }
      }, 10000);

      this.pendingRequests.set("pairing", { resolve, reject, timer, pairRequestId });

      this.ws.send(
        JSON.stringify({
          type: "pair-request",
          pairingCode,
          deviceId: this.opts.deviceId,
          deviceName: this.opts.deviceName,
          machineId: targetMachineId,
          pairRequestId,
        })
      );
    });
  }

  /** Update current connection token (called after successful pair) */
  public updateToken(token: string, machineId: string) {
    this.opts.token = token;
    this.opts.machineId = machineId;
    this.opts.onTokenPersist?.(token, machineId);
  }

  private pinPairingKey(response: PairDeviceResult): void {
    if (!response.success) return;
    const hasPublicKey = typeof response.publicKey === "string" && response.publicKey.length > 0;
    const hasKeyId = typeof response.keyId === "string" && response.keyId.length > 0;
    if (hasPublicKey !== hasKeyId)
      throw new Error("Daemon returned incomplete encryption key metadata");

    const pinned = this.opts.pinnedEncryptionKey;
    if (pinned) {
      if (
        !hasPublicKey ||
        pinned.keyId !== response.keyId ||
        pinned.publicKey !== response.publicKey
      ) {
        throw new Error("Daemon encryption key changed; remove the pinned device and pair again");
      }
      return;
    }
    if (hasPublicKey && hasKeyId && response.machineId) {
      this.opts.onEncryptionKeyPersist?.(
        { publicKey: response.publicKey!, keyId: response.keyId! },
        response.machineId
      );
    }
  }
}

function toWebSocketUrl(url: string): string {
  const wsUrl = url.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  try {
    const parsed = new URL(wsUrl);
    // 尾斜杠归一("/relay/" 会匹配不上 relay 侧控制路径判定);空路径补默认 /relay
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/relay";
    return parsed.toString();
  } catch {
    return wsUrl;
  }
}
