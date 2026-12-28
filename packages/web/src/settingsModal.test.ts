import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import SettingsModal from "./components/SettingsModal";
import type { WebSettings } from "./webStorage";

function makeBaseSettings(overrides: Partial<WebSettings> = {}): WebSettings {
  return {
    mode: "relay",
    serverUrl: "ws://localhost:8787",
    relayUrl: "wss://relay.aigc.zj.cn/relay",
    relayMachineId: "m_ec94b6d0ebbb4354",
    relayMachineName: "主力 Mac",
    relayToken: "tok-1",
    tunnelToken: "secret-tunnel-tok",
    deviceId: "web_abc12345",
    model: "claude-code",
    pairedMachines: [
      {
        machineId: "m_ec94b6d0ebbb4354",
        machineName: "主力 Mac",
        relayUrl: "wss://relay.aigc.zj.cn/relay",
        relayToken: "tok-1",
      },
      {
        machineId: "m_1122334455667788",
        machineName: "家里备机",
        relayUrl: "wss://aigc.zj.cn/relay",
        relayToken: "tok-2",
      },
    ],
    ...overrides,
  };
}

describe("SettingsModal rendering", () => {
  it("renders relay paired machine cards, rename/url inputs, tunnel token, and deviceId", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsModal, {
        settings: makeBaseSettings(),
        connected: true,
        onClose: vi.fn(),
        onSaveSettings: vi.fn(),
        onUpdateMachine: vi.fn(),
        onSwitchMachine: vi.fn(),
        onRemoveMachine: vi.fn(),
        onAddMachine: vi.fn(),
        onUpdateLanServer: vi.fn(),
      })
    );

    expect(html).toContain("连接与设备管理");
    expect(html).toContain("主力 Mac");
    expect(html).toContain("家里备机");
    expect(html).toContain("wss://relay.aigc.zj.cn/relay");
    expect(html).toContain("wss://aigc.zj.cn/relay");
    expect(html).toContain('<span class="settings-badge-active">当前</span>');
    expect(html).toContain("连接名称");
    expect(html).toContain("TUNNEL_TOKEN");
    expect(html).toContain("web_abc12345");
    expect(html).toContain("已连接");
  });

  it("renders LAN server input when mode is lan", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsModal, {
        settings: makeBaseSettings({
          mode: "lan",
          serverUrl: "ws://192.168.1.50:8787",
        }),
        connected: false,
        onClose: vi.fn(),
        onSaveSettings: vi.fn(),
        onUpdateMachine: vi.fn(),
        onSwitchMachine: vi.fn(),
        onRemoveMachine: vi.fn(),
        onAddMachine: vi.fn(),
        onUpdateLanServer: vi.fn(),
      })
    );

    expect(html).toContain("局域网直连地址");
    expect(html).toContain("ws://192.168.1.50:8787");
    expect(html).toContain("保存并重连");
    expect(html).toContain("未连接");
    expect(html).not.toContain("连接与设备管理");
  });
});
