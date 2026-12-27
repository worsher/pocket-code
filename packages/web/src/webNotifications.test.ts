import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePushApiBase } from "./webNotifications";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolvePushApiBase", () => {
  it("returns empty string when relayUrl is omitted or invalid", () => {
    expect(resolvePushApiBase()).toBe("");
    expect(resolvePushApiBase("")).toBe("");
    expect(resolvePushApiBase("not a url")).toBe("");
  });

  it("returns pathname prefix for same-origin relay URLs", () => {
    vi.stubGlobal("window", { location: { origin: "https://aigc.zj.cn" } });
    expect(resolvePushApiBase("wss://aigc.zj.cn/relay")).toBe("/relay");
    expect(resolvePushApiBase("wss://aigc.zj.cn/relay/")).toBe("/relay");
    expect(resolvePushApiBase("https://aigc.zj.cn/")).toBe("");
  });

  it("returns full origin + pathname for cross-origin relay URLs", () => {
    vi.stubGlobal("window", { location: { origin: "https://aigc.zj.cn" } });
    expect(resolvePushApiBase("wss://other.example/relay/")).toBe("https://other.example/relay");
  });
});
