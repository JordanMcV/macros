import { randomUUID } from "node:crypto";
import {
  createFood,
  HISTORY_BOOST_MAX,
  MAX_TOTAL_BOOST,
  normaliseSearchText,
  searchFoods,
  unknownNutrients,
} from "@macros/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { diaryEntries, foodServings, foods, user } from "../src/db/schema.ts";
import { foodFingerprint } from "../src/diary/fingerprint.ts";
import { nutrientsOf } from "../src/diary/present.ts";
import { type DiaryService, diaryService } from "../src/diary/service.ts";
import { type FoodService, foodService } from "../src/foods/service.ts";
import { dataFor, type UserScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

let keyCounter = 0;
const key = () => `food-key-${String(++keyCounter).padStart(6, "0")}`;

function ok<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

// Food rows in any read must match the search_foods output schema.
function validFoods<T extends { foods: unknown[] }>(value: T): T {
  const foodsOnly = value.foods.map((row) =>
    row && typeof row === "object" && "food" in row ? row.food : row,
  );
  const parsed = searchFoods.outputSchema.safeParse({ foods: foodsOnly });
  if (!parsed.success) {
    throw new Error(`Foods do not match the search_foods schema: ${parsed.error.message}`);
  }
  return value;
}

describe.skipIf(!testDatabaseKind)(`food service (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const alice: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  const bob: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  let a: FoodService;
  let b: FoodService;
  let aliceDiary: DiaryService;
  const now = () => new Date("2026-10-26T12:00:00Z");
  const ids = {
    sweet: "",
    unsweet: "",
    bread: "",
    slice: "",
    cofid: "",
    coke: "",
    retired: "",
    france: "",
    milkLitre: "",
    milkJug: "",
    onionEmpty: "",
    onionRaw: "",
  };

  const synced = (name: string, extra: Partial<typeof foods.$inferInsert> = {}) => ({
    kind: "synced" as const,
    source: "off" as const,
    sourceId: randomUUID(),
    sourceRevision: "rev-1",
    normaliserVersion: 1,
    name,
    basis: "mass" as const,
    energyKcal: 100,
    proteinG: 5,
    visibility: "public" as const,
    searchText: normaliseSearchText([name, extra.brand ?? ""].join(" ")),
    ...extra,
  });

  beforeAll(async () => {
    database = await startTestDatabase();
    const { db } = database;
    for (const scope of [alice, bob]) {
      await db
        .insert(user)
        .values({ id: scope.userId, name: "User", email: `${scope.userId}@users.macros.invalid` });
    }
    const insert = async (row: ReturnType<typeof synced>) =>
      (await db.insert(foods).values(row).returning())[0]?.id ?? "";
    ids.sweet = await insert(synced("Greek Yogurt Sweetened", { brand: "Glenisk", energyKcal: 120 }));
    ids.unsweet = await insert(
      synced("Greek Style Natural Yogurt with Live Cultures, Unsweetened", {
        brand: "Glenisk",
        energyKcal: 95,
      }),
    );
    ids.milkLitre = await insert(synced("Avonmore Milk 1L", { brand: "Avonmore", basis: "volume" }));
    ids.milkJug = await insert(synced("Avonmore Milk Jug", { brand: "Avonmore", basis: "volume" }));
    ids.bread = await insert(synced("Wholemeal Bread", { brand: "Brennans", barcode: "5099349001102" }));
    ids.cofid = await insert(
      synced("Yogurt, Greek style, plain", { source: "cofid", sourceId: "12-001", inScope: true }),
    );
    ids.coke = await insert(
      synced("Coke Zero 330ml", { basis: "volume", barcode: "5449000133335", brand: "Coca-Cola" }),
    );
    ids.retired = await insert(
      synced("Greek Style Yogurt Old", { retiredAt: new Date(), barcode: "5000000000001" }),
    );
    ids.france = await insert(synced("Greek Style Yogurt France", { inScope: false }));
    // The production case: an exact-name OFF onion with no label values, and enough close OFF names
    // to push CoFID's raw onions out of the trigram candidates.
    ids.onionEmpty = await insert(
      synced("Onion", { inScope: true, energyKcal: null, proteinG: null, barcode: "2000000000015" }),
    );
    ids.onionRaw = await insert(
      synced("Onions, raw", { source: "cofid", sourceId: "13-001", inScope: true, energyKcal: 36 }),
    );
    for (let index = 0; index < 55; index += 1) {
      await insert(synced(`Onion ${index}`, { inScope: true }));
      await insert(
        synced(`Onion bhajis, recipe ${index}`, { source: "cofid", sourceId: `13-1${index}`, inScope: true }),
      );
    }
    const [slice] = await db
      .insert(foodServings)
      .values({ foodId: ids.bread, label: "1 slice (40 g)", amount: 1, unit: "item", grams: 40 })
      .returning();
    ids.slice = slice?.id ?? "";

    a = foodService({ db, scope: alice, now });
    b = foodService({ db, scope: bob, now });
    aliceDiary = diaryService({ db, scope: alice, timeZone: "Europe/Dublin", now });
    // Alice often logs the sweetened yogurt.
    // Alice often logs the milk jug too.
    for (let count = 0; count < 11; count += 1) {
      ok(
        await aliceDiary.logFoods({
          idempotency_key: key(),
          date: "2026-10-26",
          meal: "breakfast",
          items: [{ food_id: ids.milkJug, millilitres: 200 }],
        }),
      );
    }
    for (let count = 0; count < 12; count += 1) {
      ok(
        await aliceDiary.logFoods({
          idempotency_key: key(),
          date: "2026-10-26",
          meal: "breakfast",
          items: [{ food_id: ids.sweet, grams: 150 }],
        }),
      );
    }
  }, 120_000);
  afterAll(() => database?.close());

  describe("search", () => {
    it('puts the unsweetened yogurt first for "unsweetened", over the often-logged sweetened one', async () => {
      // Without the tiers the sweetened one would win: its similarity alone beats the unsweetened
      // one by more than any boost.
      const candidates = await dataFor(database.db, alice).foods.search("unsweetened greek yogurt", 50);
      const similarity = (id: string) => candidates.find((food) => food.id === id)?.similarity ?? 0;
      expect(similarity(ids.sweet) - similarity(ids.unsweet)).toBeGreaterThan(MAX_TOTAL_BOOST);
      const result = validFoods(ok(await a.search({ query: "unsweetened greek yogurt" })));
      expect(result.foods[0]?.food_id).toBe(ids.unsweet);
      expect(result.foods.find((food) => food.food_id === ids.sweet)?.logged_before).toBe(true);
      expect(result.foods[0]?.logged_before).toBe(false);
    });

    it("lets history order near-equal matches when the query names no variant", async () => {
      // Without history the 1 L carton would win on similarity, by less than the history boost.
      const candidates = await dataFor(database.db, alice).foods.search("avonmore milk", 50);
      const similarity = (id: string) => candidates.find((food) => food.id === id)?.similarity ?? 0;
      const gap = similarity(ids.milkLitre) - similarity(ids.milkJug);
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThan(HISTORY_BOOST_MAX);
      const result = validFoods(ok(await a.search({ query: "avonmore milk" })));
      expect(result.foods.slice(0, 2).map((food) => food.food_id)).toEqual([ids.milkJug, ids.milkLitre]);
    });

    it("returns the fingerprint, servings, basis, and distinguishing attributes", async () => {
      const result = validFoods(ok(await a.search({ query: "brennans wholemeal bread" })));
      const [bread] = await database.db.select().from(foods).where(eq(foods.id, ids.bread));
      expect(result.foods[0]).toMatchObject({
        food_id: ids.bread,
        brand: "Brennans",
        basis: "mass",
        servings: [{ serving_id: ids.slice, label: "1 slice (40 g)", grams: 40, ml: null }],
        food_revision: foodFingerprint({ basis: "mass", per_100: nutrientsOf(bread ?? required()) }),
        source: "off",
        logged_before: false,
      });
      expect(result.foods[0]?.quality_notes).toContain("7 of 9 nutrients unknown");
    });

    it("credits CoFID foods with the dataset, the licence link, and the changes made", async () => {
      const result = validFoods(ok(await a.search({ query: "greek style yogurt plain", limit: 20 })));
      const cofid = result.foods.find((food) => food.food_id === ids.cofid);
      expect(cofid?.source).toBe("cofid");
      expect(cofid?.quality_notes).toEqual(
        expect.arrayContaining([
          "Generic food: UK CoFID Labelling dataset rev-1, Quadram Institute Bioscience",
          "Licence CC BY-NC-SA 4.0: https://creativecommons.org/licenses/by-nc-sa/4.0/",
          "Changed by macros: starch left out; missing kcal or kJ derived; trace as 0",
          "Changed by macros: whitespace in names tidied; values rounded for display",
        ]),
      );
    });

    it("hides retired and out-of-scope foods and respects the limit", async () => {
      const result = validFoods(ok(await a.search({ query: "greek style yogurt", limit: 20 })));
      const found = result.foods.map((food) => food.food_id);
      expect(found).not.toContain(ids.retired);
      expect(found).not.toContain(ids.france);
      expect(ok(await a.search({ query: "greek style yogurt", limit: 2 })).foods).toHaveLength(2);
    });

    it("shows an out-of-scope food on its exact barcode and lets the user log it, but not in text search", async () => {
      const [france] = await database.db
        .update(foods)
        .set({ barcode: "3000000000000" })
        .where(eq(foods.id, ids.france))
        .returning();
      expect(
        validFoods(ok(await a.search({ barcode: "3000000000000" }))).foods.map((food) => food.food_id),
      ).toEqual([france?.id]);
      expect(
        ok(await a.search({ query: "greek style yogurt france" })).foods.map((food) => food.food_id),
      ).not.toContain(france?.id);
      const bobDiary = diaryService({ db: database.db, scope: bob, timeZone: "Europe/Dublin", now });
      expect(
        await bobDiary.logFoods({
          idempotency_key: key(),
          date: "2026-10-26",
          meal: "snacks",
          items: [{ food_id: france?.id ?? "", grams: 100 }],
        }),
      ).toMatchObject({ ok: true });
    });

    it("puts the CoFID food first for a generic query, even when closer OFF names fill the candidates", async () => {
      const closest = await dataFor(database.db, alice).foods.search("onion", 50);
      expect(closest.map((food) => food.id)).not.toContain(ids.onionRaw);
      const result = validFoods(ok(await a.search({ query: "onion", limit: 20 })));
      expect(result.foods[0]?.food_id).toBe(ids.onionRaw);
    });

    it("leaves a synced food with no energy out of text search, but finds it by barcode", async () => {
      const result = ok(await a.search({ query: "onion", limit: 20 }));
      expect(result.foods.map((food) => food.food_id)).not.toContain(ids.onionEmpty);
      expect(ok(await a.search({ barcode: "2000000000015" })).foods.map((food) => food.food_id)).toEqual([
        ids.onionEmpty,
      ]);
    });

    it("finds foods by exact barcode", async () => {
      expect(
        validFoods(ok(await a.search({ barcode: "5449000133335" }))).foods.map((food) => food.food_id),
      ).toEqual([ids.coke]);
      expect(ok(await a.search({ barcode: "5000000000001" })).foods).toEqual([]);
      expect(ok(await a.search({ barcode: "1234567890123" })).foods).toEqual([]);
    });

    it("refuses an over-long query and invalid input with invalid_request", async () => {
      expect(await a.search({ query: "ß".repeat(150) })).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      });
      expect(await a.search({ query: "x", barcode: "123" })).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      });
      expect(await a.search({ query: "x", limit: 21 })).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      });
    });
  });

  describe("create_food", () => {
    it("converts values per serving to per 100 g and keeps the serving", async () => {
      const created = createFood.outputSchema.parse(
        ok(
          await b.createFood({
            idempotency_key: key(),
            name: "Protein bar",
            brand: "Bob's Kitchen",
            barcode: "5012345678900",
            values_per: "serving",
            serving: { label: "1 bar (35 g)", grams: 35 },
            nutrients: { energy_kcal: 200, protein_g: 20, sugars_g: 3, carbohydrate_g: 15 },
          }),
        ),
      );
      expect(created.food).toMatchObject({
        basis: "mass",
        source: "custom",
        servings: [{ label: "1 bar (35 g)", grams: 35, ml: null }],
        per_100: { energy_kcal: 571, protein_g: 57.1, energy_kj: 2391 },
      });
      expect(created.warnings).toEqual([]);
      const [row] = await database.db.select().from(foods).where(eq(foods.id, created.food.food_id));
      expect(row?.energyKcal).toBeCloseTo(200 / 0.35, 10);
      expect(row).toMatchObject({ ownerUserId: bob.userId, visibility: "private", kind: "custom" });
    });

    it("stores per 100 ml values and returns advisory warnings without changing values", async () => {
      const created = createFood.outputSchema.parse(
        ok(
          await b.createFood({
            idempotency_key: key(),
            name: "Fruit smoothie",
            values_per: "100ml",
            nutrients: { energy_kj: 250, carbohydrate_g: 10, sugars_g: 14, sodium_mg: 20 },
          }),
        ),
      );
      expect(created.food).toMatchObject({
        basis: "volume",
        per_100: { sugars_g: 14, carbohydrate_g: 10, salt_g: 0.05 },
      });
      expect(created.warnings).toEqual([{ code: "sugars_above_carbohydrate", value: 14, limit: 10 }]);
      expect(created.food.quality_notes.join(" ")).toContain("energy_kcal");
      // A derived value keeps the declared field and unit it came from.
      const [row] = await database.db.select().from(foods).where(eq(foods.id, created.food.food_id));
      expect(row?.nutrientMeta).toMatchObject({
        energy_kj: { source_field: "energy_kj (label per 100ml)", original_unit: "kJ", qualifier: null },
        energy_kcal: {
          source_field: "energy_kj (label per 100ml)",
          original_unit: "kJ",
          qualifier: "derived",
        },
        salt_g: { source_field: "sodium_mg (label per 100ml)", original_unit: "mg", qualifier: "derived" },
        sugars_g: { source_field: "sugars_g (label per 100ml)", original_unit: "g", qualifier: null },
      });
    });

    it("replays the same request and refuses invalid input", async () => {
      const request = {
        idempotency_key: key(),
        name: "Seeded sourdough",
        values_per: "100g" as const,
        nutrients: { energy_kcal: 260 },
      };
      const first = ok(await b.createFood(request));
      expect(ok(await b.createFood(request))).toEqual(first);
      expect(await b.createFood({ ...request, idempotency_key: key(), values_per: "serving" })).toMatchObject(
        {
          ok: false,
          error: { code: "invalid_request" },
        },
      );
      expect(await b.createFood({ ...request, nutrients: { energy_kcal: 300 } })).toMatchObject({
        ok: false,
        error: { code: "idempotency_conflict" },
      });
    });
  });

  describe("privacy of custom foods", () => {
    it("keeps a custom food out of another user's search, barcode lookup, and my foods", async () => {
      const mine = validFoods(ok(await b.mine()));
      expect(mine.foods.map((food) => food.name)).toEqual([
        "Fruit smoothie",
        "Protein bar",
        "Seeded sourdough",
      ]);
      const bar = mine.foods.find((food) => food.name === "Protein bar");
      expect(
        validFoods(ok(await b.search({ barcode: "5012345678900" }))).foods.map((food) => food.food_id),
      ).toEqual([bar?.food_id]);
      expect(ok(await a.search({ barcode: "5012345678900" })).foods).toEqual([]);
      expect(ok(await a.search({ query: "protein bar" })).foods.map((food) => food.food_id)).not.toContain(
        bar?.food_id,
      );
      expect(ok(await a.mine()).foods).toEqual([]);
      expect(
        await aliceDiary.logFoods({
          idempotency_key: key(),
          date: "2026-10-26",
          meal: "snacks",
          items: [{ food_id: bar?.food_id ?? "", grams: 35 }],
        }),
      ).toMatchObject({ ok: false, error: { code: "food_not_found" } });
    });
  });

  describe("recent and frequent", () => {
    it("lists recent foods newest first with the last quantity", async () => {
      ok(
        await aliceDiary.logFoods({
          idempotency_key: key(),
          date: "2026-10-26",
          meal: "lunch",
          items: [{ food_id: ids.bread, serving_id: ids.slice, count: 2 }],
        }),
      );
      const recent = validFoods(ok(await a.recent(10)));
      expect(recent.foods.map((row) => row.food.food_id)).toEqual([ids.bread, ids.sweet, ids.milkJug]);
      expect(recent.foods[0]).toMatchObject({
        last_quantity: { serving_id: ids.slice, count: 2 },
        food: { logged_before: true },
      });
      expect(Number.isNaN(Date.parse(recent.foods[0]?.last_logged_at ?? ""))).toBe(false);
      expect(ok(await b.recent(10)).foods.map((row) => row.food.food_id)).toEqual([ids.france]);
    });

    it("counts frequent foods over 90 days by the database clock", async () => {
      const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
      await database.db.insert(diaryEntries).values(
        Array.from({ length: 20 }, () => ({
          userId: alice.userId,
          localDate: "2026-07-01",
          meal: "lunch" as const,
          foodId: ids.coke,
          quantity: 330,
          quantityUnit: "ml" as const,
          amount: 330,
          energyKcal: 1,
          basisSnapshot: {
            basis: "volume" as const,
            per_100: { ...unknownNutrients(), energy_kcal: 0.3 },
            grams_per_ml: null,
          },
          conversion: { via: "direct" as const, grams_per_ml: null },
          foodLabel: "Coke Zero 330ml",
          client: "web",
          operationId: randomUUID(),
          resolvedTimeZone: "Europe/Dublin",
          recordedAt: old,
        })),
      );
      const frequent = validFoods(ok(await a.frequent(10)));
      expect(frequent.foods.map((row) => [row.food.food_id, row.times_logged])).toEqual([
        [ids.sweet, 12],
        [ids.milkJug, 11],
        [ids.bread, 1],
      ]);
      // The old coke entries count for recent (any time), not for frequent.
      expect(ok(await a.recent(10)).foods.map((row) => row.food.food_id)).toContain(ids.coke);
    });

    it("filters hidden foods before the limit, so a retired food never takes a place", async () => {
      const ghost = (await database.db.insert(foods).values(synced("Discontinued Snack Bar")).returning())[0]
        ?.id;
      for (let count = 0; count < 30; count += 1) {
        ok(
          await aliceDiary.logFoods({
            idempotency_key: key(),
            date: "2026-10-26",
            meal: "snacks",
            items: [{ food_id: ghost ?? "", grams: 30 }],
          }),
        );
      }
      await database.db
        .update(foods)
        .set({ retiredAt: new Date() })
        .where(eq(foods.id, ghost ?? ""));
      // The retired bar is both the newest and the most frequent; limit 1 must still return a food.
      expect(validFoods(ok(await a.recent(1))).foods.map((row) => row.food.food_id)).toEqual([ids.bread]);
      expect(validFoods(ok(await a.frequent(1))).foods.map((row) => row.food.food_id)).toEqual([ids.sweet]);
    });

    it.each([0, 51, 1.5, Number.NaN])("refuses a list limit of %d", async (limit) => {
      expect(await a.recent(limit)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect(await a.frequent(limit)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    });
  });
});

function required(): never {
  throw new Error("Missing test row");
}
