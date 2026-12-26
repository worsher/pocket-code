# Pocket Code 自托管部署与运维指南

本指南说明如何在个人 VPS 上部署 **Relay + Web PWA**，并在自己的开发机上启动 **Daemon** 接入官方 CLI 或 BYOK API。

## 1. 部署 VPS Relay（内置托管 Web PWA）

```bash
cd docker
cp .env.example .env
# 编辑 .env，填入强随机 RELAY_SECRET 与 TUNNEL_TOKEN
docker compose up -d --build
```

启动后验证健康检查：

```bash
curl http://127.0.0.1:3200/health
```

返回的 JSON 中应包含 `"status": "ok"`、`"webUi": true` 以及当前 `"webPush"` 状态。

### Caddy 反向代理与泛域名 TLS 示例

```caddyfile
relay.example.com {
  reverse_proxy 127.0.0.1:3200
}

*.tunnel.example.com {
  tls {
    dns cloudflare {env.CLOUDFLARE_API_TOKEN}
  }
  reverse_proxy 127.0.0.1:3200
}
```

> 若暂未配置泛域名证书，可将 `TUNNEL_MODE=path`，此时仅需单个 `relay.example.com` 域名即可同时访问 Web PWA 与 `/t/<machineId>/<port>/` 预览隧道。

## 2. 在个人开发机启动 Daemon

> **安全提醒**：Daemon 必须运行在你自己的开发机上，切勿放入公网 VPS 容器中。

```bash
RELAY_URL=wss://relay.example.com \
RELAY_SECRET="与 VPS .env 相同的 RELAY_SECRET" \
TUNNEL_ALLOWED_PORTS=3000,5173,8080 \
pnpm dev:daemon
```

- 终端会输出一次性 8 位配对码（5 分钟有效）。
- 打开手机或桌面浏览器访问 `https://relay.example.com`，选择 **Relay 中继**，点击 **填入当前站点地址**，输入配对码即可完成配对。
- 若需将 Web PWA 添加到手机主屏：iOS Safari 点「分享 → 添加到主屏幕」，Android Chrome 点「安装应用」。

### 启用 Claude Code 合规 API 模式（可选）

```bash
CLAUDE_CLI_AUTH_MODE=api-key \
ANTHROPIC_API_KEY="sk-ant-..." \
pnpm dev:daemon
```

## 3. 配置自托管 VAPID Web Push（可选）

在安装 PWA 后，默认支持页面在后台时触发浏览器本地通知。若需要关闭页面后仍能收到推送通知，可生成 VAPID 密钥对：

```bash
npx web-push generate-vapid-keys
```

将输出的公钥、私钥填入 `docker/.env`：

```env
VAPID_PUBLIC_KEY=<public_key>
VAPID_PRIVATE_KEY=<private_key>
VAPID_SUBJECT=mailto:you@example.com
```

重启 Relay 后，在 Web 界面右上角点击 🔔 即可授权并自动订阅推送。

## 4. 高危操作 4 档审批策略

| 模式 | 行为 |
| --- | --- |
| `plan` | 只读规划，拒绝写入/执行/外联操作 |
| `safe`（默认） | 读操作放行；写入、命令执行、Git 远端操作需手机/Web 确认 |
| `auto-edit` | 读/写文件自动放行；命令执行与 Git 远端操作需确认 |
| `full-auto` | 全自动执行（**仅推荐在隔离测试仓库使用**） |

审批请求在断连或超时后 **fail-closed 自动拒绝**。

## 5. 双向影子同步与 `refs/pocket-code/pre-push` 回滚

Web 端的 **Geek** 标签页（及离线应急模式）使用浏览器 **OPFS** 保存同步副本，支持：

- **拉取影子快照（`sync-pull`）**：将开发机当前工作区同步到浏览器本地 OPFS（不碰你的 Git 分支/HEAD/暂存区）。
- **推送到开发机（`sync-push`）**：将本地 Geek 改动推回开发机；若双方修改了同一文件，会自动返回冲突清单且不覆盖磁盘。

每次 `sync-push` 落盘前，服务端都会先将开发机原工作区备份到私有 ref **`refs/pocket-code/pre-push`**。如需回滚到推送前状态：

```bash
# 查看推送前快照中的文件差异
git diff refs/pocket-code/pre-push

# 从推送前快照恢复指定文件
git checkout refs/pocket-code/pre-push -- path/to/file

# 或恢复整个工作区
git checkout refs/pocket-code/pre-push -- .
```
