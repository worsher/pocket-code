/** Internal server/daemon/relay secrets and non-CLI provider keys stripped from CLI child processes. */
export const POCKET_INTERNAL_SECRET_ENV_KEYS = [
  "JWT_SECRET",
  "RELAY_SECRET",
  "DAEMON_SECRET",
  "GITHUB_CLIENT_SECRET",
  "TUNNEL_TOKEN",
  "POCKET_CODE_VAULT_KEY",
  "SILICONFLOW_API_KEY",
  "DEEPSEEK_API_KEY",
  "IFLOW_API_KEY",
] as const;

/** Return a copy of baseEnv without Pocket Code internal secrets or caller-specified keys. */
export function sanitizeCliEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraStripKeys: readonly string[] = []
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of POCKET_INTERNAL_SECRET_ENV_KEYS) {
    delete env[key];
  }
  for (const key of extraStripKeys) {
    delete env[key];
  }
  return env;
}
