# Contributing to Pocket Code

Thanks for contributing! Pocket Code is a personal-first, self-hosted, open-source remote AI coding workbench.

## Prerequisites

- **Node.js** >= 22 (required for built-in `node:sqlite` WAL support and CI parity)
- **pnpm** 10+ (`corepack enable && corepack prepare pnpm@10 --activate`)
- **Git**

## Monorepo Layout (12 TypeScript Packages)

```text
packages/
  protocol-core/   - Business-agnostic relay envelopes, pairing, and tunnel frames
  wire/            - Full client/server message contracts and normalized AgentEvent
  workspace-core/  - Zero-dep domain primitives, path guards, sync state & SyncFsAdapter
  agent-core/      - Zero-dep isomorphic agent loop, retry, compaction, approval policy
  cli-agent/       - Zero-dep BYO-CLI adapters (claude-code / codex / gemini-cli)
  client-core/     - Shared transport, chat reducer, E2EE sealing, previewBuilder core
  tunnel-client/   - Outbound reverse tunnel client
  relay/           - Self-hosted VPS relay, tunnel router, Web PWA hosting & push API
  server/          - Server core (direct WS + embedded by daemon), shadow sync, SQLite WAL
  daemon/          - Dev machine agent (pairing, E2EE decrypt, CLI/agent execution)
  web/             - Primary Web PWA client (React 19 + Vite + OPFS Geek mode)
  app/             - Lightweight Expo / React Native mobile client
```

## Development Workflow

```bash
pnpm install
pnpm build

# Start components in separate terminals
pnpm dev:relay
pnpm dev:daemon
pnpm dev:web
```

## Required Checks Before Opening a PR

All four checks must pass with exit code `0`:

```bash
pnpm lint          # ESLint across all 12 TS packages + packages/app/App.tsx
pnpm build         # Topological build for all buildable packages
pnpm test:all      # Full Vitest suite across all 12 packages
pnpm typecheck:app # TypeScript check for the Expo mobile app
```

## Design & Security Guidelines

- **Zero credential tampering**: Never read, extract, or transmit vendor CLI OAuth credential files.
- **Keep shared layers pure**: `workspace-core`, `agent-core`, `cli-agent`, and `client-core/src/previewBuilder` must avoid Node-only or React Native-only imports so they remain reusable across Web, Workers, Mobile, and Node.
- **POSIX path safety**: Always validate user- or remote-supplied paths through `normalizeWorkspaceRelativePath` and `resolveWorkspaceRealPath` (on the server).
- **Preserve Git shadow sync purity**: Never mutate the user's branch, `HEAD`, or staging index; use private refs under `refs/pocket-code/` with an isolated `GIT_INDEX_FILE`.
- **Fail closed**: High-risk approvals and unauthenticated tunnel/API requests must default to deny.
