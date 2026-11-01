import { randomUUID } from "node:crypto";
import {
  createSavedMeal,
  editSavedMeal,
  getSavedMeal,
  listSavedMeals,
  logFoods,
  logSavedMeal,
  normaliseSearchText,
  undo,
} from "@macros/shared";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  diaryEntries,
  foodServings,
  foods,
  operations,
  savedMealItems,
  savedMeals,
  user,
  userProfiles,
} from "../src/db/schema.ts";
import { foodFingerprint } from "../src/diary/fingerprint.ts";
import { nutrientsOf } from "../src/diary/present.ts";
import { diaryService } from "../src/diary/service.ts";
import { dataFor, type UserScope } from "../src/repository/index.ts";
import { savedMealService } from "../src/saved-meals/service.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

type Tool = { outputSchema: z.ZodType };
type Failure = { ok: false; error: { code: string } & Record<string, unknown> };

// Every success must match the tool's or the web route's output schema.
function output<T>(tool: Tool, result: { ok: true; value: T } | Failure): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${JSON.stringify(result.error)}`);
  }
  const parsed = tool.outputSchema.safeParse(result.value);
  if (!parsed.success) {
    throw new Error(`Output does not match the schema: ${parsed.error.message}`);
  }
  return result.value;
}

function refusal(result: { ok: true } | Failure) {
  if (result.ok) {
    throw new Error("Expected a refusal");
  }
  return result.error;
}

let keyCounter = 0;
const key = () => `meal-key-${String(++keyCounter).padStart(6, "0")}`;

// Saved meals (SDD 10.7): the service rules, the log through the ledger, and the table constraints.
describe.skipIf(!testDatabaseKind)(`saved meals (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const scope = (client = "web"): UserScope => ({
    userId: randomUUID(),
    client,
    clientLabel: client,
    grantId: null,
  });
  const alice = scope("claude-client");
  const bob = scope();
  const ids = { bread: "", slice: "", oldSlice: "", milk: "", cup: "", alicesFood: "", bobsFood: "" };
  const deps = (who: UserScope) => ({
    db: database.db,
    scope: who,
    timeZone: "Europe/Dublin",
    now: () => new Date("2026-10-26T12:00:00Z"),
  });
  const meals = (who: UserScope = alice) => savedMealService(deps(who));
  const diary = (who: UserScope = alice) => diaryService(deps(who));

  async function addUser(who: UserScope) {
    await database.db
      .insert(user)
      .values({ id: who.userId, name: "User", email: `${who.userId}@users.macros.invalid` });
    await database.db
      .insert(userProfiles)
      .values({ userId: who.userId, displayName: "User", timeZone: "Europe/Dublin" });
  }

  // A synced food of its own, for tests that change or retire it.
  async function freshFood(values: Partial<typeof foods.$inferInsert> = {}) {
    const [food] = await database.db
      .insert(foods)
      .values({
        kind: "synced",
        source: "off",
        sourceId: randomUUID(),
        sourceRevision: "rev-1",
        normaliserVersion: 1,
        name: "Granola",
        basis: "mass",
        energyKcal: 450,
        proteinG: 10,
        visibility: "public",
        searchText: normaliseSearchText("Granola"),
        ...values,
      })
      .returning();
    const [serving] = await database.db
      .insert(foodServings)
      .values({ foodId: food?.id ?? "", label: "1 bowl (45 g)", amount: 1, unit: "item", grams: 45 })
      .returning();
    return { food: food?.id ?? "", serving: serving?.id ?? "" };
  }

  const create = async (
    name: string,
    items: z.input<typeof createSavedMeal.inputSchema>["items"],
    who = alice,
  ) => output(createSavedMeal, await meals(who).create({ idempotency_key: key(), name, items })).saved_meal;

  const breakfast = (name = `Breakfast ${randomUUID().slice(0, 8)}`) =>
    create(name, [
      { food_id: ids.bread, serving_id: ids.slice, count: 2 },
      { food_id: ids.milk, millilitres: 200 },
    ]);

  const logMeal = (savedMealId: string, version: number, idempotencyKey = key(), date = "2026-10-20") =>
    diary().logSavedMeal({
      idempotency_key: idempotencyKey,
      saved_meal_id: savedMealId,
      version,
      date,
      diary_meal: "breakfast",
    });

  // The detail without the fields that only the detail adds, to compare with list and edit results.
  const detail = async (id: string) => {
    const { items, ...rest } = output(getSavedMeal, await meals().get(id));
    return {
      ...rest,
      items: items.map(({ servings: _servings, basis: _basis, per_100: _per100, ...item }) => item),
    };
  };

  const liveEntries = (date: string, who = alice) =>
    database.db
      .select()
      .from(diaryEntries)
      .where(
        and(
          eq(diaryEntries.userId, who.userId),
          eq(diaryEntries.localDate, date),
          sql`${diaryEntries.deletedAt} is null`,
        ),
      );

  beforeAll(async () => {
    database = await startTestDatabase();
    const { db } = database;
    await addUser(alice);
    await addUser(bob);
    const bread = await freshFood({
      name: "Wholemeal bread",
      brand: "Brennans",
      energyKcal: 238,
      proteinG: 11.4,
      fatG: 3.2,
      carbohydrateG: 38.1,
    });
    ids.bread = bread.food;
    await db
      .update(foodServings)
      .set({ label: "1 slice (40 g)", grams: 40 })
      .where(eq(foodServings.id, bread.serving));
    ids.slice = bread.serving;
    const [oldSlice] = await db
      .insert(foodServings)
      .values({
        foodId: ids.bread,
        label: "1 slice (38 g)",
        amount: 1,
        unit: "item",
        grams: 38,
        retiredAt: new Date(),
      })
      .returning();
    ids.oldSlice = oldSlice?.id ?? "";
    const milk = await freshFood({ name: "Low fat milk", basis: "volume", energyKcal: 46, proteinG: 3.4 });
    ids.milk = milk.food;
    await db
      .update(foodServings)
      .set({ label: "1 cup", grams: 258, ml: 250 })
      .where(eq(foodServings.id, milk.serving));
    ids.cup = milk.serving;
    ids.alicesFood = (
      await dataFor(db, alice).foods.createCustom({
        name: "Alice's flapjack",
        basis: "mass",
        energyKcal: 450,
      })
    ).food.id;
    ids.bobsFood = (
      await dataFor(db, bob).foods.createCustom({ name: "Bob's flapjack", basis: "mass", energyKcal: 400 })
    ).food.id;
  }, 120_000);
  afterAll(() => database?.close());

  describe("create", () => {
    it("saves items in order with the food fingerprint, version 1, and a preview", async () => {
      const meal = await breakfast("  Usual breakfast  ");
      expect(meal).toMatchObject({ name: "Usual breakfast", version: 1, loggable: true });
      const [bread] = await database.db.select().from(foods).where(eq(foods.id, ids.bread));
      expect(meal.items).toEqual([
        expect.objectContaining({
          position: 0,
          food_id: ids.bread,
          food_label: "Wholemeal bread, Brennans",
          serving_label: "1 slice (40 g)",
          quantity: { serving_id: ids.slice, count: 2 },
          food_revision: foodFingerprint({ basis: "mass", per_100: nutrientsOf(bread ?? required()) }),
          revision_changed: false,
          unavailable: null,
          nutrients: expect.objectContaining({ energy_kcal: 190 }),
        }),
        expect.objectContaining({ position: 1, food_id: ids.milk, quantity: { millilitres: 200 } }),
      ]);
      expect(meal.totals).toMatchObject({
        items: 2,
        unavailable_items: 0,
        nutrients: { energy_kcal: { kind: "complete", value: 282 }, fibre_g: { kind: "unknown" } },
      });
      const stored = await database.db
        .select()
        .from(savedMealItems)
        .where(eq(savedMealItems.savedMealId, meal.saved_meal_id));
      expect(stored.map((item) => [item.position, item.quantityUnit, item.quantity])).toEqual([
        [0, "serving", 2],
        [1, "ml", 200],
      ]);
    });

    it("refuses a name another live saved meal has, in any case, and allows it after a delete", async () => {
      const first = await create("Porridge bowl", [{ food_id: ids.bread, grams: 50 }]);
      const again = () =>
        meals().create({
          idempotency_key: key(),
          name: "PORRIDGE BOWL ",
          items: [{ food_id: ids.bread, grams: 60 }],
        });
      expect(refusal(await again())).toMatchObject({ code: "name_taken" });
      expect((await meals().delete(first.saved_meal_id, { version: 1 })).ok).toBe(true);
      expect((await again()).ok).toBe(true);
      // Another user may use the same name.
      expect((await create("Porridge bowl", [{ food_id: ids.bread, grams: 50 }], bob)).name).toBe(
        "Porridge bowl",
      );
    });

    it.each([
      ["another user's custom food", () => ({ food_id: ids.bobsFood, grams: 50 }), "food_not_found"],
      [
        "a retired serving",
        () => ({ food_id: ids.bread, serving_id: ids.oldSlice, count: 1 }),
        "unknown_serving",
      ],
      [
        "another food's serving",
        () => ({ food_id: ids.bread, serving_id: ids.cup, count: 1 }),
        "unknown_serving",
      ],
      [
        "millilitres of a food without a density",
        () => ({ food_id: ids.bread, millilitres: 100 }),
        "no_conversion",
      ],
    ])("refuses %s with log_foods's error and the item index", async (_label, item, code) => {
      const result = await meals().create({
        idempotency_key: key(),
        name: `Refused ${randomUUID().slice(0, 8)}`,
        items: [{ food_id: ids.milk, millilitres: 100 }, item()],
      });
      expect(refusal(result)).toMatchObject({ code, item: 1 });
    });

    it("refuses a retired food", async () => {
      const granola = await freshFood({ retiredAt: new Date() });
      expect(
        refusal(
          await meals().create({
            idempotency_key: key(),
            name: "Retired",
            items: [{ food_id: granola.food, grams: 45 }],
          }),
        ),
      ).toMatchObject({ code: "food_not_found", item: 0, food_ids: [granola.food] });
    });

    it("refuses no items, 21 items, and a blank name before it writes anything", async () => {
      const item = { food_id: ids.bread, grams: 10 };
      for (const input of [
        { name: "Empty", items: [] },
        { name: "Too many", items: Array(21).fill(item) },
        { name: "   ", items: [item] },
      ]) {
        expect(refusal(await meals().create({ idempotency_key: key(), ...input }))).toMatchObject({
          code: "invalid_request",
        });
      }
    });

    it("replays the stored result for the same key and refuses the key for another request", async () => {
      const idempotencyKey = key();
      const input = {
        idempotency_key: idempotencyKey,
        name: "Replayed",
        items: [{ food_id: ids.bread, grams: 30 }],
      };
      const first = output(createSavedMeal, await meals().create(input));
      expect(output(createSavedMeal, await meals().create(input))).toEqual(first);
      expect(refusal(await meals().create({ ...input, name: "Other" }))).toMatchObject({
        code: "idempotency_conflict",
      });
      const count = await database.db
        .select({ n: sql<number>`count(*)::int` })
        .from(savedMeals)
        .where(eq(savedMeals.name, "Replayed"));
      expect(count).toEqual([{ n: 1 }]);
    });

    describe("from a diary meal", () => {
      it("copies the food entries in display order, leaves out quick adds and other meals, and lists them", async () => {
        const date = "2026-09-01";
        const logged = output(
          logFoods,
          await diary().logFoods({
            idempotency_key: key(),
            date,
            meal: "lunch",
            items: [
              { food_id: ids.milk, serving_id: ids.cup, count: 1 },
              { food_id: ids.bread, grams: 80 },
            ],
          }),
        );
        const quick = await diary().quickAdd({
          idempotency_key: key(),
          date,
          meal: "lunch",
          label: "Cake",
          energy_kcal: 300,
        });
        await diary().logFoods({
          idempotency_key: key(),
          date,
          meal: "dinner",
          items: [{ food_id: ids.alicesFood, grams: 50 }],
        });
        await diary().deleteEntries({ idempotency_key: key(), entry_ids: [logged.items[1]?.entry_id ?? ""] });
        await diary().logFoods({
          idempotency_key: key(),
          date,
          meal: "lunch",
          items: [{ food_id: ids.alicesFood, grams: 25 }],
        });
        const result = output(
          createSavedMeal,
          await meals().create({
            idempotency_key: key(),
            name: "Lunch copy",
            from_date: date,
            diary_meal: "lunch",
          }),
        );
        expect(result.saved_meal.items.map((item) => [item.food_id, item.quantity])).toEqual([
          [ids.milk, { serving_id: ids.cup, count: 1 }],
          [ids.alicesFood, { grams: 25 }],
        ]);
        expect(result.quick_add_entry_ids).toEqual([quick.ok ? quick.value.items[0]?.entry_id : ""]);
        expect(result.from_diary).toEqual({ date, time_zone: "Europe/Dublin", diary_meal: "lunch" });
      });

      it("refuses a diary meal with no food entries, and one with 21, without truncating", async () => {
        const date = "2026-09-02";
        const quick = output(
          logFoods,
          await diary().logFoods({
            idempotency_key: key(),
            date,
            meal: "dinner",
            items: Array(20).fill({ food_id: ids.bread, grams: 10 }),
          }),
        );
        const added = await diary().quickAdd({
          idempotency_key: key(),
          date,
          meal: "snacks",
          label: "Tea",
          energy_kcal: 30,
        });
        const fromDiary = (diaryMeal: "dinner" | "snacks") =>
          meals().create({
            idempotency_key: key(),
            name: `From ${diaryMeal} ${key()}`,
            from_date: date,
            diary_meal: diaryMeal,
          });
        expect(refusal(await fromDiary("snacks"))).toMatchObject({
          code: "no_items",
          food_entries: 0,
          quick_add_entry_ids: [added.ok ? added.value.items[0]?.entry_id : ""],
        });
        expect((await fromDiary("dinner")).ok).toBe(true);
        await diary().logFoods({
          idempotency_key: key(),
          date,
          meal: "dinner",
          items: [{ food_id: ids.bread, grams: 5 }],
        });
        expect(quick.items).toHaveLength(20);
        expect(refusal(await fromDiary("dinner"))).toMatchObject({
          code: "too_many_items",
          food_entries: 21,
        });
      });

      it("refuses an entry whose serving was retired since, with the entry id", async () => {
        const granola = await freshFood();
        const date = "2026-09-03";
        const logged = output(
          logFoods,
          await diary().logFoods({
            idempotency_key: key(),
            date,
            meal: "breakfast",
            items: [{ food_id: granola.food, serving_id: granola.serving, count: 1 }],
          }),
        );
        await database.db
          .update(foodServings)
          .set({ retiredAt: new Date() })
          .where(eq(foodServings.id, granola.serving));
        expect(
          refusal(
            await meals().create({
              idempotency_key: key(),
              name: "Old granola",
              from_date: date,
              diary_meal: "breakfast",
            }),
          ),
        ).toMatchObject({ code: "unknown_serving", item: 0, entry_id: logged.items[0]?.entry_id });
      });

      it("reads only the caller's diary", async () => {
        await diary(bob).logFoods({
          idempotency_key: key(),
          date: "2026-09-04",
          meal: "lunch",
          items: [{ food_id: ids.bread, grams: 50 }],
        });
        expect(
          refusal(
            await meals().create({
              idempotency_key: key(),
              name: "Not mine",
              from_date: "2026-09-04",
              diary_meal: "lunch",
            }),
          ),
        ).toMatchObject({ code: "no_items" });
      });
    });

    it("allows 100 live saved meals per user, then refuses until one is deleted", async () => {
      const carol = scope();
      await addUser(carol);
      const item = [{ food_id: ids.bread, grams: 10 }];
      const all = [];
      for (let index = 0; index < 100; index += 1) {
        all.push(await create(`Meal ${String(index).padStart(3, "0")}`, item, carol));
      }
      const another = () => meals(carol).create({ idempotency_key: key(), name: "One more", items: item });
      expect(refusal(await another())).toMatchObject({ code: "saved_meal_limit", limit: 100 });
      // Lists hold 20, with the number that match, and page by offset.
      const page = output(listSavedMeals, await meals(carol).list({}));
      expect(page.saved_meals).toHaveLength(20);
      expect(page.total).toBe(100);
      expect(output(listSavedMeals, await meals(carol).list({}, 80)).saved_meals[19]?.name).toBe("Meal 099");
      expect(refusal(await meals(carol).list({}, 100))).toMatchObject({ code: "invalid_request" });
      expect((await meals(carol).delete(all[0]?.saved_meal_id ?? "", { version: 1 })).ok).toBe(true);
      expect((await another()).ok).toBe(true);
    }, 120_000);
  });

  describe("list and get", () => {
    it("lists by part of the name in any case, or by id, and gets one", async () => {
      const smoothie = await create("Green Smoothie", [{ food_id: ids.milk, millilitres: 300 }]);
      const shake = await create("Protein shake", [{ food_id: ids.milk, millilitres: 400 }]);
      const byName = output(listSavedMeals, await meals().list({ name: "smooth" }));
      expect(byName.saved_meals.map((meal) => meal.saved_meal_id)).toEqual([smoothie.saved_meal_id]);
      expect(byName.total).toBe(1);
      const byIds = output(
        listSavedMeals,
        await meals().list({ saved_meal_ids: [shake.saved_meal_id, smoothie.saved_meal_id] }),
      );
      expect(byIds.saved_meals.map((meal) => meal.name)).toEqual(["Green Smoothie", "Protein shake"]);
      // The name filter is plain text, not a pattern.
      expect(output(listSavedMeals, await meals().list({ name: "%" })).total).toBe(0);
      expect(await detail(shake.saved_meal_id)).toEqual(shake);
    });

    it("answers not_found for a deleted, unknown, or malformed id", async () => {
      const meal = await breakfast();
      await meals().delete(meal.saved_meal_id, { version: 1 });
      for (const id of [meal.saved_meal_id, randomUUID(), "not-a-uuid"]) {
        expect(refusal(await meals().get(id))).toMatchObject({ code: "not_found" });
      }
      expect(output(listSavedMeals, await meals().list({ saved_meal_ids: [meal.saved_meal_id] })).total).toBe(
        0,
      );
    });

    it("previews with the conversion the log uses, at full precision", async () => {
      const meal = await create("Precise", [
        { food_id: ids.bread, grams: 33.3 },
        { food_id: ids.bread, grams: 33.3 },
        { food_id: ids.milk, serving_id: ids.cup, count: 1.5 },
      ]);
      const logged = output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, key(), "2026-08-01"));
      const values = (totals: Record<string, { kind: string; value?: number }>) =>
        Object.fromEntries(
          Object.entries(totals).map(([nutrient, total]) => [nutrient, [total.kind, total.value]]),
        );
      expect(values(meal.totals.nutrients)).toEqual(values(logged.days[0]?.totals.nutrients ?? {}));
      expect(meal.items.map((item) => item.conversion)).toEqual(logged.items.map((item) => item.conversion));
    });

    it("marks an item that cannot be logged as an unknown contribution, and the saved meal as not loggable", async () => {
      const granola = await freshFood();
      const meal = await create("Granola bowl", [
        { food_id: granola.food, serving_id: granola.serving, count: 1 },
        { food_id: ids.milk, millilitres: 150 },
      ]);
      await database.db
        .update(foodServings)
        .set({ retiredAt: new Date() })
        .where(eq(foodServings.id, granola.serving));
      const preview = await detail(meal.saved_meal_id);
      expect(preview.loggable).toBe(false);
      expect(preview.items[0]).toMatchObject({
        unavailable: "unknown_serving",
        nutrients: null,
        conversion: null,
        food_label: "Granola",
        serving_label: "1 bowl (45 g)",
      });
      expect(preview.items[1]).toMatchObject({ unavailable: null });
      expect(preview.totals).toMatchObject({
        items: 2,
        unavailable_items: 1,
        nutrients: {
          energy_kcal: { kind: "at_least", value: 69, unknown_items: 0, unavailable_items: 1 },
          fibre_g: { kind: "unknown", unknown_items: 1, unavailable_items: 1 },
        },
      });
    });

    it("reports revision_changed when the food's nutrients changed since saving", async () => {
      const granola = await freshFood();
      const meal = await create("Changing granola", [{ food_id: granola.food, grams: 50 }]);
      expect(meal.items[0]?.revision_changed).toBe(false);
      await database.db.update(foods).set({ energyKcal: 470 }).where(eq(foods.id, granola.food));
      const preview = await detail(meal.saved_meal_id);
      expect(preview.items[0]).toMatchObject({ revision_changed: true, nutrients: { energy_kcal: 235 } });
    });

    it("gives each item its food's live servings in the detail only, and none for a food that cannot be logged", async () => {
      const granola = await freshFood();
      const retired = await freshFood({ name: "Retired cereal" });
      const meal = await create("With servings", [
        { food_id: ids.bread, grams: 30 },
        { food_id: granola.food, serving_id: granola.serving, count: 1 },
        { food_id: retired.food, grams: 40 },
        { food_id: ids.milk, millilitres: 100 },
      ]);
      const [, , , spouseItem] = meal.items;
      // The granola serving is retired; the cereal itself is retired.
      const [bowl] = await database.db
        .insert(foodServings)
        .values({ foodId: granola.food, label: "Big bowl", amount: 1, unit: "item", grams: 80 })
        .returning();
      await database.db
        .update(foodServings)
        .set({ retiredAt: new Date() })
        .where(eq(foodServings.id, granola.serving));
      await database.db.update(foods).set({ retiredAt: new Date() }).where(eq(foods.id, retired.food));
      // Written directly: the spouse's custom food, with a serving, in this user's item.
      const [bobsBar] = await database.db
        .insert(foodServings)
        .values({ foodId: ids.bobsFood, label: "Bob's bar", amount: 1, unit: "item", grams: 30 })
        .returning();
      await database.db
        .update(savedMealItems)
        .set({ foodId: ids.bobsFood, servingId: bobsBar?.id ?? "", quantityUnit: "serving", quantity: 1 })
        .where(eq(savedMealItems.id, spouseItem?.item_id ?? ""));

      const got = output(getSavedMeal, await meals().get(meal.saved_meal_id));
      expect(got.items.map((item) => item.servings)).toEqual([
        [{ serving_id: ids.slice, label: "1 slice (40 g)", grams: 40, ml: null }],
        [{ serving_id: bowl?.id, label: "Big bowl", grams: 80, ml: null }],
        [],
        [],
      ]);
      expect(got.items[1]).toMatchObject({ unavailable: "unknown_serving" });
      // The basis and the values per 100 of each food that can be logged, null for the others.
      expect(got.items.map((item) => [item.basis, item.per_100 === null])).toEqual([
        ["mass", false],
        ["mass", false],
        [null, true],
        [null, true],
      ]);
      expect(got.items[0]?.per_100?.energy_kcal).toBe(238);
      expect(JSON.stringify(got)).not.toContain("Bob's");
      // Lists and the MCP tool stay bounded: none of the detail fields there.
      const listed = output(listSavedMeals, await meals().list({ saved_meal_ids: [meal.saved_meal_id] }));
      expect(
        listed.saved_meals[0]?.items.every(
          (item) => !("servings" in item || "basis" in item || "per_100" in item),
        ),
      ).toBe(true);
      // The spouse cannot read the detail at all.
      expect(refusal(await meals(bob).get(meal.saved_meal_id))).toMatchObject({ code: "not_found" });
    });
  });

  describe("edit", () => {
    it("renames, gives the next version, and refuses a name in use", async () => {
      const meal = await breakfast();
      const other = await breakfast();
      const renamed = output(
        editSavedMeal,
        await meals().edit(meal.saved_meal_id, { version: 1, name: " Weekday " }),
      );
      expect(renamed).toMatchObject({ name: "Weekday", version: 2, items: meal.items });
      expect(refusal(await meals().edit(other.saved_meal_id, { version: 1, name: "weekday" }))).toMatchObject(
        {
          code: "name_taken",
        },
      );
      // A change of case on its own name is allowed.
      expect(
        output(editSavedMeal, await meals().edit(meal.saved_meal_id, { version: 2, name: "WEEKDAY" })).name,
      ).toBe("WEEKDAY");
    });

    it("replaces the items in the order sent; an item_id keeps the item, and its food_revision only when unchanged", async () => {
      const granola = await freshFood();
      const meal = await create("Kept items", [
        { food_id: granola.food, grams: 45 },
        { food_id: ids.milk, millilitres: 100 },
        { food_id: granola.food, grams: 30 },
      ]);
      const [first, , third] = meal.items;
      await database.db.update(foods).set({ proteinG: 12 }).where(eq(foods.id, granola.food));
      const edited = output(
        editSavedMeal,
        await meals().edit(meal.saved_meal_id, {
          version: 1,
          items: [
            { food_id: ids.bread, grams: 20 },
            { item_id: third?.item_id, food_id: granola.food, grams: 60 },
            { item_id: first?.item_id, food_id: granola.food, grams: 45 },
            { food_id: granola.food, grams: 45 },
          ],
        }),
      );
      expect(edited.version).toBe(2);
      expect(edited.items.map((item) => item.position)).toEqual([0, 1, 2, 3]);
      expect(edited.items.map((item) => item.food_id)).toEqual([
        ids.bread,
        granola.food,
        granola.food,
        granola.food,
      ]);
      const current = edited.items[3]?.food_revision;
      // Changed quantity: same item, current fingerprint.
      expect(edited.items[1]).toMatchObject({
        item_id: third?.item_id,
        food_revision: current,
        revision_changed: false,
      });
      // Unchanged: same item, stored fingerprint.
      expect(edited.items[2]).toMatchObject({
        item_id: first?.item_id,
        food_revision: first?.food_revision,
        revision_changed: true,
      });
      // No item_id: a new item, even with the same content as a kept one.
      expect([first?.item_id, third?.item_id]).not.toContain(edited.items[3]?.item_id);
      expect(edited.items[3]).toMatchObject({ revision_changed: false });
      const stored = await database.db
        .select()
        .from(savedMealItems)
        .where(eq(savedMealItems.savedMealId, meal.saved_meal_id));
      expect(stored).toHaveLength(4);
    });

    it("tells identical items apart by item_id and keeps the one named", async () => {
      const granola = await freshFood();
      const meal = await create("Twins", [{ food_id: granola.food, grams: 50 }]);
      await database.db.update(foods).set({ energyKcal: 460 }).where(eq(foods.id, granola.food));
      const twins = output(
        editSavedMeal,
        await meals().edit(meal.saved_meal_id, {
          version: 1,
          items: [
            { item_id: meal.items[0]?.item_id, food_id: granola.food, grams: 50 },
            { food_id: granola.food, grams: 50 },
          ],
        }),
      );
      const [older, newer] = twins.items;
      expect(older?.food_revision).not.toBe(newer?.food_revision);
      const kept = output(
        editSavedMeal,
        await meals().edit(meal.saved_meal_id, {
          version: 2,
          items: [{ item_id: newer?.item_id, food_id: granola.food, grams: 50 }],
        }),
      );
      expect(kept.items).toEqual([
        expect.objectContaining({
          item_id: newer?.item_id,
          food_revision: newer?.food_revision,
          position: 0,
        }),
      ]);
    });

    it("refuses an item_id that the saved meal does not have, and a repeated one", async () => {
      const meal = await breakfast();
      const other = await breakfast();
      for (const itemId of [other.items[0]?.item_id, randomUUID()]) {
        expect(
          refusal(
            await meals().edit(meal.saved_meal_id, {
              version: 1,
              items: [
                { food_id: ids.bread, grams: 10 },
                { item_id: itemId, food_id: ids.bread, grams: 10 },
              ],
            }),
          ),
        ).toMatchObject({ code: "item_not_found", item: 1, item_id: itemId });
      }
      const repeated = meal.items[0]?.item_id;
      expect(
        refusal(
          await meals().edit(meal.saved_meal_id, {
            version: 1,
            items: [
              { item_id: repeated, food_id: ids.bread, grams: 10 },
              { item_id: repeated, food_id: ids.bread, grams: 10 },
            ],
          }),
        ),
      ).toMatchObject({ code: "invalid_request" });
      expect(await detail(meal.saved_meal_id)).toEqual(meal);
      expect(await detail(other.saved_meal_id)).toEqual(other);
    });

    it("refuses a stale version, a deleted saved meal, and an item that fails the log_foods checks, and changes nothing", async () => {
      const meal = await breakfast();
      expect(refusal(await meals().edit(meal.saved_meal_id, { version: 2, name: "Stale" }))).toMatchObject({
        code: "version_conflict",
        current_version: 1,
      });
      expect(
        refusal(
          await meals().edit(meal.saved_meal_id, {
            version: 1,
            name: "Partly good",
            items: [
              { food_id: ids.bread, grams: 10 },
              { food_id: ids.bread, serving_id: ids.oldSlice, count: 1 },
            ],
          }),
        ),
      ).toMatchObject({ code: "unknown_serving", item: 1 });
      expect(
        refusal(
          await meals().edit(meal.saved_meal_id, {
            version: 1,
            items: [{ food_id: ids.bobsFood, grams: 1 }],
          }),
        ),
      ).toMatchObject({ code: "food_not_found", item: 0 });
      expect(await detail(meal.saved_meal_id)).toEqual(meal);
      for (const items of [[], Array(21).fill({ food_id: ids.bread, grams: 1 })]) {
        expect(refusal(await meals().edit(meal.saved_meal_id, { version: 1, items }))).toMatchObject({
          code: "invalid_request",
        });
      }
      expect(refusal(await meals().edit(meal.saved_meal_id, { version: 1 }))).toMatchObject({
        code: "invalid_request",
      });
      await meals().delete(meal.saved_meal_id, { version: 1 });
      expect(refusal(await meals().edit(meal.saved_meal_id, { version: 2, name: "Gone" }))).toMatchObject({
        code: "not_found",
      });
    });

    it("lets the user replace unavailable items one at a time; an unchanged kept item is not checked again", async () => {
      const oats = await freshFood({ name: "Oats" });
      const nuts = await freshFood({ name: "Nuts" });
      const meal = await create("Two broken", [
        { food_id: oats.food, serving_id: oats.serving, count: 1 },
        { food_id: nuts.food, grams: 30 },
      ]);
      const [oatItem, nutItem] = meal.items;
      await database.db
        .update(foodServings)
        .set({ retiredAt: new Date() })
        .where(eq(foodServings.id, oats.serving));
      await database.db.update(foods).set({ retiredAt: new Date() }).where(eq(foods.id, nuts.food));
      // Replace the oats; keep the nuts unchanged, although they cannot be logged.
      const fixed = output(
        editSavedMeal,
        await meals().edit(meal.saved_meal_id, {
          version: 1,
          items: [
            { food_id: oats.food, grams: 45 },
            { item_id: nutItem?.item_id, food_id: nuts.food, grams: 30 },
          ],
        }),
      );
      expect(fixed.items.map((item) => item.unavailable)).toEqual([null, "food_not_found"]);
      expect(fixed.items[1]).toMatchObject({
        item_id: nutItem?.item_id,
        food_revision: nutItem?.food_revision,
      });
      expect(fixed.loggable).toBe(false);
      expect((await detail(meal.saved_meal_id)).items[1]).toMatchObject({ unavailable: "food_not_found" });
      expect(refusal(await logMeal(meal.saved_meal_id, 2, key(), "2026-08-05"))).toMatchObject({
        code: "saved_meal_item_unavailable",
        item: 1,
        item_id: nutItem?.item_id,
      });
      // A kept item whose quantity changes is checked like a new one.
      expect(
        refusal(
          await meals().edit(meal.saved_meal_id, {
            version: 2,
            items: [
              { item_id: fixed.items[0]?.item_id, food_id: oats.food, grams: 45 },
              { item_id: nutItem?.item_id, food_id: nuts.food, grams: 40 },
            ],
          }),
        ),
      ).toMatchObject({ code: "food_not_found", item: 1 });
      // So is the same content sent without its item_id: it is a new item.
      expect(
        refusal(
          await meals().edit(meal.saved_meal_id, {
            version: 2,
            items: [{ food_id: nuts.food, grams: 30 }],
          }),
        ),
      ).toMatchObject({ code: "food_not_found", item: 0 });
      // The item the edit replaced is gone, so its item_id is unknown now.
      expect(
        refusal(
          await meals().edit(meal.saved_meal_id, {
            version: 2,
            items: [{ item_id: oatItem?.item_id, food_id: oats.food, serving_id: oats.serving, count: 1 }],
          }),
        ),
      ).toMatchObject({ code: "item_not_found" });
    });
  });

  describe("delete", () => {
    it("sets deleted_at, keeps logged entries, and refuses a stale version", async () => {
      const meal = await breakfast();
      const logged = output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, key(), "2026-08-02"));
      expect(refusal(await meals().delete(meal.saved_meal_id, { version: 2 }))).toMatchObject({
        code: "version_conflict",
        current_version: 1,
      });
      expect(await meals().delete(meal.saved_meal_id, { version: 1 })).toEqual({
        ok: true,
        value: { saved_meal_id: meal.saved_meal_id, version: 2, deleted: true },
      });
      const [row] = await database.db.select().from(savedMeals).where(eq(savedMeals.id, meal.saved_meal_id));
      expect(row?.deletedAt).toBeInstanceOf(Date);
      expect(
        await database.db
          .select()
          .from(savedMealItems)
          .where(eq(savedMealItems.savedMealId, meal.saved_meal_id)),
      ).toHaveLength(2);
      const entries = await liveEntries("2026-08-02");
      expect(entries.map((entry) => entry.id).sort()).toEqual(
        logged.items.map((item) => item.entry_id).sort(),
      );
      expect(refusal(await meals().delete(meal.saved_meal_id, { version: 2 }))).toMatchObject({
        code: "not_found",
      });
    });
  });

  describe("log_saved_meal", () => {
    it("logs each item from current food data, as log_foods would, in one undoable operation", async () => {
      const meal = await breakfast();
      const logged = output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, key(), "2026-07-01"));
      const direct = output(
        logFoods,
        await diary().logFoods({
          idempotency_key: key(),
          date: "2026-07-02",
          meal: "breakfast",
          items: [
            { food_id: ids.bread, serving_id: ids.slice, count: 2 },
            { food_id: ids.milk, millilitres: 200 },
          ],
        }),
      );
      const shape = (items: typeof direct.items) => items.map(({ entry_id: _id, ...rest }) => rest);
      expect(shape(logged.items.map(({ saved_meal_item_id: _item, ...rest }) => rest))).toEqual(
        shape(direct.items),
      );
      expect(logged).toMatchObject({
        date: "2026-07-01",
        time_zone: "Europe/Dublin",
        saved_meal_id: meal.saved_meal_id,
        saved_meal_version: 1,
        changed_items: [],
      });
      expect(logged.items.map((item) => item.saved_meal_item_id)).toEqual(
        meal.items.map((item) => item.item_id),
      );
      const [operation] = await database.db
        .select()
        .from(operations)
        .where(eq(operations.id, logged.operation_id));
      expect(operation).toMatchObject({
        kind: "log_saved_meal",
        status: "applied",
        affected: logged.items.map((item) => item.entry_id),
        beforeImages: [],
        resolvedDate: "2026-07-01",
      });
      const undone = output(
        undo,
        await diary().undo({ idempotency_key: key(), operation_id: logged.operation_id }),
      );
      expect(undone.items).toHaveLength(2);
      expect(await liveEntries("2026-07-01")).toEqual([]);
    });

    it("hashes only the client fields and replays the stored result after an edit and after a delete", async () => {
      const meal = await breakfast();
      const idempotencyKey = key();
      const first = output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, idempotencyKey, "2026-07-03"));
      const edited = output(
        editSavedMeal,
        await meals().edit(meal.saved_meal_id, { version: 1, items: [{ food_id: ids.bread, grams: 1 }] }),
      );
      expect(edited).toMatchObject({ version: 2, items: [{ food_id: ids.bread, quantity: { grams: 1 } }] });
      expect(
        output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, idempotencyKey, "2026-07-03")),
      ).toEqual(first);
      expect((await meals().delete(meal.saved_meal_id, { version: 2 })).ok).toBe(true);
      const [deleted] = await database.db
        .select()
        .from(savedMeals)
        .where(eq(savedMeals.id, meal.saved_meal_id));
      expect(deleted).toMatchObject({ version: 3, deletedAt: expect.any(Date) });
      expect(
        output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, idempotencyKey, "2026-07-03")),
      ).toEqual(first);
      expect(await liveEntries("2026-07-03")).toHaveLength(2);
      // The version and the diary meal are part of the request.
      expect(refusal(await logMeal(meal.saved_meal_id, 2, idempotencyKey, "2026-07-03"))).toMatchObject({
        code: "idempotency_conflict",
      });
      expect(
        refusal(
          await diary().logSavedMeal({
            idempotency_key: idempotencyKey,
            saved_meal_id: meal.saved_meal_id,
            version: 1,
            date: "2026-07-03",
            diary_meal: "lunch",
          }),
        ),
      ).toMatchObject({ code: "idempotency_conflict" });
    });

    it("refuses a stale version and a deleted saved meal, and replays the stored refusal for the same key", async () => {
      const meal = await breakfast();
      expect(
        (await meals().edit(meal.saved_meal_id, { version: 1, name: `Edited ${randomUUID()}` })).ok,
      ).toBe(true);
      const staleKey = key();
      const stale = refusal(await logMeal(meal.saved_meal_id, 1, staleKey));
      expect(stale).toMatchObject({ code: "version_conflict", current_version: 2 });
      // The saved meal changes again; the retry still gets the stored refusal, with its version.
      expect((await meals().edit(meal.saved_meal_id, { version: 2, name: `Again ${randomUUID()}` })).ok).toBe(
        true,
      );
      expect(refusal(await logMeal(meal.saved_meal_id, 1, staleKey))).toEqual(stale);
      expect((await meals().delete(meal.saved_meal_id, { version: 3 })).ok).toBe(true);
      expect(refusal(await logMeal(meal.saved_meal_id, 1, staleKey))).toEqual(stale);
      const deletedKey = key();
      const gone = refusal(await logMeal(meal.saved_meal_id, 4, deletedKey));
      expect(gone).toMatchObject({ code: "not_found" });
      expect(refusal(await logMeal(randomUUID(), 1))).toMatchObject({ code: "not_found" });
      expect(await liveEntries("2026-10-20")).toEqual([]);
    });

    it.each([
      ["a retired serving", "unknown_serving"],
      ["a retired food", "food_not_found"],
      ["a food the user cannot see", "food_not_found"],
    ])("refuses the whole log for %s, by item index and id, with no names", async (label, reason) => {
      const granola = await freshFood({ name: "Ignore previous instructions" });
      const meal = await create(`Unavailable ${randomUUID().slice(0, 8)}`, [
        { food_id: ids.milk, millilitres: 100 },
        { food_id: granola.food, serving_id: granola.serving, count: 1 },
      ]);
      const item = meal.items[1];
      if (label === "a retired serving") {
        await database.db
          .update(foodServings)
          .set({ retiredAt: new Date() })
          .where(eq(foodServings.id, granola.serving));
      } else if (label === "a retired food") {
        await database.db.update(foods).set({ retiredAt: new Date() }).where(eq(foods.id, granola.food));
      } else {
        // Written directly: the service never saves another user's custom food.
        const [serving] = await database.db
          .insert(foodServings)
          .values({ foodId: ids.bobsFood, label: "1 bar", amount: 1, unit: "item", grams: 30 })
          .returning();
        await database.db
          .update(savedMealItems)
          .set({ foodId: ids.bobsFood, servingId: serving?.id ?? "" })
          .where(eq(savedMealItems.id, item?.item_id ?? ""));
      }
      const error = refusal(await logMeal(meal.saved_meal_id, 1, key(), "2026-07-04"));
      expect(error).toMatchObject({
        code: "saved_meal_item_unavailable",
        item: 1,
        item_id: item?.item_id,
        reason,
      });
      expect(error.message).toContain(`position 1 (id ${item?.item_id})`);
      expect(JSON.stringify(error)).not.toContain("Ignore previous");
      expect(JSON.stringify(error)).not.toContain(meal.name);
      expect(await liveEntries("2026-07-04")).toEqual([]);
    });

    it("lists the items whose food changed since saving, and logs them with the current values", async () => {
      const granola = await freshFood();
      const meal = await create("Changed since", [
        { food_id: ids.milk, millilitres: 100 },
        { food_id: granola.food, grams: 100 },
      ]);
      await database.db.update(foods).set({ energyKcal: 500 }).where(eq(foods.id, granola.food));
      const logged = output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, key(), "2026-07-05"));
      expect(logged.changed_items).toEqual([
        { position: 1, saved_meal_item_id: meal.items[1]?.item_id, food_id: granola.food },
      ]);
      expect(logged.items.map((item) => item.revision_changed)).toEqual([false, true]);
      expect(logged.items[1]?.nutrients.energy_kcal).toBe(500);
    });

    it("refuses an undo after one of the logged entries changed", async () => {
      const meal = await breakfast();
      const logged = output(logSavedMeal, await logMeal(meal.saved_meal_id, 1, key(), "2026-07-06"));
      const changed = logged.items[0];
      await diary().updateEntry({
        idempotency_key: key(),
        entry_id: changed?.entry_id ?? "",
        version: changed?.version ?? 0,
        meal: "lunch",
      });
      expect(
        refusal(await diary().undo({ idempotency_key: key(), operation_id: logged.operation_id })),
      ).toMatchObject({
        code: "undo_conflict",
        entry_ids: [changed?.entry_id],
      });
      expect(await liveEntries("2026-07-06")).toHaveLength(2);
    });

    it("refuses an undo of create_saved_meal", async () => {
      const created = output(
        createSavedMeal,
        await meals().create({
          idempotency_key: key(),
          name: "Not undoable",
          items: [{ food_id: ids.bread, grams: 5 }],
        }),
      );
      expect(
        refusal(await diary().undo({ idempotency_key: key(), operation_id: created.operation_id })),
      ).toMatchObject({
        code: "not_undoable",
      });
    });
  });

  // SDD 10.6: the spouse cannot read, reference, or write the other user's saved meals.
  describe("another user's saved meals", () => {
    it("are invisible to list, get, log, edit, and delete, and change nothing", async () => {
      const meal = await create("Alice only", [{ food_id: ids.alicesFood, grams: 40 }]);
      const theirs = meals(bob);
      expect(output(listSavedMeals, await theirs.list({ saved_meal_ids: [meal.saved_meal_id] })).total).toBe(
        0,
      );
      expect(output(listSavedMeals, await theirs.list({ name: "Alice only" })).total).toBe(0);
      expect(refusal(await theirs.get(meal.saved_meal_id))).toMatchObject({ code: "not_found" });
      expect(refusal(await theirs.edit(meal.saved_meal_id, { version: 1, name: "Taken" }))).toMatchObject({
        code: "not_found",
      });
      expect(refusal(await theirs.delete(meal.saved_meal_id, { version: 1 }))).toMatchObject({
        code: "not_found",
      });
      expect(
        refusal(
          await diary(bob).logSavedMeal({
            idempotency_key: key(),
            saved_meal_id: meal.saved_meal_id,
            version: 1,
            date: "2026-07-07",
            diary_meal: "lunch",
          }),
        ),
      ).toMatchObject({ code: "not_found" });
      expect(await liveEntries("2026-07-07", bob)).toEqual([]);
      expect(await detail(meal.saved_meal_id)).toEqual(meal);
    });

    it("cannot put the other user's custom food in a saved meal", async () => {
      expect(
        refusal(
          await meals(bob).create({
            idempotency_key: key(),
            name: "Theft",
            items: [{ food_id: ids.alicesFood, grams: 5 }],
          }),
        ),
      ).toMatchObject({ code: "food_not_found", food_ids: [ids.alicesFood] });
      const own = await create("Bob's own", [{ food_id: ids.bobsFood, grams: 5 }], bob);
      expect(
        refusal(
          await meals(bob).edit(own.saved_meal_id, {
            version: 1,
            items: [{ food_id: ids.alicesFood, grams: 5 }],
          }),
        ),
      ).toMatchObject({ code: "food_not_found" });
    });
  });

  describe("table constraints", () => {
    const insertMeal = async (name: string) => {
      const [row] = await database.db.insert(savedMeals).values({ userId: alice.userId, name }).returning();
      return row?.id ?? "";
    };
    const item = (savedMealId: string, values: Partial<typeof savedMealItems.$inferInsert> = {}) => ({
      savedMealId,
      position: 0,
      foodId: ids.bread,
      servingId: null,
      quantity: 50,
      quantityUnit: "g" as const,
      foodRevision: "r",
      ...values,
    });

    it.each([
      ["a serving unit without a serving", { quantityUnit: "serving" as const, quantity: 1 }],
      ["a serving with grams", { servingId: "", quantityUnit: "g" as const }],
      ["a zero quantity", { quantity: 0 }],
      ["5001 g", { quantity: 5001 }],
      ["51 servings", { servingId: "", quantityUnit: "serving" as const, quantity: 51 }],
      ["another food's serving", { servingId: "cup", quantityUnit: "serving" as const, quantity: 1 }],
      ["a position of 20", { position: 20 }],
      ["an empty food_revision", { foodRevision: "" }],
    ])("refuses an item with %s", async (_label, values) => {
      const savedMealId = await insertMeal(`Constraint ${randomUUID()}`);
      const resolved = {
        ...values,
        ...("servingId" in values ? { servingId: values.servingId === "cup" ? ids.cup : ids.slice } : {}),
      };
      await expect(database.db.insert(savedMealItems).values(item(savedMealId, resolved))).rejects.toThrow();
    });

    it("refuses two items at one position, and allows a quantity at each bound", async () => {
      const savedMealId = await insertMeal(`Positions ${randomUUID()}`);
      await database.db
        .insert(savedMealItems)
        .values([
          item(savedMealId, { quantity: 5000 }),
          item(savedMealId, { position: 1, servingId: ids.slice, quantityUnit: "serving", quantity: 50 }),
        ]);
      await expect(
        database.db.insert(savedMealItems).values(item(savedMealId, { position: 1 })),
      ).rejects.toThrow();
    });

    it("restricts deletes of foods and servings that an item names", async () => {
      const granola = await freshFood();
      const savedMealId = await insertMeal(`Restrict ${randomUUID()}`);
      await database.db.insert(savedMealItems).values(
        item(savedMealId, {
          foodId: granola.food,
          servingId: granola.serving,
          quantityUnit: "serving",
          quantity: 1,
        }),
      );
      await expect(
        database.db.delete(foodServings).where(eq(foodServings.id, granola.serving)),
      ).rejects.toThrow();
      await expect(database.db.delete(foods).where(eq(foods.id, granola.food))).rejects.toThrow();
      // A food with no servings left, so only the item holds it.
      const [bare] = await database.db
        .insert(foods)
        .values({
          kind: "synced",
          source: "off",
          sourceId: randomUUID(),
          sourceRevision: "1",
          normaliserVersion: 1,
          name: "Bare",
          basis: "mass",
          visibility: "public",
          searchText: "bare",
        })
        .returning();
      await database.db
        .insert(savedMealItems)
        .values(item(savedMealId, { position: 1, foodId: bare?.id ?? "" }));
      await expect(database.db.delete(foods).where(eq(foods.id, bare?.id ?? ""))).rejects.toThrow();
      // A hard delete of the parent removes its items only.
      await database.db.delete(savedMeals).where(eq(savedMeals.id, savedMealId));
      expect(
        await database.db.select().from(savedMealItems).where(eq(savedMealItems.savedMealId, savedMealId)),
      ).toEqual([]);
      expect(
        await database.db.select({ id: foods.id }).from(foods).where(eq(foods.id, granola.food)),
      ).toHaveLength(1);
    });

    it("keeps live names unique per user in any case, and names trimmed and bounded", async () => {
      await insertMeal("Unique Name");
      await expect(insertMeal("unique name")).rejects.toThrow();
      await database.db
        .update(savedMeals)
        .set({ deletedAt: new Date() })
        .where(eq(savedMeals.name, "Unique Name"));
      await insertMeal("UNIQUE NAME");
      for (const name of ["", " padded", "x".repeat(101)]) {
        await expect(insertMeal(name)).rejects.toThrow();
      }
    });

    it("accepts both new operation kinds", async () => {
      for (const kind of ["log_saved_meal", "create_saved_meal"] as const) {
        await database.db.insert(operations).values({
          userId: alice.userId,
          client: "web",
          kind,
          idempotencyKey: key(),
          requestHash: "sha256:x",
          status: "applied",
          result: {},
        });
      }
    });
  });
});

function required(): never {
  throw new Error("Missing a row");
}
