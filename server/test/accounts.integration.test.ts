import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInvite, disableUser, enableUser } from "../src/accounts/admin.ts";
import { type ContextToken, signContextToken } from "../src/accounts/context-token.ts";
import { hostRecoveryLink } from "../src/accounts/host-recovery.ts";
import { hashCode } from "../src/accounts/links.ts";
import { accountLinks, auditEvents, oauthGrants, passkey, session, userProfiles } from "../src/db/schema.ts";
import type { SoftAuthenticator } from "./authenticator.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testConfig, testEnv } from "./env.ts";
import {
  authorize,
  exchangeCode,
  fixtureMetadataFetch,
  newAuthenticator,
  redeemLink,
  seedUser,
  signIn,
  stepUp,
} from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

describe.skipIf(!testDatabaseKind)(`registration flows (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  const profileOf = async (userId: string) =>
    (await database.db.select().from(userProfiles).where(eq(userProfiles.userId, userId)))[0];
  const passkeysOf = (userId: string) => database.db.select().from(passkey).where(eq(passkey.userId, userId));
  const userIdOf = async (browser: TestBrowser) =>
    (await browser.json("/api/account")).body?.user_id as string;

  const invite = async (name: string) => (await createInvite(database.db, testConfig(), name)).url;

  async function signedInBrowser(authenticator: SoftAuthenticator) {
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return browser;
  }

  describe("retired bootstrap links", () => {
    it("refuses a leftover bootstrap row at start, and a context token signed for it", async () => {
      const code = "leftover-bootstrap-code";
      const [link] = await database.db
        .insert(accountLinks)
        .values({ kind: "bootstrap", codeHash: hashCode(code), expiresAt: new Date(Date.now() + 60_000) })
        .returning();
      expect(await stack.browser().json("/api/links/start", { code })).toEqual({
        status: 404,
        body: { error: "invalid_link" },
      });
      const token = signContextToken(testEnv.BETTER_AUTH_SECRET, {
        act: "bootstrap" as ContextToken["act"],
        sub: crypto.randomUUID(),
        lnk: link?.id ?? "",
        exp: Date.now() + 60_000,
      });
      expect(await stack.browser().json("/api/links/options", { token })).toEqual({
        status: 400,
        body: { error: "invalid_token" },
      });
    });
  });

  describe("invite", () => {
    let inviteUrl: string;
    let member: SoftAuthenticator;

    it("creates a member: options do not consume, verify consumes once", async () => {
      inviteUrl = await invite("Kim");
      const browser = stack.browser();
      const code = new URL(inviteUrl).hash.replace("#code=", "");
      const started = await browser.json("/api/links/start", { code });
      expect(started.body).toMatchObject({ kind: "invite", name: "Kim" });
      const first = await browser.json("/api/links/options", { token: started.body.token });
      const second = await browser.json("/api/links/options", { token: started.body.token });
      expect([first.status, second.status]).toEqual([200, 200]);
      member = newAuthenticator();
      const response = member.create(second.body.options);
      expect((await browser.json("/api/links/verify", { token: second.body.token, response })).status).toBe(
        200,
      );
      expect(
        (await browser.json("/api/links/verify", { token: second.body.token, response })).body.error,
      ).toBe("invalid_link");
      expect((await browser.json("/api/links/start", { code })).status).toBe(404);

      const memberBrowser = await signedInBrowser(member);
      const profile = await profileOf(await userIdOf(memberBrowser));
      expect(profile).toMatchObject({ displayName: "Kim", role: "member", timeZone: testEnv.TZ });
    });

    it("refuses an already registered credential and rolls everything back", async () => {
      const url = await invite("Dup");
      const before = (await database.db.select().from(userProfiles)).length;
      const result = await redeemLink(stack.browser(), url, member);
      expect(result).toMatchObject({ status: 409, body: { error: "credential_exists" } });
      expect((await database.db.select().from(userProfiles)).length).toBe(before);
      const open = await database.db
        .select()
        .from(accountLinks)
        .where(and(eq(accountLinks.inviteeName, "Dup"), isNull(accountLinks.consumedAt)));
      expect(open).toHaveLength(1);
    });

    it("refuses an expired invite and a tampered token", async () => {
      const url = await invite("Lee");
      await database.db
        .update(accountLinks)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(accountLinks.inviteeName, "Lee"));
      expect((await redeemLink(stack.browser(), url)).status).toBe(404);

      const { userId: victim } = await seedUser(database.db);
      const fresh = await invite("Max");
      const started = await stack
        .browser()
        .json("/api/links/start", { code: new URL(fresh).hash.replace("#code=", "") });
      const [payload, signature] = String(started.body.token).split(".");
      const forged = { ...JSON.parse(Buffer.from(payload ?? "", "base64url").toString()), sub: victim };
      const token = `${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${signature}`;
      expect((await stack.browser().json("/api/links/options", { token })).status).toBe(400);
    });
  });

  describe("device link", () => {
    it("adds a second passkey to the signed-in user", async () => {
      const { userId, authenticator } = await seedUser(database.db, { name: "Ana" });
      const browser = await signedInBrowser(authenticator);
      const step_up = await stepUp(browser, authenticator, "device_link.create");
      const issued = await browser.json("/api/account/device-links", { step_up });
      expect(issued.status).toBe(201);
      const second = await redeemLink(stack.browser(), issued.body.url);
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      expect(await passkeysOf(userId)).toHaveLength(2);
      expect((await signIn(stack.browser(), second.authenticator)).status).toBe(200);
      expect((await signIn(stack.browser(), authenticator)).status).toBe(200);
    });

    it("needs a session", async () => {
      expect((await stack.browser().json("/api/account/device-links", {})).status).toBe(401);
    });
  });

  describe("recovery", () => {
    // The restore guide relies on this order: the lost passkey never works again.
    it("replaces the passkeys of a disabled user, who can sign in only after being enabled", async () => {
      const { userId, authenticator } = await seedUser(database.db, { name: "Noor" });
      expect(await disableUser(database.db, userId)).toBe("disabled");
      const issued = await hostRecoveryLink(database.db, testConfig(), userId);
      if (!issued.ok) throw new Error("no recovery link");
      const recovered = await redeemLink(stack.browser(), issued.url);
      expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
      expect(await passkeysOf(userId)).toHaveLength(1);
      expect((await signIn(stack.browser(), recovered.authenticator)).status).not.toBe(200);

      expect(await enableUser(database.db, userId)).toBe("enabled");
      expect((await signIn(stack.browser(), authenticator)).status).not.toBe(200);
      expect((await signIn(stack.browser(), recovered.authenticator)).status).toBe(200);
    });

    it("resets the account in one transaction: passkeys, sessions, grants, and device links", async () => {
      const { userId, authenticator } = await seedUser(database.db, { name: "Rae" });
      const browser = await signedInBrowser(authenticator);
      const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
      expect(tokens.status).toBe(200);
      const device = await browser.json("/api/account/device-links", {
        step_up: await stepUp(browser, authenticator, "device_link.create"),
      });

      const issued = await hostRecoveryLink(database.db, testConfig(), userId);
      if (!issued.ok) throw new Error("no recovery link");
      const recovered = await redeemLink(stack.browser(), issued.url);
      expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);

      const keys = await passkeysOf(userId);
      expect(keys).toHaveLength(1);
      expect(keys[0]?.credentialID).toBe(recovered.authenticator.credentialId.toString("base64url"));
      expect(await database.db.select().from(session).where(eq(session.userId, userId))).toHaveLength(0);
      expect((await browser.json("/api/account")).status).toBe(401);
      const grants = await database.db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId));
      expect(grants.every((grant) => grant.revokedReason === "recovery")).toBe(true);
      expect((await redeemLink(stack.browser(), device.body.url)).status).toBe(404);
      expect((await signIn(stack.browser(), authenticator)).status).not.toBe(200);
      expect((await signIn(stack.browser(), recovered.authenticator)).status).toBe(200);

      const kinds = (await database.db.select().from(auditEvents).where(eq(auditEvents.userId, userId))).map(
        (event) => event.kind,
      );
      expect(kinds).toEqual(expect.arrayContaining(["account.recovery_issued", "account.recovered"]));
    });

    it("host recovery issues a link with no issuer and refuses an ambiguous name", async () => {
      const { userId } = await seedUser(database.db, { name: "Host Case" });
      const result = await hostRecoveryLink(database.db, testConfig(), "host case");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const redeemed = await redeemLink(stack.browser(), result.url);
      expect(redeemed.status).toBe(200);
      const [link] = await database.db
        .select()
        .from(accountLinks)
        .where(eq(accountLinks.consumedUserId, userId));
      expect(link).toMatchObject({ kind: "recovery", issuedBy: null, reason: "host recovery" });

      await seedUser(database.db, { name: "Twin" });
      await seedUser(database.db, { name: "Twin" });
      const ambiguous = await hostRecoveryLink(database.db, testConfig(), "Twin");
      expect(ambiguous.ok).toBe(false);
    });
  });

  describe("suspension", () => {
    it("ends sessions and refuses sign-in until re-enabled", async () => {
      const { userId, authenticator } = await seedUser(database.db);
      const browser = await signedInBrowser(authenticator);
      expect(await disableUser(database.db, userId)).toBe("disabled");
      expect((await browser.json("/api/account")).status).toBe(401);
      expect((await signIn(stack.browser(), authenticator)).status).not.toBe(200);
      expect(await enableUser(database.db, userId)).toBe("enabled");
      expect((await signIn(stack.browser(), authenticator)).status).toBe(200);
    });
  });
});
