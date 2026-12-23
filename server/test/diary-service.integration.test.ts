import { randomUUID } from "node:crypto";
import {
  copyMeal,
  deleteEntries,
  logFoods,
  normaliseSearchText,
  quickAdd,
  setDay,
  undo,
  updateEntry,
} from "@macros/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { dayRecords, diaryEntries, foodServings, foods, goals, operations, user } from "../src/db/schema.ts";
import { foodFingerprint } from "../src/diary/fingerprint.ts";
import { nutrientsOf } from "../src/diary/present.ts";
import { type DiaryService, diaryService } from "../src/diary/service.ts";
import type { SessionUser } from "../src/http/session.ts";
import { dataFor, mcpScope, type UserScope, webScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

type Tool = { outputSchema: z.ZodType };

// Every success must match the MCP tool's structuredContent schema.
function output<T>(tool: Tool, result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${JSON.stringify(result.error)}`);
  }
  const parsed = tool.outputSchema.safeParse(result.value);
  if (!parsed.success) {
    throw new Error(`Output does not match the tool schema: ${parsed.error.message}`);
  }
  return result.value;
}

let keyCounter = 0;
const key = () => `test-key-${String(++keyCounter).padStart(6, "0")}`;

describe.skipIf(!testDatabaseKind)(`diary service (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const alice: UserScope = {
    userId: randomUUID(),
    client: "claude-client",
    clientLabel: "Claude",
    grantId: null,
  };
  const bob: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  let clock = new Date("2026-10-26T12:00:00Z");
  let a: DiaryService;
  let b: DiaryService;
  const ids = { bread: "", slice: "", oldSlice: "", milk: "", cup: "", bobsFood: "" };

  // A logged entry and its operation, created at `createdAt`, written directly so the age is real.
  const insertLoggedEntry = async (createdAt: Date) => {
    const operationId = randomUUID();
    const [entry] = await database.db
      .insert(diaryEntries)
      .values({
        userId: alice.userId,
        localDate: "2026-10-09",
        meal: "lunch",
        foodId: ids.bread,
        quantity: 50,
        quantityUnit: "g",
        amount: 50,
        energyKcal: 119,
        basisSnapshot: { basis: "mass", per_100: perHundredBread(), grams_per_ml: null },
        conversion: { via: "direct", grams_per_ml: null },
        foodLabel: "Wholemeal bread",
        client: "Claude",
        operationId,
        resolvedTimeZone: "Europe/Dublin",
      })
      .returning();
    await database.db.insert(operations).values({
      id: operationId,
      userId: alice.userId,
      client: "claude-client",
      kind: "log_foods",
      idempotencyKey: `aged-${operationId}`,
      requestHash: "sha256:aged",
      resolvedDate: "2026-10-09",
      resolvedTimeZone: "Europe/Dublin",
      status: "applied",
      affected: [entry?.id ?? ""],
      result: { items: [{ entry_id: entry?.id, version: 1 }] },
      createdAt,
    });
    return { operationId, entryId: entry?.id ?? "" };
  };

  const entryRow = async (id: string) => {
    const [row] = await database.db.select().from(diaryEntries).where(eq(diaryEntries.id, id));
    return row;
  };

  beforeAll(async () => {
    database = await startTestDatabase();
    const { db } = database;
    for (const scope of [alice, bob]) {
      await db
        .insert(user)
        .values({ id: scope.userId, name: "User", email: `${scope.userId}@users.macros.invalid` });
    }
    const synced = (name: string, extra: Partial<typeof foods.$inferInsert>) => ({
      kind: "synced" as const,
      source: "off" as const,
      sourceId: randomUUID(),
      sourceRevision: "rev-1",
      normaliserVersion: 1,
      name,
      basis: "mass" as const,
      visibility: "public" as const,
      searchText: normaliseSearchText(name),
      ...extra,
    });
    const [bread] = await db
      .insert(foods)
      .values(
        synced("Wholemeal bread", {
          brand: "Brennans",
          energyKcal: 238,
          proteinG: 11.4,
          fatG: 3.2,
          carbohydrateG: 38.1,
        }),
      )
      .returning();
    ids.bread = bread?.id ?? "";
    const [slice, oldSlice] = await db
      .insert(foodServings)
      .values([
        { foodId: ids.bread, label: "1 slice (40 g)", amount: 1, unit: "item", grams: 40 },
        {
          foodId: ids.bread,
          label: "1 slice (38 g)",
          amount: 1,
          unit: "item",
          grams: 38,
          retiredAt: new Date(),
        },
      ])
      .returning();
    ids.slice = slice?.id ?? "";
    ids.oldSlice = oldSlice?.id ?? "";
    const [milk] = await db
      .insert(foods)
      .values(
        synced("Low fat milk", {
          basis: "volume",
          energyKcal: 46,
          proteinG: 3.4,
          fatG: 1.5,
          carbohydrateG: 5,
        }),
      )
      .returning();
    ids.milk = milk?.id ?? "";
    const [cup] = await db
      .insert(foodServings)
      .values({ foodId: ids.milk, label: "1 cup", amount: 1, unit: "item", grams: 258, ml: 250 })
      .returning();
    ids.cup = cup?.id ?? "";
    const custom = await dataFor(db, bob).foods.createCustom({
      name: "Bob's bread",
      basis: "mass",
      energyKcal: 250,
    });
    ids.bobsFood = custom.food.id;
    await db
      .insert(goals)
      .values({ userId: alice.userId, effectiveFrom: "2026-10-01", energyKcal: 2000, proteinG: 150 });

    a = diaryService({ db, scope: alice, timeZone: "Europe/Dublin", now: () => clock });
    b = diaryService({ db, scope: bob, timeZone: "Europe/Dublin", now: () => clock });
  }, 120_000);
  afterAll(() => database?.close());
  beforeEach(() => {
    clock = new Date("2026-10-26T12:00:00Z");
  });

  const logBread = (date = "2026-10-26", count = 2) =>
    a.logFoods({
      idempotency_key: key(),
      date,
      meal: "lunch",
      items: [{ food_id: ids.bread, serving_id: ids.slice, count }],
    });

  describe("log_foods", () => {
    it("logs several items with conversions, nutrients, totals, and remaining", async () => {
      const result = output(
        logFoods,
        await a.logFoods({
          idempotency_key: key(),
          date: "2026-10-20",
          meal: "breakfast",
          items: [
            { food_id: ids.bread, serving_id: ids.slice, count: 2 },
            { food_id: ids.milk, millilitres: 200 },
          ],
        }),
      );
      expect(result).toMatchObject({ date: "2026-10-20", time_zone: "Europe/Dublin" });
      expect(result.items[0]).toMatchObject({
        food_label: "Wholemeal bread, Brennans",
        serving_label: "1 slice (40 g)",
        quantity: { serving_id: ids.slice, count: 2 },
        conversion: { basis: "mass", amount: 80, via: "serving", serving_id: ids.slice, grams_per_ml: null },
        nutrients: { energy_kcal: 190, protein_g: 9.1 },
        client: "Claude",
        revision_changed: false,
      });
      expect(result.items[1]).toMatchObject({ conversion: { basis: "volume", amount: 200, via: "direct" } });
      expect(result.days).toEqual([
        expect.objectContaining({
          date: "2026-10-20",
          totals: expect.objectContaining({ entries: 2 }),
          remaining: expect.objectContaining({
            energy_kcal: expect.objectContaining({ goal: 2000, food: 282 }),
          }),
        }),
      ]);
      expect(result.days[0]?.totals.nutrients.energy_kcal).toEqual({ kind: "complete", value: 282 });
      expect(result.days[0]?.totals.nutrients.fibre_g).toEqual({ kind: "unknown", unknown_entries: 2 });
      // The density is frozen at log time even though this quantity did not need it.
      expect((await entryRow(result.items[1]?.entry_id ?? ""))?.basisSnapshot?.grams_per_ml).toBe(1.032);
      // Stored values keep full precision.
      expect((await entryRow(result.items[0]?.entry_id ?? ""))?.energyKcal).toBeCloseTo(190.4, 10);
    });

    it("reports revision_changed only when the food's fingerprint differs", async () => {
      const [bread] = await database.db.select().from(foods).where(eq(foods.id, ids.bread));
      const seen = foodFingerprint({ basis: "mass", per_100: nutrientsOf(bread ?? required()) });
      const log = (food_revision: string) =>
        a.logFoods({
          idempotency_key: key(),
          date: "today",
          meal: "snacks",
          items: [
            { food_id: ids.bread, grams: 30, food_revision },
            { food_id: ids.bread, grams: 30 },
          ],
        });
      const unchanged = output(logFoods, await log(seen));
      expect(unchanged.items.map((item) => item.revision_changed)).toEqual([false, false]);
      expect(unchanged.date).toBe("2026-10-26");
      // A new source revision with the same nutrients is not a change.
      await database.db.update(foods).set({ sourceRevision: "rev-2" }).where(eq(foods.id, ids.bread));
      expect(output(logFoods, await log(seen)).items[0]?.revision_changed).toBe(false);
      await database.db.update(foods).set({ proteinG: 12 }).where(eq(foods.id, ids.bread));
      try {
        expect(output(logFoods, await log(seen)).items[0]?.revision_changed).toBe(true);
      } finally {
        await database.db
          .update(foods)
          .set({ proteinG: 11.4, sourceRevision: "rev-1" })
          .where(eq(foods.id, ids.bread));
      }
    });

    it("logs all items or none", async () => {
      const before = await database.db
        .select()
        .from(diaryEntries)
        .where(eq(diaryEntries.userId, alice.userId));
      const request = {
        idempotency_key: key(),
        date: "2026-10-26",
        meal: "lunch" as const,
        items: [
          { food_id: ids.bread, grams: 50 },
          { food_id: ids.bread, millilitres: 50 },
        ],
      };
      const result = await a.logFoods(request);
      expect(result).toMatchObject({ ok: false, error: { code: "no_conversion", item: 1 } });
      expect(
        await database.db.select().from(diaryEntries).where(eq(diaryEntries.userId, alice.userId)),
      ).toHaveLength(before.length);
      expect(await a.logFoods(request)).toEqual(result);
    });

    it.each([
      ["330 servings", { food_id: "f", serving_id: "s", count: 330 }],
      ["over 5,000 g", { food_id: "f", grams: 5001 }],
      ["a mixed quantity", { food_id: "f", grams: 10, millilitres: 10 }],
    ])("refuses %s before touching the ledger", async (_label, item) => {
      const result = await a.logFoods({
        idempotency_key: key(),
        date: "today",
        meal: "lunch",
        items: [item],
      } as never);
      expect(result).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    });

    it("refuses a retired serving for a new log", async () => {
      const result = await a.logFoods({
        idempotency_key: key(),
        date: "today",
        meal: "lunch",
        items: [{ food_id: ids.bread, serving_id: ids.oldSlice, count: 1 }],
      });
      expect(result).toMatchObject({ ok: false, error: { code: "unknown_serving" } });
    });

    it("refuses another user's custom food", async () => {
      const result = await a.logFoods({
        idempotency_key: key(),
        date: "today",
        meal: "lunch",
        items: [{ food_id: ids.bobsFood, grams: 50 }],
      });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "food_not_found", food_ids: [ids.bobsFood], item: 0 },
      });
    });
  });

  describe("quick_add", () => {
    it("logs energy with optional macros and derives kJ", async () => {
      const result = output(
        quickAdd,
        await a.quickAdd({
          idempotency_key: key(),
          date: "2026-10-21",
          meal: "snacks",
          label: "Office cake",
          energy_kcal: 350,
          protein_g: 4,
        }),
      );
      expect(result.items[0]).toMatchObject({
        food_id: null,
        quantity: null,
        conversion: null,
        food_label: "Office cake",
        nutrients: { energy_kcal: 350, energy_kj: 1464, protein_g: 4, fat_g: null },
      });
      expect(result.days[0]?.totals.nutrients.fat_g).toEqual({ kind: "unknown", unknown_entries: 1 });
    });
  });

  describe("update_entry", () => {
    it("rescales from the entry's own snapshot, not the current food", async () => {
      const logged = output(logFoods, await logBread("2026-10-22"));
      const entry = logged.items[0];
      await database.db.update(foods).set({ energyKcal: 999 }).where(eq(foods.id, ids.bread));
      try {
        const updated = output(
          updateEntry,
          await a.updateEntry({
            idempotency_key: key(),
            entry_id: entry?.entry_id ?? "",
            version: 1,
            quantity: { grams: 100 },
          }),
        );
        expect(updated.items[0]).toMatchObject({
          version: 2,
          quantity: { grams: 100 },
          conversion: { amount: 100, via: "direct" },
          nutrients: { energy_kcal: 238 },
          serving_label: null,
        });
      } finally {
        await database.db.update(foods).set({ energyKcal: 238 }).where(eq(foods.id, ids.bread));
      }
    });

    it("moves an entry to another meal and date and returns both days", async () => {
      const logged = output(logFoods, await logBread("2026-10-22"));
      const updated = output(
        updateEntry,
        await a.updateEntry({
          idempotency_key: key(),
          entry_id: logged.items[0]?.entry_id ?? "",
          version: 1,
          meal: "dinner",
          date: "2026-10-23",
        }),
      );
      expect(updated).toMatchObject({ date: "2026-10-23", items: [{ meal: "dinner" }] });
      expect(updated.days.map((day) => day.date)).toEqual(["2026-10-22", "2026-10-23"]);
    });

    it("refuses a stale version", async () => {
      const logged = output(logFoods, await logBread());
      const result = await a.updateEntry({
        idempotency_key: key(),
        entry_id: logged.items[0]?.entry_id ?? "",
        version: 7,
        meal: "dinner",
      });
      expect(result).toMatchObject({ ok: false, error: { code: "version_conflict", current_version: 1 } });
    });

    it("keeps the entry's own retired serving but refuses another retired one", async () => {
      const [entry] = await database.db
        .insert(diaryEntries)
        .values({
          userId: alice.userId,
          localDate: "2026-10-26",
          meal: "lunch",
          foodId: ids.bread,
          servingId: ids.oldSlice,
          quantity: 1,
          quantityUnit: "serving",
          amount: 38,
          energyKcal: 90.44,
          basisSnapshot: { basis: "mass", per_100: perHundredBread(), grams_per_ml: null },
          conversion: { via: "serving", grams_per_ml: null },
          foodLabel: "Wholemeal bread",
          client: "web",
          operationId: randomUUID(),
          resolvedTimeZone: "Europe/Dublin",
        })
        .returning();
      const kept = await a.updateEntry({
        idempotency_key: key(),
        entry_id: entry?.id ?? "",
        version: 1,
        quantity: { serving_id: ids.oldSlice, count: 2 },
      });
      expect(output(updateEntry, kept).items[0]).toMatchObject({ conversion: { amount: 76 } });
      const logged = output(logFoods, await logBread());
      const refused = await a.updateEntry({
        idempotency_key: key(),
        entry_id: logged.items[0]?.entry_id ?? "",
        version: 1,
        quantity: { serving_id: ids.oldSlice, count: 1 },
      });
      expect(refused).toMatchObject({ ok: false, error: { code: "unknown_serving" } });
    });

    it("refuses a quantity change on a quick-add entry", async () => {
      const added = output(
        quickAdd,
        await a.quickAdd({
          idempotency_key: key(),
          date: "today",
          meal: "snacks",
          label: "Tea",
          energy_kcal: 20,
        }),
      );
      const result = await a.updateEntry({
        idempotency_key: key(),
        entry_id: added.items[0]?.entry_id ?? "",
        version: 1,
        quantity: { grams: 10 },
      });
      expect(result).toMatchObject({ ok: false, error: { code: "not_rescalable" } });
    });

    it("changes the label and values of a quick add, and undo restores them", async () => {
      const added = output(
        quickAdd,
        await a.quickAdd({
          idempotency_key: key(),
          date: "2026-10-23",
          meal: "dinner",
          label: "Curry",
          energy_kcal: 700,
          protein_g: 30,
          fat_g: 20,
        }),
      );
      const before = added.items[0];
      const edited = output(
        updateEntry,
        await a.updateEntry({
          idempotency_key: key(),
          entry_id: before?.entry_id ?? "",
          version: 1,
          meal: "lunch",
          quick_add: { label: "Half a curry", energy_kcal: 350, protein_g: null, carbohydrate_g: 40 },
        }),
      );
      expect(edited.items[0]).toMatchObject({ meal: "lunch", food_label: "Half a curry", version: 2 });
      expect(edited.items[0]?.nutrients).toMatchObject({
        energy_kcal: 350,
        protein_g: null,
        carbohydrate_g: 40,
        fat_g: 20,
      });
      expect(edited.items[0]?.nutrients.energy_kj).toBeCloseTo(350 * 4.184, 0);

      const undone = output(
        undo,
        await a.undo({ idempotency_key: key(), operation_id: edited.operation_id }),
      );
      expect(undone.items[0]).toMatchObject({
        meal: "dinner",
        food_label: "Curry",
        nutrients: before?.nutrients,
      });
    });

    it("refuses new values for a food entry", async () => {
      const logged = output(logFoods, await logBread("2026-10-22"));
      const result = await a.updateEntry({
        idempotency_key: key(),
        entry_id: logged.items[0]?.entry_id ?? "",
        version: 1,
        quick_add: { energy_kcal: 10 },
      });
      expect(result).toMatchObject({ ok: false, error: { code: "not_quick_add" } });
    });
  });

  describe("delete_entries", () => {
    it("soft-deletes entries and returns the new totals", async () => {
      const logged = output(logFoods, await logBread("2026-10-24"));
      const id = logged.items[0]?.entry_id ?? "";
      const deleted = output(
        deleteEntries,
        await a.deleteEntries({ idempotency_key: key(), entry_ids: [id] }),
      );
      expect(deleted.items[0]).toMatchObject({ entry_id: id, version: 2 });
      expect(deleted.days[0]?.totals.entries).toBe(0);
      expect((await entryRow(id))?.deletedAt).not.toBeNull();
    });

    it("deletes nothing when any id is missing", async () => {
      const logged = output(logFoods, await logBread());
      const id = logged.items[0]?.entry_id ?? "";
      const result = await a.deleteEntries({ idempotency_key: key(), entry_ids: [id, randomUUID()] });
      expect(result).toMatchObject({ ok: false, error: { code: "not_found" } });
      expect((await entryRow(id))?.deletedAt).toBeNull();
    });
  });

  describe("copy_meal", () => {
    it("copies snapshots as they are, without refreshing from the food", async () => {
      output(logFoods, await logBread("2026-10-10"));
      await database.db.update(foods).set({ energyKcal: 999 }).where(eq(foods.id, ids.bread));
      try {
        const copied = output(
          copyMeal,
          await a.copyMeal({
            idempotency_key: key(),
            from_date: "2026-10-10",
            to_date: "2026-10-11",
            meal: "lunch",
            to_meal: "dinner",
          }),
        );
        expect(copied.items).toHaveLength(1);
        expect(copied.items[0]).toMatchObject({
          meal: "dinner",
          nutrients: { energy_kcal: 190 },
          version: 1,
        });
        expect(copied.date).toBe("2026-10-11");
      } finally {
        await database.db.update(foods).set({ energyKcal: 238 }).where(eq(foods.id, ids.bread));
      }
    });

    it("copies a whole day", async () => {
      output(logFoods, await logBread("2026-10-12"));
      output(
        quickAdd,
        await a.quickAdd({
          idempotency_key: key(),
          date: "2026-10-12",
          meal: "snacks",
          label: "Tea",
          energy_kcal: 20,
        }),
      );
      const copied = output(
        copyMeal,
        await a.copyMeal({ idempotency_key: key(), from_date: "2026-10-12", to_date: "2026-10-13" }),
      );
      expect(copied.items.map((item) => item.meal).sort()).toEqual(["lunch", "snacks"]);
    });
  });

  describe("set_day", () => {
    it("sets values and keeps the ones it is not sent", async () => {
      const date = "2026-10-15";
      const set = output(
        setDay,
        await a.setDay({ idempotency_key: key(), date, water_ml: 1250, notes: "Long run" }),
      );
      expect(set).toMatchObject({ water_ml: 1250 });
      expect(set).not.toHaveProperty("completed");
      expect(
        output(setDay, await a.setDay({ idempotency_key: key(), date, exercise_kcal: 300 })),
      ).toMatchObject({ water_ml: 1250, exercise_kcal: 300 });
      const [record] = await database.db.select().from(dayRecords).where(eq(dayRecords.localDate, date));
      expect(record).toMatchObject({ notes: "Long run", waterMl: 1250, completedAt: null });
    });

    it("refuses completion, which the diary no longer has", async () => {
      const result = await a.setDay({ idempotency_key: key(), date: "2026-10-16", completed: true } as never);
      expect(result).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    });

    it("counts exercise in remaining energy", async () => {
      const date = "2026-10-17";
      output(logFoods, await logBread(date));
      const set = output(setDay, await a.setDay({ idempotency_key: key(), date, exercise_kcal: 300 }));
      expect(set.day.remaining?.energy_kcal).toMatchObject({
        goal: 2000,
        food: 190,
        exercise: 300,
        remaining: 2110,
      });
    });
  });

  describe("undo", () => {
    it("undoes a log, replays the same undo, and refuses a second undo", async () => {
      const logged = output(logFoods, await logBread("2026-10-05"));
      const undoKey = key();
      const undone = output(
        undo,
        await a.undo({ idempotency_key: undoKey, operation_id: logged.operation_id }),
      );
      expect(undone).toMatchObject({ undone_operation_id: logged.operation_id, items: [{ version: 2 }] });
      expect(undone.days[0]?.totals.entries).toBe(0);
      expect(await a.undo({ idempotency_key: undoKey, operation_id: logged.operation_id })).toEqual({
        ok: true,
        value: undone,
      });
      expect(await a.undo({ idempotency_key: key(), operation_id: logged.operation_id })).toMatchObject({
        ok: false,
        error: { code: "already_undone" },
      });
    });

    it("restores a deleted entry", async () => {
      const logged = output(logFoods, await logBread("2026-10-06"));
      const id = logged.items[0]?.entry_id ?? "";
      const deleted = output(
        deleteEntries,
        await a.deleteEntries({ idempotency_key: key(), entry_ids: [id] }),
      );
      output(undo, await a.undo({ idempotency_key: key(), operation_id: deleted.operation_id }));
      expect(await entryRow(id)).toMatchObject({ deletedAt: null, version: 3 });
    });

    it("refuses to restore an entry whose food the user can no longer use", async () => {
      const custom = await dataFor(database.db, alice).foods.createCustom({
        name: "Alice's granola",
        basis: "mass",
        energyKcal: 450,
      });
      const logged = output(
        logFoods,
        await a.logFoods({
          idempotency_key: key(),
          date: "2026-10-04",
          meal: "breakfast",
          items: [{ food_id: custom.food.id, grams: 50 }],
        }),
      );
      const id = logged.items[0]?.entry_id ?? "";
      const deleted = output(
        deleteEntries,
        await a.deleteEntries({ idempotency_key: key(), entry_ids: [id] }),
      );
      await database.db.update(foods).set({ ownerUserId: bob.userId }).where(eq(foods.id, custom.food.id));
      expect(await a.undo({ idempotency_key: key(), operation_id: deleted.operation_id })).toMatchObject({
        ok: false,
        error: { code: "food_not_found", food_ids: [custom.food.id] },
      });
      expect((await entryRow(id))?.deletedAt).not.toBeNull();
    });

    it("refuses to copy an entry whose food the user can no longer use, and copies nothing", async () => {
      const custom = await dataFor(database.db, alice).foods.createCustom({
        name: "Alice's flapjack",
        basis: "mass",
        energyKcal: 420,
      });
      output(
        logFoods,
        await a.logFoods({
          idempotency_key: key(),
          date: "2026-09-11",
          meal: "snacks",
          items: [
            { food_id: ids.bread, grams: 40 },
            { food_id: custom.food.id, grams: 60 },
          ],
        }),
      );
      await database.db.update(foods).set({ ownerUserId: bob.userId }).where(eq(foods.id, custom.food.id));
      expect(
        await a.copyMeal({ idempotency_key: key(), from_date: "2026-09-11", to_date: "2026-09-12" }),
      ).toMatchObject({ ok: false, error: { code: "food_not_found", food_ids: [custom.food.id] } });
      const copied = await database.db
        .select()
        .from(diaryEntries)
        .where(and(eq(diaryEntries.userId, alice.userId), eq(diaryEntries.localDate, "2026-09-12")));
      expect(copied).toEqual([]);
    });

    it("refuses with undo_conflict and changes nothing when an entry moved on", async () => {
      const logged = output(
        logFoods,
        await a.logFoods({
          idempotency_key: key(),
          date: "2026-10-07",
          meal: "lunch",
          items: [
            { food_id: ids.bread, grams: 40 },
            { food_id: ids.bread, grams: 60 },
          ],
        }),
      );
      const [first, second] = logged.items;
      output(
        updateEntry,
        await a.updateEntry({
          idempotency_key: key(),
          entry_id: second?.entry_id ?? "",
          version: 1,
          meal: "dinner",
        }),
      );
      expect(await a.undo({ idempotency_key: key(), operation_id: logged.operation_id })).toMatchObject({
        ok: false,
        error: { code: "undo_conflict", entry_ids: [second?.entry_id] },
      });
      expect(await entryRow(first?.entry_id ?? "")).toMatchObject({ deletedAt: null, version: 1 });
    });

    it("refuses set_day and create_food style operations, unknown ids, and other users", async () => {
      const set = output(
        setDay,
        await a.setDay({ idempotency_key: key(), date: "2026-10-08", water_ml: 100 }),
      );
      expect(await a.undo({ idempotency_key: key(), operation_id: set.operation_id })).toMatchObject({
        ok: false,
        error: { code: "not_undoable" },
      });
      expect(await a.undo({ idempotency_key: key(), operation_id: randomUUID() })).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });
      const logged = output(logFoods, await logBread("2026-10-08"));
      expect(await b.undo({ idempotency_key: key(), operation_id: logged.operation_id })).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });
      expect(await entryRow(logged.items[0]?.entry_id ?? "")).toMatchObject({ deletedAt: null });
    });

    // The window runs on the database clock, from the operation's created_at.
    it("refuses after 7 days by the database clock, whatever the app clock says", async () => {
      const old = await insertLoggedEntry(new Date(Date.now() - (7 * 24 + 1) * 60 * 60 * 1000));
      expect(await a.undo({ idempotency_key: key(), operation_id: old.operationId })).toMatchObject({
        ok: false,
        error: { code: "undo_expired" },
      });
      const recent = await insertLoggedEntry(new Date(Date.now() - (6 * 24 + 23) * 60 * 60 * 1000));
      output(undo, await a.undo({ idempotency_key: key(), operation_id: recent.operationId }));
      clock = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      const fresh = output(logFoods, await logBread("2026-10-09"));
      output(undo, await a.undo({ idempotency_key: key(), operation_id: fresh.operation_id }));
    });

    it("undoes an operation that touched no entries", async () => {
      const copied = output(
        copyMeal,
        await a.copyMeal({ idempotency_key: key(), from_date: "2025-01-01", to_date: "2026-09-30" }),
      );
      expect(copied.items).toEqual([]);
      const undone = output(
        undo,
        await a.undo({ idempotency_key: key(), operation_id: copied.operation_id }),
      );
      expect(undone).toMatchObject({ date: "2026-09-30", items: [] });
      // The undo of the undo keeps the copy's date: each operation's result carries it.
      const redone = output(
        undo,
        await a.undo({ idempotency_key: key(), operation_id: undone.operation_id }),
      );
      expect(redone).toMatchObject({ date: "2026-09-30", items: [], days: [{ date: "2026-09-30" }] });
    });
  });

  describe("per-day write lock", () => {
    it("creates and locks the day record of every date a write touches", async () => {
      const logged = output(logFoods, await logBread("2026-09-20"));
      output(
        updateEntry,
        await a.updateEntry({
          idempotency_key: key(),
          entry_id: logged.items[0]?.entry_id ?? "",
          version: 1,
          date: "2026-09-21",
        }),
      );
      const days = await database.db.select().from(dayRecords).where(eq(dayRecords.userId, alice.userId));
      const dates = days.map((day) => day.localDate);
      expect(dates).toEqual(expect.arrayContaining(["2026-09-20", "2026-09-21"]));
      expect(days.find((day) => day.localDate === "2026-09-21")).toMatchObject({
        waterMl: null,
        completedAt: null,
        editedAfterCompletion: false,
      });
    });

    it("locks in sorted, unique date order and is idempotent", async () => {
      const data = dataFor(database.db, alice);
      await database.db.transaction(async (tx) => {
        expect(await dataFor(tx, alice).days.lock(["2026-09-03", "2026-09-01", "2026-09-03"])).toEqual([
          "2026-09-01",
          "2026-09-03",
        ]);
      });
      expect(await data.days.lock(["2026-09-01"])).toEqual(["2026-09-01"]);
      expect(await data.days.lock([])).toEqual([]);
      expect(await data.days.get("2026-09-03")).toMatchObject({ userId: alice.userId });
      expect(await dataFor(database.db, bob).days.get("2026-09-03")).toBeNull();
    });
  });

  describe("idempotency scope", () => {
    const grant = { userId: "", grantId: randomUUID() };
    const via = (clientId: string, label: string) =>
      diaryService({
        db: database.db,
        scope: mcpScope({ ...grant, userId: alice.userId }, clientId, label),
        timeZone: "Europe/Dublin",
        now: () => clock,
      });
    const request = (idempotency_key: string, grams: number) => ({
      idempotency_key,
      date: "2026-09-25",
      meal: "lunch" as const,
      items: [{ food_id: ids.bread, grams }],
    });

    it("keeps keys apart for two clients that share a display name", async () => {
      const shared = key();
      const first = output(
        logFoods,
        await via("https://claude.ai/oauth/mcp-oauth-client-metadata", "Claude").logFoods(
          request(shared, 40),
        ),
      );
      const second = output(
        logFoods,
        await via("https://claude.example/other-client.json", "Claude").logFoods(request(shared, 60)),
      );
      expect(second.operation_id).not.toBe(first.operation_id);
      expect(first.items[0]?.client).toBe("Claude");
      expect(second.items[0]?.client).toBe("Claude");
    });

    it("keeps an MCP client named web apart from the browser", async () => {
      const shared = key();
      const browser = diaryService({
        db: database.db,
        scope: webScope({ id: alice.userId } as SessionUser),
        timeZone: "Europe/Dublin",
        now: () => clock,
      });
      const fromBrowser = output(logFoods, await browser.logFoods(request(shared, 40)));
      const fromClient = output(
        logFoods,
        await via("https://web.example/client.json", "web").logFoods(request(shared, 60)),
      );
      expect(fromClient.operation_id).not.toBe(fromBrowser.operation_id);
    });

    it("refuses the browser's key as an MCP client id", () => {
      expect(() => mcpScope({ ...grant, userId: alice.userId }, "web", "web")).toThrow();
      expect(mcpScope({ ...grant, userId: alice.userId }, "https://c.example/c.json", "")).toMatchObject({
        client: "https://c.example/c.json",
        clientLabel: "https://c.example/c.json",
      });
    });
  });

  describe("cross-user", () => {
    it("refuses a smuggled user or food on update_entry and leaves the entry alone", async () => {
      const logged = output(logFoods, await logBread("2026-10-02"));
      const id = logged.items[0]?.entry_id ?? "";
      const smuggled = {
        idempotency_key: key(),
        entry_id: id,
        version: 1,
        meal: "dinner",
        userId: bob.userId,
        foodId: ids.bobsFood,
        user_id: bob.userId,
        food_id: ids.bobsFood,
      };
      expect(await a.updateEntry(smuggled as never)).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      });
      expect(await entryRow(id)).toMatchObject({
        userId: alice.userId,
        foodId: ids.bread,
        meal: "lunch",
        version: 1,
      });
    });

    it("does not let another user update, delete, or copy an entry", async () => {
      const logged = output(logFoods, await logBread("2026-10-03"));
      const id = logged.items[0]?.entry_id ?? "";
      expect(
        await b.updateEntry({ idempotency_key: key(), entry_id: id, version: 1, meal: "dinner" }),
      ).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });
      expect(await b.deleteEntries({ idempotency_key: key(), entry_ids: [id] })).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });
      const copied = output(
        copyMeal,
        await b.copyMeal({ idempotency_key: key(), from_date: "2026-10-03", to_date: "2026-10-04" }),
      );
      expect(copied.items).toEqual([]);
      expect(await entryRow(id)).toMatchObject({ meal: "lunch", version: 1, deletedAt: null });
    });
  });

  it("runs log, edit, undo, and undo of the undo", async () => {
    const logged = output(logFoods, await logBread("2026-10-01", 1));
    const id = logged.items[0]?.entry_id ?? "";
    const edited = output(
      updateEntry,
      await a.updateEntry({
        idempotency_key: key(),
        entry_id: id,
        version: 1,
        quantity: { serving_id: ids.slice, count: 3 },
      }),
    );
    expect(edited.items[0]).toMatchObject({
      version: 2,
      conversion: { amount: 120 },
      nutrients: { energy_kcal: 286 },
    });

    const undone = output(undo, await a.undo({ idempotency_key: key(), operation_id: edited.operation_id }));
    expect(undone.items[0]).toMatchObject({
      version: 3,
      quantity: { count: 1 },
      nutrients: { energy_kcal: 95 },
    });

    const redone = output(undo, await a.undo({ idempotency_key: key(), operation_id: undone.operation_id }));
    expect(redone.items[0]).toMatchObject({
      version: 4,
      quantity: { count: 3 },
      nutrients: { energy_kcal: 286 },
    });
    expect(await entryRow(id)).toMatchObject({ version: 4, quantity: 3, deletedAt: null });

    // The original log can no longer be undone cleanly: its entry has moved on.
    expect(await a.undo({ idempotency_key: key(), operation_id: logged.operation_id })).toMatchObject({
      ok: false,
      error: { code: "undo_conflict" },
    });
  });
});

function perHundredBread() {
  return {
    energy_kcal: 238,
    energy_kj: null,
    fat_g: 3.2,
    saturates_g: null,
    carbohydrate_g: 38.1,
    sugars_g: null,
    fibre_g: null,
    protein_g: 11.4,
    salt_g: null,
  };
}

function required(): never {
  throw new Error("Missing test row");
}
