import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORT_SECTIONS } from "../src/accounts/export.ts";
import { dataFor, webScope } from "../src/repository/index.ts";
import { savedMealService } from "../src/saved-meals/service.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedFoods } from "./diary-fixtures.ts";
import { fixtureMetadataFetch, seedUser, signIn, stepUp } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

// A write that commits while an export runs must not show in the sections read after it. A second
// connection is needed, which PGlite does not have, so this runs on Postgres only.
describe.skipIf(testDatabaseKind !== "postgres")("account export snapshot (postgres)", () => {
  let database: TestDatabase;
  let stack: Stack;
  let food: Awaited<ReturnType<typeof seedFoods>>;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
    food = await seedFoods(database.db);
  }, 180_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  it("exports a saved meal's version with that version's items, even when an edit commits in between", async () => {
    const { userId, authenticator } = await seedUser(database.db, { name: "Exporter" });
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    const scope = webScope({ id: userId } as Parameters<typeof webScope>[0]);
    const meals = savedMealService({
      db: database.db,
      scope,
      timeZone: "Europe/London",
      now: () => new Date(),
    });
    const created = await meals.create({
      idempotency_key: idempotencyKey(),
      name: "Lunch",
      items: [{ food_id: food.bread, grams: 50 }],
    });
    if (!created.ok) throw new Error(created.error.message);
    const meal = created.value.saved_meal;

    // Between the saved_meals and saved_meal_items sections, another connection replaces the items. It
    // writes through the repository: the service would wait for the profile lock the export holds.
    const sections = { ...EXPORT_SECTIONS };
    const items = EXPORT_SECTIONS.saved_meal_items;
    const after = Object.keys(sections).slice(Object.keys(sections).indexOf("saved_meal_items"));
    for (const name of after) delete EXPORT_SECTIONS[name];
    EXPORT_SECTIONS.probe = async () => {
      const edited = await dataFor(database.db, scope).savedMeals.update(meal.saved_meal_id, 1, {
        items: [{ foodId: food.milk, servingId: null, quantity: 300, quantityUnit: "ml", foodRevision: "r" }],
      });
      expect(edited?.version).toBe(2);
      return [];
    };
    for (const name of after) EXPORT_SECTIONS[name] = sections[name] ?? (async () => []);
    try {
      const step_up = await stepUp(browser, authenticator, "export");
      const res = await browser.json("/api/account/export", { format: "json", step_up });
      expect(res.status).toBe(200);
      expect(res.body.saved_meals).toEqual([expect.objectContaining({ id: meal.saved_meal_id, version: 1 })]);
      expect(res.body.saved_meal_items).toEqual([
        expect.objectContaining({ id: meal.items[0]?.item_id, food_id: food.bread, quantity: 50 }),
      ]);
    } finally {
      delete EXPORT_SECTIONS.probe;
      EXPORT_SECTIONS.saved_meal_items = items as NonNullable<typeof items>;
    }
    const now = await meals.get(meal.saved_meal_id);
    expect(now.ok && now.value).toMatchObject({ version: 2, items: [{ food_id: food.milk }] });
  });
});
