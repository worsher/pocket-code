# Pocket Code — 项目现状与路线图

> 本文件是项目的**现状索引**。定位已明确为：**个人自用 · 极客自托管 · 面向开源**。
> 详细历史设计与实施记录见 `docs/superpowers/specs/` 与 `docs/superpowers/plans/`。

## 一句话定位

个人远程 AI 编程工作台：Web PWA（移动端优先 + 桌面响应式）为主力客户端，通过自建 VPS Relay
连接个人开发机 Daemon，主力托管本机官方 AI CLI（`claude-code` / `codex` / `gemini-cli`），附带轻量
同构 `agent-core`（纯 API BYOK + 离线 Geek 应急），并通过**双向 Git 影子快照**
（`refs/pocket-code/worktree` + `refs/pocket-code/pre-push`）与 **HTTP/WS(HMR) 反向隧道**实现零污染代码同步与实时预览。

## 已完成里程碑

- **P1–P16 & 拆库主线（`backup/pre-workspace-v2-2026-08` @ `c830f16`）**
  - 完成 `protocol-core`、`wire`、`agent-core`、`cli-agent`、`client-core`、`tunnel-client` 拆层；
  - 完成 git 影子快照同步（`sync-pull`/`sync-file`）、HTTP/HMR 隧道、Relay 安全加固、`esbuild-wasm` 离线前端预览；
  - 完成 P12–P16（结构化 `stopReason`、瞬时重试与媒体降级、事件 `seq` 补发、上下文压缩、Goal 自治多轮）。
- **Workspace Storage v2 & 可靠性基线（`v0.2.0-baseline` @ `7437ba0`）**
  - 新增 `@pocket-code/workspace-core`，落地 Catalog v2、受管理目录与 symlink 越界拦截、copy/linked/git 导入流水线、三方同步事务与惰性迁移；
  - 落地 X25519-XSalsa20-Poly1305 E2EE Git 远端凭据工作流与 AES-256-GCM 服务端 Vault；
  - 落地 Durable Turn Delivery（SQLite `turn_journal`、FIFO 持久队列、断线精准重放）与分支 Lint 修复。
- **Stage 1：P0 安全止血、工程门禁与自托管收口（已完成并推送）**
  - **Wave 1A (`f03ccdd`)**：`agent-core` Shell 单引号转义与路径越界拦截、`retry.ts` 移除全局 `DOMException` 依赖；`cli-agent` 与 `server` 子进程敏感环境变量剥离、`CLAUDE_CLI_AUTH_MODE=api-key|cli-default` 合规开关、`runner.ts` 预中止与监听器清理；`/api/workspace/sync` 归属校验、JWT 固定 `HS256`、OAuth `stateStore` 上限与变量名兼容、`goal-create`/`resume` writer generation 校验；`shadowSnapshot.ts` 改用单进程 `git cat-file --batch` 批量读取。
  - **Wave 1B (`ff1f566`)**：Relay 修复 `subdomain` 模式 `TUNNEL_TOKEN` Cookie 漏种、移除隧道响应通配 CORS、请求体上限 413 与断连取消、`pairRequestId` 精确匹配、端口范围校验；`tunnel-client` 支持 `TUNNEL_ALLOWED_PORTS` 白名单、请求超时与多值 `Set-Cookie`；Daemon 修复 ESM `hostname()` 与长任务 30 分钟空闲误杀、移除日志明文配对码、JWT 固定 `HS256`；`client-core` 补齐 `ws.onmessage` JSON 异常保护、RPC 定时器清理及并发请求防覆盖。
  - **Wave 1C (`ea39832`)**：`app` 依赖归位、`SecureStore` 迁移与若干 bug 修复；清理 18MB `bugreport-*.zip` 与根目录空 `android/`；全仓 ESLint 门禁上线并重写自托管 Docker 与 README。
- **Stage 2：双向 CLI 托管 + 统一高危审批 + Web PWA 升主力（已完成并推送）**
  - **Wave 2A (`e538565`)**：落地 4 档高危安全策略（`plan` / `safe` 默认 / `auto-edit` / `full-auto`），统一手机/Web 审批协议与 fail-closed 超时拒绝；SQLite 新增 `cli_sessions_json` 持久化。
  - **Wave 2B (`7427b3a`)**：升级 `@pocket-code/cli-agent` 为常驻双向会话驱动（Claude Code 双向 `stream-json` + `--permission-prompt-tool stdio`、Codex `codex app-server`、Gemini `gemini --acp`），新增只读本机 CLI 会话发现与接管；落地 Node 22+ `node:sqlite` 原生 WAL 驱动（保留 `sql.js` 回退）。
  - **Wave 2C (`39e28c8`)**：将 `packages/web` 升级为移动端优先 + 桌面响应式 PWA 主力工作台；在 `packages/relay` 新增静态 Web UI 托管、路径穿越防护与自托管 VAPID Web Push 订阅接口，并更新 `docker/Dockerfile.relay` 与 `docker/docker-compose.yml`。
- **Stage 3：跨端双向影子同步 + Web Geek 模式 + 开源发布资产（当前已完成）**
  - **Wave 3A (`1e3d0a5`)**：在 `@pocket-code/workspace-core` 抽离跨端零依赖 `SyncFsAdapter`（纯 TS MD5 / Web Crypto SHA-256）；打通 `sync-push` 双向通道（含冲突检测、不相交合并与落盘前 `refs/pocket-code/pre-push` 保护性快照）；彻底移除旧版逐文件 `workspaceSync.ts`。
  - **Wave 3B (`4712fda`)**：将 `previewBuilder` 纯逻辑抽离到 `@pocket-code/client-core` 并新增多文件 ES 模块 `importmap` 离线预览引擎；为 `packages/web` 接入 `@pocket-code/workspace-core` + OPFS 持久化适配器、双向同步 UI、沙盒 `iframe` 离线预览以及登录页「离线 Geek 应急模式」入口。
  - **Wave 3C**：补齐开源治理与发布资产（`NOTICE`、`SECURITY.md`、`CONTRIBUTING.md`、`docker/.env.example`、`docs/self-hosting.md`），CI 新增 `docker-build`（验证 Relay/Server 镜像）与 `dependency-audit`（关键依赖审计）任务，更新 `README.md` 与 `plan.md`。

## Stage 4：远程预览加固 + Web 多项目/会话管理 + Geek 进阶（当前已完成）

- **Wave 4A (`d8a995f`)**：修复 Relay 远程预览链路（支持 `/relay/t/` 与 `/t/` 双前缀、剥离内部 `pc_tunnel`/`pc_tunnel_token` Cookie 防泄漏、禁止 `pc_tunnel` 劫持 PWA 与 `/api/push/` 路由、新增 `/__pc/exit-tunnel` 逃生出口、502 返回可读错误原因）；抽离共享 `tunnelUrl.ts` 到 `@pocket-code/client-core` 并为 Web 新增 **预览** 标签页。
- **Wave 4B (`493f3a1`)**：为 `list-sessions`/`delete-session` 补齐 `_reqId` 关联，Web 端新增 **项目 / 会话** 管理弹窗（支持历史会话切换/删除、Workspace v2 多项目切换与绑定开发机本地目录）。
- **Wave 4C**：为 Web Geek 模式接入 `esbuild-wasm` 同源 iframe 编译器（支持 TS/TSX/JSX + React 演示项目，复用共享 `createBuildSession`）与基于同构 `@pocket-code/agent-core` 的离线 **BYOK AI 助手**（直读/写浏览器 OPFS 文件）。

## 后续可选演进方向

- 服务端接入正式 VAPID 推送发送器（`web-push` 或 RFC 8291/8292），在连接断开时向已订阅设备推送审批与完成通知。
- 面向公开发布执行首轮 `v0.3.0` Tag 与 GitHub Release，视社区反馈评估 `packages/libpocket-core` 是否独立归档。

## 关键文档索引

- 自托管与回滚：`docs/self-hosting.md`
- 历史部署说明：`docs/deployment-relay-daemon.md`
- 真机验收：`docs/真机验收指南.md`
- 安全政策：`SECURITY.md`
- 历史设计与计划：`docs/superpowers/specs/`、`docs/superpowers/plans/`
