import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInvite } from "../src/accounts/admin.ts";
import { oauthConsentRequests, passkey } from "../src/db/schema.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testConfig, testEnv } from "./env.ts";
import {
  authorize,
  authorizeQuery,
  CLAUDE_CODE,
  exchangeCode,
  fixtureMetadataFetch,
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

  async function signedIn(options: { name?: string } = {}) {
    const { userId, authenticator } = await seedUser(database.db, options);
    const browser = stack.browser();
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
    it("names the invitee, no issuer, and the expiry when a link starts", async () => {
      const invite = await createInvite(database.db, testConfig(), "Newcomer");
      const start = await stack
        .browser()
        .json("/api/links/start", { code: new URL(invite.url).hash.replace("#code=", "") });
      expect(start.body).toMatchObject({ kind: "invite", name: "Newcomer", issuer_name: null });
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
});
