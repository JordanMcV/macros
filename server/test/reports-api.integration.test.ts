import { addDays, localDate } from "@macros/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contract, matches } from "../../web/src/test/contract.ts";
import { diaryService } from "../src/diary/service.ts";
import { goalService } from "../src/goals/service.ts";
import { webScope } from "../src/repository/index.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

let keys = 0;
const key = () => `reports-api-${String(++keys).padStart(6, "0")}`;

// The report route of web/src/api/diary-contract.ts, through the real public app.
describe.skipIf(!testDatabaseKind)(`report API (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let alice: { userId: string; browser: TestBrowser };
  let bob: { userId: string; browser: TestBrowser };
  const today = localDate(new Date(), "Europe/London");
  const from = addDays(today, -6);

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

    const deps = {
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
    };
    const goals = await goalService(deps).set({
      idempotency_key: key(),
      effective_from: from,
      energy_kcal: 2000,
      protein_g: 150,
      carbohydrate_g: 200,
      fat_g: 70,
    });
    expect(goals.ok).toBe(true);
    const diary = diaryService(deps);
    const quick = async (date: string, energy: number) =>
      expect(
        (
          await diary.quickAdd({
            idempotency_key: key(),
            date,
            meal: "dinner",
            label: "Dinner",
            energy_kcal: energy,
            protein_g: 40,
            carbohydrate_g: 100,
            fat_g: 30,
          })
        ).ok,
      ).toBe(true);
    await quick(from, 1800);
    await quick(addDays(from, 1), 2500);
    expect((await diary.setDay({ idempotency_key: key(), date: addDays(from, 2), water_ml: 500 })).ok).toBe(
      true,
    );
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  it("answers 401 without a session", async () => {
    expect((await stack.browser().json(`/api/reports?from=${from}&to=${today}`)).status).toBe(401);
  });

  it("reports each day with its goal and adherence, and the period stats", async () => {
    const report = matches(
      contract.report,
      await alice.browser.json(`/api/reports?from=${from}&to=${today}`),
    );
    expect(report).toMatchObject({ from, to: today, time_zone: "Europe/London" });
    expect(report.days).toHaveLength(7);
    expect(report.days.slice(0, 4).map((day) => [day.logged, day.adherence])).toEqual([
      [true, "within"],
      [true, "over"],
      [false, "not_logged"],
      [false, "not_logged"],
    ]);
    expect(report.days[0]?.goal).toEqual({
      energy_kcal: 2000,
      protein_g: 150,
      carbohydrate_g: 200,
      fat_g: 70,
    });
    expect(report.stats).toMatchObject({
      days: 7,
      logged_days: 2,
      adherence: { days_with_goal: 2, days_within_goal: 1, days_over_goal: 1, days_indeterminate: 0 },
    });
    expect(report.goal?.effective_from).toBe(from);
    // Entries on two days in a row, then nothing since.
    expect(report.streak).toEqual({ current: 0, longest: 2 });
  });

  it("counts the streak up to today, even for a range that leaves those days out", async () => {
    const day = await alice.browser.json(`/api/reports?from=${from}&to=${from}`);
    expect(matches(contract.report, day).streak).toEqual({ current: 0, longest: 2 });
  });

  it("refuses missing, malformed, reversed, and over-long ranges", async () => {
    for (const path of [
      "/api/reports",
      `/api/reports?from=${from}`,
      `/api/reports?from=2026-02-30&to=${today}`,
      `/api/reports?from=${today}&to=${from}`,
      `/api/reports?from=${addDays(today, -366)}&to=${today}`,
    ]) {
      const res = await alice.browser.json(path);
      expect(res.status, path).toBe(400);
      expect(matches(contract.error, res).error).toBe("invalid_request");
    }
  });

  it("reports the last supported day, and refuses year 0000", async () => {
    const last = await alice.browser.json("/api/reports?from=9999-12-31&to=9999-12-31");
    expect(matches(contract.report, last).days.map((day) => day.date)).toEqual(["9999-12-31"]);
    const zero = await alice.browser.json(`/api/reports?from=0000-12-31&to=0001-01-02`);
    expect(zero.status).toBe(400);
    expect(matches(contract.error, zero).error).toBe("invalid_request");
  });

  it("accepts a full year of 366 days", async () => {
    const res = await alice.browser.json(`/api/reports?from=${addDays(today, -365)}&to=${today}`);
    expect(matches(contract.report, res).days).toHaveLength(366);
  });

  it("keeps each user's diary and goals out of another user's report", async () => {
    const report = matches(contract.report, await bob.browser.json(`/api/reports?from=${from}&to=${today}`));
    expect(report.stats.logged_days).toBe(0);
    expect(report.streak).toEqual({ current: 0, longest: 0 });
    expect(report.goal).toBeNull();
    expect(report.days.every((day) => day.adherence === "not_logged" && day.goal === null)).toBe(true);
  });
});
