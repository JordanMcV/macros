import { randomUUID } from "node:crypto";
import { normaliseSearchText } from "@macros/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dayRecords, diaryEntries, foodServings, foods, goals, operations, user } from "../src/db/schema.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

type FoodRow = typeof foods.$inferInsert;
type EntryRow = typeof diaryEntries.$inferInsert;

const syncedFood = (overrides: Partial<FoodRow> = {}): FoodRow => ({
  kind: "synced",
  source: "off",
  sourceId: randomUUID(),
  sourceRevision: "001792800000.0000000027",
  normaliserVersion: 1,
  barcode: "5099349001102",
  name: "Brennans Wholemeal Bread",
  brand: "Brennans",
  basis: "mass",
  energyKcal: 238,
  proteinG: 11.4,
  visibility: "public",
  searchText: normaliseSearchText("Brennans Wholemeal Bread Brennans"),
  ...overrides,
});

describe.skipIf(!testDatabaseKind)(`schema part 2 (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const userId = randomUUID();
  let breadId: string;
  let sliceId: string;
  let colaServingId: string;

  const entry = (overrides: Partial<EntryRow> = {}): EntryRow => ({
    userId,
    localDate: "2026-10-26",
    meal: "lunch",
    foodId: breadId,
    servingId: sliceId,
    quantity: 2,
    quantityUnit: "serving",
    amount: 80,
    energyKcal: 190.4,
    basisSnapshot: { basis: "mass", per_100: emptyPer100(), grams_per_ml: null },
    conversion: { via: "direct", grams_per_ml: null },
    foodLabel: "Brennans Wholemeal Bread",
    servingLabel: "1 slice (40 g)",
    client: "claude",
    operationId: randomUUID(),
    resolvedTimeZone: "Europe/Dublin",
    ...overrides,
  });

  beforeAll(async () => {
    database = await startTestDatabase();
    const { db } = database;
    await db.insert(user).values({ id: userId, name: "Sam", email: `${userId}@users.macros.invalid` });
    const [bread] = await db.insert(foods).values(syncedFood()).returning();
    breadId = bread?.id ?? "";
    const [slice] = await db
      .insert(foodServings)
      .values({
        foodId: breadId,
        sourceKey: "serving",
        label: "1 slice (40 g)",
        amount: 1,
        unit: "item",
        grams: 40,
      })
      .returning();
    sliceId = slice?.id ?? "";
    const [cola] = await db
      .insert(foods)
      .values(syncedFood({ name: "Coca-Cola Zero", basis: "volume", searchText: "coca cola zero" }))
      .returning();
    const [can] = await db
      .insert(foodServings)
      .values({ foodId: cola?.id ?? "", label: "1 can", amount: 1, unit: "item", ml: 330 })
      .returning();
    colaServingId = can?.id ?? "";
  }, 120_000);
  afterAll(() => database?.close());

  describe("foods", () => {
    it("stores a custom food owned by a user", async () => {
      await database.db.insert(foods).values({
        kind: "custom",
        source: "custom",
        name: "Seeded sourdough",
        basis: "mass",
        ownerUserId: userId,
        visibility: "private",
        searchText: "seeded sourdough",
      });
    });

    it.each<[string, Partial<FoodRow>, string]>([
      ["a synced food with an owner", { ownerUserId: userId }, "foods_synced_check"],
      ["a synced food without a source revision", { sourceRevision: null }, "foods_synced_check"],
      ["a synced food that is private", { visibility: "private" }, "foods_synced_check"],
      [
        "a custom food without an owner",
        { kind: "custom", source: "custom", visibility: "private" },
        "foods_custom_check",
      ],
      ["a negative nutrient", { fatG: -1 }, "foods_fat_g_check"],
      ["a NaN nutrient", { fatG: Number.NaN }, "foods_fat_g_check"],
      ["an infinite nutrient", { saltG: Number.POSITIVE_INFINITY }, "foods_salt_g_check"],
      ["a barcode with letters", { barcode: "50993A" }, "foods_barcode_check"],
      ["an empty name", { name: "" }, "foods_name_check"],
      ["an unknown basis", { basis: "weight" as FoodRow["basis"] }, "foods_basis_check"],
    ])("rejects %s", async (_label, overrides, constraint) => {
      await violates(database.db.insert(foods).values(syncedFood(overrides)), constraint);
    });

    it("keeps synced foods unique per source record, but lets a custom food share a barcode", async () => {
      const sourceId = randomUUID();
      await database.db.insert(foods).values(syncedFood({ sourceId }));
      await violates(
        database.db.insert(foods).values(syncedFood({ sourceId })),
        "foods_source_source_id_unique",
      );
      await database.db.insert(foods).values(syncedFood({ source: "cofid", sourceId, barcode: null }));
      await database.db.insert(foods).values({
        kind: "custom",
        source: "custom",
        barcode: "5099349001102",
        name: "My bread",
        basis: "mass",
        ownerUserId: userId,
        visibility: "private",
        searchText: "my bread",
      });
    });

    it("stores nutrient values at full precision", async () => {
      const value = 0.1 + 0.2;
      const [row] = await database.db
        .insert(foods)
        .values(syncedFood({ energyKj: 527 * 4.184, saltG: value }))
        .returning();
      const [read] = await database.db
        .select()
        .from(foods)
        .where(eq(foods.id, row?.id ?? ""));
      expect(read?.saltG).toBe(value);
      expect(read?.energyKj).toBe(527 * 4.184);
    });
  });

  describe("food servings", () => {
    it.each([
      ["no amount in either unit", {}, "food_servings_size_check"],
      ["a zero weight", { grams: 0 }, "food_servings_grams_check"],
      ["an infinite volume", { ml: Number.POSITIVE_INFINITY }, "food_servings_ml_check"],
      ["an unknown unit", { grams: 40, unit: "slice" }, "food_servings_unit_check"],
    ])("rejects a serving with %s", async (_label, overrides, constraint) => {
      await violates(
        database.db.insert(foodServings).values({
          foodId: breadId,
          label: "x",
          amount: 1,
          unit: "item",
          ...overrides,
        } as typeof foodServings.$inferInsert),
        constraint,
      );
    });

    it("allows one live serving per source key, and a retired one beside it", async () => {
      await violates(
        database.db.insert(foodServings).values({
          foodId: breadId,
          sourceKey: "serving",
          label: "1 slice",
          amount: 1,
          unit: "item",
          grams: 42,
        }),
        "food_servings_food_id_source_key_unique",
      );
      await database.db
        .update(foodServings)
        .set({ retiredAt: new Date() })
        .where(eq(foodServings.id, sliceId));
      await database.db.insert(foodServings).values({
        foodId: breadId,
        sourceKey: "serving",
        label: "1 slice",
        amount: 1,
        unit: "item",
        grams: 42,
        revision: 2,
      });
    });
  });

  describe("diary entries", () => {
    it("stores a serving entry and a quick-add entry", async () => {
      await database.db.insert(diaryEntries).values(entry());
      await database.db.insert(diaryEntries).values(
        entry({
          foodId: null,
          servingId: null,
          quantity: null,
          quantityUnit: null,
          amount: null,
          basisSnapshot: null,
          conversion: null,
          servingLabel: null,
          foodLabel: "Office cake",
          energyKcal: 350,
        }),
      );
    });

    it("keeps the basis snapshot with its frozen density", async () => {
      const snapshot = { basis: "mass" as const, per_100: emptyPer100(), grams_per_ml: 1.032 };
      const [row] = await database.db
        .insert(diaryEntries)
        .values(entry({ basisSnapshot: snapshot }))
        .returning();
      expect(row?.basisSnapshot).toEqual(snapshot);
    });

    it("rejects a serving that belongs to another food (composite key)", async () => {
      await violates(
        database.db.insert(diaryEntries).values(entry({ servingId: colaServingId })),
        "diary_entries_serving_food_fk",
      );
    });

    it("rejects a serving without a food", async () => {
      await violates(
        database.db.insert(diaryEntries).values(
          entry({
            foodId: null,
            quantity: null,
            quantityUnit: null,
            amount: null,
            basisSnapshot: null,
            conversion: null,
          }),
        ),
        "diary_entries_serving_check",
      );
    });

    it.each<[string, Partial<EntryRow>, string]>([
      ["330 servings", { quantity: 330 }, "diary_entries_quantity_check"],
      ["a zero quantity", { quantity: 0 }, "diary_entries_quantity_check"],
      ["a negative quantity", { quantity: -1 }, "diary_entries_quantity_check"],
      ["a NaN quantity", { quantity: Number.NaN }, "diary_entries_quantity_check"],
      [
        "more than 5,000 g",
        { servingId: null, quantityUnit: "g", quantity: 5000.5 },
        "diary_entries_quantity_check",
      ],
      [
        "a serving id with a gram quantity",
        { quantityUnit: "g", quantity: 80 },
        "diary_entries_serving_check",
      ],
      ["a serving quantity without a serving id", { servingId: null }, "diary_entries_serving_check"],
      ["a food entry without a snapshot", { basisSnapshot: null }, "diary_entries_food_shape_check"],
      ["a food entry without a conversion", { conversion: null }, "diary_entries_food_shape_check"],
      ["a food entry without an amount", { amount: null }, "diary_entries_food_shape_check"],
      [
        "a quick add with a quantity",
        {
          foodId: null,
          servingId: null,
          quantityUnit: null,
          amount: null,
          basisSnapshot: null,
          conversion: null,
        },
        "diary_entries_food_shape_check",
      ],
      ["a negative consumed nutrient", { proteinG: -0.1 }, "diary_entries_protein_g_check"],
      ["an unknown meal", { meal: "brunch" as EntryRow["meal"] }, "diary_entries_meal_check"],
      ["a zero version", { version: 0 }, "diary_entries_version_check"],
    ])("rejects %s", async (_label, overrides, constraint) => {
      await violates(database.db.insert(diaryEntries).values(entry(overrides)), constraint);
    });

    it("accepts the quantity bounds themselves", async () => {
      await database.db.insert(diaryEntries).values(entry({ quantity: 50, amount: 2000 }));
      await database.db
        .insert(diaryEntries)
        .values(entry({ servingId: null, quantityUnit: "g", quantity: 5000, amount: 5000 }));
    });
  });

  describe("operations", () => {
    const operation = (key: string) => ({
      userId,
      client: "claude",
      kind: "log_foods" as const,
      idempotencyKey: key,
      requestHash: "sha256:abc",
      resolvedDate: "2026-10-26",
      resolvedTimeZone: "Europe/Dublin",
      status: "applied" as const,
      result: { ok: true },
    });

    it("claims a key once per user and client", async () => {
      await database.db.insert(operations).values(operation("key-00000001"));
      await violates(
        database.db.insert(operations).values(operation("key-00000001")),
        "operations_user_client_key_unique",
      );
      await database.db.insert(operations).values({ ...operation("key-00000001"), client: "chatgpt" });
    });

    describe("update guard", () => {
      const completed = async (key: string) => {
        const [row] = await database.db
          .insert(operations)
          .values({ ...operation(key), status: "pending", result: {} })
          .returning();
        await database.db
          .update(operations)
          .set({ status: "applied", result: { ok: true }, affected: ["e"], beforeImages: [{ id: "e" }] })
          .where(eq(operations.id, row?.id ?? ""));
        return row?.id ?? "";
      };
      const update = (id: string, set: Partial<typeof operations.$inferInsert>) =>
        database.db.update(operations).set(set).where(eq(operations.id, id));

      it("lets a pending operation complete once", async () => {
        const id = await completed("guard-key-0001");
        const [row] = await database.db.select().from(operations).where(eq(operations.id, id));
        expect(row).toMatchObject({ status: "applied", result: { ok: true }, affected: ["e"] });
      });

      it.each<[string, Partial<typeof operations.$inferInsert>, string]>([
        ["the status", { status: "rejected" }, "a completed operation is immutable"],
        ["the result", { result: { ok: false } }, "a completed operation is immutable"],
        ["the affected ids", { affected: [] }, "a completed operation is immutable"],
        ["the before-images", { beforeImages: [] }, "a completed operation is immutable"],
        [
          "the idempotency key",
          { idempotencyKey: "guard-key-other" },
          "operations identity columns are immutable",
        ],
        ["the request hash", { requestHash: "sha256:other" }, "operations identity columns are immutable"],
        ["the user", { userId: randomUUID() }, "operations identity columns are immutable"],
        ["the client", { client: "other" }, "operations identity columns are immutable"],
        ["the kind", { kind: "undo" }, "operations identity columns are immutable"],
        ["the resolved date", { resolvedDate: "2026-10-27" }, "operations identity columns are immutable"],
        ["the creation time", { createdAt: new Date(0) }, "operations identity columns are immutable"],
      ])("refuses to change %s of a completed operation", async (_label, set, message) => {
        await violates(update(await completed(`guard-${randomUUID()}`), set), message);
      });

      it("refuses to leave pending except to complete", async () => {
        const [row] = await database.db
          .insert(operations)
          .values({ ...operation(`pending-${randomUUID()}`), status: "pending", result: {} })
          .returning();
        await violates(
          update(row?.id ?? "", { result: { partial: true } }),
          "a pending operation can only complete",
        );
      });

      const undoOperation = async (owner = userId) => {
        const [row] = await database.db
          .insert(operations)
          .values({ ...operation(`undo-${randomUUID()}`), userId: owner, kind: "undo" })
          .returning();
        return row?.id ?? "";
      };

      it("sets undone_by once, and only on an applied operation", async () => {
        const id = await completed("guard-key-undo");
        await update(id, { undoneBy: await undoOperation() });
        await violates(update(id, { undoneBy: await undoOperation() }), "undone_by is set once");
        await violates(update(id, { undoneBy: null }), "undone_by is set once");
        const [rejected] = await database.db
          .insert(operations)
          .values({ ...operation(`rejected-${randomUUID()}`), status: "rejected" })
          .returning();
        await violates(
          update(rejected?.id ?? "", { undoneBy: await undoOperation() }),
          "undone_by is set once",
        );
      });

      it("needs undone_by to name an undo operation of the same user", async () => {
        const otherUser = randomUUID();
        await database.db
          .insert(user)
          .values({ id: otherUser, name: "Other", email: `${otherUser}@users.macros.invalid` });
        const message = "undone_by must name an undo operation of the same user";
        await violates(update(await completed(`ref-${randomUUID()}`), { undoneBy: randomUUID() }), message);
        await violates(
          update(await completed(`ref-${randomUUID()}`), {
            undoneBy: await completed(`ref-${randomUUID()}`),
          }),
          message,
        );
        await violates(
          update(await completed(`ref-${randomUUID()}`), { undoneBy: await undoOperation(otherUser) }),
          message,
        );
      });

      it("checks undone_by at commit, so the undo can be recorded in the same transaction", async () => {
        const id = await completed(`deferred-${randomUUID()}`);
        const undoId = randomUUID();
        await database.db.transaction(async (tx) => {
          await tx.update(operations).set({ undoneBy: undoId }).where(eq(operations.id, id));
          await tx.insert(operations).values({ ...operation(`undo-${undoId}`), id: undoId, kind: "undo" });
        });
        const [row] = await database.db.select().from(operations).where(eq(operations.id, id));
        expect(row?.undoneBy).toBe(undoId);
      });
    });

    it("never deletes a row", async () => {
      const [row] = await database.db.insert(operations).values(operation("key-00000002")).returning();
      await violates(
        database.db.delete(operations).where(eq(operations.id, row?.id ?? "")),
        "operations rows are never deleted",
      );
      await violates(database.db.execute(sql`truncate operations`), "operations rows are never deleted");
      expect(
        await database.db
          .select()
          .from(operations)
          .where(eq(operations.id, row?.id ?? "")),
      ).toHaveLength(1);
    });

    it("rejects a short key and an unknown kind", async () => {
      await violates(
        database.db.insert(operations).values(operation("short")),
        "operations_idempotency_key_check",
      );
      await violates(
        database.db
          .insert(operations)
          .values({ ...operation("key-00000003"), kind: "export" as "log_foods" }),
        "operations_kind_check",
      );
    });
  });

  describe("goals and day records", () => {
    it("keeps one goal per user and date", async () => {
      await database.db.insert(goals).values({ userId, effectiveFrom: "2026-10-01", energyKcal: 2200 });
      await violates(
        database.db.insert(goals).values({ userId, effectiveFrom: "2026-10-01", energyKcal: 2000 }),
        "goals_pkey",
      );
      await violates(
        database.db.insert(goals).values({ userId, effectiveFrom: "2026-10-02", proteinG: -5 }),
        "goals_protein_g_check",
      );
    });

    it("keeps one day record per user and date, with bounded notes", async () => {
      await database.db.insert(dayRecords).values({ userId, localDate: "2026-10-26", waterMl: 1250 });
      await violates(
        database.db.insert(dayRecords).values({ userId, localDate: "2026-10-26" }),
        "day_records_pkey",
      );
      await violates(
        database.db.insert(dayRecords).values({ userId, localDate: "2026-10-27", notes: "x".repeat(2001) }),
        "day_records_notes_check",
      );
    });
  });

  describe("search indexes", () => {
    it("finds foods by trigram similarity on search_text", async () => {
      const query = normaliseSearchText("brennan wholemeal");
      const result = await database.db.execute(
        sql`select name, similarity(search_text, ${query}) as score from foods where search_text % ${query} order by score desc limit 1`,
      );
      const rows = (result as unknown as { rows: { name: string; score: number }[] }).rows;
      expect(rows[0]?.name).toBe("Brennans Wholemeal Bread");
      expect(Number(rows[0]?.score)).toBeGreaterThan(0.3);
    });

    it("has the trigram and barcode indexes", async () => {
      const result = await database.db.execute(
        sql`select indexname, indexdef from pg_indexes where tablename = 'foods'`,
      );
      const indexes = (result as unknown as { rows: { indexname: string; indexdef: string }[] }).rows;
      expect(indexes.find((index) => index.indexname === "foods_search_text_trgm_idx")?.indexdef).toMatch(
        /gin \(search_text gin_trgm_ops\)/,
      );
      expect(indexes.map((index) => index.indexname)).toContain("foods_barcode_idx");
    });
  });
});

// The error chain names the constraint, so each case proves which rule rejected the row.
async function violates(query: PromiseLike<unknown>, constraint: string) {
  const error: unknown = await Promise.resolve(query).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error, `expected ${constraint} to reject the row`).not.toBeNull();
  const messages: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    messages.push(current.message);
  }
  expect(messages.join(" | ")).toContain(constraint);
}

function emptyPer100() {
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
