import { describe, expect, it } from "vitest";
import { signContextToken, verifyContextToken } from "./context-token.ts";

const secret = "test-secret-test-secret-test-secret-00";
const token = { act: "invite" as const, sub: "u1", lnk: "l1", exp: Date.now() + 60_000 };

describe("context tokens", () => {
  it("round-trips a signed token", () => {
    expect(verifyContextToken(secret, signContextToken(secret, token))).toEqual(token);
  });

  it("rejects a changed payload, another secret, an expired token, and junk", () => {
    const signed = signContextToken(secret, token);
    const [, signature] = signed.split(".");
    const forged = `${Buffer.from(JSON.stringify({ ...token, sub: "admin" })).toString("base64url")}.${signature}`;
    expect(verifyContextToken(secret, forged)).toBeNull();
    expect(verifyContextToken(`${secret}x`, signed)).toBeNull();
    expect(
      verifyContextToken(secret, signContextToken(secret, { ...token, exp: Date.now() - 1 })),
    ).toBeNull();
    for (const junk of [undefined, 42, "", "a.b.c", "abc"])
      expect(verifyContextToken(secret, junk)).toBeNull();
  });
});
