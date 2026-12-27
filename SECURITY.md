# Security Policy

## Supported Versions

Pocket Code is actively maintained on the `master` branch and tagged releases.

| Version / Branch | Supported |
| --- | --- |
| `master` | Yes |
| `v0.2.0-baseline` and earlier | No (upgrade to latest `master`) |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through one of the following channels:

1. **GitHub Security Advisories** (preferred): use the repository's **Security → Report a vulnerability** flow.
2. Provide as much detail as possible: affected package/file, reproduction steps, impact, and any suggested mitigation.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Threat Model & Self-Hosted Hardening Checklist

Pocket Code executes commands and edits code on your personal development machine. Follow this checklist before exposing Relay to the public internet:

1. **Strong `RELAY_SECRET` (required)**:
   - Generate with `openssl rand -hex 32`. Relay refuses to start without it.
   - Daemon registration uses HMAC-SHA256 with a 5-minute replay window and `machineId` frame ownership binding.
2. **Protect HTTP/WS Preview Tunnels**:
   - Set `TUNNEL_TOKEN` (`openssl rand -hex 24`) to enforce `HttpOnly` cookie auth (`pc_tunnel_token`) on both `subdomain` and `path` tunnel modes.
   - Keep `TUNNEL_COOKIE_SECURE=true` behind HTTPS/TLS termination (only disable for isolated local HTTP testing).
   - Restrict `TUNNEL_ALLOWED_PORTS` on your dev machine Daemon (e.g. `TUNNEL_ALLOWED_PORTS=3000,5173,8080`) so databases or internal admin ports can never be tunneled.
3. **Disable Unauthenticated Discovery (optional)**:
   - Set `RELAY_DISCOVERY=off` if you only need direct pairing/tunneling without listing online machines.
4. **Use Conservative Approval Modes**:
   - Keep the default `safe` approval mode (or `plan` for read-only review).
   - `full-auto` skips interactive confirmation and should only be used inside isolated disposable workspaces.
   - Pending approvals **fail closed** (auto-deny) after the timeout expires or on disconnect.
5. **Credential & Path Isolation**:
   - E2EE Git credentials use X25519-XSalsa20-Poly1305 sealing (TOFU pinned key) and AES-256-GCM server vault storage with ephemeral `GIT_ASKPASS`.
   - Subprocesses spawned by `server` and `cli-agent` automatically strip internal secrets (`JWT_SECRET`, `RELAY_SECRET`, and cross-vendor API keys).
   - Shadow snapshot sync (`sync-pull` / `sync-push`) enforces workspace containment, symlink escape checks, and blocks sensitive files (`.git/`, `.ssh/`, `.git-credentials`, `.gitconfig`, `.netrc`).
6. **Recovery Guard (`refs/pocket-code/pre-push`)**:
   - Every `sync-push` writes a zero-pollution backup commit of the desktop working tree to `refs/pocket-code/pre-push` before applying changes.
7. **BYO-CLI Compliance**:
   - Pocket Code never reads, extracts, or transmits vendor OAuth credential/keyring files (`~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`, or Antigravity credentials).
   - Antigravity integration spawns the unmodified official `agy acp` stdio server strictly as a local single-user bridge; it never repurposes `agy` as a raw model proxy for external agent loops.
   - Use `CLAUDE_CLI_AUTH_MODE=api-key` when running Claude Code with explicit API keys.
