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

    it("leaves the CoFID credit out of each food's quality notes", async () => {
      const result = validFoods(ok(await a.search({ query: "greek style yogurt plain", limit: 20 })));
      const cofid = result.foods.find((food) => food.food_id === ids.cofid);
      expect(cofid?.source).toBe("cofid");
      expect(cofid?.quality_notes.join(" ")).not.toMatch(/CoFID|Licence|Changed by macros/);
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

  describe("search for the usual food", () => {
    const usual = { semi: "", whole: "", cofidWhole: "", crisps: "" };
    const carol: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
    let c: FoodService;

    beforeAll(async () => {
      await database.db
        .insert(user)
        .values({ id: carol.userId, name: "User", email: `${carol.userId}@users.macros.invalid` });
      c = foodService({ db: database.db, scope: carol, now });
      const carolDiary = diaryService({ db: database.db, scope: carol, timeZone: "Europe/Dublin", now });
      const insert = async (row: ReturnType<typeof synced>) =>
        (await database.db.insert(foods).values(row).returning())[0]?.id ?? "";
      usual.semi = await insert(synced("Semi-skimmed milk", { brand: "Lakeland" }));
      usual.whole = await insert(synced("Whole milk", { brand: "Lakeland" }));
      usual.cofidWhole = await insert(
        synced("Milk, whole, pasteurised, average", {
          source: "cofid",
          sourceId: "14-001",
          inScope: true,
        }),
      );
      usual.crisps = await insert(synced("Cheese & onion crisps", { brand: "Tayto", inScope: true }));
      const log = async (food_id: string, times: number) => {
        for (let count = 0; count < times; count += 1) {
          ok(
            await carolDiary.logFoods({
              idempotency_key: key(),
              date: "2026-10-25",
              meal: "snacks",
              items: [{ food_id, grams: 100 }],
            }),
          );
        }
      };
      await log(usual.semi, 5);
      await log(usual.whole, 1);
      await log(usual.crisps, 12);
    });

    it('finds and ranks the usual milk first for "milk", though trigram search alone misses it', async () => {
      const closest = (await dataFor(database.db, carol).foods.search("milk", 50)).map((food) => food.id);
      expect(closest).not.toContain(usual.semi);
      const result = validFoods(ok(await c.search({ query: "milk" })));
      expect(result.foods.slice(0, 3).map((food) => food.food_id)).toEqual([
        usual.semi,
        usual.whole,
        usual.cofidWhole,
      ]);
      expect(result.foods[0]?.logged_before).toBe(true);
    });

    it("ignores amount words in the query", async () => {
      const result = ok(await c.search({ query: "a pint of milk" }));
      expect(result.foods[0]?.food_id).toBe(usual.semi);
    });

    it('still puts whole milk first for "whole milk"', async () => {
      const result = ok(await c.search({ query: "whole milk" }));
      expect(result.foods[0]?.food_id).toBe(usual.whole);
      expect(result.foods.map((food) => food.food_id)).not.toContain(usual.semi);
    });

    it("does not lift a logged food whose main word the query does not name", async () => {
      const result = ok(await c.search({ query: "onion", limit: 20 }));
      expect(result.foods[0]?.food_id).toBe(ids.onionRaw);
      expect(ok(await c.search({ query: "crisps" })).foods[0]?.food_id).toBe(usual.crisps);
    });

    it("keeps the usual food per user", async () => {
      const result = ok(await a.search({ query: "milk" }));
      expect(result.foods.map((food) => food.food_id)).not.toContain(usual.semi);
      expect(result.foods[0]?.food_id).toBe(usual.cofidWhole);
    });
  });

  describe("search for an explicit variant against the usual food", () => {
    const scope: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
    const made = { ten: "", zero: "", peanut: "", butter: "", milk: "" };
    let service: FoodService;

    beforeAll(async () => {
      await database.db
        .insert(user)
        .values({ id: scope.userId, name: "User", email: `${scope.userId}@users.macros.invalid` });
      service = foodService({ db: database.db, scope, now });
      const diary = diaryService({ db: database.db, scope, timeZone: "Europe/Dublin", now });
      const insert = async (row: ReturnType<typeof synced>) =>
        (await database.db.insert(foods).values(row).returning())[0]?.id ?? "";
      made.ten = await insert(synced("Greek yoghurt 10%", { brand: "Fage" }));
      made.zero = await insert(synced("Greek yoghurt 0%", { brand: "Fage" }));
      made.peanut = await insert(synced("Peanut butter", { brand: "Whole Earth" }));
      made.butter = await insert(synced("Butter", { brand: "Kerrygold" }));
      made.milk = await insert(synced("Organic semi skimmed milk", { brand: "Avonmore" }));
      const chocolates: string[] = [];
      for (let index = 0; index < 210; index += 1) {
        chocolates.push(await insert(synced(`Milk chocolate bar ${index}`, { brand: "Choc" })));
      }
      const log = async (foodIds: string[]) => {
        for (let start = 0; start < foodIds.length; start += 20) {
          ok(
            await diary.logFoods({
              idempotency_key: key(),
              date: "2026-10-25",
              meal: "snacks",
              items: foodIds.slice(start, start + 20).map((food_id) => ({ food_id, grams: 100 })),
            }),
          );
        }
      };
      await log([made.ten, made.ten, made.ten, made.peanut, made.peanut]);
      await log(Array.from({ length: 10 }, () => made.milk));
      await log(chocolates);
    });

    it('puts the 0% yoghurt first for "0% greek yoghurt", though the 10% one is usual', async () => {
      const result = ok(await service.search({ query: "0% greek yoghurt" }));
      expect(result.foods[0]?.food_id).toBe(made.zero);
    });

    it('puts butter first for "butter", though peanut butter is usual', async () => {
      const result = ok(await service.search({ query: "butter" }));
      expect(result.foods[0]?.food_id).toBe(made.butter);
    });

    it("finds the usual milk among more than 200 logged foods that share the word", async () => {
      const result = ok(await service.search({ query: "milk" }));
      expect(result.foods[0]?.food_id).toBe(made.milk);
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

    it.each([0, 101, 1.5, Number.NaN])("refuses a list limit of %d", async (limit) => {
      expect(await a.recent(limit)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect(await a.frequent(limit)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    });
  });

  describe("pairings", () => {
    const carol: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
    let c: FoodService;
    const pair = { oats: "", berries: "", honey: "", gone: "" };

    beforeAll(async () => {
      const { db } = database;
      await db
        .insert(user)
        .values({ id: carol.userId, name: "User", email: `${carol.userId}@users.macros.invalid` });
      const insert = async (row: ReturnType<typeof synced>) =>
        (await db.insert(foods).values(row).returning())[0]?.id ?? "";
      pair.oats = await insert(synced("Porridge Oats", { brand: "Flahavans" }));
      pair.berries = await insert(synced("Blueberries"));
      pair.honey = await insert(synced("Clear Honey"));
      pair.gone = await insert(synced("Discontinued Granola"));
      c = foodService({ db, scope: carol, now });
      const carolDiary = diaryService({ db, scope: carol, timeZone: "Europe/Dublin", now });
      const log = async (date: string, meal: "breakfast" | "lunch", items: Record<string, unknown>[]) =>
        ok(await carolDiary.logFoods({ idempotency_key: key(), date, meal, items: items as never }));
      // Four breakfasts with oats: milk every time (250 ml the newest), berries three times, honey once,
      // the granola three times before it was retired. One lunch with oats and bread.
      for (const [index, date] of ["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23"].entries()) {
        await log(date, "breakfast", [
          { food_id: pair.oats, grams: 40 },
          { food_id: ids.milkJug, millilitres: index === 3 ? 250 : 200 },
          ...(index < 3
            ? [
                { food_id: pair.berries, grams: 80 },
                { food_id: pair.gone, grams: 30 },
              ]
            : []),
          ...(index === 0 ? [{ food_id: pair.honey, grams: 7 }] : []),
        ]);
      }
      await log("2026-10-24", "lunch", [
        { food_id: pair.oats, grams: 40 },
        { food_id: ids.bread, grams: 40 },
      ]);
      await db.update(foods).set({ retiredAt: new Date() }).where(eq(foods.id, pair.gone));
      // Bob eats oats with bread every day; that is not Carol's history.
      const bobDiary = diaryService({ db, scope: bob, timeZone: "Europe/Dublin", now });
      for (const date of ["2026-10-20", "2026-10-21", "2026-10-22"]) {
        ok(
          await bobDiary.logFoods({
            idempotency_key: key(),
            date,
            meal: "breakfast",
            items: [
              { food_id: pair.oats, grams: 40 },
              { food_id: ids.bread, grams: 40 },
            ],
          }),
        );
      }
    });

    it("ranks foods by the meals they share, with the quantity from the newest shared meal", async () => {
      const result = validFoods(
        ok(await c.pairings({ food_id: pair.oats, date: "2026-10-26", meal: "breakfast" })),
      );
      expect(result.slots).toBe(5);
      expect(result.foods.map((row) => [row.food.food_id, row.times_paired])).toEqual([
        [ids.milkJug, 4],
        [pair.berries, 3],
      ]);
      expect(result.foods[0]?.last_quantity).toEqual({ millilitres: 250 });
      expect(result.foods[1]?.last_quantity).toEqual({ grams: 80 });
    });

    it("leaves out foods already in the target meal", async () => {
      const result = ok(await c.pairings({ food_id: pair.oats, date: "2026-10-23", meal: "breakfast" }));
      expect(result.foods.map((row) => row.food.food_id)).toEqual([pair.berries]);
    });

    // Each test below uses its own foods, so the shared history above stays as it is.
    const fresh = async (name: string, extra: Partial<typeof foods.$inferInsert> = {}) =>
      (await database.db.insert(foods).values(synced(name, extra)).returning())[0]?.id ?? required();
    const carolLog = (date: string, meal: "breakfast" | "lunch", items: Record<string, unknown>[]) =>
      diaryService({ db: database.db, scope: carol, timeZone: "Europe/Dublin", now })
        .logFoods({ idempotency_key: key(), date, meal, items: items as never })
        .then(ok);

    it("counts meals by their date, in the 90 days up to the target date", async () => {
      const muesli = await fresh("Toasted Muesli");
      const yogurt = await fresh("Natural Yogurt");
      // Two meals more than 90 days before the target, two after it, one inside.
      for (const date of ["2026-06-01", "2026-06-02", "2026-10-25", "2026-11-01", "2026-11-02"]) {
        await carolLog(date, "breakfast", [
          { food_id: muesli, grams: 50 },
          { food_id: yogurt, grams: 100 },
        ]);
      }
      expect(ok(await c.pairings({ food_id: muesli, date: "2026-10-26", meal: "lunch" }))).toEqual({
        slots: 1,
        foods: [],
      });
      const june = ok(await c.pairings({ food_id: muesli, date: "2026-06-03", meal: "breakfast" }));
      expect(june.slots).toBe(2);
      expect(june.foods.map((row) => [row.food.food_id, row.times_paired])).toEqual([[yogurt, 2]]);
    });

    it("offers grams in place of a serving retired since, so the suggestion still logs", async () => {
      const crackers = await fresh("Cream Crackers");
      const cheese = await fresh("Mature Cheddar");
      const [slice] = await database.db
        .insert(foodServings)
        .values({ foodId: cheese, label: "1 slice (30 g)", amount: 1, unit: "item", grams: 30 })
        .returning();
      for (const date of ["2026-10-20", "2026-10-21"]) {
        await carolLog(date, "lunch", [
          { food_id: crackers, grams: 20 },
          { food_id: cheese, serving_id: slice?.id, count: 1 },
        ]);
      }
      await database.db
        .update(foodServings)
        .set({ retiredAt: new Date() })
        .where(eq(foodServings.foodId, cheese));
      const result = ok(await c.pairings({ food_id: crackers, date: "2026-10-26", meal: "lunch" }));
      const paired = result.foods[0];
      expect(paired?.last_quantity).toEqual({ grams: 30 });
      await carolLog("2026-10-26", "lunch", [
        { food_id: crackers, grams: 20 },
        { food_id: cheese, ...paired?.last_quantity },
      ]);
    });

    it("ranks a tie on shared meals and date by the later meal", async () => {
      const rice = await fresh("Basmati Rice");
      const early = await fresh("Chicken Curry", { id: "00000000-0000-4000-8000-000000000001" });
      const late = await fresh("Naan Bread", { id: "ffffffff-ffff-4fff-bfff-fffffffffff1" });
      await carolLog("2026-10-20", "lunch", [
        { food_id: rice, grams: 150 },
        { food_id: early, grams: 200 },
        { food_id: late, grams: 80 },
      ]);
      await carolLog("2026-10-21", "breakfast", [
        { food_id: rice, grams: 150 },
        { food_id: early, grams: 200 },
      ]);
      await carolLog("2026-10-21", "lunch", [
        { food_id: rice, grams: 150 },
        { food_id: late, grams: 80 },
      ]);
      const result = ok(await c.pairings({ food_id: rice, date: "2026-10-26", meal: "lunch" }));
      expect(result.foods.map((row) => row.food.food_id)).toEqual([late, early]);
    });

    it("returns no pairings for a food logged once or never, and refuses invalid input", async () => {
      expect(ok(await c.pairings({ food_id: pair.honey, date: "2026-10-26", meal: "lunch" }))).toEqual({
        slots: 1,
        foods: [],
      });
      expect(ok(await c.pairings({ food_id: randomUUID(), date: "2026-10-26", meal: "lunch" }))).toEqual({
        slots: 0,
        foods: [],
      });
      for (const input of [
        { food_id: "nope", date: "2026-10-26", meal: "lunch" },
        { food_id: pair.oats, date: "26/10/2026", meal: "lunch" },
        { food_id: pair.oats, date: "2026-10-26", meal: "brunch" },
        { food_id: pair.oats, date: undefined, meal: undefined },
      ]) {
        expect(await c.pairings(input)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      }
    });
  });
});

function required(): never {
  throw new Error("Missing test row");
}
