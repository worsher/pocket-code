# Pocket Code

> 个人自用 · 极客自托管 · 面向开源的远程 AI 编程工作台

Pocket Code 让你通过手机或浏览器远程指挥**自己的开发机**：驱动本机已安装的官方 AI CLI（Claude Code / Codex / Gemini CLI）或自带 API Key 的轻量同构 `agent-core`，经自建 VPS Relay 安全穿透预览开发机上的 Web 应用，并通过 Git 影子快照（`refs/pocket-code/worktree`）实现零污染的代码同步与离线 Geek 应急备份。

## 核心特性

- **开发机 Daemon + 自建 Relay（主力路径）**
  - 开发机通过出站 WebSocket 连接你的 VPS Relay，无需暴露公网 IP 或端口。
  - 支持 **BYO-CLI** 委托：驱动本机自装的 `claude-code`、`codex`、`gemini-cli`（零运行时依赖封装于 `@pocket-code/cli-agent`）。
  - 支持 **BYOK API**：通过 `@pocket-code/agent-core` + `@pocket-code/server` 接入 DeepSeek V4、SiliconFlow、Anthropic、OpenAI、Google、iFlow 等。
  - 反向 HTTP / WebSocket（HMR）预览隧道：支持 `subdomain` 与 `path` 两种寻址模式，直接在手机 WebView / 浏览器预览开发机 dev server。
- **Git 影子快照同步（零污染 + 离线应急）**
  - 服务端使用独立 `GIT_INDEX_FILE` 将工作区快照写入私有 ref `refs/pocket-code/worktree`，不碰你的分支、HEAD 或暂存区。
  - 客户端支持事务级增量拉取（`sync-pull` / `sync-file`）与冲突三选一处理；Geek 模式配合 `esbuild-wasm` 可在离线/断联时预览简单前端项目。
- **安全与可靠投递**
  - 强制 `RELAY_SECRET` HMAC-SHA256 注册鉴权（5 分钟防重放窗口）与 `machineId` 帧归属绑定。
  - 配对响应支持 `pairRequestId` 精确关联，防并发配对串发设备 JWT。
  - 端到端加密 Git 凭据工作流：客户端 X25519-XSalsa20-Poly1305 密封密钥（TOFU 公钥固定），服务端 AES-256-GCM Vault + 临时 `GIT_ASKPASS` 注入，模型与 Agent 内核永不接触凭据明文。
  - 持久 `turn_journal`、会话事件游标补发（`seq`/`epoch`）、Goal 自治多轮模式（`/goal`）与 App 离线 FIFO 队列。

## Monorepo 架构（12 个 TS Workspace 包）

```text
packages/
  protocol-core/   - 业务无关的中继信封、配对与 HTTP/WS 隧道协议（Zod）
  wire/            - 完整前后端业务协议契约与归一化 AgentEvent
  workspace-core/  - 零依赖 Workspace v2 领域原语、路径校验、同步事务状态机
  agent-core/      - 零依赖同构 Agent 循环、重试/媒体降级、上下文压缩、工具注册表
  cli-agent/       - 零依赖官方 CLI 适配器（claude-code / codex / gemini-cli）
  client-core/     - App 与 Web 共用的传输层、事件归约器、Relay 客户端与 E2EE 密封
  tunnel-client/   - 出站反向隧道客户端（含独立 pocket-tunnel CLI）
  relay/           - 自托管 VPS 中继服务（WebSocket 转发 + HTTP/WS 反向隧道）
  server/          - 传输无关的服务端核心（直连 WS 服务 + 被 Daemon 内嵌）
  daemon/          - 运行在个人开发机上的代理（配对、E2EE 解密、CLI/Agent 执行）
  web/             - Web 客户端（Vite + React 19，后续主线将升级为全功能 PWA）
  app/             - Expo / React Native 移动端客户端（iOS / Android）
```

> 注：`packages/libpocket-core/` 为早期 Android 原生 `libvterm` 实验性 C++ 模块，未纳入 pnpm workspace，后续按可选实验模块冻结/评估。

## 快速开始

### 前提条件
- Node.js >= 20
- pnpm 10+

### 1. 安装与构建
```bash
pnpm install
pnpm build
```

### 2. 启动自建 Relay（VPS）
```bash
# 必须设置高强度随机 RELAY_SECRET（未设置时 fail-fast 拒绝启动）
RELAY_SECRET="$(openssl rand -hex 32)" \
TUNNEL_MODE=subdomain \
TUNNEL_BASE_DOMAIN=tunnel.example.com \
TUNNEL_TOKEN="$(openssl rand -hex 24)" \
pnpm dev:relay
```
或使用 Docker Compose（参见 [docker/docker-compose.yml](docker/docker-compose.yml)）：
```bash
cd docker
RELAY_SECRET="$(openssl rand -hex 32)" docker compose up -d --build
```

### 3. 启动开发机 Daemon（本地电脑）
```bash
RELAY_URL=wss://relay.example.com \
RELAY_SECRET="与 Relay 相同的密钥" \
TUNNEL_ALLOWED_PORTS=3000,5173,8080 \
pnpm dev:daemon
```
启动后终端会打印 8 位一次性配对码（5 分钟有效），在 App 或 Web 端填入 Relay 地址与配对码即可完成配对。

### 4. 启动客户端
```bash
pnpm dev:web   # Web 客户端
pnpm dev:app   # Expo 移动端
```

详细部署（pm2 / systemd / nginx 泛域名 TLS）请参见 [docs/deployment-relay-daemon.md](docs/deployment-relay-daemon.md)。

## 安全说明

| 环境变量 / 机制 | 作用 |
| --- | --- |
| `RELAY_SECRET` | **必填**。Daemon 向 Relay 注册的 HMAC-SHA256 共享密钥 |
| `TUNNEL_TOKEN` | 隧道入口鉴权令牌（支持 `subdomain` 与 `path` 双模式，首次校验通过后下发 `HttpOnly` Cookie） |
| `TUNNEL_ALLOWED_PORTS` | 开发机隧道允许暴露的本地端口白名单（如 `3000,5173`），防止意外暴露数据库/管理端口 |
| `RELAY_DISCOVERY` | 设为 `off` 可关闭未鉴权的 `list-machines` 列表发现 |
| `CLAUDE_CLI_AUTH_MODE` | 默认 `cli-default`；设为 `api-key` 时保留 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` 供合规 API 调用 |
| 密钥环境隔离 | `nodeBackend`、`processRegistry` 与 `cli-agent` 自动剥离 `JWT_SECRET`、`RELAY_SECRET`、跨厂商 API Key 等内部机密 |
| `SecureStore` | 移动端 `apiKeys`、`authToken`、`relayToken` 与 Git PAT 均存储在系统安全存储中 |

## 开源合规与免责声明

- Pocket Code 为独立开源项目，与 Anthropic、OpenAI、Google 无任何隶属或背书关系，**不打包、不修改、不分发**任何厂商的 CLI 二进制文件。
- BYO-CLI 模式下，软件仅作为用户自有设备上的本地进程桥接器，**不会读取、提取或透传**任何本地订阅 OAuth 凭证文件。
- 使用者须自行安装官方 CLI 并遵守对应厂商的服务条款（特别是自动化或商业使用场景下，请按各厂商要求使用官方 API Key / 云端托管端点）。
- 所有命令在用户自有开发机上执行，请妥善配置 `RELAY_SECRET`、`TUNNEL_TOKEN` 和 `TUNNEL_ALLOWED_PORTS`，并对自己批准执行的命令与代码变更负责。

## 常用命令

```bash
pnpm lint          # 全仓 12 个 TS 包 + app/App.tsx ESLint 门禁
pnpm build         # 拓扑构建所有可构建包
pnpm test:all      # 运行 12 个包的全部单元测试
pnpm typecheck:app # 移动端 TypeScript 类型检查
```
