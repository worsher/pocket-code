import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { signToken } from "./auth.js";

const listUserSessionsMock = vi.fn((..._args: unknown[]) => []);
vi.mock("./db.js", () => ({
  getSession: vi.fn(),
  listUserSessions: (...args: unknown[]) => listUserSessionsMock(...args),
}));

const { handleWorkspaceSync } = await import("./fileTransfer.js");

function makeMockRes() {
  let statusCode = 0;
  let body = "";
  const res = {
    writeHead(status: number) {
      statusCode = status;
      return res;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() {
      return statusCode;
    },
    json() {
      return JSON.parse(body);
    },
  };
}

describe("handleWorkspaceSync ownership check", () => {
  it("rejects unowned legacy projectId with 403", async () => {
    listUserSessionsMock.mockReturnValueOnce([]);
    const token = signToken({ userId: "u_attacker", deviceId: "d1" });
    const req = {
      headers: { authorization: `Bearer ${token}` },
    } as unknown as IncomingMessage;
    const mockRes = makeMockRes();
    const url = new URL("http://localhost:3100/api/workspace/sync?projectId=victim-legacy-proj");

    await handleWorkspaceSync(req, mockRes.res, url);

    expect(listUserSessionsMock).toHaveBeenCalledWith("u_attacker", 1, "victim-legacy-proj");
    expect(mockRes.status).toBe(403);
    expect(mockRes.json()).toEqual({ error: "Access denied to workspace" });
  });
});
