import { describe, expect, it } from "vitest";
import { buildTunnelUrl, maybeRewriteToTunnel } from "./tunnelUrl";

describe("shared tunnelUrl", () => {
  it("builds path and subdomain tunnel URLs and appends optional pc_token", () => {
    expect(buildTunnelUrl("wss://relay.example.com/relay", "abc123", 3000)).toBe(
      "https://relay.example.com/relay/t/abc123/3000/"
    );
    expect(
      buildTunnelUrl(
        "wss://relay.example.com/relay",
        "abc123",
        5173,
        { mode: "subdomain", baseDomain: "tunnel.example.com" },
        "my tok"
      )
    ).toBe("https://abc123-5173.tunnel.example.com/?pc_token=my%20tok");
  });

  it("rewrites bare ports and localhost URLs with optional token and preserves /relay/t/ URLs", () => {
    expect(
      maybeRewriteToTunnel("localhost:3000/app?x=1", {
        workspaceMode: "relay",
        relayServerUrl: "wss://relay.example.com/relay",
        relayMachineId: "m1",
        tunnelToken: "sec",
      })
    ).toBe("https://relay.example.com/relay/t/m1/3000/app?x=1&pc_token=sec");

    expect(
      maybeRewriteToTunnel("https://relay.example.com/relay/t/m1/3000/", {
        workspaceMode: "relay",
        relayServerUrl: "wss://relay.example.com/relay",
        relayMachineId: "m1",
      })
    ).toBeNull();
  });
});
