import {
  createSavedMeal,
  deleteSavedMeal,
  editSavedMeal,
  getSavedMeal,
  listSavedMeals,
  logSavedMeal,
  undo,
} from "@macros/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { savedMeals } from "../src/db/schema.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedCustomFood, seedFoods } from "./diary-fixtures.ts";
import { fixtureMetadataFetch, seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

// The web's saved meal routes (SDD 10.7, 12.2) through the real apps, with the edge rules of the
// other /api routes.
describe.skipIf(!testDatabaseKind)(`saved meals HTTP API (${testDatabaseKind})`, () => {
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

  const send = async (browser: TestBrowser, method: string, path: string, body?: unknown) => {
    const res = await browser.fetch(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const createMeal = async (browser: TestBrowser, name = `Breakfast ${idempotencyKey()}`) => {
    const res = await browser.json("/api/saved-meals", {
      idempotency_key: idempotencyKey(),
      name,
      items: [
        { food_id: food.bread, serving_id: food.slice, count: 2 },
        { food_id: food.milk, millilitres: 200 },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return createSavedMeal.outputSchema.parse(res.body).saved_meal;
  };

  const logMeal = (browser: TestBrowser, savedMealId: string, version: number, key = idempotencyKey()) =>
    browser.json("/api/diary/log-saved-meal", {
      idempotency_key: key,
      saved_meal_id: savedMealId,
      version,
      date: "2026-10-26",
      diary_meal: "breakfast",
    });

  it("refuses every route without a session", async () => {
    const browser = stack.browser();
    const id = "00000000-0000-4000-8000-0000000000b1";
    for (const res of [
      await browser.json("/api/saved-meals"),
      await browser.json(`/api/saved-meals/${id}`),
      await browser.json("/api/saved-meals", { idempotency_key: idempotencyKey(), name: "x", items: [] }),
      await send(browser, "PATCH", `/api/saved-meals/${id}`, { version: 1, name: "x" }),
      await send(browser, "DELETE", `/api/saved-meals/${id}`, { version: 1 }),
      await browser.json("/api/diary/log-saved-meal", { idempotency_key: idempotencyKey() }),
    ]) {
      expect(res).toEqual({ status: 401, body: { error: "unauthenticated" } });
    }
  });

  it("creates, lists, gets, edits, logs, undoes, and deletes a saved meal", async () => {
    const { browser } = await signedIn();
    const meal = await createMeal(browser, "Usual breakfast");
    expect(meal).toMatchObject({ version: 1, loggable: true, totals: { items: 2 } });

    const list = listSavedMeals.outputSchema.parse((await browser.json("/api/saved-meals?q=usual")).body);
    expect(list).toMatchObject({ total: 1, saved_meals: [{ saved_meal_id: meal.saved_meal_id }] });
    expect(
      listSavedMeals.outputSchema.parse((await browser.json("/api/saved-meals?q=lunch")).body).total,
    ).toBe(0);
    expect(
      listSavedMeals.outputSchema.parse((await browser.json("/api/saved-meals?q=%20&offset=0")).body).total,
    ).toBe(1);
    expect((await browser.json("/api/saved-meals?offset=x")).body.error).toBe("invalid_request");

    const got = await browser.json(`/api/saved-meals/${meal.saved_meal_id}`);
    expect(editSavedMeal.outputSchema.parse(got.body)).toEqual(meal);
    expect(getSavedMeal.outputSchema.parse(got.body).items.map((item) => item.servings)).toEqual([
      [{ serving_id: food.slice, label: "1 slice (40 g)", grams: 40, ml: null }],
      [{ serving_id: food.cup, label: "1 cup", grams: 258, ml: 250 }],
    ]);
    // The basis and the values per 100, so the editor previews a changed quantity at full precision as
    // a log does: 2 slices of 40 g hold 9.12 g protein, which the item's own nutrients round to 9.1.
    const detail = getSavedMeal.outputSchema.parse(got.body);
    expect(detail.items.map((item) => [item.basis, item.per_100?.protein_g])).toEqual([
      ["mass", 11.4],
      ["volume", 3.4],
    ]);
    expect(detail.items[0]?.nutrients?.protein_g).toBe(9.1);

    const edited = await send(browser, "PATCH", `/api/saved-meals/${meal.saved_meal_id}`, {
      version: 1,
      name: "Weekday breakfast",
      items: [{ food_id: food.bread, serving_id: food.slice, count: 3 }],
    });
    expect(edited.status).toBe(200);
    expect(editSavedMeal.outputSchema.parse(edited.body)).toMatchObject({
      name: "Weekday breakfast",
      version: 2,
    });

    const logged = await logMeal(browser, meal.saved_meal_id, 2);
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    const result = logSavedMeal.outputSchema.parse(logged.body);
    expect(result.items).toEqual([expect.objectContaining({ client: "web", meal: "breakfast" })]);
    const undone = await browser.json("/api/diary/undo", {
      idempotency_key: idempotencyKey(),
      operation_id: result.operation_id,
    });
    expect(undo.outputSchema.parse(undone.body).undone_operation_id).toBe(result.operation_id);

    const deleted = await send(browser, "DELETE", `/api/saved-meals/${meal.saved_meal_id}`, { version: 2 });
    expect(deleteSavedMeal.outputSchema.parse(deleted.body)).toEqual({
      saved_meal_id: meal.saved_meal_id,
      version: 3,
      deleted: true,
    });
    expect((await browser.json(`/api/saved-meals/${meal.saved_meal_id}`)).status).toBe(404);
  });

  it("maps refusals to the contract's statuses", async () => {
    const { browser } = await signedIn();
    const meal = await createMeal(browser);
    const path = `/api/saved-meals/${meal.saved_meal_id}`;
    expect(await send(browser, "PATCH", path, { version: 9, name: "Stale" })).toMatchObject({
      status: 409,
      body: { error: "version_conflict", current_version: 1 },
    });
    expect(await send(browser, "DELETE", path, { version: 9 })).toMatchObject({
      status: 409,
      body: { error: "version_conflict" },
    });
    expect(await logMeal(browser, meal.saved_meal_id, 9)).toMatchObject({
      status: 409,
      body: { error: "version_conflict" },
    });
    const other = await createMeal(browser);
    expect(await send(browser, "PATCH", path, { version: 1, name: other.name.toUpperCase() })).toMatchObject({
      status: 409,
      body: { error: "name_taken" },
    });
    expect(
      await browser.json("/api/saved-meals", {
        idempotency_key: idempotencyKey(),
        name: "Wrong serving",
        items: [{ food_id: food.bread, serving_id: food.cup, count: 1 }],
      }),
    ).toMatchObject({ status: 400, body: { error: "unknown_serving", item: 0 } });
    expect(await send(browser, "PATCH", path, { version: 1, items: [] })).toMatchObject({
      status: 400,
      body: { error: "invalid_request" },
    });
    expect((await browser.json("/api/saved-meals/not-a-uuid")).status).toBe(404);
    expect(
      await browser.json("/api/saved-meals", {
        idempotency_key: idempotencyKey(),
        name: "No source",
      }),
    ).toMatchObject({ status: 400, body: { error: "invalid_request" } });
  });

  it("answers 415 for a body that is not JSON, and 403 for a cross-site write", async () => {
    const { browser } = await signedIn();
    const meal = await createMeal(browser);
    for (const method of ["POST", "PATCH", "DELETE"]) {
      const path = method === "POST" ? "/api/saved-meals" : `/api/saved-meals/${meal.saved_meal_id}`;
      const form = await browser.fetch(path, {
        method,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "version=1",
      });
      expect(form.status, method).toBe(415);
      const forged = await stack.publicApp.request(path, {
        method,
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
          cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
        },
        body: JSON.stringify({ version: 1, name: "Forged" }),
      });
      expect(forged.status, method).toBe(403);
    }
    const [row] = await database.db.select().from(savedMeals).where(eq(savedMeals.id, meal.saved_meal_id));
    expect(row).toMatchObject({ version: 1, deletedAt: null });
  });

  it("serves the same routes on the admin listener", async () => {
    const { browser } = await signedIn(stack.admin());
    const meal = await createMeal(browser);
    expect((await browser.json(`/api/saved-meals/${meal.saved_meal_id}`)).status).toBe(200);
  });

  // SDD 10.6: every route, tried against the other user's saved meal and custom food.
  it("never reads, references, or writes another user's saved meal or custom food", async () => {
    const alice = await signedIn();
    const bob = await signedIn();
    const custom = await seedCustomFood(database.db, alice.userId);
    const res = await alice.browser.json("/api/saved-meals", {
      idempotency_key: idempotencyKey(),
      name: "Alice's snack",
      items: [{ food_id: custom, grams: 40 }],
    });
    const meal = createSavedMeal.outputSchema.parse(res.body).saved_meal;
    const path = `/api/saved-meals/${meal.saved_meal_id}`;

    expect(listSavedMeals.outputSchema.parse((await bob.browser.json("/api/saved-meals")).body).total).toBe(
      0,
    );
    expect(await bob.browser.json(path)).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await send(bob.browser, "PATCH", path, { version: 1, name: "Mine now" })).toMatchObject({
      status: 404,
    });
    expect(await send(bob.browser, "DELETE", path, { version: 1 })).toMatchObject({ status: 404 });
    expect(await logMeal(bob.browser, meal.saved_meal_id, 1)).toMatchObject({
      status: 404,
      body: { error: "not_found" },
    });
    expect(
      await bob.browser.json("/api/saved-meals", {
        idempotency_key: idempotencyKey(),
        name: "Borrowed",
        items: [{ food_id: custom, grams: 40 }],
      }),
    ).toMatchObject({ status: 404, body: { error: "food_not_found", food_ids: [custom] } });
    const own = await createMeal(bob.browser);
    expect(
      await send(bob.browser, "PATCH", `/api/saved-meals/${own.saved_meal_id}`, {
        version: 1,
        items: [{ food_id: custom, grams: 40 }],
      }),
    ).toMatchObject({ status: 404, body: { error: "food_not_found" } });
    // An item_id of the other user's saved meal cannot be claimed into one's own.
    expect(
      await send(bob.browser, "PATCH", `/api/saved-meals/${own.saved_meal_id}`, {
        version: 1,
        items: [{ item_id: meal.items[0]?.item_id, food_id: food.bread, grams: 40 }],
      }),
    ).toMatchObject({ status: 404, body: { error: "item_not_found", item: 0 } });
    const [row] = await database.db.select().from(savedMeals).where(eq(savedMeals.id, meal.saved_meal_id));
    expect(row).toMatchObject({ name: "Alice's snack", version: 1, deletedAt: null });
  });
});
