import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockProfile } from "../src/auth/epoch.ts";
import { diaryEntries, foods, savedMealItems, savedMeals, user, userProfiles } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import { foodService } from "../src/foods/service.ts";
import { dataFor, type Executor, type UserScope } from "../src/repository/index.ts";
import { savedMealService } from "../src/saved-meals/service.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

let keyCounter = 0;
const key = () => `saved-lock-${String(++keyCounter).padStart(6, "0")}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Real contention needs two connections, which PGlite does not have, so this runs on Postgres only
// (SDD 10.7: the saved meal lock comes first; creates count under the profile lock).
describe.skipIf(testDatabaseKind !== "postgres")("saved meal locks under contention (postgres)", () => {
  let database: TestDatabase;
  let foodId = "";
  const newScope = (): UserScope => ({
    userId: randomUUID(),
    client: "web",
    clientLabel: "web",
    grantId: null,
  });
  const deps = (scope: UserScope) => ({
    db: database.db,
    scope,
    timeZone: "Europe/Dublin",
    now: () => new Date("2026-10-26T12:00:00Z"),
  });

  // Runs `hold` in a transaction that keeps its locks until release() is called.
  const holding = (hold: (tx: Executor) => Promise<void>) => {
    let release = () => {};
    let ready = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holdingLocks = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const done = database.db.transaction(async (tx) => {
      await hold(tx);
      ready();
      await released;
    });
    return { holdingLocks, release, done };
  };

  // Waits until `count` other sessions are blocked on a lock in this database.
  const waiting = async (count = 1) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await database.db.execute(
        sql`select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
      );
      if (((result as unknown as { rows: Array<{ waiting: number }> }).rows[0]?.waiting ?? 0) >= count) {
        return;
      }
      await pause(25);
    }
    throw new Error("The competing write never waited on the lock");
  };

  async function addUser() {
    const scope = newScope();
    await database.db
      .insert(user)
      .values({ id: scope.userId, name: "Sam", email: `${scope.userId}@users.macros.invalid` });
    await database.db
      .insert(userProfiles)
      .values({ userId: scope.userId, displayName: "Sam", timeZone: "Europe/Dublin" });
    return scope;
  }

  beforeAll(async () => {
    database = await startTestDatabase();
    const [food] = await database.db
      .insert(foods)
      .values({
        kind: "synced",
        source: "off",
        sourceId: randomUUID(),
        sourceRevision: "1",
        normaliserVersion: 1,
        name: "Bread",
        basis: "mass",
        energyKcal: 100,
        visibility: "public",
        searchText: "bread",
      })
      .returning();
    foodId = food?.id ?? "";
  }, 180_000);
  afterAll(() => database?.close());

  // The user's own food with one serving.
  async function addFood(scope: UserScope) {
    const { food, servings } = await dataFor(database.db, scope).foods.createCustom(
      { name: "Rings", basis: "mass", energyKcal: 100 },
      [{ label: "1 ring", amount: 1, unit: "item", grams: 20, ml: null }],
    );
    return { foodId: food.id, servingId: servings[0]?.id ?? "" };
  }
  const resize = (scope: UserScope, own: { foodId: string; servingId: string }) =>
    foodService(deps(scope)).editCustom(own.foodId, {
      servings: [{ serving_id: own.servingId, label: "1 ring", grams: 30 }],
    });

  it("a resize of a serving waits for a saved meal that is being created with it, then moves it", async () => {
    const scope = await addUser();
    const own = await addFood(scope);
    const create = holding(async (tx) => {
      const made = await savedMealService({ ...deps(scope), db: tx as never }).create({
        idempotency_key: key(),
        name: "Rings",
        items: [{ food_id: own.foodId, serving_id: own.servingId, count: 2 }],
      });
      expect(made.ok).toBe(true);
    });
    await create.holdingLocks;
    const resizing = resize(scope, own);
    await waiting();
    create.release();
    await create.done;
    const resized = await resizing;
    if (!resized.ok) throw new Error(resized.error.message);
    const list = await savedMealService(deps(scope)).list({});
    expect(list.ok && list.value.saved_meals[0]).toMatchObject({
      loggable: true,
      items: [{ quantity: { serving_id: resized.value.food.servings[0]?.serving_id, count: 2 } }],
    });
  });

  it("an edit that adds a food waits for a resize of its serving, then refuses the old serving", async () => {
    const scope = await addUser();
    const own = await addFood(scope);
    const meals = savedMealService(deps(scope));
    const made = await meals.create({
      idempotency_key: key(),
      name: "Lunch",
      items: [{ food_id: foodId, grams: 100 }],
    });
    if (!made.ok) throw new Error(made.error.message);
    const food = holding(async (tx) => {
      const resized = await foodService({ ...deps(scope), db: tx as never }).editCustom(own.foodId, {
        servings: [{ serving_id: own.servingId, label: "1 ring", grams: 30 }],
      });
      expect(resized.ok).toBe(true);
    });
    await food.holdingLocks;
    const editing = meals.edit(made.value.saved_meal.saved_meal_id, {
      version: 1,
      items: [{ food_id: own.foodId, serving_id: own.servingId, count: 1 }],
    });
    await waiting();
    food.release();
    await food.done;
    expect(await editing).toMatchObject({ ok: false, error: { code: "unknown_serving" } });
  });

  it("a log waits for an edit of its food, then logs the food as edited", async () => {
    const scope = await addUser();
    const own = await addFood(scope);
    const food = holding(async (tx) => {
      const edited = await foodService({ ...deps(scope), db: tx as never }).editCustom(own.foodId, {
        name: "Hoops",
        nutrients: { energy_kcal: 200 },
        values_per_serving: null,
        servings: [{ serving_id: own.servingId, label: "1 hoop", grams: 20 }],
      });
      expect(edited.ok).toBe(true);
    });
    await food.holdingLocks;
    const logging = diaryService(deps(scope)).logFoods({
      idempotency_key: key(),
      date: "2026-10-20",
      meal: "lunch",
      items: [{ food_id: own.foodId, serving_id: own.servingId, count: 1 }],
    });
    await waiting();
    food.release();
    await food.done;
    const logged = await logging;
    expect(logged.ok && logged.value.items[0]).toMatchObject({
      food_label: "Hoops",
      serving_label: "1 hoop",
      nutrients: { energy_kcal: 40 },
    });
  });

  it("a log waits for an edit of the saved meal, then refuses the old version and logs nothing", async () => {
    const scope = await addUser();
    const created = await savedMealService(deps(scope)).create({
      idempotency_key: key(),
      name: "Lunch",
      items: [{ food_id: foodId, grams: 100 }],
    });
    if (!created.ok) throw new Error(created.error.message);
    const id = created.value.saved_meal.saved_meal_id;
    const edit = holding(async (tx) => {
      const data = dataFor(tx, scope);
      expect(await data.savedMeals.lock(id)).toMatchObject({ version: 1 });
      await data.savedMeals.update(id, 1, {
        items: [{ foodId, servingId: null, quantity: 300, quantityUnit: "g", foodRevision: "r" }],
      });
    });
    await edit.holdingLocks;
    const logging = diaryService(deps(scope)).logSavedMeal({
      idempotency_key: key(),
      saved_meal_id: id,
      version: 1,
      date: "2026-10-20",
      diary_meal: "lunch",
    });
    await waiting();
    edit.release();
    await edit.done;
    expect(await logging).toMatchObject({
      ok: false,
      error: { code: "version_conflict", current_version: 2 },
    });
    expect(
      await database.db.select().from(diaryEntries).where(eq(diaryEntries.userId, scope.userId)),
    ).toEqual([]);
  });

  it("an edit waits for a log that holds the saved meal, and the log keeps the items it read", async () => {
    const scope = await addUser();
    const date = "2026-10-21";
    const created = await savedMealService(deps(scope)).create({
      idempotency_key: key(),
      name: "Dinner",
      items: [{ food_id: foodId, grams: 100 }],
    });
    if (!created.ok) throw new Error(created.error.message);
    const id = created.value.saved_meal.saved_meal_id;
    // Another write holds the day, so the log stops after it takes the saved meal lock.
    const day = holding(async (tx) => {
      await dataFor(tx, scope).days.lock([date]);
    });
    await day.holdingLocks;
    const logging = diaryService(deps(scope)).logSavedMeal({
      idempotency_key: key(),
      saved_meal_id: id,
      version: 1,
      date,
      diary_meal: "dinner",
    });
    await waiting(1);
    const editing = savedMealService(deps(scope)).edit(id, {
      version: 1,
      items: [{ food_id: foodId, grams: 5 }],
    });
    // The edit waits on the saved meal lock that the blocked log holds.
    await waiting(2);
    const [during] = await database.db
      .select()
      .from(savedMealItems)
      .where(eq(savedMealItems.savedMealId, id));
    expect(during?.quantity).toBe(100);
    day.release();
    await day.done;
    const logged = await logging;
    expect(logged).toMatchObject({ ok: true, value: { saved_meal_version: 1 } });
    expect(await editing).toMatchObject({
      ok: true,
      value: { version: 2, items: [{ quantity: { grams: 5 } }] },
    });
    const entries = await database.db
      .select()
      .from(diaryEntries)
      .where(eq(diaryEntries.userId, scope.userId));
    expect(entries.map((entry) => [entry.localDate, entry.quantity, entry.energyKcal])).toEqual([
      [date, 100, 100],
    ]);
  });

  it("two creates at 99 saved meals: one takes the last place, the other is refused", async () => {
    const scope = await addUser();
    await database.db
      .insert(savedMeals)
      .values(Array.from({ length: 99 }, (_, index) => ({ userId: scope.userId, name: `Meal ${index}` })));
    // Both creates queue on the profile lock, so neither counts before the other commits.
    const gate = holding(async (tx) => {
      await lockProfile(tx, scope.userId);
    });
    await gate.holdingLocks;
    const create = (name: string) =>
      savedMealService(deps(scope)).create({
        idempotency_key: key(),
        name,
        items: [{ food_id: foodId, grams: 10 }],
      });
    const both = Promise.all([create("Last place A"), create("Last place B")]);
    await waiting(2);
    gate.release();
    await gate.done;
    const results = await both;
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ error: { code: "saved_meal_limit" } });
    const [count] = await database.db
      .select({ n: sql<number>`count(*)::int` })
      .from(savedMeals)
      .where(eq(savedMeals.userId, scope.userId));
    expect(count?.n).toBe(100);
  });

  it("two creates of one name: the second waits and is refused", async () => {
    const scope = await addUser();
    const results = await Promise.all(
      ["Same", "same"].map((name) =>
        savedMealService(deps(scope)).create({
          idempotency_key: key(),
          name,
          items: [{ food_id: foodId, grams: 1 }],
        }),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ error: { code: "name_taken" } });
  });
});
