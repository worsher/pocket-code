import { describe, expect, it } from "vitest";
import { createSettingsStore } from "./webStorage";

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
