import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureBootstrap } from "../src/accounts/bootstrap.ts";
import { hostRecoveryLink } from "../src/accounts/host-recovery.ts";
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
  let admin: TestBrowser;
  let adminId: string;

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

  async function signedInBrowser(authenticator: SoftAuthenticator, onAdmin = false) {
    const browser = onAdmin ? stack.admin() : stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return browser;
  }

  describe("bootstrap", () => {
    let bootstrapUrl: string;

    it("issues a link on the tailnet origin while no admin exists", async () => {
      bootstrapUrl = (await ensureBootstrap(database.db, testConfig())) ?? "";
      expect(bootstrapUrl.startsWith(`${testEnv.ADMIN_ORIGIN}/link#code=`)).toBe(true);
    });

    it("refuses the bootstrap link on the public listener", async () => {
      expect((await redeemLink(stack.browser(), bootstrapUrl)).status).toBe(404);
    });

    it("expires the previous link on the next start", async () => {
      const previous = bootstrapUrl;
      bootstrapUrl = (await ensureBootstrap(database.db, testConfig())) ?? "";
      expect((await redeemLink(stack.admin(), previous)).status).toBe(404);
    });

    it("creates the first admin on the tailnet listener, then closes for good", async () => {
      const redeemed = await redeemLink(stack.admin(), bootstrapUrl);
      expect(redeemed.status, JSON.stringify(redeemed.body)).toBe(200);
      admin = await signedInBrowser(redeemed.authenticator, true);
      adminId = await userIdOf(admin);
      expect((await profileOf(adminId))?.role).toBe("admin");
      expect(await ensureBootstrap(database.db, testConfig())).toBeNull();
    });

    it("refuses a second bootstrap redemption once an admin exists", async () => {
      // A link issued while no admin existed, redeemed after one does.
      const [link] = await database.db
        .insert(accountLinks)
        .values({ kind: "bootstrap", codeHash: "x".repeat(64), expiresAt: new Date(Date.now() + 60_000) })
        .returning();
      expect(link).toBeTruthy();
      const { signContextToken } = await import("../src/accounts/context-token.ts");
      const token = signContextToken(testEnv.BETTER_AUTH_SECRET, {
        act: "bootstrap",
        sub: crypto.randomUUID(),
        lnk: link?.id ?? "",
        exp: Date.now() + 60_000,
      });
      const options = await stack.admin().json("/api/links/options", { token });
      const verify = await stack.admin().json("/api/links/verify", {
        token: options.body.token,
        response: newAuthenticator().create(options.body.options),
      });
      expect(verify).toMatchObject({ status: 409, body: { error: "bootstrap_closed" } });
    });
  });

  describe("admin API", () => {
    it("needs a session, and the admin role", async () => {
      expect((await stack.admin().json("/api/admin/users")).status).toBe(401);
      const member = await seedUser(database.db);
      const memberBrowser = await signedInBrowser(member.authenticator, true);
      expect((await memberBrowser.json("/api/admin/users")).status).toBe(403);
      expect((await admin.json("/api/admin/users")).status).toBe(200);
    });

    it("does not exist on the public listener", async () => {
      expect((await stack.browser().json("/api/admin/invites", { name: "Kim" })).status).toBe(404);
    });
  });

  describe("invite", () => {
    let inviteUrl: string;
    let member: SoftAuthenticator;

    it("creates a member: options do not consume, verify consumes once", async () => {
      const issued = await admin.json("/api/admin/invites", { name: "Kim" });
      expect(issued.status).toBe(201);
      inviteUrl = issued.body.url;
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
      const issued = await admin.json("/api/admin/invites", { name: "Dup" });
      const before = (await database.db.select().from(userProfiles)).length;
      const result = await redeemLink(stack.browser(), issued.body.url, member);
      expect(result).toMatchObject({ status: 409, body: { error: "credential_exists" } });
      expect((await database.db.select().from(userProfiles)).length).toBe(before);
      const open = await database.db
        .select()
        .from(accountLinks)
        .where(and(eq(accountLinks.inviteeName, "Dup"), isNull(accountLinks.consumedAt)));
      expect(open).toHaveLength(1);
    });

    it("refuses an expired invite and a tampered token", async () => {
      const issued = await admin.json("/api/admin/invites", { name: "Lee" });
      await database.db
        .update(accountLinks)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(accountLinks.inviteeName, "Lee"));
      expect((await redeemLink(stack.browser(), issued.body.url)).status).toBe(404);

      const fresh = await admin.json("/api/admin/invites", { name: "Max" });
      const started = await stack
        .browser()
        .json("/api/links/start", { code: new URL(fresh.body.url).hash.replace("#code=", "") });
      const [payload, signature] = String(started.body.token).split(".");
      const forged = { ...JSON.parse(Buffer.from(payload ?? "", "base64url").toString()), sub: adminId };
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
    it("needs a reason", async () => {
      const { userId } = await seedUser(database.db);
      expect((await admin.json(`/api/admin/users/${userId}/recovery-links`, {})).status).toBe(400);
    });

    it("resets the account in one transaction: passkeys, sessions, grants, and device links", async () => {
      const { userId, authenticator } = await seedUser(database.db, { name: "Rae" });
      const browser = await signedInBrowser(authenticator);
      const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
      expect(tokens.status).toBe(200);
      const device = await browser.json("/api/account/device-links", {
        step_up: await stepUp(browser, authenticator, "device_link.create"),
      });

      const issued = await admin.json(`/api/admin/users/${userId}/recovery-links`, { reason: "lost phone" });
      expect(issued.status).toBe(201);
      const recovered = await redeemLink(stack.browser(), issued.body.url);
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
    it("ends sessions and refuses sign-in until re-enabled; an admin cannot disable themselves", async () => {
      const { userId, authenticator } = await seedUser(database.db);
      const browser = await signedInBrowser(authenticator);
      expect((await admin.json(`/api/admin/users/${userId}/disable`, {})).status).toBe(200);
      expect((await browser.json("/api/account")).status).toBe(401);
      expect((await signIn(stack.browser(), authenticator)).status).not.toBe(200);
      expect((await admin.json(`/api/admin/users/${userId}/enable`, {})).status).toBe(200);
      expect((await signIn(stack.browser(), authenticator)).status).toBe(200);
      expect((await admin.json(`/api/admin/users/${adminId}/disable`, {})).status).toBe(409);
    });
  });
});
