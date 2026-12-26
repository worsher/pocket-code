import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  registerDaemon,
  unregisterDaemon,
  updateHeartbeat,
  getOnlineMachines,
  forwardToDaemon,
  forwardPairRequest,
  forwardPairResponse,
  cleanupStaleDaemons,
} from "./relay.js";
import { WebSocket } from "ws";

// Mock WebSocket
class MockWebSocket {
  readyState: number = WebSocket.OPEN;
  sent: any[] = [];
  closeCalled = false;
  
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  
  close() {
    this.closeCalled = true;
    this.readyState = 3 as any;
  }
}

describe("Relay Routing & Discovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Clear all by registering and unregistering — but since state is module-global,
    // let's just make sure we unregister mock sockets.
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should register and list online daemons", () => {
    const ws1 = new MockWebSocket() as unknown as WebSocket;
    const ws2 = new MockWebSocket() as unknown as WebSocket;

    registerDaemon(ws1, "m_1", "MacBook", "daemon-public-key", "daemon-key-1");
    registerDaemon(ws2, "m_2", "iMac");

    const machines = getOnlineMachines();
    const m1 = machines.find((m) => m.machineId === "m_1");
    const m2 = machines.find((m) => m.machineId === "m_2");

    expect(m1).toBeDefined();
    expect(m1?.machineName).toBe("MacBook");
    expect(m1?.online).toBe(true);
    expect(m1).toMatchObject({ publicKey: "daemon-public-key", keyId: "daemon-key-1" });

    expect(m2).toBeDefined();

    unregisterDaemon(ws1);
    unregisterDaemon(ws2);
  });

  it("should forward business requests tightly to the target daemon", () => {
    const daemonWs = new MockWebSocket() as unknown as WebSocket;
    registerDaemon(daemonWs, "m_target", "Target");

    const appPayload = { type: "list-files", path: "/" };
    
    const sent = forwardToDaemon("m_target", "req_123", "fake_jwt", appPayload);
    
    expect(sent).toBe(true);
    const mockWs = daemonWs as unknown as MockWebSocket;
    expect(mockWs.sent.length).toBe(1);
    expect(mockWs.sent[0]).toEqual({
      type: "forward-request",
      token: "fake_jwt",
      requestId: "req_123",
      payload: appPayload
    });

    unregisterDaemon(daemonWs);
  });

  it("should return false when forwarding to an unknown daemon", () => {
    const sent = forwardToDaemon("m_nowhere", "req_999", "jwt", { type: "hello" });
    expect(sent).toBe(false);
  });

  it("should handle the pairing request/response flow correctly", () => {
    const daemonWs = new MockWebSocket() as unknown as WebSocket;
    registerDaemon(daemonWs, "m_pair", "PairingTarget");

    const appWs = new MockWebSocket() as unknown as WebSocket;

    // 1. App sends PairRequest
    const pairForwarded = forwardPairRequest(
      appWs,
      "123456",
      "iphone_1",
      "My iPhone"
      // not specifying machineId, relies on being the only daemon online
    );

    expect(pairForwarded).toBe(true);
    const mDaemonWs = daemonWs as unknown as MockWebSocket;
    expect(mDaemonWs.sent.length).toBe(1);
    expect(mDaemonWs.sent[0].type).toBe("pair-request");
    expect(mDaemonWs.sent[0].pairingCode).toBe("123456");

    // 2. Daemon sends PairResponse
    const responsePayload = {
      type: "pair-response",
      success: true,
      token: "xxx",
      publicKey: "daemon-public-key",
      keyId: "daemon-key-1",
    };
    const resForwarded = forwardPairResponse("m_pair", responsePayload);

    expect(resForwarded).toBe(true);
    const mAppWs = appWs as unknown as MockWebSocket;
    expect(mAppWs.sent.length).toBe(1);
    expect(mAppWs.sent[0]).toEqual(responsePayload);

    unregisterDaemon(daemonWs);
  });

  it("should fail pairing immediately when the selected daemon socket is closed", () => {
    const daemonWs = new MockWebSocket() as unknown as WebSocket;
    registerDaemon(daemonWs, "m_closed_pair", "ClosedPairingTarget");
    (daemonWs as unknown as MockWebSocket).readyState = WebSocket.CLOSED;

    const appWs = new MockWebSocket() as unknown as WebSocket;

    const pairForwarded = forwardPairRequest(
      appWs,
      "ABCD2345",
      "iphone_1",
      "My iPhone",
      "m_closed_pair"
    );

    expect(pairForwarded).toBe(false);
    expect((daemonWs as unknown as MockWebSocket).sent).toHaveLength(0);
    expect((appWs as unknown as MockWebSocket).sent.at(-1)).toMatchObject({
      type: "pair-response",
      success: false,
      error: "Daemon m_closed_pair is not online.",
    });
    expect(forwardPairResponse("m_closed_pair", { type: "pair-response", success: true })).toBe(false);

    unregisterDaemon(daemonWs);
  });

  it("should remove all daemon records pointing to the same socket on unregister (I-2)", () => {
    const ws = new MockWebSocket() as unknown as WebSocket;

    registerDaemon(ws, "m_1", "MacBook");
    registerDaemon(ws, "m_2", "MacBook-Renamed");

    // Both entries exist prior to unregister (simulating same-socket re-registration).
    expect(getOnlineMachines().some((m) => m.machineId === "m_1")).toBe(true);
    expect(getOnlineMachines().some((m) => m.machineId === "m_2")).toBe(true);

    unregisterDaemon(ws);

    expect(getOnlineMachines().some((m) => m.machineId === "m_1")).toBe(false);
    expect(getOnlineMachines().some((m) => m.machineId === "m_2")).toBe(false);
  });

  it("should cleanup stale daemons after heartbeat timeout", () => {
    const daemonWs = new MockWebSocket() as unknown as WebSocket;
    registerDaemon(daemonWs, "m_stale", "Stale");

    // 10 seconds pass, heartbeat updated (simulating ping)
    vi.advanceTimersByTime(10 * 1000);
    updateHeartbeat("m_stale");

    // 50 more seconds pass (60s total, but only 50s since last heartbeat) -> should SURVIVE
    vi.advanceTimersByTime(50 * 1000);
    cleanupStaleDaemons();
    expect(getOnlineMachines().some(m => m.machineId === "m_stale")).toBe(true);

    // 11 more seconds pass without heartbeat (61s since last) -> should DIE
    vi.advanceTimersByTime(11 * 1000);
    cleanupStaleDaemons();
    expect(getOnlineMachines().some(m => m.machineId === "m_stale")).toBe(false);
    expect((daemonWs as unknown as MockWebSocket).closeCalled).toBe(true);
  });

  it("matches concurrent pair responses by pairRequestId instead of FIFO order", () => {
    const daemonWs = new MockWebSocket() as unknown as WebSocket;
    registerDaemon(daemonWs, "m_pair", "PairMac");
    const app1 = new MockWebSocket();
    const app2 = new MockWebSocket();

    expect(
      forwardPairRequest(app1 as unknown as WebSocket, "AAAA2222", "d1", "Phone1", "m_pair", "pr_1")
    ).toBe(true);
    expect(
      forwardPairRequest(app2 as unknown as WebSocket, "BBBB3333", "d2", "Phone2", "m_pair", "pr_2")
    ).toBe(true);

    // Out-of-order response for pr_2 MUST go to app2, never app1.
    expect(
      forwardPairResponse("m_pair", {
        type: "pair-response",
        success: true,
        token: "tok_2",
        machineId: "m_pair",
        machineName: "PairMac",
        pairRequestId: "pr_2",
      })
    ).toBe(true);
    expect(app1.sent).toHaveLength(0);
    expect(app2.sent).toHaveLength(1);
    expect(app2.sent[0].token).toBe("tok_2");

    // Unknown pairRequestId must be dropped rather than misdelivered to app1.
    expect(
      forwardPairResponse("m_pair", {
        type: "pair-response",
        success: true,
        token: "tok_orphan",
        machineId: "m_pair",
        machineName: "PairMac",
        pairRequestId: "pr_missing",
      })
    ).toBe(false);
    expect(app1.sent).toHaveLength(0);

    // Now pr_1 arrives for app1.
    expect(
      forwardPairResponse("m_pair", {
        type: "pair-response",
        success: true,
        token: "tok_1",
        machineId: "m_pair",
        machineName: "PairMac",
        pairRequestId: "pr_1",
      })
    ).toBe(true);
    expect(app1.sent[0].token).toBe("tok_1");

    unregisterDaemon(daemonWs);
  });
});
