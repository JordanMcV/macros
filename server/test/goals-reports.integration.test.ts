import { randomUUID } from "node:crypto";
import { getSummary } from "@macros/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { foods, user } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import { goalService } from "../src/goals/service.ts";
import { reportService } from "../src/reports/service.ts";
import type { UserScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

let keyCounter = 0;
const key = () => `goal-key-${String(++keyCounter).padStart(6, "0")}`;

function ok<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

// "Today" comes from the database clock, so these tests use dates well in the past.
describe.skipIf(!testDatabaseKind)(`goals and reports (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const ids = { food: "", unknownEnergy: "" };
  const zone = "Europe/Dublin";

  const newUser = async () => {
    const scope: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
    await database.db
      .insert(user)
      .values({ id: scope.userId, name: "User", email: `${scope.userId}@users.macros.invalid` });
    const deps = { db: database.db, scope, timeZone: zone };
    return {
      goals: goalService(deps),
      reports: reportService(deps),
      diary: diaryService({ ...deps, now: () => new Date() }),
    };
  };

  // The test food has 100 kcal per 100 g, so grams equal kcal.
  const eat = (
    diary: Awaited<ReturnType<typeof newUser>>["diary"],
    date: string,
    kcal: number,
    unknown = false,
  ) =>
    diary
      .logFoods({
        idempotency_key: key(),
        date,
        meal: "lunch",
        items: [{ food_id: unknown ? ids.unknownEnergy : ids.food, grams: kcal }],
      })
      .then(ok);

  beforeAll(async () => {
    database = await startTestDatabase();
    const synced = (name: string, energyKcal: number | null) => ({
      kind: "synced" as const,
      source: "off" as const,
      sourceId: randomUUID(),
      sourceRevision: "1",
      normaliserVersion: 1,
      name,
      basis: "mass" as const,
      energyKcal,
      proteinG: 10,
      visibility: "public" as const,
      searchText: name.toLowerCase(),
    });
    const [food] = await database.db.insert(foods).values(synced("Test food", 100)).returning();
    const [unknown] = await database.db.insert(foods).values(synced("Mystery food", null)).returning();
    ids.food = food?.id ?? "";
    ids.unknownEnergy = unknown?.id ?? "";
  }, 120_000);
  afterAll(() => database?.close());

  describe("goals", () => {
    it("has no current goal before the first one", async () => {
      const { goals } = await newUser();
      const read = await goals.get();
      expect(read).toMatchObject({ current: null, history: [] });
      expect(read.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("sets goals, keeps history newest first, and replaces a date's row whole", async () => {
      const { goals } = await newUser();
      ok(
        await goals.set({
          idempotency_key: key(),
          effective_from: "2026-01-01",
          energy_kcal: 2200,
          protein_g: 150,
        }),
      );
      const set = ok(
        await goals.set({
          idempotency_key: key(),
          effective_from: "2026-03-01",
          energy_kcal: 2000,
          protein_g: 140,
          fat_g: 70,
        }),
      );
      expect(set.current).toEqual({
        effective_from: "2026-03-01",
        energy_kcal: 2000,
        protein_g: 140,
        carbohydrate_g: null,
        fat_g: 70,
      });
      expect(set.history.map((row) => row.effective_from)).toEqual(["2026-03-01", "2026-01-01"]);
      const replaced = ok(
        await goals.set({ idempotency_key: key(), effective_from: "2026-03-01", energy_kcal: 1900 }),
      );
      expect(replaced.current).toEqual({
        effective_from: "2026-03-01",
        energy_kcal: 1900,
        protein_g: null,
        carbohydrate_g: null,
        fat_g: null,
      });
    });

    it.each([
      ["a date after today", { effective_from: "2099-01-01", energy_kcal: 2000 }],
      ["energy over 10,000 kcal", { effective_from: "2026-01-01", energy_kcal: 10_001 }],
      ["negative energy", { effective_from: "2026-01-01", energy_kcal: -1 }],
      ["a macro over 2,000 g", { effective_from: "2026-01-01", energy_kcal: 2000, protein_g: 2001 }],
      ["no energy", { effective_from: "2026-01-01" }],
      ["an invalid date", { effective_from: "2026-02-30", energy_kcal: 2000 }],
    ])("refuses %s", async (_label, values) => {
      const { goals } = await newUser();
      expect(await goals.set({ idempotency_key: key(), ...values } as never)).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      });
      expect((await goals.get()).history).toEqual([]);
    });

    it("replays the same request and refuses a reused key", async () => {
      const { goals } = await newUser();
      const request = { idempotency_key: key(), effective_from: "2026-02-01", energy_kcal: 2100 };
      const first = ok(await goals.set(request));
      expect(ok(await goals.set(request))).toEqual(first);
      expect(await goals.set({ ...request, energy_kcal: 1800 })).toMatchObject({
        ok: false,
        error: { code: "idempotency_conflict" },
      });
    });

    it("counts the logged days a backdated goal restates", async () => {
      const { goals, diary } = await newUser();
      await eat(diary, "2026-09-05", 500);
      await eat(diary, "2026-09-05", 300);
      await eat(diary, "2026-09-06", 400);
      ok(await diary.setDay({ idempotency_key: key(), date: "2026-09-10", completed: true }));
      const deleted = await eat(diary, "2026-09-12", 200);
      ok(
        await diary.deleteEntries({
          idempotency_key: key(),
          entry_ids: deleted.items.map((item) => item.entry_id),
        }),
      );
      ok(await diary.setDay({ idempotency_key: key(), date: "2026-09-14", water_ml: 500 }));
      expect(await goals.impact("2026-09-01")).toEqual({
        ok: true,
        value: { effective_from: "2026-09-01", logged_days: 3 },
      });
      expect(ok(await goals.impact("2026-09-06")).logged_days).toBe(2);
      expect(ok(await goals.impact("2099-01-01")).logged_days).toBe(0);
      expect(await goals.impact("2026-9-1")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    });
  });

  describe("reports", () => {
    const report = async () => {
      const { goals, reports, diary } = await newUser();
      ok(
        await goals.set({
          idempotency_key: key(),
          effective_from: "2026-08-01",
          energy_kcal: 2000,
          protein_g: 100,
        }),
      );
      await eat(diary, "2026-08-02", 1900);
      await eat(diary, "2026-08-03", 2100);
      ok(await diary.setDay({ idempotency_key: key(), date: "2026-08-03", exercise_kcal: 200 }));
      await eat(diary, "2026-08-04", 2001);
      await eat(diary, "2026-08-05", 1500);
      await eat(diary, "2026-08-05", 100, true);
      await eat(diary, "2026-08-06", 2100);
      await eat(diary, "2026-08-06", 100, true);
      ok(await diary.setDay({ idempotency_key: key(), date: "2026-08-08", completed: true }));
      return { goals, reports };
    };

    it("labels each day with the same rules the stats count", async () => {
      const { reports } = await report();
      const result = ok(await reports.summary({ from: "2026-07-31", to: "2026-08-08" }));
      expect(getSummary.outputSchema.safeParse(result).success).toBe(true);
      expect(result.days.map((day) => [day.date, day.adherence])).toEqual([
        ["2026-07-31", "not_logged"],
        ["2026-08-01", "not_logged"],
        ["2026-08-02", "within"],
        ["2026-08-03", "within"],
        ["2026-08-04", "over"],
        ["2026-08-05", "indeterminate"],
        ["2026-08-06", "over"],
        ["2026-08-07", "not_logged"],
        ["2026-08-08", "within"],
      ]);
      expect(result.stats).toMatchObject({
        days: 9,
        logged_days: 6,
        completed_days: 1,
        adherence: {
          days_with_goal: 6,
          days_within_goal: 3,
          days_over_goal: 2,
          days_indeterminate: 1,
          percent: 60,
        },
      });
      expect(result.days[5]).toMatchObject({
        logged: true,
        totals: {
          entries: 2,
          nutrients: { energy_kcal: { kind: "at_least", value: 1500, unknown_entries: 1 } },
        },
      });
      expect(result.goal).toEqual({
        effective_from: "2026-08-01",
        energy_kcal: 2000,
        protein_g: 100,
        carbohydrate_g: null,
        fat_g: null,
      });
      expect(result.time_zone).toBe(zone);
    });

    it("adds exercise to the energy allowance only", async () => {
      const { reports } = await report();
      const day = ok(await reports.summary({ from: "2026-08-03", to: "2026-08-03" })).days[0];
      expect(day).toMatchObject({
        exercise_kcal: 200,
        adherence: "within",
        goal: { energy_kcal: 2000, protein_g: 100 },
      });
    });

    it("has no goal before the first one", async () => {
      const { reports } = await report();
      const day = ok(await reports.summary({ from: "2026-07-30", to: "2026-07-30" })).days[0];
      expect(day).toMatchObject({ goal: null, adherence: "not_logged" });
      expect(ok(await reports.summary({ from: "2026-07-30", to: "2026-07-30" })).goal).toBeNull();
    });

    it("restates past days when a goal is backdated", async () => {
      const { goals, reports } = await report();
      ok(await goals.set({ idempotency_key: key(), effective_from: "2026-08-04", energy_kcal: 2500 }));
      const result = ok(await reports.summary({ from: "2026-08-02", to: "2026-08-08" }));
      expect(result.days.map((day) => [day.date, day.goal?.energy_kcal, day.adherence])).toEqual([
        ["2026-08-02", 2000, "within"],
        ["2026-08-03", 2000, "within"],
        ["2026-08-04", 2500, "within"],
        ["2026-08-05", 2500, "indeterminate"],
        ["2026-08-06", 2500, "indeterminate"],
        ["2026-08-07", 2500, "not_logged"],
        ["2026-08-08", 2500, "within"],
      ]);
      expect(result.stats.adherence).toMatchObject({
        days_within_goal: 4,
        days_over_goal: 0,
        days_indeterminate: 2,
      });
      expect(result.goal?.energy_kcal).toBe(2500);
    });

    it("resolves today and yesterday, and refuses bad ranges", async () => {
      const { reports } = await newUser();
      const recent = ok(await reports.summary({ from: "yesterday", to: "today" }));
      expect(recent.stats.days).toBe(2);
      expect(recent.days.every((day) => day.adherence === "not_logged")).toBe(true);
      for (const range of [
        { from: "2026-08-08", to: "2026-08-01" },
        { from: "2025-01-01", to: "2026-08-01" },
        { from: "2026-08-01", to: "tomorrow" },
      ]) {
        expect(await reports.summary(range)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      }
    });
  });
});
