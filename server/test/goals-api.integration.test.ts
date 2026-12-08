import { addDays, localDate } from "@macros/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contract, matches } from "../../web/src/test/contract.ts";
import { diaryService } from "../src/diary/service.ts";
import { webScope } from "../src/repository/index.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

let keys = 0;
const key = () => `goals-api-${String(++keys).padStart(6, "0")}`;

// The goal routes of web/src/api/diary-contract.ts, through the real public app. seedUser gives each
// user the Europe/London profile time zone, which decides "today".
describe.skipIf(!testDatabaseKind)(`goal API (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let alice: { userId: string; browser: TestBrowser };
  let bob: { userId: string; browser: TestBrowser };
  const today = () => localDate(new Date(), "Europe/London");
  const goal = (effectiveFrom: string, energy = 2200) => ({
    idempotency_key: key(),
    effective_from: effectiveFrom,
    energy_kcal: energy,
    protein_g: 160,
    carbohydrate_g: null,
    fat_g: 70,
  });

  async function signedIn(name: string) {
    const { userId, authenticator } = await seedUser(database.db, { name });
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return { userId, browser };
  }

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db);
    alice = await signedIn("Alice");
    bob = await signedIn("Bob");
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  it("answers 401 on every goal route without a session", async () => {
    const anonymous = stack.browser();
    expect((await anonymous.json("/api/goals")).status).toBe(401);
    expect((await anonymous.json(`/api/goals/impact?effective_from=${today()}`)).status).toBe(401);
    expect((await anonymous.json("/api/goals", goal(today()))).status).toBe(401);
  });

  it("has no goal before the first one", async () => {
    const goals = matches(contract.goals, await alice.browser.json("/api/goals"));
    expect(goals).toEqual({ today: today(), current: null, history: [] });
  });

  it("sets a goal from today, once per idempotency key", async () => {
    const body = goal(today());
    const first = await alice.browser.json("/api/goals", body);
    expect(first.status).toBe(200);
    const goals = matches(contract.goals, first);
    const row = {
      effective_from: today(),
      energy_kcal: 2200,
      protein_g: 160,
      carbohydrate_g: null,
      fat_g: 70,
    };
    expect(goals).toEqual({ today: today(), current: row, history: [row] });

    expect(await alice.browser.json("/api/goals", body)).toEqual(first);
    const changed = await alice.browser.json("/api/goals", { ...body, energy_kcal: 1800 });
    expect(changed.status).toBe(409);
    expect(matches(contract.error, changed).error).toBe("idempotency_conflict");
  });

  it("counts the logged days a backdated goal restates, then saves it into the history", async () => {
    const diary = diaryService({
      db: database.db,
      scope: webScope({
        id: alice.userId,
        sessionId: "",
        displayName: "",
        timeZone: "Europe/London",
        role: "member",
        authEpoch: 0,
        appTokenId: null,
      }),
      timeZone: "Europe/London",
      now: () => new Date(),
    });
    for (const date of [addDays(today(), -3), addDays(today(), -1)]) {
      const logged = await diary.quickAdd({
        idempotency_key: key(),
        date,
        meal: "lunch",
        label: "Soup",
        energy_kcal: 300,
      });
      expect(logged.ok).toBe(true);
    }

    const from = addDays(today(), -5);
    const impact = matches(
      contract.impact,
      await alice.browser.json(`/api/goals/impact?effective_from=${from}`),
    );
    expect(impact).toEqual({ effective_from: from, logged_days: 2 });

    const goals = matches(contract.goals, await alice.browser.json("/api/goals", goal(from, 2400)));
    expect(goals.current?.effective_from).toBe(today());
    expect(goals.history.map((row) => [row.effective_from, row.energy_kcal])).toEqual([
      [today(), 2200],
      [from, 2400],
    ]);
  });

  it("refuses a goal after today, out-of-range values, and a malformed impact date", async () => {
    for (const body of [
      goal(addDays(today(), 1)),
      { ...goal(today()), energy_kcal: 10_001 },
      { ...goal(today()), protein_g: -1 },
      { ...goal(today()), extra: true },
      { idempotency_key: key(), effective_from: today() },
    ]) {
      const res = await alice.browser.json("/api/goals", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(matches(contract.error, res).error).toBe("invalid_request");
    }
    for (const path of ["/api/goals/impact", "/api/goals/impact?effective_from=2026-02-30"]) {
      const res = await alice.browser.json(path);
      expect(res.status, path).toBe(400);
      expect(matches(contract.error, res).error).toBe("invalid_request");
    }
  });

  it("keeps each user's goals and logged days private", async () => {
    const goals = matches(contract.goals, await bob.browser.json("/api/goals"));
    expect(goals.history).toEqual([]);
    const impact = matches(
      contract.impact,
      await bob.browser.json(`/api/goals/impact?effective_from=${addDays(today(), -5)}`),
    );
    expect(impact.logged_days).toBe(0);
  });

  it("refuses a cross-site save", async () => {
    const cookie = [...bob.browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const res = await stack.publicApp.request("/api/goals", {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site", cookie },
      body: JSON.stringify(goal(today())),
    });
    expect(res.status).toBe(403);
    expect(matches(contract.goals, await bob.browser.json("/api/goals")).history).toEqual([]);
  });
});
