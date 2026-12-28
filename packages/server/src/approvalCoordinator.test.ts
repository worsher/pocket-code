import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCoordinator } from "./approvalCoordinator.js";
import type { AgentEventType } from "@pocket-code/wire";

afterEach(() => {
  vi.useRealTimers();
});

describe("ApprovalCoordinator", () => {
  it("handles allow-once, allow-session, deny, and mode changes", async () => {
    const events: AgentEventType[] = [];
    const publish = (ev: AgentEventType) => events.push(ev);
    const coord = new ApprovalCoordinator("safe", 5000);

    // Read-only allowed immediately
    await expect(
      coord.requestApproval({ toolName: "readFile", args: { path: "a.ts" } }, publish)
    ).resolves.toEqual({ allow: true });

    // Deny with reason
    const pDeny = coord.requestApproval(
      { toolName: "runCommand", args: { command: "rm -rf build" } },
      publish
    );
    const reqDeny = [...events].reverse().find((e) => e.type === "approval-request") as Extract<
      AgentEventType,
      { type: "approval-request" }
    >;
    expect(coord.resolveApproval(reqDeny.requestId, "deny", "too risky", publish)).toBe(true);
    await expect(pDeny).resolves.toEqual({ allow: false, reason: "too risky" });

    // allow-session skips future prompts for the same tool
    const pAllow = coord.requestApproval(
      { toolName: "writeFile", args: { path: "a.ts", content: "1" } },
      publish
    );
    const reqAllow = [...events].reverse().find((e) => e.type === "approval-request") as Extract<
      AgentEventType,
      { type: "approval-request" }
    >;
    coord.resolveApproval(reqAllow.requestId, "allow-session", undefined, publish);
    await expect(pAllow).resolves.toEqual({ allow: true });
    await expect(
      coord.requestApproval({ toolName: "writeFile", args: { path: "b.ts", content: "2" } }, publish)
    ).resolves.toEqual({ allow: true });

    // Switching to plan denies write and clears session allowlist
    coord.setMode("plan");
    await expect(
      coord.requestApproval({ toolName: "writeFile", args: { path: "c.ts", content: "3" } }, publish)
    ).resolves.toMatchObject({ allow: false });

    // auto-edit allows write, asks exec
    coord.setMode("auto-edit");
    await expect(
      coord.requestApproval({ toolName: "writeFile", args: { path: "d.ts", content: "4" } }, publish)
    ).resolves.toEqual({ allow: true });
    const pExec = coord.requestApproval({ toolName: "runCommand", args: { command: "ls" } }, publish);
    expect(coord.listPending()).toHaveLength(1);
    coord.cancelAll("aborted", publish);
    await expect(pExec).resolves.toEqual({ allow: false, reason: "aborted" });
  });

  it("fails closed on approval timeout and on AbortSignal", async () => {
    vi.useFakeTimers();
    const events: AgentEventType[] = [];
    const publish = (ev: AgentEventType) => events.push(ev);
    const coord = new ApprovalCoordinator("safe", 1000);

    const pTimeout = coord.requestApproval(
      { toolName: "gitPush", args: { remote: "origin" } },
      publish
    );
    vi.advanceTimersByTime(1000);
    await expect(pTimeout).resolves.toMatchObject({
      allow: false,
      reason: "Approval timed out (fail-closed)",
    });

    const ac = new AbortController();
    const pAbort = coord.requestApproval(
      { toolName: "runCommand", args: { command: "sleep 10" } },
      publish,
      ac.signal
    );
    ac.abort();
    await expect(pAbort).resolves.toMatchObject({ allow: false, reason: "Turn aborted" });
    expect(coord.listPending()).toHaveLength(0);
  });

  it("supports auto mode and honors forceAsk unless full-auto", async () => {
    const events: AgentEventType[] = [];
    const publish = (ev: AgentEventType) => events.push(ev);
    const coord = new ApprovalCoordinator("auto", 5000);

    // write and normal exec allowed automatically
    await expect(
      coord.requestApproval({ toolName: "writeFile", args: { path: "a.ts", content: "1" } }, publish)
    ).resolves.toEqual({ allow: true });
    await expect(
      coord.requestApproval({ toolName: "Bash", args: { command: "pnpm test" } }, publish)
    ).resolves.toEqual({ allow: true });

    // git-remote and destructive shell commands still ask
    const pGit = coord.requestApproval(
      { toolName: "Bash", args: { command: "git push origin main" } },
      publish
    );
    const pRm = coord.requestApproval(
      { toolName: "Bash", args: { command: "rm -rf /tmp/foo" } },
      publish
    );
    // forceAsk overrides auto-allow for native CLI escalations
    const pForce = coord.requestApproval(
      { toolName: "Bash", args: { command: "pnpm test" }, forceAsk: true },
      publish
    );
    expect(coord.listPending()).toHaveLength(3);
    coord.cancelAll("cancelled", publish);
    await expect(pGit).resolves.toEqual({ allow: false, reason: "cancelled" });
    await expect(pRm).resolves.toEqual({ allow: false, reason: "cancelled" });
    await expect(pForce).resolves.toEqual({ allow: false, reason: "cancelled" });

    // full-auto still allows even when forceAsk is set
    coord.setMode("full-auto");
    await expect(
      coord.requestApproval(
        { toolName: "Bash", args: { command: "pnpm test" }, forceAsk: true },
        publish
      )
    ).resolves.toEqual({ allow: true });
  });
});
