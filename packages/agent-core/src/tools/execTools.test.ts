import { describe, it, expect, vi } from "vitest";
import { buildToolRegistry } from "./registry.js";
import { resolveGitCwd } from "./execTools.js";
import { makeFakeBackend } from "./testFakes.js";

describe("runCommand", () => {
  it("success path slices stdout/stderr", async () => {
    const be = makeFakeBackend({ exec: vi.fn(async () => ({ stdout: "x".repeat(11000), stderr: "", exitCode: 0 })) });
    const r: any = await buildToolRegistry(be, "/ws").run("runCommand", { command: "ls" });
    expect(r.success).toBe(true);
    expect(r.stdout.length).toBe(10000);
  });
  it("non-zero exit yields success:false with stderr", async () => {
    const be = makeFakeBackend({ exec: vi.fn(async () => ({ stdout: "", stderr: "boom", exitCode: 2 })) });
    const r: any = await buildToolRegistry(be, "/ws").run("runCommand", { command: "bad" });
    expect(r).toMatchObject({ success: false, error: "boom" });
  });

  // I-1:runCommandTool 是 registry 里唯一不自带 try/catch 的工具;当 backend.exec 同步/异步抛出
  // (如 App geek 本地路径 native 模块缺失)时,异常此前会穿透 registry.run 直达调用方(runAgentLoop),
  // 导致整轮被 reject 杀掉,而不是按头注释承诺的 {success:false, error} 喂回模型。
  it("backend.exec throwing does not throw through registry.run; normalizes to {success:false,error}", async () => {
    const be = makeFakeBackend({
      exec: vi.fn(async () => {
        throw new Error("native module missing");
      }),
    });
    const r: any = await buildToolRegistry(be, "/ws").run("runCommand", { command: "ls" });
    expect(r).toEqual({ success: false, error: "native module missing" });
  });
});

describe("git tools", () => {
  it("gitStatus execs with HOME isolation and git env", async () => {
    const exec = vi.fn(async () => ({ stdout: "## main", stderr: "", exitCode: 0 }));
    const be = makeFakeBackend({ exec });
    await buildToolRegistry(be, "/ws").run("gitStatus", {});
    const [cmd, opts]: any = exec.mock.calls[0];
    expect(cmd).toContain("git status");
    expect(opts.isolateHome).toBe(true);
    expect(opts.env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("gitClone success path slices stdout to 5000 / stderr to 2000 (gitClone 专属值,非 runCommand 的 10000/5000)", async () => {
    const be = makeFakeBackend({
      exec: vi.fn(async () => ({ stdout: "x".repeat(6000), stderr: "", exitCode: 0 })),
    });
    const r: any = await buildToolRegistry(be, "/ws").run("gitClone", { url: "https://example.com/repo.git" });
    expect(r.success).toBe(true);
    expect(r.stdout.length).toBe(5000);
  });

  it("gitClone rejects a path-traversal target directory", async () => {
    const be = makeFakeBackend();
    const r: any = await buildToolRegistry(be, "/ws").run("gitClone", {
      url: "https://example.com/repo.git",
      dir: "../../evil",
    });
    expect(r.success).toBe(false);
    expect(r.error).toContain("traversal");
  });

  it("gitPush success path slices stdout/stderr to 2000 (symmetric,对照 tools.ts:428)", async () => {
    const be = makeFakeBackend({
      exec: vi.fn(async () => ({ stdout: "x".repeat(3000), stderr: "y".repeat(3000), exitCode: 0 })),
    });
    const r: any = await buildToolRegistry(be, "/ws").run("gitPush", {});
    expect(r.success).toBe(true);
    expect(r.stdout.length).toBe(2000);
    expect(r.stderr.length).toBe(2000);
  });

  it("routes remote Git through the credential-aware backend without raw shell fallback", async () => {
    const exec = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const runCredentialAwareGit = vi.fn(async (tool: string) => ({ success: true, tool }));
    const be = makeFakeBackend({ exec, runCredentialAwareGit });
    const registry = buildToolRegistry(be, "/ws");

    await expect(
      registry.run("gitClone", { url: "https://github.com/acme/private.git", dir: "private" })
    ).resolves.toEqual({ success: true, tool: "gitClone" });
    await expect(registry.run("gitPull", {})).resolves.toEqual({ success: true, tool: "gitPull" });
    await expect(registry.run("gitPush", {})).resolves.toEqual({ success: true, tool: "gitPush" });

    expect(runCredentialAwareGit).toHaveBeenNthCalledWith(1, "gitClone", {
      url: "https://github.com/acme/private.git",
      dir: "private",
    });
    expect(runCredentialAwareGit).toHaveBeenNthCalledWith(2, "gitPull", {
      remote: undefined,
      branch: undefined,
      path: undefined,
    });
    expect(runCredentialAwareGit).toHaveBeenNthCalledWith(3, "gitPush", {
      remote: undefined,
      branch: undefined,
      path: undefined,
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it("single-quotes git arguments and clamps gitLog depth", async () => {
    const exec = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const registry = buildToolRegistry(makeFakeBackend({ exec }), "/ws");

    await registry.run("gitAdd", { filepath: "a$(id).ts" });
    await registry.run("gitBranch", { name: "feat;rm -rf /" });
    await registry.run("gitCheckout", { ref: "main`id`" });
    await registry.run("gitPush", { remote: "origin", branch: "feat'x" });
    await registry.run("gitPull", { remote: "origin", branch: "main$(echo)" });
    await registry.run("gitClone", { url: "https://example.com/a.git", dir: "repo dir" });
    await registry.run("gitLog", { depth: "10; echo pwned" });
    await registry.run("gitLog", { depth: 9999 });

    const cmds = exec.mock.calls.map((c: any) => c[0] as string);
    expect(cmds[0]).toBe("git add -- 'a$(id).ts'");
    expect(cmds[1]).toBe("git branch -- 'feat;rm -rf /'");
    expect(cmds[2]).toBe("git checkout 'main`id`'");
    expect(cmds[3]).toBe("git push -- 'origin' 'feat'\\''x'");
    expect(cmds[4]).toBe("git pull -- 'origin' 'main$(echo)'");
    expect(cmds[5]).toBe("git clone --depth 1 -- 'https://example.com/a.git' 'repo dir'");
    expect(cmds[6]).toBe("git log -10 --format='%h|%s|%an|%ai'");
    expect(cmds[7]).toBe("git log -500 --format='%h|%s|%an|%ai'");
  });

  it("rejects path traversal in gitStatus path and runInBackground cwd", async () => {
    const exec = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const startProcess = vi.fn(async () => ({ processId: "p1" }));
    const registry = buildToolRegistry(
      makeFakeBackend({ exec, startProcess, stopProcess: vi.fn(async () => {}) }),
      "/ws"
    );

    const statusRes: any = await registry.run("gitStatus", { path: "../../etc" });
    expect(statusRes.success).toBe(false);
    expect(statusRes.error).toContain("traversal");
    expect(exec).not.toHaveBeenCalled();

    const bgRes: any = await registry.run("runInBackground", { command: "ls", cwd: "../../etc" });
    expect(bgRes.success).toBe(false);
    expect(bgRes.error).toContain("traversal");
    expect(startProcess).not.toHaveBeenCalled();
  });
});

describe("stopProcess schema", () => {
  it("declares processId as string (RuntimeBackend.stopProcess 签名,而非 aiClient 旧 schema 的 number)", () => {
    const registry = buildToolRegistry(
      makeFakeBackend({ startProcess: vi.fn(async () => ({ processId: "p1" })), stopProcess: vi.fn(async () => {}) }),
      "/ws"
    );
    const schema: any = registry.schemas.find((s) => s.name === "stopProcess");
    expect(schema?.parameters.properties?.processId?.type).toBe("string");
  });
});

describe("resolveGitCwd", () => {
  it("returns undefined when workspace root has .git", async () => {
    const be = makeFakeBackend(); // listFiles 默认含 .git
    expect(await resolveGitCwd(be)).toBeUndefined();
  });
  it("finds the single subdirectory containing .git", async () => {
    const listFiles = vi.fn()
      .mockResolvedValueOnce([{ name: "repo", type: "dir" }, { name: "readme.md", type: "file" }])
      .mockResolvedValueOnce([{ name: ".git", type: "dir" }]);
    const be = makeFakeBackend({ listFiles });
    expect(await resolveGitCwd(be)).toBe("repo");
  });
  it("explicit path wins", async () => {
    expect(await resolveGitCwd(makeFakeBackend(), "sub")).toBe("sub");
  });
});

describe("runCommand timeoutSeconds", () => {
  it("默认 120s", async () => {
    const exec = vi.fn(async () => ({ stdout: "ok", stderr: "", exitCode: 0 }));
    const be = makeFakeBackend({ exec });
    const registry = buildToolRegistry(be, "/ws");
    await registry.run("runCommand", { command: "echo hi" });
    const [, opts]: any = exec.mock.calls[0];
    expect(opts.timeoutMs).toBe(120000);
  });
  it("模型传参生效", async () => {
    const exec = vi.fn(async () => ({ stdout: "ok", stderr: "", exitCode: 0 }));
    const be = makeFakeBackend({ exec });
    const registry = buildToolRegistry(be, "/ws");
    await registry.run("runCommand", { command: "npm i", timeoutSeconds: 300 });
    const [, opts]: any = exec.mock.calls[0];
    expect(opts.timeoutMs).toBe(300000);
  });
  it("clamp 上限 600", async () => {
    const exec = vi.fn(async () => ({ stdout: "ok", stderr: "", exitCode: 0 }));
    const be = makeFakeBackend({ exec });
    const registry = buildToolRegistry(be, "/ws");
    await registry.run("runCommand", { command: "x", timeoutSeconds: 9999 });
    const [, opts]: any = exec.mock.calls[0];
    expect(opts.timeoutMs).toBe(600000);
  });
  it("clamp 下限 1;非法值回默认", async () => {
    const exec = vi.fn(async () => ({ stdout: "ok", stderr: "", exitCode: 0 }));
    const be = makeFakeBackend({ exec });
    const registry = buildToolRegistry(be, "/ws");
    await registry.run("runCommand", { command: "x", timeoutSeconds: 0 });
    const [, opts1]: any = exec.mock.calls[0];
    expect(opts1.timeoutMs).toBe(1000);

    const exec2 = vi.fn(async () => ({ stdout: "ok", stderr: "", exitCode: 0 }));
    const be2 = makeFakeBackend({ exec: exec2 });
    const registry2 = buildToolRegistry(be2, "/ws");
    await registry2.run("runCommand", { command: "x", timeoutSeconds: "abc" as any });
    const [, opts2]: any = exec2.mock.calls[0];
    expect(opts2.timeoutMs).toBe(120000);
  });
});

describe("process tools (capability-gated)", () => {
  it("registered only when backend provides startProcess/stopProcess", async () => {
    const noProc = buildToolRegistry(makeFakeBackend(), "/ws");
    expect(noProc.has("runInBackground")).toBe(false);
    const withProc = buildToolRegistry(
      makeFakeBackend({ startProcess: vi.fn(async () => ({ processId: "p1" })), stopProcess: vi.fn(async () => {}) }),
      "/ws"
    );
    expect(withProc.has("runInBackground")).toBe(true);
    const r: any = await withProc.run("runInBackground", { command: "npm run dev" });
    expect(r).toEqual({ success: true, processId: "p1" });
  });
});
