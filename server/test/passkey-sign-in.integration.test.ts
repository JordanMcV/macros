import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { session, verification } from "../src/db/schema.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

describe.skipIf(!testDatabaseKind)(`passkey sign-in (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db);
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  it("refuses an assertion without user verification, and creates no session", async () => {
    const { userId, authenticator } = await seedUser(database.db);
    authenticator.userVerified = false;
    expect((await signIn(stack.browser(), authenticator)).status).toBe(401);
    expect(await database.db.select().from(session).where(eq(session.userId, userId))).toEqual([]);
    authenticator.userVerified = true;
    expect((await signIn(stack.browser(), authenticator)).status).toBe(200);
  });

  // __Host- names cannot carry a Domain attribute, so a sibling host cannot plant one.
  it("sets __Host- cookies only: Secure, Path=/, no Domain", async () => {
    const { authenticator } = await seedUser(database.db);
    const browser = stack.browser();
    const optionsRes = await browser.fetch("/passkey/generate-authenticate-options");
    const signInRes = await browser.fetch("/passkey/verify-authentication", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response: authenticator.get(await optionsRes.json()) }),
    });
    expect(signInRes.status).toBe(200);
    const lines = [...optionsRes.headers.getSetCookie(), ...signInRes.headers.getSetCookie()];
    expect(lines.map((line) => line.split("=")[0])).toEqual(
      expect.arrayContaining(["__Host-macros.better-auth-passkey", "__Host-macros.session_token"]),
    );
    for (const line of lines) {
      expect(line.startsWith("__Host-")).toBe(true);
      expect(line).toMatch(/;\s*Secure/i);
      expect(line).toMatch(/;\s*Path=\/(;|$)/i);
      expect(line).not.toMatch(/;\s*Domain=/i);
    }

    const value = browser.cookies.get("__Host-macros.session_token");
    expect((await (await browser.fetch("/get-session")).json())?.session).toBeDefined();
    const legacy = await stack.browser().fetch("/get-session", {
      headers: { cookie: `__Secure-better-auth.session_token=${value}` },
    });
    expect(await legacy.json()).toBeNull();
  });

  it("deletes expired challenge rows when it issues new sign-in options", async () => {
    const expired = randomUUID();
    const live = randomUUID();
    await database.db.insert(verification).values([
      { id: expired, identifier: "expired", value: "x", expiresAt: new Date(Date.now() - 60_000) },
      { id: live, identifier: "live", value: "x", expiresAt: new Date(Date.now() + 60_000) },
    ]);
    expect((await stack.browser().json("/passkey/generate-authenticate-options")).status).toBe(200);
    const ids = (await database.db.select({ id: verification.id }).from(verification)).map((row) => row.id);
    expect(ids).not.toContain(expired);
    expect(ids).toContain(live);
  });
});
