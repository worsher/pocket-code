import { describe, expect, it } from "vitest";
import {
  canAutoConnect,
  createSettingsStore,
  removePairedMachine,
  selectPairedMachine,
  upsertPairedMachine,
} from "./webStorage";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe("createSettingsStore", () => {
  it("returns defaults (relay mode, generated deviceId) on empty storage", () => {
    const store = createSettingsStore(fakeStorage());
    const s = store.load();
    expect(s.mode).toBe("relay");
    expect(s.model).toBe("claude-code");
    expect(s.approvalMode).toBe("safe");
    expect(s.deviceId).toMatch(/^web_/);
  });

  it("falls back to defaults when storage holds a non-object JSON literal", () => {
    const storage = fakeStorage();
    storage.setItem("pocket-code-web-settings", "null");
    const s = createSettingsStore(storage).load();
    expect(s.mode).toBe("relay");
    expect(s.deviceId).toMatch(/^web_/);
  });

  it("persists patches and keeps deviceId stable across loads", () => {
    const storage = fakeStorage();
    const s1 = createSettingsStore(storage).load();
    createSettingsStore(storage).save({
      mode: "lan",
      serverUrl: "ws://192.168.1.10:8787",
      authToken: "tok_123",
    });
    const s2 = createSettingsStore(storage).load();
    expect(s2.mode).toBe("lan");
    expect(s2.serverUrl).toBe("ws://192.168.1.10:8787");
    expect(s2.authToken).toBe("tok_123");
    expect(s2.deviceId).toBe(s1.deviceId);
  });
});

describe("canAutoConnect", () => {
  it("allows auto-connect for relay mode only when url, machineId, token exist and not disabled", () => {
    const base = createSettingsStore(fakeStorage()).load();
    expect(canAutoConnect(base)).toBe(false);
    const paired = {
      ...base,
      mode: "relay" as const,
      relayUrl: "wss://aigc.zj.cn/relay",
      relayMachineId: "m1",
      relayToken: "tok_abc",
    };
    expect(canAutoConnect(paired)).toBe(true);
    expect(canAutoConnect({ ...paired, autoConnect: false })).toBe(false);
    expect(canAutoConnect({ ...paired, relayToken: "" })).toBe(false);
  });

  it("allows auto-connect for lan mode only when serverUrl and authToken exist", () => {
    const base = createSettingsStore(fakeStorage()).load();
    expect(
      canAutoConnect({
        ...base,
        mode: "lan",
        serverUrl: "ws://192.168.1.10:8787",
      })
    ).toBe(false);
    expect(
      canAutoConnect({
        ...base,
        mode: "lan",
        serverUrl: "ws://192.168.1.10:8787",
        authToken: "lan_tok",
      })
    ).toBe(true);
  });
});

describe("multi-machine pairing helpers", () => {
  it("migrates legacy single-machine fields into pairedMachines automatically", () => {
    const storage = fakeStorage();
    storage.setItem(
      "pocket-code-web-settings",
      JSON.stringify({
        mode: "relay",
        relayUrl: "wss://aigc.zj.cn/relay",
        relayMachineId: "machine-1",
        relayToken: "tok-1",
        projectId: "proj-1",
        sessionId: "sess-1",
        model: "claude-code",
      })
    );
    const loaded = createSettingsStore(storage).load();
    expect(loaded.pairedMachines).toHaveLength(1);
    expect(loaded.pairedMachines?.[0]).toMatchObject({
      machineId: "machine-1",
      relayUrl: "wss://aigc.zj.cn/relay",
      relayToken: "tok-1",
      projectId: "proj-1",
      sessionId: "sess-1",
      model: "claude-code",
    });
  });

  it("pairs a second machine, keeps per-machine project/session/model isolated, and removes cleanly", () => {
    const storage = fakeStorage();
    const store = createSettingsStore(storage);
    let s = store.save(
      upsertPairedMachine(store.load(), {
        machineId: "mac-home",
        machineName: "Home Mac",
        relayUrl: "wss://aigc.zj.cn/relay",
        relayToken: "tok-home",
        projectId: "p-home",
        sessionId: "s-home",
        model: "claude-code",
      })
    );
    s = store.save(
      upsertPairedMachine(s, {
        machineId: "mac-office",
        machineName: "Office Mac",
        relayUrl: "wss://aigc.zj.cn/relay",
        relayToken: "tok-office",
        model: "antigravity",
      })
    );
    expect(s.pairedMachines).toHaveLength(2);
    expect(s.relayMachineId).toBe("mac-office");

    // Update active machine session; verify saved into mac-office slot only
    s = store.save({ projectId: "p-office", sessionId: "s-office" });
    const switchedBack = selectPairedMachine(s, "mac-home");
    expect(switchedBack).not.toBeNull();
    s = store.save(switchedBack!);
    expect(s.relayMachineId).toBe("mac-home");
    expect(s.projectId).toBe("p-home");
    expect(s.sessionId).toBe("s-home");
    expect(s.model).toBe("claude-code");

    const officeEntry = s.pairedMachines?.find((m) => m.machineId === "mac-office");
    expect(officeEntry).toMatchObject({
      projectId: "p-office",
      sessionId: "s-office",
      model: "antigravity",
    });

    // Removing active machine falls back cleanly to remaining machine with autoConnect: false
    s = store.save(removePairedMachine(s, "mac-home"));
    expect(s.pairedMachines?.map((m) => m.machineId)).toEqual(["mac-office"]);
    expect(s.relayMachineId).toBe("mac-office");
    expect(s.autoConnect).toBe(false);

    // Removing last machine clears relay credentials
    s = store.save(removePairedMachine(s, "mac-office"));
    expect(s.pairedMachines).toEqual([]);
    expect(s.relayMachineId).toBe("");
    expect(s.relayToken).toBeUndefined();
  });
});
