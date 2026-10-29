import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockAdminAndTarget, StaleAdminError } from "../src/accounts/admin.ts";
import { accountLinks, auditEvents, oauthConsentRequests, passkey, userProfiles } from "../src/db/schema.ts";
import type { SessionUser } from "../src/http/session.ts";
import type { SoftAuthenticator } from "./authenticator.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testEnv } from "./env.ts";
import {
  authorize,
  authorizeQuery,
  CLAUDE_CODE,
  exchangeCode,
  fixtureMetadataFetch,
  redeemLink,
  seedUser,
  signIn,
  stepUp,
} from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

// The endpoints the web shell (plan step 1.11) calls, with the shapes in web/src/api/contract.ts.
describe.skipIf(!testDatabaseKind)(`web shell API (${testDatabaseKind})`, () => {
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

  async function signedIn(options: { role?: "admin" | "member"; name?: string; onAdmin?: boolean } = {}) {
    const { userId, authenticator } = await seedUser(database.db, options);
    const browser = options.onAdmin ? stack.admin() : stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return { userId, authenticator, browser };
  }

  // Starts an authorization for a client the user has not approved, and returns the consent query.
  async function consentQuery(browser: TestBrowser, clientId = CLAUDE_CODE) {
    const query = authorizeQuery({ client_id: clientId, redirect_uri: "http://127.0.0.1:4000/callback" });
    const start = await browser.fetch(`/oauth2/authorize?${query}`);
    const location = new URL(start.headers.get("location") ?? "", testEnv.PUBLIC_ORIGIN);
    expect(location.pathname).toBe("/consent");
    return location.search.slice(1);
  }

  describe("consent", () => {
    it("describes the request to the session that started it", async () => {
      const { browser } = await signedIn({ name: "Ana" });
      const query = await consentQuery(browser);
      const res = await browser.json(`/api/consent?${query}`);
      expect(res).toMatchObject({
        status: 200,
        body: {
          user: { name: "Ana" },
          client: { id: CLAUDE_CODE, name: "Claude Code" },
          redirect_uri: "http://127.0.0.1:4000/callback",
          scopes: ["macros:read", "macros:write", "offline_access"],
          provider: "Anthropic",
        },
      });
    });

    it("refuses another session, a changed query, and an unsigned one", async () => {
      const { browser, authenticator } = await signedIn();
      const query = await consentQuery(browser);
      const otherSession = stack.browser();
      expect((await signIn(otherSession, authenticator)).status).toBe(200);
      expect((await otherSession.json(`/api/consent?${query}`)).status).toBe(400);
      expect((await otherSession.json("/oauth2/consent", { accept: true, oauth_query: query })).status).toBe(
        400,
      );

      const changed = new URLSearchParams(query);
      changed.set("scope", "macros:read");
      expect((await browser.json(`/api/consent?${changed}`)).status).toBe(400);
      expect((await browser.json(`/api/consent?${authorizeQuery()}`)).status).toBe(400);
      expect((await stack.browser().json(`/api/consent?${query}`)).status).toBe(401);
    });

    it("takes one decision per request: approve once, then the request is spent", async () => {
      const { browser } = await signedIn();
      const query = await consentQuery(browser);
      expect((await browser.json("/oauth2/consent", { accept: true, oauth_query: query })).status).toBe(200);
      expect((await browser.json("/oauth2/consent", { accept: true, oauth_query: query })).status).toBe(400);
      expect((await browser.json(`/api/consent?${query}`)).status).toBe(400);
    });

    it("spends the request on deny as well", async () => {
      const { browser } = await signedIn();
      const query = await consentQuery(browser);
      expect((await browser.json("/oauth2/consent", { accept: false, oauth_query: query })).status).toBe(200);
      expect((await browser.json("/oauth2/consent", { accept: true, oauth_query: query })).status).toBe(400);
      const sig = new URLSearchParams(query).get("sig") ?? "";
      const [row] = await database.db
        .select()
        .from(oauthConsentRequests)
        .where(eq(oauthConsentRequests.sigHash, createHash("sha256").update(sig).digest("hex")));
      expect(row?.consumedAt).toBeInstanceOf(Date);
    });
  });

  describe("account", () => {
    it("returns the time zone, passkey provider names, and connected apps", async () => {
      const { userId, browser, authenticator } = await signedIn({ name: "Kim" });
      await database.db
        .update(passkey)
        .set({ aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd" })
        .where(eq(passkey.userId, userId));
      expect((await browser.json("/api/account")).body).toMatchObject({
        display_name: "Kim",
        time_zone: "Europe/London",
        role: "member",
      });
      const keys = (await browser.json("/api/account/passkeys")).body.passkeys;
      expect(keys).toEqual([expect.objectContaining({ name: "Apple Passwords", last_used_at: null })]);
      await exchangeCode(browser, await authorize(browser, authenticator));
      const grants = (await browser.json("/api/account/grants")).body.grants;
      expect(grants).toEqual([expect.objectContaining({ client_name: "Claude", last_used_at: null })]);
    });

    it.each(["json", "csv"] as const)("exports %s behind a step-up, without key material", async (format) => {
      const { browser, authenticator } = await signedIn({ name: "Exporter" });
      expect((await browser.json("/api/account/export", { format })).body.error).toBe("step_up_required");
      const step_up = await stepUp(browser, authenticator, "export");
      const res = await browser.fetch("/api/account/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format, step_up }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(
        new RegExp(`^attachment; filename="macros-export-\\d{4}-\\d{2}-\\d{2}\\.${format}"$`),
      );
      const text = await res.text();
      expect(text).toContain("Exporter");
      expect(text).not.toContain(authenticator.cosePublicKey().toString("base64"));
      expect(text).not.toContain(authenticator.credentialId.toString("base64url"));
      if (format === "json")
        expect(Object.keys(JSON.parse(text))).toEqual(
          expect.arrayContaining(["profile", "passkeys", "connected_apps", "audit"]),
        );
      else expect(text.split("\r\n")[0]).toBe("section,id,created_at,record");
    });

    it("refuses an unknown export format", async () => {
      const { browser, authenticator } = await signedIn();
      const step_up = await stepUp(browser, authenticator, "export");
      expect((await browser.json("/api/account/export", { format: "xml", step_up })).status).toBe(400);
    });
  });

  describe("links", () => {
    it("names the issuer and the expiry when a link starts", async () => {
      const admin = await signedIn({ role: "admin", name: "Admin Ada", onAdmin: true });
      const invite = await admin.browser.json("/api/admin/invites", { name: "Newcomer" });
      const start = await stack
        .browser()
        .json("/api/links/start", { code: new URL(invite.body.url).hash.replace("#code=", "") });
      expect(start.body).toMatchObject({ kind: "invite", name: "Newcomer", issuer_name: "Admin Ada" });
      expect(new Date(start.body.expires_at).getTime()).toBeGreaterThan(Date.now());

      const member = await signedIn();
      const device = await member.browser.json("/api/account/device-links", {
        step_up: await stepUp(member.browser, member.authenticator, "device_link.create"),
      });
      const deviceStart = await stack
        .browser()
        .json("/api/links/start", { code: new URL(device.body.url).hash.replace("#code=", "") });
      expect(deviceStart.body).toMatchObject({ kind: "device", issuer_name: null });
    });
  });

  describe("admin", () => {
    let admin: { browser: TestBrowser; authenticator: SoftAuthenticator; userId: string };

    beforeAll(async () => {
      admin = await signedIn({ role: "admin", name: "Admin Bo", onAdmin: true });
    });

    it("lists users with passkey and app counts, last sign-in, and pending recovery", async () => {
      const member = await signedIn({ name: "Counted" });
      await exchangeCode(member.browser, await authorize(member.browser, member.authenticator));
      await admin.browser.json(`/api/admin/users/${member.userId}/recovery-links`, { reason: "lost phone" });
      const users = (await admin.browser.json("/api/admin/users")).body.users;
      const row = users.find((user: { user_id: string }) => user.user_id === member.userId);
      expect(row).toMatchObject({
        passkeys: 1,
        connected_apps: 1,
        recovery_pending: true,
        disabled_at: null,
      });
      expect(new Date(row.last_sign_in_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
      expect(users.filter((user: { user_id: string }) => user.user_id === member.userId)).toHaveLength(1);
    });

    it("lists invites of the last 30 days with their status", async () => {
      const open = await admin.browser.json("/api/admin/invites", { name: "Open One" });
      const used = await admin.browser.json("/api/admin/invites", { name: "Used One" });
      await redeemLink(stack.browser(), used.body.url);
      await admin.browser.json("/api/admin/invites", { name: "Expired One" });
      await database.db
        .update(accountLinks)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(accountLinks.inviteeName, "Expired One"));
      await admin.browser.json("/api/admin/invites", { name: "Ancient One" });
      await database.db
        .update(accountLinks)
        .set({ createdAt: new Date(Date.now() - 31 * 86_400_000) })
        .where(eq(accountLinks.inviteeName, "Ancient One"));
      expect(open.status).toBe(201);

      const invites = (await admin.browser.json("/api/admin/invites")).body.invites as {
        name: string;
        status: string;
        issuer_name: string;
      }[];
      const status = Object.fromEntries(invites.map((invite) => [invite.name, invite.status]));
      expect(status).toMatchObject({ "Open One": "open", "Used One": "used", "Expired One": "expired" });
      expect(status["Ancient One"]).toBeUndefined();
      expect(invites.find((invite) => invite.name === "Open One")?.issuer_name).toBe("Admin Bo");
    });

    it("pages the audit log with a before cursor, newest first, without gaps or repeats", async () => {
      const at = new Date();
      await database.db.insert(auditEvents).values(
        Array.from({ length: 5 }, (_, index) => ({
          kind: "account.step_up",
          userId: `paging-${index}`,
          at,
        })),
      );
      const seen: string[] = [];
      let before: string | null = null;
      for (let page = 0; page < 200; page++) {
        const query: string = `/api/admin/audit?limit=2${before ? `&before=${before}` : ""}`;
        const res = await admin.browser.json(query);
        expect(res.body.events.length).toBeLessThanOrEqual(2);
        seen.push(...res.body.events.map((event: { id: string }) => event.id));
        before = res.body.next_before;
        if (!before) break;
      }
      const all = await database.db.select().from(auditEvents);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.length).toBe(all.length);
      const [first] = (await admin.browser.json("/api/admin/audit?limit=1")).body.events;
      expect(Object.keys(first).sort()).toEqual(["actor_id", "at", "id", "kind", "meta", "user_id"]);
      expect((await admin.browser.json("/api/admin/audit?before=not-a-cursor")).status).toBe(400);
      expect(
        (await admin.browser.json("/api/admin/audit?limit=1000")).body.events.length,
      ).toBeLessThanOrEqual(200);
    });
  });
});

describe.skipIf(!testDatabaseKind)(`admin actions revalidate the acting admin (${testDatabaseKind})`, () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());

  async function actor(role: "admin" | "member" = "admin") {
    const { userId } = await seedUser(database.db, { role });
    const [profile] = await database.db.select().from(userProfiles).where(eq(userProfiles.userId, userId));
    const user: SessionUser = {
      id: userId,
      sessionId: "s",
      displayName: profile?.displayName ?? "",
      timeZone: "UTC",
      role,
      authEpoch: profile?.authEpoch ?? 0,
    };
    return user;
  }

  const within = (user: SessionUser, target?: string) =>
    database.db.transaction((tx) => lockAdminAndTarget(tx, user, target));

  it("passes a current admin and returns the target's locked profile", async () => {
    const admin = await actor();
    const { userId: target } = await seedUser(database.db);
    expect((await within(admin, target))?.userId).toBe(target);
  });

  it("refuses an admin suspended, demoted, or moved to a new epoch after the request was authenticated", async () => {
    const changes = [{ disabledAt: new Date() }, { role: "member" as const }, { authEpoch: 5 }];
    for (const change of changes) {
      const admin = await actor();
      await database.db.update(userProfiles).set(change).where(eq(userProfiles.userId, admin.id));
      await expect(within(admin)).rejects.toBeInstanceOf(StaleAdminError);
    }
  });
});
