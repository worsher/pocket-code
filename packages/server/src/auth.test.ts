import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { signToken, verifyToken } from "./auth.js";

describe("auth JWT algorithm enforcement", () => {
  it("round-trips HS256 tokens signed by signToken", () => {
    const token = signToken({ userId: "u_test", deviceId: "d_test" });
    const decoded = verifyToken(token);
    expect(decoded).toMatchObject({ userId: "u_test", deviceId: "d_test" });
  });

  it("rejects alg=none unsigned tokens", () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ userId: "u_evil", deviceId: "d_evil" })).toString(
      "base64url"
    );
    expect(verifyToken(`${header}.${payload}.`)).toBeNull();
  });

  it("rejects non-HS256 HMAC algorithm tokens", () => {
    const token = jwt.sign({ userId: "u_test", deviceId: "d_test" }, "wrong-secret", {
      algorithm: "HS384",
    });
    expect(verifyToken(token)).toBeNull();
  });
});
