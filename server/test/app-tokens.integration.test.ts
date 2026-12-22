import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { disableUser, enableUser } from "../src/accounts/admin.ts";
import { hostRecoveryLink } from "../src/accounts/host-recovery.ts";
import { appSecretDigest } from "../src/app-tokens/tokens.ts";
import { appLinkCodes, appTokens, auditEvents, diaryEntries } from "../src/db/schema.ts";
import { APP_TOKEN_LIMITS, appTokenAllowed } from "../src/http/session.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedFoods } from "./diary-fixtures.ts";
import { testConfig } from "./env.ts";
import {
  appRequest,
  fixtureMetadataFetch,
  issueAppLinkCode,
  linkApp,
  pkcePair,
  redeemLink,
  seedUser,
  signIn,
  stepUp,
} from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

let ipCounter = 0;
const nextIp = () => `198.21.${Math.floor(++ipCounter / 250)}.${1 + (ipCounter % 250)}`;

describe("the app token route allow list", () => {
  it.each([
    ["GET", "/api/diary/days/2026-03-01"],
    ["GET", "/api/diary/calendar"],
    ["GET", "/api/diary/changes"],
    ["POST", "/api/diary/log-foods"],
    ["POST", "/api/diary/set-day"],
    ["POST", "/api/diary/undo"],
    ["GET", "/api/foods/search"],
    ["GET", "/api/foods/mine"],
    ["GET", "/api/foods/pairings"],
    ["POST", "/api/foods"],
    ["GET", "/api/foods/0b6b5b2e-4c2f-4d8f-9b0a-3f1d2c4e5a6b"],
    ["PATCH", "/api/foods/0b6b5b2e-4c2f-4d8f-9b0a-3f1d2c4e5a6b"],
    ["DELETE", "/api/foods/0b6b5b2e-4c2f-4d8f-9b0a-3f1d2c4e5a6b"],
    ["GET", "/api/saved-meals"],
    ["POST", "/api/saved-meals"],
    ["GET", "/api/saved-meals/0b6b5b2e-4c2f-4d8f-9b0a-3f1d2c4e5a6b"],
    ["PATCH", "/api/saved-meals/0b6b5b2e-4c2f-4d8f-9b0a-3f1d2c4e5a6b"],
    ["DELETE", "/api/saved-meals/0b6b5b2e-4c2f-4d8f-9b0a-3f1d2c4e5a6b"],
    ["GET", "/api/goals"],
    ["GET", "/api/goals/impact"],
    ["POST", "/api/goals"],
    ["GET", "/api/reports"],
    ["GET", "/api/app/me"],
    ["POST", "/api/app/token/revoke"],
    ["PUT", "/api/health/days/2026-03-01"],
  ])("allows %s %s", (method, path) => {
    expect(appTokenAllowed(method, path)).toBe(true);
  });

  it.each([
    ["GET", "/api/account"],
    ["POST", "/api/account/step-up"],
    ["POST", "/api/account/export"],
    ["POST", "/api/account/device-links"],
    ["GET", "/api/account/app-tokens"],
    ["POST", "/api/app/link-codes"],
    ["POST", "/api/diary/days/2026-03-01/health-resend"],
    ["GET", "/api/consent"],
    ["PATCH", "/api/foods"],
    ["POST", "/api/foods/mine"],
    ["DELETE", "/api/foods/mine"],
    ["PATCH", "/api/foods/not-a-food-id"],
    ["PATCH", "/api/goals"],
    ["POST", "/api/goals/impact"],
    ["PATCH", "/api/saved-meals"],
    ["DELETE", "/api/saved-meals"],
    ["PATCH", "/api/saved-meals/not-a-saved-meal-id"],
    ["POST", "/api/saved-meals/0b6b5b2e-4c2f-4d8f-9b0a-3f1d2c4e5a6b"],
    ["DELETE", "/api/diary/days/2026-03-01"],
    ["GET", "/api/diary/days/2026-03-01/extra"],
  ])("refuses %s %s", (method, path) => {
    expect(appTokenAllowed(method, path)).toBe(false);
  });
});

describe.skipIf(!testDatabaseKind)(`iPhone app tokens (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let food: Awaited<ReturnType<typeof seedFoods>>;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
    food = await seedFoods(database.db);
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
  const request = (token: string | undefined, path: string, init: Parameters<typeof appRequest>[3] = {}) =>
    appRequest(stack.publicApp, token, path, { ip: nextIp(), ...init });
  const exchange = (body: unknown) => request(undefined, "/api/app/token", { body });
  const codeOf = (redirect: string) => new URL(redirect).searchParams.get("code") ?? "";

  describe("link and exchange", () => {
    it("issues a code to the app's URL scheme after step-up, and the app exchanges it once", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const pkce = pkcePair();
      const issued = await issueAppLinkCode(browser, authenticator, pkce.challenge, "abc-123");
      expect(issued.status).toBe(201);
      const redirect = new URL(issued.body.redirect);
      expect(`${redirect.protocol}//${redirect.host}${redirect.pathname}`).toBe("macros-app://link");
      expect(redirect.searchParams.get("state")).toBe("abc-123");
      const code = codeOf(issued.body.redirect);
      const [row] = await database.db.select().from(appLinkCodes).where(eq(appLinkCodes.userId, userId));
      expect(row?.codeDigest).toBe(appSecretDigest(code));

      const body = { code, verifier: pkce.verifier, device_name: "  Sam's iPhone " };
      const first = await exchange(body);
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(first.body).toEqual({
        token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        token_id: expect.any(String),
        user: { id: userId, name: "Sam" },
      });
      const [token] = await database.db.select().from(appTokens).where(eq(appTokens.id, first.body.token_id));
      expect(token?.tokenDigest).toBe(appSecretDigest(first.body.token));
      expect(token?.deviceName).toBe("Sam's iPhone");
      expect((await exchange(body)).body).toEqual({ error: "invalid_code" });

      const me = await request(first.body.token, "/api/app/me");
      expect(me.body).toEqual({
        user: { id: userId, name: "Sam" },
        token_id: first.body.token_id,
        time_zone: "Europe/London",
        assistant_enabled: false,
      });
      const withKey = await startStack(database.db, { OPENROUTER_API_KEY: "test-key" });
      try {
        const res = await appRequest(withKey.publicApp, first.body.token, "/api/app/me", { ip: nextIp() });
        expect(res.body.assistant_enabled).toBe(true);
      } finally {
        await withKey.close();
      }
      const kinds = await database.db
        .select({ kind: auditEvents.kind })
        .from(auditEvents)
        .where(eq(auditEvents.userId, userId));
      expect(kinds.map((event) => event.kind)).toEqual(
        expect.arrayContaining(["account.app_link_code_issued", "account.app_token_created"]),
      );
    });

    it("needs a step-up bound to this action, and a valid challenge and state", async () => {
      const { authenticator, browser } = await signedIn();
      const { challenge } = pkcePair();
      expect((await browser.json("/api/app/link-codes", { challenge, state: "s" })).body).toEqual({
        error: "step_up_required",
      });
      const wrong = await browser.json("/api/app/link-codes", {
        challenge,
        state: "s",
        step_up: await stepUp(browser, authenticator, "export"),
      });
      expect(wrong.body).toEqual({ error: "step_up_failed" });
      for (const body of [
        { challenge: "short", state: "s" },
        { challenge, state: "has space" },
        { challenge, state: "" },
      ]) {
        expect((await browser.json("/api/app/link-codes", body)).status).toBe(400);
      }
    });

    it("needs a session, and refuses a cross-site page", async () => {
      const { challenge } = pkcePair();
      expect((await stack.browser().json("/api/app/link-codes", { challenge, state: "s" })).status).toBe(401);
      const res = await stack.publicApp.request("/api/app/link-codes", {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: JSON.stringify({ challenge, state: "s" }),
      });
      expect(res.status).toBe(403);
    });

    it("answers one error for a PKCE mismatch, and the code is spent by the wrong guess", async () => {
      const { authenticator, browser } = await signedIn();
      const pkce = pkcePair();
      const code = codeOf((await issueAppLinkCode(browser, authenticator, pkce.challenge)).body.redirect);
      const wrong = await exchange({ code, verifier: pkcePair().verifier, device_name: "iPhone" });
      expect(wrong.status).toBe(400);
      expect(wrong.body).toEqual({ error: "invalid_code" });
      const right = await exchange({ code, verifier: pkce.verifier, device_name: "iPhone" });
      expect(right.body).toEqual({ error: "invalid_code" });
    });

    it("refuses an unknown, malformed, or expired code with the same error", async () => {
      const { authenticator, browser } = await signedIn();
      const pkce = pkcePair();
      const code = codeOf((await issueAppLinkCode(browser, authenticator, pkce.challenge)).body.redirect);
      await database.db
        .update(appLinkCodes)
        .set({ expiresAt: sql`now() - interval '1 second'` })
        .where(eq(appLinkCodes.codeDigest, appSecretDigest(code)));
      for (const candidate of [code, pkcePair().verifier, "not-a-code"]) {
        const res = await exchange({ code: candidate, verifier: pkce.verifier, device_name: "iPhone" });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "invalid_code" });
      }
      expect((await exchange({ code, verifier: "short", device_name: "iPhone" })).body).toEqual({
        error: "invalid_code",
      });
      expect((await exchange({ code, verifier: pkce.verifier })).status).toBe(400);
    });

    it("lets one of two concurrent exchanges of a code win", async () => {
      const { authenticator, browser } = await signedIn();
      const pkce = pkcePair();
      const code = codeOf((await issueAppLinkCode(browser, authenticator, pkce.challenge)).body.redirect);
      const body = { code, verifier: pkce.verifier, device_name: "iPhone" };
      const results = await Promise.all([exchange(body), exchange(body), exchange(body)]);
      expect(results.map((result) => result.status).sort()).toEqual([200, 400, 400]);
    });

    it("refuses a code issued before a suspension, even after the account is enabled again", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const pkce = pkcePair();
      const code = codeOf((await issueAppLinkCode(browser, authenticator, pkce.challenge)).body.redirect);
      expect(await disableUser(database.db, userId)).toBe("disabled");
      expect(await enableUser(database.db, userId)).toBe("enabled");
      expect((await exchange({ code, verifier: pkce.verifier, device_name: "iPhone" })).body).toEqual({
        error: "invalid_code",
      });
    });

    it("allows 3 live tokens per user, refused at the link page and at the exchange", async () => {
      const { authenticator, browser } = await signedIn();
      const pending = pkcePair();
      const code = codeOf((await issueAppLinkCode(browser, authenticator, pending.challenge)).body.redirect);
      for (let i = 0; i < 3; i++) await linkApp(stack.publicApp, browser, authenticator);
      const refused = await issueAppLinkCode(browser, authenticator, pkcePair().challenge);
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({ error: "app_token_limit" });
      const late = await exchange({ code, verifier: pending.verifier, device_name: "iPhone" });
      expect(late.status).toBe(409);
      expect(late.body).toEqual({ error: "app_token_limit" });
    });

    it("takes the exchange from the app without browser headers, and limits it per IP", async () => {
      const ip = nextIp();
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push(
          (
            await request(undefined, "/api/app/token", {
              ip,
              body: { code: "x", verifier: "y", device_name: "z" },
            })
          ).status,
        );
      }
      expect(statuses.slice(0, 10).every((status) => status === 400)).toBe(true);
      expect(statuses[10]).toBe(429);
    });
  });

  describe("bearer requests", () => {
    it("reads and writes the diary as the token's user, with client ios", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const logged = await request(token, "/api/diary/log-foods", {
        body: {
          idempotency_key: idempotencyKey(),
          date: "2026-03-01",
          meal: "lunch",
          items: [{ food_id: food.bread, grams: 50 }],
        },
      });
      expect(logged.status, JSON.stringify(logged.body)).toBe(200);
      const [entry] = await database.db.select().from(diaryEntries).where(eq(diaryEntries.userId, userId));
      expect(entry?.client).toBe("ios");
      const day = await request(token, "/api/diary/days/2026-03-01");
      expect(day.status).toBe(200);
      expect(day.body.meals.lunch.entries).toHaveLength(1);
      const [row] = await database.db
        .select()
        .from(appTokens)
        .where(eq(appTokens.tokenDigest, appSecretDigest(token)));
      expect(row?.lastUsedAt).toBeInstanceOf(Date);
    });

    it("scopes idempotency keys apart from the web", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const body = {
        idempotency_key: idempotencyKey(),
        date: "2026-03-02",
        meal: "snacks",
        label: "Biscuit",
        energy_kcal: 80,
      };
      expect((await browser.json("/api/diary/quick-add", body)).status).toBe(200);
      expect((await request(token, "/api/diary/quick-add", { body })).status).toBe(200);
      const rows = await database.db
        .select({ client: diaryEntries.client })
        .from(diaryEntries)
        .where(and(eq(diaryEntries.userId, userId), eq(diaryEntries.localDate, "2026-03-02")));
      expect(rows.map((row) => row.client).sort()).toEqual(["ios", "web"]);
    });

    it.each([
      ["GET", "/api/account"],
      ["GET", "/api/account/passkeys"],
      ["GET", "/api/account/grants"],
      ["POST", "/api/account/step-up"],
      ["POST", "/api/account/device-links"],
      ["POST", "/api/account/export"],
      ["GET", "/api/account/health-tokens"],
      ["POST", "/api/account/health-tokens"],
      ["GET", "/api/account/app-tokens"],
      ["POST", `/api/account/app-tokens/${randomUUID()}/revoke`],
      ["POST", `/api/account/passkeys/${randomUUID()}/remove`],
      ["POST", `/api/account/grants/${randomUUID()}/revoke`],
      ["POST", "/api/app/link-codes"],
      ["GET", "/api/consent"],
      ["POST", "/api/diary/days/2026-03-01/health-resend"],
      ["GET", "/api/account/export"],
      ["POST", `/api/account/health-tokens/${randomUUID()}/revoke`],
    ])("answers 403 forbidden_for_app_token on %s %s", async (method, path) => {
      const { authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const res = await request(token, path, { method, ...(method === "GET" ? {} : { body: {} }) });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "forbidden_for_app_token" });
    });

    it("creates, edits and deletes a saved meal, with the same version conflicts as the web", async () => {
      const { authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const created = await request(token, "/api/saved-meals", {
        body: {
          idempotency_key: idempotencyKey(),
          name: "Toast",
          items: [{ food_id: food.bread, grams: 80 }],
        },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const id = created.body.saved_meal.saved_meal_id;
      const path = `/api/saved-meals/${id}`;

      const edited = await request(token, path, {
        method: "PATCH",
        body: { version: 1, name: "Toast and jam" },
      });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(edited.body).toMatchObject({ name: "Toast and jam", version: 2 });

      for (const [method, body] of [
        ["PATCH", { version: 1, name: "Other" }],
        ["DELETE", { version: 1 }],
      ] as const) {
        const app = await request(token, path, { method, body });
        const web = await browser.fetch(path, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(app.status, method).toBe(409);
        expect(web.status, method).toBe(409);
        expect(app.body).toEqual(await web.json());
        expect(app.body).toMatchObject({ error: "version_conflict", current_version: 2 });
      }

      const deleted = await request(token, path, { method: "DELETE", body: { version: 2 } });
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      expect(deleted.body).toEqual({ saved_meal_id: id, version: 3, deleted: true });
      expect((await request(token, path)).status).toBe(404);
    });

    it("creates a food once per idempotency key, as the web does", async () => {
      const { authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const food = (name: string) => ({
        idempotency_key: idempotencyKey(),
        name,
        values_per: "100g",
        nutrients: { energy_kcal: 250, protein_g: 9 },
      });
      const outcomes = async (send: (body: unknown) => Promise<{ status: number; body: any }>, body: any) => {
        const first = await send(body);
        const replay = await send(body);
        const changed = await send({ ...body, name: `${body.name} 2` });
        expect(replay.body).toEqual(first.body);
        return [first.status, replay.status, changed.status, changed.body.error];
      };
      const app = await outcomes((body) => request(token, "/api/foods", { body }), food("App loaf"));
      const web = await outcomes((body) => browser.json("/api/foods", body), food("Web loaf"));
      expect(app).toEqual([200, 200, 409, "idempotency_conflict"]);
      expect(app).toEqual(web);
      const mine = await request(token, "/api/foods/mine");
      expect(mine.body.foods.map((row: { name: string }) => row.name).sort()).toEqual([
        "App loaf",
        "Web loaf",
      ]);
    });

    it("reads a goal's impact and sets a goal once per idempotency key", async () => {
      const { authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const logged = await request(token, "/api/diary/quick-add", {
        body: {
          idempotency_key: idempotencyKey(),
          date: "2026-03-01",
          meal: "lunch",
          label: "Soup",
          energy_kcal: 200,
        },
      });
      expect(logged.status).toBe(200);
      const impact = await request(token, "/api/goals/impact?effective_from=2026-02-01");
      expect(impact.status, JSON.stringify(impact.body)).toBe(200);
      expect(impact.body).toEqual((await browser.json("/api/goals/impact?effective_from=2026-02-01")).body);
      expect((await request(token, "/api/goals/impact")).status).toBe(400);

      const body = {
        idempotency_key: idempotencyKey(),
        effective_from: "2026-02-01",
        energy_kcal: 2100,
        protein_g: 130,
        carbohydrate_g: 240,
        fat_g: 70,
      };
      const set = await request(token, "/api/goals", { body });
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      expect(set.body.history).toContainEqual({
        effective_from: "2026-02-01",
        energy_kcal: 2100,
        protein_g: 130,
        carbohydrate_g: 240,
        fat_g: 70,
      });
      const replay = await request(token, "/api/goals", { body });
      expect([replay.status, replay.body]).toEqual([200, set.body]);
      const changed = await request(token, "/api/goals", { body: { ...body, energy_kcal: 1900 } });
      expect(changed.status).toBe(409);
      expect(changed.body.error).toBe("idempotency_conflict");
    });

    it("refuses a request with both a cookie and a bearer token, whichever is valid", async () => {
      const { authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      for (const bearer of [token, "invalid"]) {
        const res = await browser.fetch("/api/diary/days/2026-03-01", {
          headers: { authorization: `Bearer ${bearer}` },
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "cookie_and_bearer" });
      }
    });

    it("keeps the cross-site check for a bearer request that also carries a cookie", async () => {
      const { authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const res = await request(token, "/api/diary/set-day", {
        body: { idempotency_key: idempotencyKey(), date: "2026-03-01", water_ml: 250 },
        headers: { cookie: "a=b", "sec-fetch-site": "cross-site" },
      });
      expect(res.body).toEqual({ error: "cross_site_request" });
    });

    it("keeps the cross-site check outside /api, where Better Auth reads cookies", async () => {
      const res = await request("anything", "/sign-out", {
        body: {},
        headers: { "sec-fetch-site": "cross-site" },
      });
      expect(res.body).toEqual({ error: "cross_site_request" });
    });

    it("answers 401 for an unknown, malformed, or non-Bearer token, never as the cookie's user", async () => {
      for (const header of ["Bearer nope", `Bearer ${"a".repeat(43)}`, "Basic dXNlcjpwYXNz", "Bearer"]) {
        const res = await request(undefined, "/api/diary/days/2026-03-01", {
          headers: { authorization: header },
        });
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: "unauthenticated" });
      }
    });

    it("limits requests without a live token per IP", async () => {
      const ip = nextIp();
      const statuses: number[] = [];
      for (let i = 0; i <= APP_TOKEN_LIMITS.unauthenticated.limit; i++) {
        statuses.push((await request("nope", "/api/app/me", { ip })).status);
      }
      expect(statuses.at(-2)).toBe(401);
      expect(statuses.at(-1)).toBe(429);
    });

    it("limits accepted requests per token, not per IP", async () => {
      const { authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const statuses: number[] = [];
      for (let i = 0; i <= APP_TOKEN_LIMITS.token.limit; i++) {
        statuses.push((await request(token, "/api/app/me")).status);
      }
      expect(statuses.filter((status) => status === 200)).toHaveLength(APP_TOKEN_LIMITS.token.limit);
      expect(statuses.at(-1)).toBe(429);
    });
  });

  describe("revocation", () => {
    it("ends the calling token when the app signs out", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const res = await request(token, "/api/app/token/revoke", { body: {} });
      expect(res.status).toBe(204);
      expect((await request(token, "/api/app/me")).status).toBe(401);
      const kinds = await database.db
        .select({ kind: auditEvents.kind })
        .from(auditEvents)
        .where(eq(auditEvents.userId, userId));
      expect(kinds.map((event) => event.kind)).toContain("account.app_token_revoked");
    });

    it("lists live tokens on the Account page and revokes one after step-up", async () => {
      const { authenticator, browser } = await signedIn();
      const first = await linkApp(stack.publicApp, browser, authenticator, "Work iPhone");
      const second = await linkApp(stack.publicApp, browser, authenticator, "Home iPhone");
      const listed = await browser.json("/api/account/app-tokens");
      expect(listed.body.app_tokens.map((row: { device_name: string }) => row.device_name)).toEqual([
        "Work iPhone",
        "Home iPhone",
      ]);
      expect(Object.keys(listed.body.app_tokens[0]).sort()).toEqual([
        "created_at",
        "device_name",
        "id",
        "last_used_at",
      ]);
      const path = `/api/account/app-tokens/${first.token_id}/revoke`;
      expect((await browser.json(path, {})).body).toEqual({ error: "step_up_required" });
      const revoked = await browser.json(path, {
        step_up: await stepUp(browser, authenticator, "app_token.revoke", first.token_id),
      });
      expect(revoked.body).toEqual({ revoked: true });
      expect((await request(first.token, "/api/app/me")).status).toBe(401);
      expect((await request(second.token, "/api/app/me")).status).toBe(200);
      const again = await browser.json(path, {
        step_up: await stepUp(browser, authenticator, "app_token.revoke", first.token_id),
      });
      expect(again.status).toBe(404);
    });

    it("never revokes another user's token", async () => {
      const alice = await signedIn();
      const bob = await signedIn();
      const bobs = await linkApp(stack.publicApp, bob.browser, bob.authenticator);
      const res = await alice.browser.json(`/api/account/app-tokens/${bobs.token_id}/revoke`, {
        step_up: await stepUp(alice.browser, alice.authenticator, "app_token.revoke", bobs.token_id),
      });
      expect(res.status).toBe(404);
      expect((await request(bobs.token, "/api/app/me")).status).toBe(200);
    });

    it("ends every token at a suspension, and enabling does not revive it", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const { token, token_id } = await linkApp(stack.publicApp, browser, authenticator);
      expect(await disableUser(database.db, userId)).toBe("disabled");
      expect((await request(token, "/api/app/me")).status).toBe(401);
      expect(await enableUser(database.db, userId)).toBe("enabled");
      expect((await request(token, "/api/app/me")).status).toBe(401);
      const [row] = await database.db.select().from(appTokens).where(eq(appTokens.id, token_id));
      expect(row?.revokedAt).toBeInstanceOf(Date);
    });

    it("ends every token at a recovery", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const { token } = await linkApp(stack.publicApp, browser, authenticator);
      const link = await hostRecoveryLink(database.db, testConfig(), userId);
      if (!link.ok) throw new Error("no recovery link");
      expect((await redeemLink(stack.browser(), link.url)).status).toBe(200);
      expect((await request(token, "/api/app/me")).status).toBe(401);
    });

    it("treats a token from an older auth epoch as gone, even when it was never revoked", async () => {
      const { userId, authenticator, browser } = await signedIn();
      const { token, token_id } = await linkApp(stack.publicApp, browser, authenticator);
      await database.db.execute(
        sql`update user_profiles set auth_epoch = auth_epoch + 1 where user_id = ${userId}`,
      );
      expect((await request(token, "/api/app/me")).status).toBe(401);
      const [row] = await database.db.select().from(appTokens).where(eq(appTokens.id, token_id));
      expect(row?.revokedAt).toBeNull();
    });
  });
});
