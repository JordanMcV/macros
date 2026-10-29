import {
  copyMeal,
  deleteEntries,
  getDay,
  localDate,
  logFoods,
  quickAdd,
  setDay,
  undo,
  updateEntry,
} from "@macros/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import { diaryEntries } from "../src/db/schema.ts";
import { readDay } from "../src/http/diary-read.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedCustomFood, seedFoods } from "./diary-fixtures.ts";
import { fixtureMetadataFetch, seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

// The web's diary API (plan M2, contract web/src/api/diary-contract.ts on m4/web), through the real
// apps. Each write answers with the MCP tool's output.
describe.skipIf(!testDatabaseKind)(`diary HTTP API (${testDatabaseKind})`, () => {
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

  async function signedIn(browser = stack.browser()) {
    const { userId, authenticator } = await seedUser(database.db);
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return { userId, browser };
  }

  async function write<T extends { outputSchema: z.ZodType }>(
    browser: TestBrowser,
    tool: T,
    path: string,
    body: object,
  ): Promise<z.infer<T["outputSchema"]>> {
    const res = await browser.json(`/api/diary/${path}`, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return tool.outputSchema.parse(res.body) as z.infer<T["outputSchema"]>;
  }

  const logBread = (browser: TestBrowser, date = "2026-10-26", key = idempotencyKey()) =>
    write(browser, logFoods, "log-foods", {
      idempotency_key: key,
      date,
      meal: "lunch",
      items: [{ food_id: food.bread, serving_id: food.slice, count: 2 }],
    });

  it("refuses a request without a session", async () => {
    const res = await stack.browser().json("/api/diary/log-foods", { idempotency_key: idempotencyKey() });
    expect(res).toEqual({ status: 401, body: { error: "unauthenticated" } });
  });

  it("logs foods as the web client, in the profile time zone", async () => {
    const { browser } = await signedIn();
    const result = await logBread(browser);
    expect(result).toMatchObject({ date: "2026-10-26", time_zone: "Europe/London" });
    expect(result.items).toEqual([
      expect.objectContaining({ food_label: "Wholemeal bread, Brennans", client: "web", meal: "lunch" }),
    ]);
    expect(result.days[0]?.totals.nutrients.energy_kcal).toEqual({ kind: "complete", value: 190 });
  });

  it('resolves "today" in the profile time zone', async () => {
    const { browser } = await signedIn();
    const before = localDate(new Date(), "Europe/London");
    const result = await logBread(browser, "today");
    expect([before, localDate(new Date(), "Europe/London")]).toContain(result.date);
  });

  it("answers 400 invalid_request with issues, and 415 for a body that is not JSON", async () => {
    const { browser } = await signedIn();
    const res = await browser.json("/api/diary/log-foods", {
      idempotency_key: idempotencyKey(),
      date: "2026-02-30",
      meal: "elevenses",
      items: [],
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_request");
    expect(res.body.message).toContain("date");
    expect(res.body.issues.map((issue: { path: string[] }) => issue.path[0]).sort()).toEqual([
      "date",
      "items",
      "meal",
    ]);
    const form = await browser.fetch("/api/diary/log-foods", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "date=today",
    });
    expect(form.status).toBe(415);
  });

  it("refuses a cross-site write even with a session cookie", async () => {
    const { browser } = await signedIn();
    const res = await stack.publicApp.request("/api/diary/quick-add", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
        cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      },
      body: JSON.stringify({
        idempotency_key: idempotencyKey(),
        date: "2026-10-26",
        meal: "snacks",
        label: "Forged",
        energy_kcal: 1,
      }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "cross_site_request" });
  });

  it("maps quantity errors to 400 with their code", async () => {
    const { browser } = await signedIn();
    const res = await browser.json("/api/diary/log-foods", {
      idempotency_key: idempotencyKey(),
      date: "2026-10-26",
      meal: "lunch",
      items: [{ food_id: food.bread, serving_id: food.cup, count: 1 }],
    });
    expect(res).toMatchObject({ status: 400, body: { error: "unknown_serving" } });
  });

  it("replays the stored result for the same key and body, and refuses the key for another body", async () => {
    const { userId, browser } = await signedIn();
    const key = idempotencyKey();
    const first = await logBread(browser, "2026-10-20", key);
    const again = await logBread(browser, "2026-10-20", key);
    expect(again).toEqual(first);
    const rows = await database.db.select().from(diaryEntries).where(eq(diaryEntries.userId, userId));
    expect(rows).toHaveLength(1);

    const other = await browser.json("/api/diary/log-foods", {
      idempotency_key: key,
      date: "2026-10-21",
      meal: "lunch",
      items: [{ food_id: food.bread, grams: 10 }],
    });
    expect(other).toMatchObject({ status: 409, body: { error: "idempotency_conflict" } });
  });

  it("runs every write and checks each result against the tool schema", async () => {
    const { browser } = await signedIn();
    const logged = await logBread(browser, "2026-10-22");
    const entry = logged.items[0];
    if (!entry) throw new Error("no entry");

    const quick = await write(browser, quickAdd, "quick-add", {
      idempotency_key: idempotencyKey(),
      date: "2026-10-22",
      meal: "snacks",
      label: "Office cake",
      energy_kcal: 300,
    });
    expect(quick.items[0]).toMatchObject({ food_label: "Office cake", food_id: null });

    const updated = await write(browser, updateEntry, "update-entry", {
      idempotency_key: idempotencyKey(),
      entry_id: entry.entry_id,
      version: entry.version,
      quantity: { grams: 100 },
    });
    expect(updated.items[0]?.nutrients.energy_kcal).toBe(238);

    const stale = await browser.json("/api/diary/update-entry", {
      idempotency_key: idempotencyKey(),
      entry_id: entry.entry_id,
      version: entry.version,
      meal: "dinner",
    });
    expect(stale).toMatchObject({
      status: 409,
      body: { error: "version_conflict", current_version: updated.items[0]?.version },
    });

    const copied = await write(browser, copyMeal, "copy-meal", {
      idempotency_key: idempotencyKey(),
      from_date: "2026-10-22",
      to_date: "2026-10-23",
      meal: "lunch",
    });
    expect(copied.items).toHaveLength(1);

    const day = await write(browser, setDay, "set-day", {
      idempotency_key: idempotencyKey(),
      date: "2026-10-22",
      water_ml: 1500,
      completed: true,
    });
    expect(day).toMatchObject({ water_ml: 1500, completed: true });
    const notUndoable = await browser.json("/api/diary/undo", {
      idempotency_key: idempotencyKey(),
      operation_id: day.operation_id,
    });
    expect(notUndoable).toMatchObject({ status: 409, body: { error: "not_undoable" } });

    const deleted = await write(browser, deleteEntries, "delete-entries", {
      idempotency_key: idempotencyKey(),
      entry_ids: [entry.entry_id],
    });
    const undone = await write(browser, undo, "undo", {
      idempotency_key: idempotencyKey(),
      operation_id: deleted.operation_id,
    });
    expect(undone.undone_operation_id).toBe(deleted.operation_id);
    expect(undone.items.map((item) => item.entry_id)).toEqual([entry.entry_id]);
  });

  it("reads a day by meal, with its totals and day details", async () => {
    const { browser } = await signedIn();
    await logBread(browser, "2026-09-10");
    await write(browser, quickAdd, "quick-add", {
      idempotency_key: idempotencyKey(),
      date: "2026-09-10",
      meal: "snacks",
      label: "Apple",
      energy_kcal: 52,
    });
    await write(browser, setDay, "set-day", {
      idempotency_key: idempotencyKey(),
      date: "2026-09-10",
      notes: "Long run",
      exercise_kcal: 400,
      completed: true,
    });
    const res = await browser.json("/api/diary/days/2026-09-10");
    expect(res.status).toBe(200);
    const day = getDay.outputSchema.parse(res.body);
    expect(day).toMatchObject({
      date: "2026-09-10",
      time_zone: "Europe/London",
      goal: null,
      remaining: null,
      notes: "Long run",
      exercise_kcal: 400,
      completed: true,
      edited_after_completion: false,
    });
    expect(day.meals.lunch.entries).toHaveLength(1);
    expect(day.meals.snacks.totals.nutrients.energy_kcal).toEqual({ kind: "complete", value: 52 });
    expect(day.meals.breakfast).toMatchObject({ entries: [], totals: { entries: 0 } });
    expect(day.totals.entries).toBe(2);

    const empty = getDay.outputSchema.parse((await browser.json("/api/diary/days/2026-09-11")).body);
    expect(empty).toMatchObject({ completed: false, notes: null, totals: { entries: 0 } });
    for (const bad of ["2026-02-30", "today-ish", "20260910"]) {
      expect((await browser.json(`/api/diary/days/${bad}`)).body.error, bad).toBe("invalid_request");
    }
  });

  it("lists the month's days with entries or a completion", async () => {
    const { browser } = await signedIn();
    await logBread(browser, "2026-08-03");
    await logBread(browser, "2026-08-03");
    await logBread(browser, "2026-08-31");
    await logBread(browser, "2026-09-01");
    await write(browser, setDay, "set-day", {
      idempotency_key: idempotencyKey(),
      date: "2026-08-15",
      completed: true,
    });
    await write(browser, setDay, "set-day", {
      idempotency_key: idempotencyKey(),
      date: "2026-08-16",
      water_ml: 900,
    });
    const res = await browser.json("/api/diary/calendar?month=2026-08");
    expect(res).toEqual({
      status: 200,
      body: {
        month: "2026-08",
        days: [
          { date: "2026-08-03", entries: 2, completed: false },
          { date: "2026-08-15", entries: 0, completed: true },
          { date: "2026-08-31", entries: 1, completed: false },
        ],
      },
    });
    const december = await browser.json("/api/diary/calendar?month=2025-12");
    expect(december).toEqual({ status: 200, body: { month: "2025-12", days: [] } });
    for (const bad of ["", "?month=2026-13", "?month=2026-8", "?month=2026-08-01", "?month=0000-05"]) {
      expect((await browser.json(`/api/diary/calendar${bad}`)).status, bad).toBe(400);
    }
  });

  it("serves the first and last months that dates support", async () => {
    const { browser } = await signedIn();
    expect(await browser.json("/api/diary/calendar?month=0001-12")).toEqual({
      status: 200,
      body: { month: "0001-12", days: [] },
    });
    expect(await browser.json("/api/diary/calendar?month=9999-12")).toEqual({
      status: 200,
      body: { month: "9999-12", days: [] },
    });
  });

  it("refuses a day in year 0000, which Postgres cannot store", async () => {
    const { browser } = await signedIn();
    const res = await browser.json("/api/diary/days/0000-06-01");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_date");
  });

  it("reads a day from one read-only snapshot, with every total from the same rows", async () => {
    const { browser, userId } = await signedIn();
    await logBread(browser, "2026-09-01");
    const calls: { method: string; config?: unknown }[] = [];
    const db = new Proxy(database.db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push({ method: String(property), config: property === "transaction" ? args[1] : undefined });
          return value.apply(target, args);
        };
      },
    });
    const result = await readDay(
      {
        db,
        scope: { userId, client: "web", clientLabel: "web", grantId: null },
        timeZone: "Europe/London",
        now: () => new Date(),
      },
      { date: "2026-09-01" },
    );
    expect(calls).toEqual([
      { method: "transaction", config: { isolationLevel: "repeatable read", accessMode: "read only" } },
    ]);
    if (!result.ok) throw new Error(result.error.code);
    const day = result.value;
    const mealEntries = Object.values(day.meals).reduce((sum, meal) => sum + meal.totals.entries, 0);
    expect(day.totals.entries).toBe(mealEntries);
    expect(day.totals.nutrients.energy_kcal).toEqual(day.meals.lunch.totals.nutrients.energy_kcal);
  });

  describe("another user's rows", () => {
    async function aliceAndBob() {
      const alice = await signedIn();
      const bob = await signedIn();
      const logged = await logBread(alice.browser, "2026-10-24");
      const entry = logged.items[0];
      if (!entry) throw new Error("no entry");
      return { alice, bob, logged, entry };
    }

    it("cannot log another user's custom food", async () => {
      const { alice, bob } = await aliceAndBob();
      const custom = await seedCustomFood(database.db, alice.userId);
      const res = await bob.browser.json("/api/diary/log-foods", {
        idempotency_key: idempotencyKey(),
        date: "2026-10-24",
        meal: "lunch",
        items: [{ food_id: custom, grams: 50 }],
      });
      expect(res).toMatchObject({ status: 404, body: { error: "food_not_found", food_ids: [custom] } });
    });

    it("cannot update, delete, or undo another user's entries and operations", async () => {
      const { bob, logged, entry } = await aliceAndBob();
      const attempts = [
        bob.browser.json("/api/diary/update-entry", {
          idempotency_key: idempotencyKey(),
          entry_id: entry.entry_id,
          version: entry.version,
          meal: "dinner",
        }),
        bob.browser.json("/api/diary/delete-entries", {
          idempotency_key: idempotencyKey(),
          entry_ids: [entry.entry_id],
        }),
        bob.browser.json("/api/diary/undo", {
          idempotency_key: idempotencyKey(),
          operation_id: logged.operation_id,
        }),
      ];
      for (const res of await Promise.all(attempts)) {
        expect(res).toMatchObject({ status: 404, body: { error: "not_found" } });
      }
      const [row] = await database.db.select().from(diaryEntries).where(eq(diaryEntries.id, entry.entry_id));
      expect(row).toMatchObject({ meal: "lunch", version: entry.version, deletedAt: null });
    });

    it("copies nothing from another user's day", async () => {
      const { bob } = await aliceAndBob();
      const copied = await write(bob.browser, copyMeal, "copy-meal", {
        idempotency_key: idempotencyKey(),
        from_date: "2026-10-24",
        to_date: "2026-10-25",
      });
      expect(copied.items).toEqual([]);
    });

    it("reads only the user's own day and calendar", async () => {
      const { bob } = await aliceAndBob();
      const day = getDay.outputSchema.parse((await bob.browser.json("/api/diary/days/2026-10-24")).body);
      expect(day.totals.entries).toBe(0);
      expect((await bob.browser.json("/api/diary/calendar?month=2026-10")).body.days).toEqual([]);
    });

    it("keeps idempotency keys per user", async () => {
      const { alice, bob } = await aliceAndBob();
      const key = idempotencyKey();
      const mine = await logBread(alice.browser, "2026-10-19", key);
      const theirs = await logBread(bob.browser, "2026-10-19", key);
      expect(theirs.operation_id).not.toBe(mine.operation_id);
    });
  });
});
