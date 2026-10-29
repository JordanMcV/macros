import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stepUpRoutes } from "../src/accounts/step-up.ts";
import type { Db } from "../src/db/client.ts";
import { oauthGrants, passkey } from "../src/db/schema.ts";
import { log } from "../src/log.ts";
import type { SoftAuthenticator } from "./authenticator.ts";
import { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testEnv } from "./env.ts";
import {
  authorize,
  exchangeCode,
  fixtureMetadataFetch,
  jwtClaims,
  redeemLink,
  seedUser,
  signIn,
  stepUp,
} from "./flows.ts";
import { callTool } from "./mcp-client.ts";
import { type Stack, startStack } from "./stack.ts";

describe.skipIf(!testDatabaseKind)(`step-up (${testDatabaseKind})`, () => {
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

  async function signedIn() {
    const { userId, authenticator } = await seedUser(database.db);
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return { userId, authenticator, browser };
  }

  async function addPasskey(browser: TestBrowser, authenticator: SoftAuthenticator) {
    const issued = await browser.json("/api/account/device-links", {
      step_up: await stepUp(browser, authenticator, "device_link.create"),
    });
    const second = await redeemLink(stack.browser(), issued.body.url);
    expect(second.status).toBe(200);
    return second.authenticator;
  }

  const passkeyIds = async (userId: string) =>
    (await database.db.select().from(passkey).where(eq(passkey.userId, userId))).map((row) => row.id);

  describe("device link creation", () => {
    it("logs the issued link once, after the commit, when the transaction is retried", async () => {
      const { browser, authenticator } = await signedIn();
      // The first armed transaction runs its work, then fails as a deadlock would; the retry succeeds.
      let failNext = false;
      const db = new Proxy(database.db, {
        get(target, property, receiver) {
          if (property !== "transaction") return Reflect.get(target, property, receiver);
          return (run: Parameters<Db["transaction"]>[0]) => {
            if (!failNext) return target.transaction(run);
            failNext = false;
            return target.transaction(async (tx) => {
              await run(tx);
              throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
            });
          };
        },
      });
      const app = new Hono().route("/", stepUpRoutes({ ...stack.deps, db }));
      const flaky = new TestBrowser(app, testEnv.PUBLIC_ORIGIN, browser.ip);
      for (const [name, value] of browser.cookies) flaky.cookies.set(name, value);
      const assertion = await stepUp(flaky, authenticator, "device_link.create");
      const info = vi.spyOn(log, "info");
      try {
        failNext = true;
        const res = await flaky.json("/api/account/device-links", { step_up: assertion });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(failNext).toBe(false);
        expect(
          info.mock.calls.filter(([message]) => message === "[Accounts] Device link issued"),
        ).toHaveLength(1);
      } finally {
        info.mockRestore();
      }
    });

    it("needs a step-up", async () => {
      const { browser } = await signedIn();
      expect((await browser.json("/api/account/device-links", {})).body.error).toBe("step_up_required");
    });

    // A zero-counter authenticator, as many platform passkeys are, so the single use rests on the
    // challenge row alone, not on a rising signature counter.
    it("accepts a fresh step-up once, even from a zero-counter authenticator", async () => {
      const { authenticator } = await seedUser(database.db);
      authenticator.zeroCounter = true;
      const browser = stack.browser();
      expect((await signIn(browser, authenticator)).status).toBe(200);
      const step_up = await stepUp(browser, authenticator, "device_link.create");
      expect((await browser.json("/api/account/device-links", { step_up })).status).toBe(201);
      expect((await browser.json("/api/account/device-links", { step_up })).body.error).toBe(
        "step_up_failed",
      );
    });

    it("lets one of two concurrent requests with the same assertion through", async () => {
      const { authenticator } = await seedUser(database.db);
      authenticator.zeroCounter = true;
      const browser = stack.browser();
      expect((await signIn(browser, authenticator)).status).toBe(200);
      const step_up = await stepUp(browser, authenticator, "device_link.create");
      const results = await Promise.all([
        browser.json("/api/account/device-links", { step_up }),
        browser.json("/api/account/device-links", { step_up }),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([201, 403]);
    });

    it("refuses a step-up for another action, another session, or another user's key", async () => {
      const { browser, authenticator } = await signedIn();
      const wrongScope = await stepUp(browser, authenticator, "passkey.remove", "x");
      expect((await browser.json("/api/account/device-links", { step_up: wrongScope })).body.error).toBe(
        "step_up_failed",
      );

      const otherSession = stack.browser();
      expect((await signIn(otherSession, authenticator)).status).toBe(200);
      const fromOther = await stepUp(otherSession, authenticator, "device_link.create");
      expect((await browser.json("/api/account/device-links", { step_up: fromOther })).body.error).toBe(
        "step_up_failed",
      );

      const other = await signedIn();
      const options = await browser.json("/api/account/step-up", { action: "device_link.create" });
      const foreign = other.authenticator.get(options.body.options);
      expect((await browser.json("/api/account/device-links", { step_up: foreign })).body.error).toBe(
        "step_up_failed",
      );
    });

    it("refuses an expired challenge", async () => {
      const { browser, authenticator } = await signedIn();
      const step_up = await stepUp(browser, authenticator, "device_link.create");
      const { stepUpChallenges } = await import("../src/db/schema.ts");
      await database.db.update(stepUpChallenges).set({ expiresAt: new Date(Date.now() - 1000) });
      expect((await browser.json("/api/account/device-links", { step_up })).body.error).toBe(
        "step_up_failed",
      );
    });
  });

  describe("passkey removal", () => {
    it("removes a passkey with a step-up bound to that passkey", async () => {
      const { userId, browser, authenticator } = await signedIn();
      const second = await addPasskey(browser, authenticator);
      const [first, other] = await passkeyIds(userId);
      const target = other ?? "";
      const wrongTarget = await stepUp(browser, authenticator, "passkey.remove", first);
      expect(
        (await browser.json(`/api/account/passkeys/${target}/remove`, { step_up: wrongTarget })).body.error,
      ).toBe("step_up_failed");
      const step_up = await stepUp(browser, authenticator, "passkey.remove", target);
      expect((await browser.json(`/api/account/passkeys/${target}/remove`, { step_up })).status).toBe(200);
      expect(await passkeyIds(userId)).toEqual([first]);
      expect((await signIn(stack.browser(), second)).status).not.toBe(200);
    });

    it("refuses to remove the last passkey", async () => {
      const { userId, browser, authenticator } = await signedIn();
      const [only] = await passkeyIds(userId);
      const step_up = await stepUp(browser, authenticator, "passkey.remove", only);
      const res = await browser.json(`/api/account/passkeys/${only}/remove`, { step_up });
      expect(res).toMatchObject({ status: 409, body: { error: "last_passkey" } });
      expect(await passkeyIds(userId)).toHaveLength(1);
    });

    it("lets only one of two concurrent removals through when two passkeys remain", async () => {
      const { userId, browser, authenticator } = await signedIn();
      await addPasskey(browser, authenticator);
      const [a, b] = await passkeyIds(userId);
      const upA = await stepUp(browser, authenticator, "passkey.remove", a);
      const upB = await stepUp(browser, authenticator, "passkey.remove", b);
      const results = await Promise.all([
        browser.json(`/api/account/passkeys/${a}/remove`, { step_up: upA }),
        browser.json(`/api/account/passkeys/${b}/remove`, { step_up: upB }),
      ]);
      // The loser fails closed: 409 if its target is now the last passkey, 403 if its own asserting
      // credential was the one removed.
      const statuses = results.map((r) => r.status).sort();
      expect(statuses[0]).toBe(200);
      expect([403, 409]).toContain(statuses[1]);
      expect(await passkeyIds(userId)).toHaveLength(1);
    });

    it("handles two concurrent removals asserting with different credentials without deadlock", async () => {
      const { userId, browser, authenticator: first } = await signedIn();
      const second = await addPasskey(browser, first);
      const [a, b] = await passkeyIds(userId);
      // first asserts to remove b; second asserts to remove a.
      const upFirst = await stepUp(browser, first, "passkey.remove", b);
      const upSecond = await stepUp(browser, second, "passkey.remove", a);
      const results = await Promise.all([
        browser.json(`/api/account/passkeys/${b}/remove`, { step_up: upFirst }),
        browser.json(`/api/account/passkeys/${a}/remove`, { step_up: upSecond }),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses[0]).toBe(200);
      expect([403, 409]).toContain(statuses[1]);
      expect(await passkeyIds(userId)).toHaveLength(1);
    });
  });

  describe("grant revocation", () => {
    it("revokes the user's own grant with a step-up, and the token stops working", async () => {
      const { browser, authenticator } = await signedIn();
      const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
      const gid = jwtClaims(tokens.body.access_token).gid;
      expect(
        (await browser.json("/api/account/grants")).body.grants.map((g: { id: string }) => g.id),
      ).toEqual([gid]);
      expect((await browser.json(`/api/account/grants/${gid}/revoke`, {})).body.error).toBe(
        "step_up_required",
      );
      const step_up = await stepUp(browser, authenticator, "grant.revoke", gid);
      expect((await browser.json(`/api/account/grants/${gid}/revoke`, { step_up })).status).toBe(200);
      expect(
        (await database.db.select().from(oauthGrants).where(eq(oauthGrants.id, gid)))[0]?.revokedReason,
      ).toBe("user");
      expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(401);
    });

    it("cannot revoke another user's grant", async () => {
      const owner = await signedIn();
      const tokens = await exchangeCode(owner.browser, await authorize(owner.browser, owner.authenticator));
      const gid = jwtClaims(tokens.body.access_token).gid;
      const { browser, authenticator } = await signedIn();
      const step_up = await stepUp(browser, authenticator, "grant.revoke", gid);
      expect((await browser.json(`/api/account/grants/${gid}/revoke`, { step_up })).status).toBe(404);
      expect((await callTool(stack.mcpUrl, tokens.body.access_token)).status).toBe(200);
    });
  });
});
