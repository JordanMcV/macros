import { randomUUID } from "node:crypto";
import { normaliseSearchText } from "@macros/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { diaryEntries, foodServings, foods, user } from "../src/db/schema.ts";
import type { DayPatch, EntryInput, EntryPatch } from "../src/repository/diary.ts";
import { type DataAccess, dataFor, type UserScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

const BARCODE = "5099349001102";

describe.skipIf(!testDatabaseKind)(`data access layer (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const alice: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  const bob: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  let a: DataAccess;
  let b: DataAccess;
  const ids = {
    bread: "",
    slice: "",
    retired: "",
    outOfScope: "",
    bobsFood: "",
    bobsServing: "",
    alicesFood: "",
  };

  const synced = (name: string, extra: Partial<typeof foods.$inferInsert> = {}) => ({
    kind: "synced" as const,
    source: "off" as const,
    sourceId: randomUUID(),
    sourceRevision: "001792800000.0000000001",
    normaliserVersion: 1,
    name,
    basis: "mass" as const,
    energyKcal: 238,
    visibility: "public" as const,
    searchText: normaliseSearchText(name),
    ...extra,
  });

  const entryFor = (foodId: string, servingId: string | null = null): EntryInput => ({
    localDate: "2026-10-26",
    meal: "lunch",
    foodId,
    servingId,
    quantity: servingId ? 2 : 50,
    quantityUnit: servingId ? "serving" : "g",
    amount: servingId ? 80 : 50,
    energyKcal: 119,
    basisSnapshot: { basis: "mass", per_100: perHundred(), grams_per_ml: null },
    conversion: { via: "direct", grams_per_ml: null },
    foodLabel: "Wholemeal bread",
    operationId: randomUUID(),
    resolvedTimeZone: "Europe/Dublin",
  });

  beforeAll(async () => {
    database = await startTestDatabase();
    const { db } = database;
    for (const scope of [alice, bob]) {
      await db
        .insert(user)
        .values({ id: scope.userId, name: "User", email: `${scope.userId}@users.macros.invalid` });
    }
    a = dataFor(db, alice);
    b = dataFor(db, bob);

    const [bread] = await db
      .insert(foods)
      .values(synced("Wholemeal bread", { barcode: BARCODE }))
      .returning();
    ids.bread = bread?.id ?? "";
    const [slice] = await db
      .insert(foodServings)
      .values({ foodId: ids.bread, label: "1 slice", amount: 1, unit: "item", grams: 40 })
      .returning();
    ids.slice = slice?.id ?? "";
    const [retired] = await db
      .insert(foods)
      .values(synced("Wholemeal bread retired", { retiredAt: new Date(), barcode: BARCODE }))
      .returning();
    ids.retired = retired?.id ?? "";
    const [outOfScope] = await db
      .insert(foods)
      .values(synced("Wholemeal bread france", { inScope: false, barcode: BARCODE }))
      .returning();
    ids.outOfScope = outOfScope?.id ?? "";

    const bobs = await b.foods.createCustom(
      { name: "Wholemeal bread, Bob's recipe", basis: "mass", barcode: BARCODE, energyKcal: 250 },
      [{ label: "1 slice", amount: 1, unit: "item", grams: 45 }],
    );
    ids.bobsFood = bobs.food.id;
    ids.bobsServing = bobs.servings[0]?.id ?? "";
    const alices = await a.foods.createCustom({
      name: "Wholemeal bread, Alice's",
      basis: "mass",
      energyKcal: 245,
    });
    ids.alicesFood = alices.food.id;
  }, 120_000);
  afterAll(() => database?.close());

  describe("food visibility", () => {
    it("makes a custom food private to its owner", async () => {
      expect(await b.foods.find(ids.bobsFood)).toMatchObject({
        ownerUserId: bob.userId,
        visibility: "private",
      });
      expect(await a.foods.find(ids.bobsFood)).toBeNull();
      expect(await a.foods.servings(ids.bobsFood)).toEqual([]);
    });

    it("finds out-of-scope foods by id but hides retired ones", async () => {
      expect(await a.foods.find(ids.bread)).toMatchObject({ id: ids.bread });
      expect(await a.foods.find(ids.retired)).toBeNull();
      expect(await a.foods.find(ids.outOfScope)).toMatchObject({ id: ids.outOfScope, inScope: false });
    });

    it("finds out-of-scope foods on an exact barcode, but not retired or other users' foods", async () => {
      expect((await a.foods.findByBarcode(BARCODE)).map((food) => food.id).sort()).toEqual(
        [ids.bread, ids.outOfScope].sort(),
      );
      expect((await b.foods.findByBarcode(BARCODE)).map((food) => food.id).sort()).toEqual(
        [ids.bread, ids.bobsFood, ids.outOfScope].sort(),
      );
    });

    it("applies the same rules to search", async () => {
      const aliceSees = (await a.foods.search("wholemeal bread", 20)).map((food) => food.id);
      expect(aliceSees).toContain(ids.bread);
      expect(aliceSees).toContain(ids.alicesFood);
      expect(aliceSees).not.toContain(ids.bobsFood);
      expect(aliceSees).not.toContain(ids.retired);
      expect(aliceSees).not.toContain(ids.outOfScope);
      expect((await b.foods.search("wholemeal bread", 20)).map((food) => food.id)).toContain(ids.bobsFood);
    });

    it("truncates and clamps the limit to 1..100, and refuses a non-finite limit or long query", async () => {
      await database.db
        .insert(foods)
        .values(Array.from({ length: 120 }, (_, index) => synced(`Porridge oats batch ${index}`)));
      expect(await a.foods.search("porridge oats batch", 500)).toHaveLength(100);
      expect(await a.foods.search("porridge oats batch", 0)).toHaveLength(1);
      expect(await a.foods.search("porridge oats batch", 2.9)).toHaveLength(2);
      for (const limit of [Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(a.foods.search("porridge oats batch", limit)).rejects.toThrow(RangeError);
      }
      await expect(a.foods.search("a".repeat(201), 10)).rejects.toThrow(RangeError);
      expect(await a.foods.search(`${"a".repeat(200)}!!!`, 10)).toEqual([]);
    });

    it("returns similarity with each candidate and caps the limit", async () => {
      const [first] = await a.foods.search("Wholemeal Bread", 1);
      expect(first?.similarity).toBeGreaterThan(0.5);
      expect(await a.foods.search("  !!  ", 10)).toEqual([]);
    });
  });

  describe("entries", () => {
    it("writes the user and client from the scope", async () => {
      const result = await a.entries.insert([entryFor(ids.bread, ids.slice)]);
      expect(result).toMatchObject({
        ok: true,
        value: [{ userId: alice.userId, client: "web", version: 1 }],
      });
    });

    it("refuses to reference another user's custom food, and writes nothing from the batch", async () => {
      const before = await a.entries.listForDates("2026-10-26", "2026-10-26");
      const result = await a.entries.insert([
        entryFor(ids.bread, ids.slice),
        entryFor(ids.bobsFood, ids.bobsServing),
      ]);
      expect(result).toEqual({ ok: false, error: { code: "food_not_found", food_ids: [ids.bobsFood] } });
      expect(await a.entries.listForDates("2026-10-26", "2026-10-26")).toHaveLength(before.length);
    });

    it("lets a user reference their own custom food and a retired synced food", async () => {
      expect(await a.entries.insert([entryFor(ids.alicesFood)])).toMatchObject({ ok: true });
      expect(await a.entries.insert([entryFor(ids.retired)])).toMatchObject({ ok: true });
    });

    it("does not let another user read an entry", async () => {
      const inserted = await a.entries.insert([entryFor(ids.bread)]);
      const id = inserted.ok ? (inserted.value[0]?.id ?? "") : "";
      expect(await b.entries.get(id)).toBeNull();
      expect(await b.entries.get(id, { includeDeleted: true })).toBeNull();
      expect(await b.entries.getMany([id])).toEqual([]);
      expect(await b.entries.listForDates("2026-10-01", "2026-10-31")).toEqual([]);
      expect(await a.entries.get(id)).toMatchObject({ id });
    });

    it("does not let another user update or delete an entry", async () => {
      const inserted = await a.entries.insert([entryFor(ids.bread)]);
      const id = inserted.ok ? (inserted.value[0]?.id ?? "") : "";
      expect(await b.entries.update(id, 1, { meal: "dinner" })).toEqual({
        ok: false,
        error: { code: "not_found" },
      });
      expect(await b.entries.softDelete([id])).toEqual([]);
      expect(await a.entries.get(id)).toMatchObject({ meal: "lunch", version: 1, deletedAt: null });
    });

    it("updates with a version check and gives the next version", async () => {
      const inserted = await a.entries.insert([entryFor(ids.bread)]);
      const id = inserted.ok ? (inserted.value[0]?.id ?? "") : "";
      expect(await a.entries.update(id, 1, { meal: "dinner" })).toMatchObject({
        ok: true,
        value: { meal: "dinner", version: 2 },
      });
      expect(await a.entries.update(id, 1, { meal: "snacks" })).toEqual({
        ok: false,
        error: { code: "version_conflict", current_version: 2 },
      });
    });

    it("refuses a serving of a different food through the composite key", async () => {
      const inserted = await a.entries.insert([entryFor(ids.bread, ids.slice)]);
      const id = inserted.ok ? (inserted.value[0]?.id ?? "") : "";
      await violates(
        a.entries.update(id, 1, { servingId: ids.bobsServing }),
        "diary_entries_serving_food_fk",
      );
      expect(await a.entries.get(id)).toMatchObject({ servingId: ids.slice, version: 1 });
    });

    it("ignores fields outside the update allowlist", async () => {
      const inserted = await a.entries.insert([entryFor(ids.bread)]);
      const entry = inserted.ok ? inserted.value[0] : undefined;
      const smuggled = {
        meal: "dinner",
        userId: bob.userId,
        foodId: ids.bobsFood,
        client: "evil",
        operationId: randomUUID(),
        id: randomUUID(),
        createdAt: new Date(0),
      } as EntryPatch;
      expect(await a.entries.update(entry?.id ?? "", 1, smuggled)).toMatchObject({
        ok: true,
        value: {
          id: entry?.id,
          meal: "dinner",
          userId: alice.userId,
          foodId: ids.bread,
          client: "web",
          operationId: entry?.operationId,
          createdAt: entry?.createdAt,
        },
      });
      expect(await b.entries.listForDates("2026-10-01", "2026-10-31")).toEqual([]);
    });

    it("soft-deletes only the user's live entries", async () => {
      const inserted = await a.entries.insert([entryFor(ids.bread)]);
      const id = inserted.ok ? (inserted.value[0]?.id ?? "") : "";
      const deleted = await a.entries.softDelete([id, randomUUID()]);
      expect(deleted.map((entry) => entry.id)).toEqual([id]);
      expect(deleted[0]?.version).toBe(2);
      expect(await a.entries.get(id)).toBeNull();
      expect(await a.entries.get(id, { includeDeleted: true })).toMatchObject({ id });
      expect(await a.entries.softDelete([id])).toEqual([]);
    });

    it("cannot be pointed at another user by the input", async () => {
      const smuggled = { ...entryFor(ids.bread), userId: bob.userId, client: "evil" } as EntryInput;
      const result = await a.entries.insert([smuggled]);
      const [row] = await database.db
        .select()
        .from(diaryEntries)
        .where(eq(diaryEntries.id, result.ok ? (result.value[0]?.id ?? "") : ""));
      expect(row).toMatchObject({ userId: alice.userId, client: "web" });
    });
  });

  describe("operations", () => {
    const op = (key: string) => ({
      kind: "log_foods" as const,
      idempotencyKey: key,
      requestHash: "sha256:one",
      status: "applied" as const,
      result: { ok: true },
    });

    it("claims a key once per user and client, and returns the stored operation on repeat", async () => {
      const first = await a.operations.claim(op("shared-key-0001"));
      expect(first).toMatchObject({ claimed: true, operation: { userId: alice.userId, client: "web" } });
      const repeat = await a.operations.claim({ ...op("shared-key-0001"), requestHash: "sha256:two" });
      expect(repeat).toMatchObject({
        claimed: false,
        operation: { id: first.operation.id, requestHash: "sha256:one" },
      });
      expect(await b.operations.claim(op("shared-key-0001"))).toMatchObject({ claimed: true });
    });

    it("does not let another user read or undo an operation", async () => {
      const { operation } = await a.operations.claim(op("private-key-0001"));
      expect(await b.operations.get(operation.id)).toBeNull();
      expect(await b.operations.findByKey("private-key-0001")).toBeNull();
      const aliceUndo = (await a.operations.claim({ ...op(`undo-${randomUUID()}`), kind: "undo" })).operation
        .id;
      const bobUndo = (await b.operations.claim({ ...op(`undo-${randomUUID()}`), kind: "undo" })).operation
        .id;
      expect(await b.operations.markUndone(operation.id, bobUndo)).toBe(false);
      expect(await a.operations.markUndone(operation.id, aliceUndo)).toBe(true);
      expect(await a.operations.markUndone(operation.id, aliceUndo)).toBe(false);
    });

    it("records the scope's grant", async () => {
      const grantId = randomUUID();
      const viaClaude = dataFor(database.db, { ...alice, client: "claude-client", grantId });
      expect(await viaClaude.operations.claim(op("grant-key-0001"))).toMatchObject({
        operation: { grantId, client: "claude-client" },
      });
      expect(await a.operations.findByKey("grant-key-0001")).toBeNull();
    });
  });

  describe("goals and day records", () => {
    it("keeps goals per user", async () => {
      await a.goals.upsert({ effectiveFrom: "2026-10-01", energyKcal: 2200 });
      await a.goals.upsert({ effectiveFrom: "2026-10-01", energyKcal: 2100, proteinG: 150 });
      expect(await a.goals.list()).toMatchObject([{ energyKcal: 2100, proteinG: 150, userId: alice.userId }]);
      expect(await b.goals.list()).toEqual([]);
    });

    it("ignores a smuggled user or date on both day upsert branches", async () => {
      const smuggled = { waterMl: 300, userId: bob.userId, localDate: "2026-01-01" } as DayPatch;
      const inserted = await a.days.upsert("2026-10-27", smuggled);
      expect(inserted).toMatchObject({ userId: alice.userId, localDate: "2026-10-27", waterMl: 300 });
      const updated = await a.days.upsert("2026-10-27", { ...smuggled, waterMl: 400 } as DayPatch);
      expect(updated).toMatchObject({ userId: alice.userId, localDate: "2026-10-27", waterMl: 400 });
      expect(await b.days.get("2026-10-27")).toBeNull();
      expect(await b.days.get("2026-01-01")).toBeNull();
    });

    it("keeps day records per user", async () => {
      await a.days.upsert("2026-10-26", { waterMl: 1250, notes: "Long run" });
      await a.days.upsert("2026-10-26", { exerciseKcal: 300 });
      expect(await a.days.get("2026-10-26")).toMatchObject({
        waterMl: 1250,
        exerciseKcal: 300,
        notes: "Long run",
      });
      expect(await b.days.get("2026-10-26")).toBeNull();
      expect(await b.days.listForDates("2026-10-01", "2026-10-31")).toEqual([]);
      await b.days.upsert("2026-10-26", { waterMl: 500 });
      expect(await a.days.get("2026-10-26")).toMatchObject({ waterMl: 1250 });
    });
  });
});

function perHundred() {
  return {
    energy_kcal: 238,
    energy_kj: 1003,
    fat_g: 3.2,
    saturates_g: 0.6,
    carbohydrate_g: 38.1,
    sugars_g: 2.7,
    fibre_g: 7.5,
    protein_g: 11.4,
    salt_g: 0.9,
  };
}

// The error chain names the constraint, so the case proves which rule rejected the write.
async function violates(query: PromiseLike<unknown>, constraint: string) {
  const error: unknown = await Promise.resolve(query).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error, `expected ${constraint} to reject the write`).not.toBeNull();
  const messages: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    messages.push(current.message);
  }
  expect(messages.join(" | ")).toContain(constraint);
}
