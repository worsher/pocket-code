/** Secret environment variables stripped from host shell commands and managed background processes. */
export const HOST_EXEC_SECRET_ENV_KEYS = [
  "JWT_SECRET",
  "RELAY_SECRET",
  "DAEMON_SECRET",
  "GITHUB_CLIENT_SECRET",
  "TUNNEL_TOKEN",
  "POCKET_CODE_VAULT_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "SILICONFLOW_API_KEY",
  "DEEPSEEK_API_KEY",
  "IFLOW_API_KEY",
] as const;

/** Build a sanitized string-only environment map for host child processes. */
export function sanitizeHostExecEnv(
  baseEnv: NodeJS.ProcessEnv,
  extra?: Record<string, string>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  for (const key of HOST_EXEC_SECRET_ENV_KEYS) {
    delete env[key];
  }
  if (extra) {
    Object.assign(env, extra);
  }
  return env;
}
