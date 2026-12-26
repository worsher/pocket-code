import { describe, expect, it } from "vitest";
import { HOST_EXEC_SECRET_ENV_KEYS, sanitizeHostExecEnv } from "./hostExecEnv.js";

describe("sanitizeHostExecEnv", () => {
  it("strips server and provider secrets while keeping normal env and explicit extra", () => {
    const base: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/dev",
      NODE_ENV: "development",
      UNDEFINED_VAR: undefined,
    };
    for (const key of HOST_EXEC_SECRET_ENV_KEYS) {
      base[key] = `secret-${key}`;
    }

    const result = sanitizeHostExecEnv(base, { GIT_TERMINAL_PROMPT: "0", HOME: "/ws" });
    for (const key of HOST_EXEC_SECRET_ENV_KEYS) {
      expect(result[key]).toBeUndefined();
    }
    expect(result.PATH).toBe("/usr/bin:/bin");
    expect(result.NODE_ENV).toBe("development");
    expect(result.HOME).toBe("/ws");
    expect(result.GIT_TERMINAL_PROMPT).toBe("0");
    expect("UNDEFINED_VAR" in result).toBe(false);
  });
});
