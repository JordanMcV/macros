import { createHash, randomBytes } from "node:crypto";
import { addDays, localDate } from "@macros/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { disableUser, enableUser } from "../src/accounts/admin.ts";
import { hostRecoveryLink } from "../src/accounts/host-recovery.ts";
import { HEALTH_CLAIM_LIMITS } from "../src/api/health.ts";
import { auditEvents, dayRecords, healthTokens, userProfiles } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import { claimHealthDay } from "../src/health/claim.ts";
import {
  createHealthToken,
  earliestLiveStart,
  healthTokenDigest,
  listHealthTokens,
  newHealthToken,
} from "../src/health/tokens.ts";
import { readDay } from "../src/http/diary-read.ts";
import type { UserScope } from "../src/repository/index.ts";
import type { SoftAuthenticator } from "./authenticator.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedFoods } from "./diary-fixtures.ts";
import { testConfig } from "./env.ts";
import {
  authorize,
  exchangeCode,
  fixtureMetadataFetch,
  redeemLink,
  seedUser,
  signIn,
  stepUp,
} from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

let ipCounter = 0;
const nextIp = () => `198.19.${Math.floor(++ipCounter / 250)}.${1 + (ipCounter % 250)}`;

type App = Stack["publicApp"];

async function claim(
  app: App,
  token: string | undefined,
  body: unknown = {},
  options: { ip?: string; headers?: Record<string, string> } = {},
) {
  const res = await app.request(
    "/api/health-export/claim",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...options.headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    { incoming: { socket: { remoteAddress: options.ip ?? nextIp() } } },
  );
  return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as any };
}

describe.skipIf(!testDatabaseKind)(`Apple Health export (${testDatabaseKind})`, () => {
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

  const scopeOf = (userId: string): UserScope => ({
    userId,
    client: "web",
    clientLabel: "web",
    grantId: null,
  });
  const diary = (userId: string, timeZone = "Europe/London") =>
    diaryService({ db: database.db, scope: scopeOf(userId), timeZone, now: () => new Date() });

  async function logBread(userId: string, date: string, grams = 100) {
    const result = await diary(userId).logFoods({
      idempotency_key: idempotencyKey(),
      date,
      meal: "lunch",
      items: [{ food_id: food.bread, grams }],
    });
    if (!result.ok) throw new Error(result.error.message);
    return result.value.items[0]?.entry_id ?? "";
  }
  async function quickAdd(userId: string, date: string, energy: number) {
    const result = await diary(userId).quickAdd({
      idempotency_key: idempotencyKey(),
      date,
      meal: "snacks",
      label: "Biscuit",
      energy_kcal: energy,
    });
    if (!result.ok) throw new Error(result.error.message);
    return result.value.items[0]?.entry_id ?? "";
  }
  async function setDay(
    userId: string,
    date: string,
    values: { completed?: boolean; exercise_kcal?: number },
  ) {
    const result = await diary(userId).setDay({ idempotency_key: idempotencyKey(), date, ...values });
    if (!result.ok) throw new Error(result.error.message);
  }
  const complete = (userId: string, date: string) => setDay(userId, date, { completed: true });

  async function member(timeZone = "Europe/London") {
    const seeded = await seedUser(database.db);
    await database.db.update(userProfiles).set({ timeZone }).where(eq(userProfiles.userId, seeded.userId));
    return seeded;
  }
  async function signedIn(timeZone?: string) {
    const seeded = await member(timeZone);
    const browser = stack.browser();
    expect((await signIn(browser, seeded.authenticator)).status).toBe(200);
    return { ...seeded, browser };
  }

  // A token written the way the create route writes it, with any start date.
  async function issueToken(userId: string, startDate = "2026-01-01") {
    const token = newHealthToken();
    const [profile] = await database.db.select().from(userProfiles).where(eq(userProfiles.userId, userId));
    const [row] = await database.db
      .insert(healthTokens)
      .values({
        userId,
        tokenDigest: healthTokenDigest(token),
        label: "iPhone",
        startDate,
        authEpoch: profile?.authEpoch ?? 0,
      })
      .returning();
    if (!row) throw new Error("token insert returned no row");
    return { token, row };
  }

  const tokenRow = async (id: string) =>
    (await database.db.select().from(healthTokens).where(eq(healthTokens.id, id)))[0];
  const dayRow = async (userId: string, date: string) =>
    (
      await database.db
        .select()
        .from(dayRecords)
        .where(and(eq(dayRecords.userId, userId), eq(dayRecords.localDate, date)))
    )[0];

  async function createToken(
    browser: TestBrowser,
    authenticator: SoftAuthenticator,
    body: Record<string, unknown> = { label: "Jordan's iPhone" },
  ) {
    const step_up = await stepUp(browser, authenticator, "health_token.create");
    const res = await browser.fetch("/api/account/health-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, step_up }),
    });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  }

  describe("token management", () => {
    it("needs a step-up for this action", async () => {
      const { browser, authenticator } = await signedIn();
      const missing = await browser.json("/api/account/health-tokens", { label: "iPhone" });
      expect(missing).toEqual({ status: 403, body: { error: "step_up_required" } });
      const other = await browser.json("/api/account/health-tokens", {
        label: "iPhone",
        step_up: await stepUp(browser, authenticator, "export"),
      });
      expect(other).toEqual({ status: 403, body: { error: "step_up_failed" } });
      expect((await browser.json("/api/account/health-tokens")).body).toEqual({ health_tokens: [] });
    });

    it("shows the token once, uncached, and stores only its digest", async () => {
      const { userId, browser, authenticator } = await signedIn();
      const created = await createToken(browser, authenticator);
      expect(created.status).toBe(201);
      expect(created.headers.get("cache-control")).toBe("no-store");
      const { token, id } = created.body;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
      expect(created.body).toEqual({
        id,
        token,
        label: "Jordan's iPhone",
        start_date: localDate(new Date(), "Europe/London"),
        created_at: expect.any(String),
      });

      const row = await tokenRow(id);
      expect(row?.tokenDigest).toBe(createHash("sha256").update(token).digest("hex"));
      expect(JSON.stringify(row)).not.toContain(token);

      const list = await browser.json("/api/account/health-tokens");
      expect(list.body).toEqual({
        health_tokens: [
          {
            id,
            label: "Jordan's iPhone",
            start_date: localDate(new Date(), "Europe/London"),
            created_at: expect.any(String),
            last_used_at: null,
          },
        ],
      });
      expect(JSON.stringify(list.body)).not.toContain(token);
      expect(JSON.stringify(list.body)).not.toContain(row?.tokenDigest);

      const events = await database.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.userId, userId), eq(auditEvents.kind, "account.health_token_created")));
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(token);
      expect((await claim(stack.publicApp, token)).status).toBe(200);
    });

    it("takes an earlier start date, and refuses a later one or a bad label", async () => {
      const { browser, authenticator } = await signedIn();
      const earlier = await createToken(browser, authenticator, {
        label: "  iPad  ",
        start_date: "2026-01-15",
      });
      expect(earlier.status).toBe(201);
      expect(earlier.body).toMatchObject({ label: "iPad", start_date: "2026-01-15" });
      const tomorrow = addDays(localDate(new Date(), "Europe/London"), 1);
      for (const body of [
        { label: "iPhone", start_date: tomorrow },
        { label: "iPhone", start_date: "2026-02-30" },
        { label: " " },
        { label: "x".repeat(101) },
      ]) {
        const res = await browser.json("/api/account/health-tokens", body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
    });

    it("allows 3 live tokens per user, and a revoked one frees its place", async () => {
      const { browser, authenticator } = await signedIn();
      const ids: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const created = await createToken(browser, authenticator, { label: `Phone ${index}` });
        expect(created.status).toBe(201);
        ids.push(created.body.id);
      }
      const fourth = await createToken(browser, authenticator, { label: "Phone 3" });
      expect(fourth).toMatchObject({ status: 409, body: { error: "health_token_limit" } });
      expect((await browser.json(`/api/account/health-tokens/${ids[0]}/revoke`, {})).status).toBe(200);
      expect((await createToken(browser, authenticator, { label: "Phone 3" })).status).toBe(201);
      expect((await browser.json("/api/account/health-tokens")).body.health_tokens).toHaveLength(3);
    });

    it("revokes the user's own token only, once, with an audit event", async () => {
      const owner = await signedIn();
      const other = await signedIn();
      const { token, id } = (await createToken(owner.browser, owner.authenticator)).body;
      expect(await other.browser.json(`/api/account/health-tokens/${id}/revoke`, {})).toEqual({
        status: 404,
        body: { error: "not_found" },
      });
      expect((await claim(stack.publicApp, token)).status).toBe(200);
      expect(await owner.browser.json(`/api/account/health-tokens/${id}/revoke`, {})).toEqual({
        status: 200,
        body: { revoked: true },
      });
      expect((await owner.browser.json(`/api/account/health-tokens/${id}/revoke`, {})).status).toBe(404);
      expect((await owner.browser.json("/api/account/health-tokens/not-a-uuid/revoke", {})).status).toBe(404);
      expect((await owner.browser.json("/api/account/health-tokens")).body).toEqual({ health_tokens: [] });
      expect((await claim(stack.publicApp, token)).status).toBe(401);
      const events = await database.db
        .select({ meta: auditEvents.meta })
        .from(auditEvents)
        .where(
          and(eq(auditEvents.userId, owner.userId), eq(auditEvents.kind, "account.health_token_revoked")),
        );
      expect(events).toEqual([{ meta: { health_export_id: id } }]);
    });

    it("treats a token from an older auth epoch as gone: not listed, not live, not counted", async () => {
      const { userId } = await member();
      for (let index = 0; index < 3; index += 1) await issueToken(userId);
      await database.db.update(userProfiles).set({ authEpoch: 1 }).where(eq(userProfiles.userId, userId));
      expect(await listHealthTokens(database.db, userId)).toEqual([]);
      expect(await earliestLiveStart(database.db, userId)).toBeNull();
      const created = await database.db.transaction(async (tx) => {
        const [profile] = await tx.select().from(userProfiles).where(eq(userProfiles.userId, userId));
        return createHealthToken(tx, profile!, { label: "New iPhone", startDate: "2026-10-01" });
      });
      expect(created).not.toBe("limit");
      expect(await listHealthTokens(database.db, userId)).toEqual([
        expect.objectContaining({ label: "New iPhone", start_date: "2026-10-01" }),
      ]);
      expect(await earliestLiveStart(database.db, userId)).toBe("2026-10-01");
    });

    it("needs a session and a same-origin request", async () => {
      const anonymous = stack.browser();
      expect((await anonymous.json("/api/account/health-tokens")).status).toBe(401);
      const { browser } = await signedIn();
      const crossSite = await stack.publicApp.request(
        "/api/account/health-tokens",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "sec-fetch-site": "cross-site",
            cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
          },
          body: JSON.stringify({ label: "iPhone" }),
        },
        { incoming: { socket: { remoteAddress: browser.ip } } },
      );
      expect(crossSite.status).toBe(403);
    });
  });

  describe("claim authentication", () => {
    it.each([
      ["no Authorization header", undefined],
      ["a malformed token", "abc"],
      ["an unknown token", randomBytes(32).toString("base64url")],
    ])("refuses %s", async (_label, token) => {
      const res = await claim(stack.publicApp, token);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "invalid_token" });
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
    });

    it("refuses another scheme and a token with extra text", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      for (const authorization of [`Basic ${token}`, `Bearer ${token} x`, `Bearer  ${token}`, token]) {
        const res = await claim(stack.publicApp, undefined, {}, { headers: { authorization } });
        expect(res.status, authorization.replace(token, "<token>")).toBe(401);
      }
      expect(
        (await claim(stack.publicApp, undefined, {}, { headers: { authorization: `bearer ${token}` } }))
          .status,
      ).toBe(200);
    });

    it("never takes a session cookie as authority", async () => {
      const { userId, browser } = await signedIn();
      await complete(userId, "2026-03-01");
      await issueToken(userId);
      const res = await browser.json("/api/health-export/claim", {});
      expect(res.status).toBe(401);
      expect((await dayRow(userId, "2026-03-01"))?.healthClaimedAt).toBeNull();
    });

    it("never takes an MCP access token", async () => {
      const { userId, authenticator, browser } = await signedIn();
      await issueToken(userId);
      const tokens = await exchangeCode(browser, await authorize(browser, authenticator));
      expect(tokens.status).toBe(200);
      expect((await claim(stack.publicApp, tokens.body.access_token)).status).toBe(401);
    });

    it("refuses a revoked token, and its use leaves last_used_at alone", async () => {
      const { userId } = await member();
      const { token, row } = await issueToken(userId);
      await database.db
        .update(healthTokens)
        .set({ revokedAt: new Date() })
        .where(eq(healthTokens.id, row.id));
      expect((await claim(stack.publicApp, token)).status).toBe(401);
      expect((await tokenRow(row.id))?.lastUsedAt).toBeNull();
    });

    it("refuses a token of a disabled account, even when the token itself was never revoked", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      await database.db
        .update(userProfiles)
        .set({ disabledAt: new Date() })
        .where(eq(userProfiles.userId, userId));
      expect((await claim(stack.publicApp, token)).status).toBe(401);
    });

    it("refuses a token issued under an older auth epoch, even when it was never revoked", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      await database.db.update(userProfiles).set({ authEpoch: 7 }).where(eq(userProfiles.userId, userId));
      expect((await claim(stack.publicApp, token)).status).toBe(401);
    });

    it("ends every token at a recovery", async () => {
      const { userId, browser, authenticator } = await signedIn();
      const { token, id } = (await createToken(browser, authenticator)).body;
      await complete(userId, "2026-03-02");
      const link = await hostRecoveryLink(database.db, testConfig(), userId);
      if (!link.ok) throw new Error("no recovery link");
      const recovered = await redeemLink(stack.browser(), link.url);
      expect(recovered.status).toBe(200);
      expect((await claim(stack.publicApp, token)).status).toBe(401);
      expect((await tokenRow(id))?.revokedAt).toBeInstanceOf(Date);
      expect((await dayRow(userId, "2026-03-02"))?.healthClaimedAt).toBeNull();
      const again = stack.browser();
      expect((await signIn(again, recovered.authenticator)).status).toBe(200);
      expect((await again.json("/api/account/health-tokens")).body).toEqual({ health_tokens: [] });
    });

    it.each(["host", "admin"] as const)(
      "ends every token at a suspension by the %s, and enabling does not revive it",
      async (by) => {
        const { userId } = await member();
        const { token, row } = await issueToken(userId);
        const admin = await seedUser(database.db, { role: "admin", name: "Admin" });
        const actor =
          by === "host"
            ? ("host" as const)
            : {
                id: admin.userId,
                sessionId: "s",
                displayName: "Admin",
                timeZone: "Europe/London",
                role: "admin" as const,
                authEpoch: 0,
              };
        expect(await disableUser(database.db, actor, userId)).toBe("disabled");
        expect((await claim(stack.publicApp, token)).status).toBe(401);
        expect((await tokenRow(row.id))?.revokedAt).toBeInstanceOf(Date);
        expect(await enableUser(database.db, actor, userId)).toBe("enabled");
        expect((await claim(stack.publicApp, token)).status).toBe(401);
      },
    );

    it("returns only the token owner's days", async () => {
      const alice = await member();
      const bob = await member();
      await logBread(alice.userId, "2026-04-01", 100);
      await complete(alice.userId, "2026-04-01");
      await logBread(bob.userId, "2026-03-01", 50);
      await complete(bob.userId, "2026-03-01");
      const { token } = await issueToken(alice.userId);
      const first = await claim(stack.publicApp, token);
      expect(first.body.day).toMatchObject({ date: "2026-04-01", energy_kcal: 238 });
      expect((await claim(stack.publicApp, token)).body).toEqual({ day: null });
      expect((await dayRow(bob.userId, "2026-03-01"))?.healthClaimedAt).toBeNull();
    });

    it("answers a request without browser headers, cross-site headers, or JSON as the API rules say", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      const crossSite = await claim(
        stack.publicApp,
        token,
        {},
        {
          headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
        },
      );
      expect(crossSite.status).toBe(200);
      expect(crossSite.headers.get("cache-control")).toBe("no-store");
      const text = await claim(stack.publicApp, token, "{}", { headers: { "content-type": "text/plain" } });
      expect(text.status).toBe(415);
      expect((await claim(stack.publicApp, token, "{not json")).status).toBe(400);
      expect((await claim(stack.publicApp, token, "")).status).toBe(400);
      expect((await claim(stack.publicApp, token, { days: 3 })).status).toBe(400);
    });

    it("claims a real day for {} and for the runbook's {test: false}", async () => {
      const { userId } = await member();
      await complete(userId, "2026-03-04");
      await complete(userId, "2026-03-05");
      const { token } = await issueToken(userId);
      expect((await claim(stack.publicApp, token, {})).body.day.date).toBe("2026-03-04");
      expect((await claim(stack.publicApp, token, { test: false })).body.day.date).toBe("2026-03-05");
    });

    it("is reachable on both listeners", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      expect((await claim(stack.publicApp, token)).status).toBe(200);
      expect((await claim(stack.adminApp, token)).status).toBe(200);
    });
  });

  describe("fetch-metadata exemption", () => {
    it("still guards the session routes of the Health export", async () => {
      const { userId, browser } = await signedIn();
      await complete(userId, "2026-03-03");
      const { token } = await issueToken(userId);
      expect((await claim(stack.publicApp, token)).body.day.date).toBe("2026-03-03");
      const cookie = [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
      for (const path of [
        "/api/diary/days/2026-03-03/health-resend",
        "/api/account/health-tokens/x/revoke",
      ]) {
        const res = await stack.publicApp.request(
          path,
          {
            method: "POST",
            headers: { "content-type": "application/json", "sec-fetch-site": "cross-site", cookie },
            body: "{}",
          },
          { incoming: { socket: { remoteAddress: browser.ip } } },
        );
        expect(res.status, path).toBe(403);
      }
      expect((await dayRow(userId, "2026-03-03"))?.healthClaimedAt).toBeInstanceOf(Date);
    });
  });

  describe("rate limits", () => {
    it("limits requests without a live token per IP, and never locks a live token out of that IP", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      const ip = nextIp();
      for (let attempt = 0; attempt < HEALTH_CLAIM_LIMITS.unauthenticated.limit; attempt += 1) {
        expect((await claim(stack.publicApp, randomBytes(32).toString("base64url"), {}, { ip })).status).toBe(
          401,
        );
      }
      const limited = await claim(stack.publicApp, "abc", {}, { ip });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await claim(stack.publicApp, token, {}, { ip })).status).toBe(200);
      expect((await claim(stack.publicApp, randomBytes(32).toString("base64url"), {}, { ip })).status).toBe(
        429,
      );
    });

    it("counts a revoked token against the IP, not as an accepted request", async () => {
      const { userId } = await member();
      const { token, row } = await issueToken(userId);
      await database.db
        .update(healthTokens)
        .set({ revokedAt: new Date() })
        .where(eq(healthTokens.id, row.id));
      const ip = nextIp();
      for (let attempt = 0; attempt < HEALTH_CLAIM_LIMITS.unauthenticated.limit; attempt += 1) {
        expect((await claim(stack.publicApp, token, {}, { ip })).status).toBe(401);
      }
      expect((await claim(stack.publicApp, token, {}, { ip })).status).toBe(429);
    });

    it("does not count requests refused for authentication against the token's quota", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      await database.db
        .update(userProfiles)
        .set({ disabledAt: new Date() })
        .where(eq(userProfiles.userId, userId));
      for (let attempt = 0; attempt < HEALTH_CLAIM_LIMITS.token.limit; attempt += 1) {
        expect((await claim(stack.publicApp, token, { test: true })).status).toBe(401);
      }
      await database.db.update(userProfiles).set({ disabledAt: null }).where(eq(userProfiles.userId, userId));
      expect((await claim(stack.publicApp, token, { test: true })).status).toBe(200);
    });

    it("does not count a refused body against the token's quota", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await claim(stack.publicApp, token, "{not json")).status).toBe(400);
      }
      for (let attempt = 0; attempt < HEALTH_CLAIM_LIMITS.token.limit; attempt += 1) {
        expect((await claim(stack.publicApp, token, { test: true })).status).toBe(200);
      }
      expect((await claim(stack.publicApp, token, { test: true })).status).toBe(429);
    });

    it("does not count accepted requests against the IP", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      const ip = nextIp();
      for (let attempt = 0; attempt <= HEALTH_CLAIM_LIMITS.unauthenticated.limit + 2; attempt += 1) {
        expect((await claim(stack.publicApp, token, {}, { ip })).status).toBe(200);
      }
    });

    it("limits accepted requests per token", async () => {
      const { userId } = await member();
      const { token } = await issueToken(userId);
      const other = await issueToken(userId);
      for (let attempt = 0; attempt < HEALTH_CLAIM_LIMITS.token.limit; attempt += 1) {
        expect((await claim(stack.publicApp, token, { test: true })).status).toBe(200);
      }
      expect((await claim(stack.publicApp, token, { test: true })).status).toBe(429);
      expect((await claim(stack.publicApp, other.token, { test: true })).status).toBe(200);
    });
  });

  describe("eligibility", () => {
    // 10:00 in London on 20 October 2026: today is the 20th.
    const NOW = new Date("2026-10-20T09:00:00Z");
    const claimAt = async (row: Awaited<ReturnType<typeof issueToken>>["row"]) => {
      const outcome = await claimHealthDay(database.db, row, { test: false, now: () => NOW });
      if (outcome.status !== "ok") throw new Error("claim refused");
      return outcome.day;
    };

    it("never claims today, even when it is completed", async () => {
      const { userId } = await member();
      await logBread(userId, "2026-10-20");
      await complete(userId, "2026-10-20");
      expect(await claimAt((await issueToken(userId)).row)).toBeNull();
    });

    it("claims yesterday once it is completed, and not before", async () => {
      const { userId } = await member();
      await logBread(userId, "2026-10-19");
      const { row } = await issueToken(userId);
      expect(await claimAt(row)).toBeNull();
      await complete(userId, "2026-10-19");
      expect(await claimAt(row)).toMatchObject({ date: "2026-10-19" });
    });

    it("claims an uncompleted day with entries once it is 2 days old", async () => {
      const { userId } = await member();
      await logBread(userId, "2026-10-18");
      expect(await claimAt((await issueToken(userId)).row)).toMatchObject({ date: "2026-10-18" });
    });

    it("never claims an uncompleted day without live entries", async () => {
      const { userId } = await member();
      await setDay(userId, "2026-10-10", { exercise_kcal: 300 });
      const deleted = await logBread(userId, "2026-10-11");
      const removed = await diary(userId).deleteEntries({
        idempotency_key: idempotencyKey(),
        entry_ids: [deleted],
      });
      expect(removed.ok).toBe(true);
      expect(await claimAt((await issueToken(userId)).row)).toBeNull();
    });

    it("exports zeros for a completed day with no entries", async () => {
      const { userId } = await member();
      await complete(userId, "2026-10-12");
      expect(await claimAt((await issueToken(userId)).row)).toEqual({
        date: "2026-10-12",
        at: "2026-10-12T12:00:00+01:00",
        energy_kcal: 0,
        protein_g: 0,
        carbohydrate_g: 0,
        fat_g: 0,
      });
    });

    it("never claims a day before the token's start date", async () => {
      const { userId } = await member();
      await complete(userId, "2026-10-14");
      await logBread(userId, "2026-10-13");
      const { row } = await issueToken(userId, "2026-10-15");
      expect(await claimAt(row)).toBeNull();
      await complete(userId, "2026-10-15");
      expect(await claimAt(row)).toMatchObject({ date: "2026-10-15" });
    });

    it("claims one day per call, the oldest first, and never a claimed day again", async () => {
      const { userId } = await member();
      await complete(userId, "2026-10-09");
      await logBread(userId, "2026-10-05");
      await complete(userId, "2026-10-07");
      const first = await issueToken(userId);
      const second = await issueToken(userId);
      expect((await claimAt(first.row))?.date).toBe("2026-10-05");
      expect((await claimAt(second.row))?.date).toBe("2026-10-07");
      expect((await claimAt(first.row))?.date).toBe("2026-10-09");
      expect(await claimAt(second.row)).toBeNull();
      expect(await claimAt(first.row)).toBeNull();
    });
  });

  describe("values", () => {
    it("sums at full precision, rounds to 0.1, and leaves out exercise", async () => {
      const { userId } = await member();
      // 33 g of bread twice: 157.08 kcal, 7.524 g protein, 25.146 g carbohydrate, 2.112 g fat.
      await logBread(userId, "2026-05-01", 33);
      await logBread(userId, "2026-05-01", 33);
      await setDay(userId, "2026-05-01", { exercise_kcal: 500 });
      await complete(userId, "2026-05-01");
      const { token } = await issueToken(userId);
      const res = await claim(stack.publicApp, token);
      expect(res.body).toEqual({
        day: {
          date: "2026-05-01",
          at: "2026-05-01T12:00:00+01:00",
          energy_kcal: 157.1,
          protein_g: 7.5,
          carbohydrate_g: 25.1,
          fat_g: 2.1,
        },
      });
      const record = await dayRow(userId, "2026-05-01");
      expect(record?.healthTotals).toEqual({
        energy_kcal: 157.1,
        protein_g: 7.5,
        carbohydrate_g: 25.1,
        fat_g: 2.1,
      });
      expect(record?.healthAt?.toISOString()).toBe("2026-05-01T11:00:00.000Z");
      expect(record?.healthClaimedAt).toBeInstanceOf(Date);
    });

    it("gives null for a nutrient no entry knows, and the known part otherwise", async () => {
      const { userId } = await member();
      await quickAdd(userId, "2026-05-02", 120);
      await complete(userId, "2026-05-02");
      await quickAdd(userId, "2026-05-03", 120);
      await logBread(userId, "2026-05-03", 100);
      await complete(userId, "2026-05-03");
      const { token } = await issueToken(userId);
      expect((await claim(stack.publicApp, token)).body.day).toEqual({
        date: "2026-05-02",
        at: "2026-05-02T12:00:00+01:00",
        energy_kcal: 120,
        protein_g: null,
        carbohydrate_g: null,
        fat_g: null,
      });
      expect((await claim(stack.publicApp, token)).body.day).toMatchObject({
        energy_kcal: 358,
        protein_g: 11.4,
        carbohydrate_g: 38.1,
        fat_g: 3.2,
      });
      expect((await dayRow(userId, "2026-05-02"))?.healthTotals).toEqual({
        energy_kcal: 120,
        protein_g: null,
        carbohydrate_g: null,
        fat_g: null,
      });
    });

    it("sets noon with each date's offset across the end of summer time in Europe/Dublin", async () => {
      const { userId } = await member("Europe/Dublin");
      await complete(userId, "2026-10-24");
      await complete(userId, "2026-10-25");
      const { token } = await issueToken(userId);
      expect((await claim(stack.publicApp, token)).body.day.at).toBe("2026-10-24T12:00:00+01:00");
      expect((await claim(stack.publicApp, token)).body.day.at).toBe("2026-10-25T12:00:00+00:00");
      expect((await dayRow(userId, "2026-10-24"))?.healthAt?.toISOString()).toBe("2026-10-24T11:00:00.000Z");
      expect((await dayRow(userId, "2026-10-25"))?.healthAt?.toISOString()).toBe("2026-10-25T12:00:00.000Z");
    });
  });

  describe("test mode", () => {
    it("returns today's fixed sample and changes nothing", async () => {
      const { userId } = await member("Europe/Dublin");
      await complete(userId, "2026-06-01");
      const { token, row } = await issueToken(userId);
      const before = await database.db.select().from(dayRecords).where(eq(dayRecords.userId, userId));
      const res = await claim(stack.publicApp, token, { test: true });
      const today = localDate(new Date(), "Europe/Dublin");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        day: {
          date: today,
          at: expect.stringMatching(new RegExp(`^${today}T12:00:00[+-]\\d{2}:\\d{2}$`)),
          energy_kcal: 1,
          protein_g: 2,
          carbohydrate_g: 3,
          fat_g: 4,
        },
      });
      expect(await database.db.select().from(dayRecords).where(eq(dayRecords.userId, userId))).toEqual(
        before,
      );
      expect(await tokenRow(row.id)).toEqual(row);
      expect((await claim(stack.publicApp, token)).body.day.date).toBe("2026-06-01");
    });

    it("still needs a live token", async () => {
      const { userId } = await member();
      const { token, row } = await issueToken(userId);
      await database.db
        .update(healthTokens)
        .set({ revokedAt: new Date() })
        .where(eq(healthTokens.id, row.id));
      expect((await claim(stack.publicApp, token, { test: true })).status).toBe(401);
    });
  });

  describe("last use", () => {
    it("records accepted claims, an empty one included", async () => {
      const { userId } = await member();
      const { token, row } = await issueToken(userId);
      expect(row.lastUsedAt).toBeNull();
      expect((await claim(stack.publicApp, token)).body).toEqual({ day: null });
      expect((await tokenRow(row.id))?.lastUsedAt).toBeInstanceOf(Date);
    });
  });

  describe("send again", () => {
    it("clears one claimed day of the caller, with an audit event, so the next claim hands it out again", async () => {
      const { userId, browser } = await signedIn();
      await logBread(userId, "2026-07-01", 100);
      await complete(userId, "2026-07-01");
      const { token } = await issueToken(userId);
      expect((await claim(stack.publicApp, token)).body.day.energy_kcal).toBe(238);
      await logBread(userId, "2026-07-01", 50);

      const res = await browser.json("/api/diary/days/2026-07-01/health-resend", {});
      expect(res).toEqual({ status: 200, body: { date: "2026-07-01", cleared: true } });
      const record = await dayRow(userId, "2026-07-01");
      expect(record).toMatchObject({ healthClaimedAt: null, healthTotals: null, healthAt: null });
      expect(record?.completedAt).toBeInstanceOf(Date);
      const events = await database.db
        .select({ meta: auditEvents.meta })
        .from(auditEvents)
        .where(and(eq(auditEvents.userId, userId), eq(auditEvents.kind, "health.claim_cleared")));
      expect(events).toEqual([{ meta: { date: "2026-07-01" } }]);
      expect((await claim(stack.publicApp, token)).body.day).toMatchObject({
        date: "2026-07-01",
        energy_kcal: 357,
      });
    });

    it("refuses a day that is not claimed, and never touches another user's day", async () => {
      const owner = await member();
      const { userId, browser } = await signedIn();
      await complete(owner.userId, "2026-07-02");
      const { token } = await issueToken(owner.userId);
      expect((await claim(stack.publicApp, token)).body.day.date).toBe("2026-07-02");
      expect(await browser.json("/api/diary/days/2026-07-02/health-resend", {})).toEqual({
        status: 409,
        body: { error: "not_claimed" },
      });
      expect((await dayRow(owner.userId, "2026-07-02"))?.healthClaimedAt).toBeInstanceOf(Date);
      expect((await dayRow(userId, "2026-07-02"))?.healthClaimedAt ?? null).toBeNull();
      expect((await browser.json("/api/diary/days/2026-07-32/health-resend", {})).status).toBe(400);
      expect((await stack.browser().json("/api/diary/days/2026-07-02/health-resend", {})).status).toBe(401);
    });

    it("refuses a day that no live token would hand out again, and says so in the day view", async () => {
      const { userId, browser } = await signedIn();
      await complete(userId, "2026-07-03");
      const old = await issueToken(userId, "2026-01-01");
      expect((await claim(stack.publicApp, old.token)).body.day.date).toBe("2026-07-03");
      // The phone is replaced: the old token goes, and the new one starts after the day.
      await database.db
        .update(healthTokens)
        .set({ revokedAt: new Date() })
        .where(eq(healthTokens.id, old.row.id));
      await issueToken(userId, "2026-07-04");
      const health = async () => (await browser.json("/api/diary/days/2026-07-03")).body.health;
      expect(await health()).toMatchObject({ has_live_token: true, resendable: false });

      const refused = await browser.json("/api/diary/days/2026-07-03/health-resend", {});
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe("no_covering_token");
      expect((await dayRow(userId, "2026-07-03"))?.healthClaimedAt).toBeInstanceOf(Date);

      // A token that starts on the day covers it.
      await issueToken(userId, "2026-07-03");
      expect(await health()).toMatchObject({ resendable: true });
      expect((await browser.json("/api/diary/days/2026-07-03/health-resend", {})).status).toBe(200);
    });

    it("refuses when the user has no live token at all", async () => {
      const { userId, browser } = await signedIn();
      await complete(userId, "2026-07-05");
      const { token, row } = await issueToken(userId);
      expect((await claim(stack.publicApp, token)).body.day.date).toBe("2026-07-05");
      await database.db
        .update(healthTokens)
        .set({ revokedAt: new Date() })
        .where(eq(healthTokens.id, row.id));
      expect((await browser.json("/api/diary/days/2026-07-05/health-resend", {})).body.error).toBe(
        "no_covering_token",
      );
    });
  });

  describe("day view status", () => {
    it("shows the claim time, whether the values changed since, and whether a live token exists", async () => {
      const { userId, browser, authenticator } = await signedIn();
      const date = "2026-08-01";
      const entry = await logBread(userId, date, 100);
      await complete(userId, date);
      const day = async () => (await browser.json(`/api/diary/days/${date}`)).body;
      expect((await day()).health).toEqual({
        claimed_at: null,
        changed_since_claim: false,
        has_live_token: false,
        resendable: false,
      });

      const { token, id } = (
        await createToken(browser, authenticator, { label: "iPhone", start_date: "2026-01-01" })
      ).body;
      expect((await day()).health).toEqual({
        claimed_at: null,
        changed_since_claim: false,
        has_live_token: true,
        resendable: false,
      });
      expect((await claim(stack.publicApp, token)).body.day.date).toBe(date);
      const claimedAt = (await dayRow(userId, date))?.healthClaimedAt?.toISOString();
      expect((await day()).health).toEqual({
        claimed_at: claimedAt,
        changed_since_claim: false,
        has_live_token: true,
        resendable: true,
      });

      // Exercise is not exported, and 0.01 g of bread moves no value at 0.1.
      await setDay(userId, date, { exercise_kcal: 200 });
      const crumb = await logBread(userId, date, 0.01);
      expect((await day()).health.changed_since_claim).toBe(false);
      await diary(userId).deleteEntries({ idempotency_key: idempotencyKey(), entry_ids: [crumb] });

      // 0.1 g of bread moves energy from 238 to 238.2 kcal: a change at 0.1, though the day view
      // still shows 238.
      const slice = await logBread(userId, date, 0.1);
      expect((await day()).totals.nutrients.energy_kcal).toEqual({ kind: "complete", value: 238 });
      expect((await day()).health.changed_since_claim).toBe(true);
      await diary(userId).deleteEntries({ idempotency_key: idempotencyKey(), entry_ids: [slice] });

      const extra = await logBread(userId, date, 10);
      expect((await day()).health.changed_since_claim).toBe(true);
      await diary(userId).deleteEntries({ idempotency_key: idempotencyKey(), entry_ids: [extra] });
      expect((await day()).health.changed_since_claim).toBe(false);
      await diary(userId).deleteEntries({ idempotency_key: idempotencyKey(), entry_ids: [entry] });
      expect((await day()).health.changed_since_claim).toBe(true);

      await browser.json(`/api/account/health-tokens/${id}/revoke`, {});
      expect((await day()).health).toMatchObject({
        claimed_at: claimedAt,
        has_live_token: false,
        resendable: false,
      });
    });

    it("leaves get_day without the Health status", async () => {
      const { userId } = await member();
      const result = await readDay(
        { db: database.db, scope: scopeOf(userId), timeZone: "Europe/London", now: () => new Date() },
        { date: "2026-08-02" },
      );
      expect(result.ok && Object.keys(result.value)).not.toContain("health");
    });
  });
});
