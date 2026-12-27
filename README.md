# Pocket Code

> 个人自用 · 极客自托管 · 面向开源的远程 AI 编程工作台

Pocket Code 让你通过手机或浏览器（**Web PWA 为主力客户端**）远程指挥**自己的开发机**：驱动本机已安装的官方 AI CLI（Claude Code / Codex / Gemini CLI / Antigravity `agy`）或自带 API Key 的轻量同构 `agent-core`，经自建 VPS Relay 安全穿透预览开发机上的 Web 应用，并通过双向 **Git 影子快照**（`refs/pocket-code/worktree` / `refs/pocket-code/pre-push`）实现零污染的代码同步与离线 Geek 应急备份。

## 核心特性

- **开发机 Daemon + 自建 Relay + 内置托管 Web PWA（主力路径）**
  - 开发机通过出站 WebSocket 连接你的 VPS Relay，无需暴露公网 IP 或端口。
  - Relay 默认托管编译后的 Web PWA（移动端优先 + 桌面响应式、流式 Markdown / 语法高亮、多文件 Diff 审查、图片附件 / 语音输入、Manifest / Service Worker + 可选 VAPID Web Push）。
  - **双向 CLI 托管**：驱动本机自装的 `claude-code`（双向 `stream-json` + `--permission-prompt-tool stdio`）、`codex`（`codex app-server`）、`gemini-cli`（`gemini --acp`）、`antigravity`（官方 `agy acp` stdio JSON-RPC 2.0，支持 `session/resume` 续接与四档审批），并支持只读扫描与一键接管电脑端已有 CLI 会话。
  - **BYOK API 回退**：通过 `@pocket-code/agent-core` + `@pocket-code/server` 接入 DeepSeek V4、SiliconFlow、Anthropic、OpenAI、Google、iFlow 等。
  - **反向 HTTP / WebSocket（HMR）预览隧道**：支持 `subdomain` 与 `path` 两种寻址模式，直接在浏览器 / 手机预览开发机 dev server。
- **统一 4 档高危审批策略与可靠投递**
  - `plan` / `safe`（默认）/ `auto-edit` / `full-auto`，覆盖 `agent-core` 与全部双向 CLI 协议，断连或超时自动 **fail-closed 拒绝**。
  - Node 22+ 默认使用原生 `node:sqlite` WAL 驱动（自动兼容 `sql.js` 回退），支持持久 `turn_journal`、会话事件游标补发（`seq`/`epoch`）、Goal 自治多轮模式（`/goal`）与 App 离线 FIFO 队列。
- **双向 Git 影子快照同步 + Web/Mobile Geek 离线应急**
  - 服务端使用独立 `GIT_INDEX_FILE` 将工作区快照写入私有 ref `refs/pocket-code/worktree`，不碰你的分支、HEAD 或暂存区。
  - 共享零依赖 `SyncFsAdapter`（`@pocket-code/workspace-core`），统一支持 **`sync-pull`** 增量拉取与 **`sync-push`** 反向推送（含冲突检测与落盘前 **`refs/pocket-code/pre-push`** 保护性备份快照）。
  - Web 端 **Geek** 标签页（及离线应急入口）基于浏览器 **OPFS** 存储本地备份，内置共享 `previewBuilder`（`@pocket-code/client-core`）沙盒 `iframe` 预览（支持多文件 ES 模块 `importmap` 离线运行）。
- **端到端安全**
  - 强制 `RELAY_SECRET` HMAC-SHA256 注册鉴权（5 分钟防重放窗口）、`machineId` 帧归属绑定与 `pairRequestId` 精确配对匹配。
  - E2EE Git 凭据工作流：X25519-XSalsa20-Poly1305 密封密钥 + AES-256-GCM 服务端 Vault + 临时 `GIT_ASKPASS`。
  - 子进程自动剥离 `JWT_SECRET`、`RELAY_SECRET` 与跨厂商 API Key；移动端敏感信息存储在 `SecureStore`。

## Monorepo 架构（12 个 TS Workspace 包）

```text
packages/
  protocol-core/   - 业务无关的中继信封、配对与 HTTP/WS 隧道协议（Zod）
  wire/            - 完整前后端业务协议契约、审批/CLI 接管/双向 sync-push 与 AgentEvent
  workspace-core/  - 零依赖 Workspace v2 原语、路径校验、同步事务与共享 SyncFsAdapter
  agent-core/      - 零依赖同构 Agent 循环、重试/媒体降级、上下文压缩与 4 档审批策略
  cli-agent/       - 零依赖双向官方 CLI 适配器与只读本机会话发现
  client-core/     - 共用传输层、事件归约器、Relay 客户端、E2EE 密封与共享 previewBuilder
  tunnel-client/   - 出站反向隧道客户端（含端口白名单与独立 pocket-tunnel CLI）
  relay/           - 自托管 VPS 中继（WS 转发、HTTP/WS 隧道、Web PWA 托管、VAPID Web Push API）
  server/          - 传输无关服务端核心（SQLite WAL、审批协调、双向影子同步）
  daemon/          - 运行在个人开发机上的代理（配对、E2EE 解密、CLI/Agent 执行）
  web/             - 主力 Web PWA 客户端（React 19 + Vite + OPFS Geek 离线工作台）
  app/             - 轻量 Expo / React Native 移动端应急客户端（Android / iOS）
```

> 注：`packages/libpocket-core/` 为早期 Android 原生 `libvterm` 实验性 C++ 模块，未纳入 pnpm workspace。

## 快速开始

### 前提条件
- Node.js >= 22
- pnpm 10+

### 1. 部署自建 Relay + Web PWA（VPS）
```bash
cd docker
cp .env.example .env
# 编辑 .env 设置强随机 RELAY_SECRET（以及可选的 TUNNEL_TOKEN / VAPID_*）
docker compose up -d --build
```

### 2. 启动开发机 Daemon（本地电脑）
```bash
RELAY_URL=wss://relay.example.com \
RELAY_SECRET="与 Relay 相同的密钥" \
TUNNEL_ALLOWED_PORTS=3000,5173,8080 \
pnpm dev:daemon
```
打开 `https://relay.example.com` 并输入终端打印的 8 位一次性配对码即可使用。

详细配置（Caddy 泛域名 TLS、VAPID 推送、`pre-push` 回滚）请参见 [docs/self-hosting.md](docs/self-hosting.md)。

## 开源文档与安全

- 自托管部署与回滚指南：[docs/self-hosting.md](docs/self-hosting.md)
- 环境变量模板：[docker/.env.example](docker/.env.example)
- 安全策略与加固清单：[SECURITY.md](SECURITY.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 第三方许可与非隶属声明：[NOTICE](NOTICE)
- 路线图与里程碑索引：[plan.md](plan.md)

## 常用命令

```bash
pnpm lint          # 全仓 12 个 TS 包 + app/App.tsx ESLint 门禁
pnpm build         # 拓扑构建所有可构建包
pnpm test:all      # 运行 12 个包的全部单元测试
pnpm typecheck:app # 移动端 TypeScript 类型检查
```
