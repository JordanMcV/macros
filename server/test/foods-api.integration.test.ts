import { randomUUID } from "node:crypto";
import { normaliseSearchText } from "@macros/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contract, matches, responseProblems } from "../../web/src/test/contract.ts";
import { foodServings, foods } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import { webScope } from "../src/repository/index.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

let keys = 0;
const key = () => `foods-api-${String(++keys).padStart(6, "0")}`;

const CUSTOM = {
  name: "Granny's brown bread",
  values_per: "serving",
  serving: { label: "1 slice", grams: 45 },
  barcode: "20000001",
  nutrients: { energy_kcal: 110, carbohydrate_g: 10, sugars_g: 12 },
};

// The food routes of web/src/api/diary-contract.ts, through the real public app.
describe.skipIf(!testDatabaseKind)(`food API (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let alice: { userId: string; browser: TestBrowser };
  let bob: { userId: string; browser: TestBrowser };
  const ids = { bread: "", slice: "", coke: "" };

  async function signedIn(name: string) {
    const { userId, authenticator } = await seedUser(database.db, { name });
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return { userId, browser };
  }

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db);
    const { db } = database;
    const synced = (name: string, extra: Partial<typeof foods.$inferInsert> = {}) => ({
      kind: "synced" as const,
      source: "off" as const,
      sourceId: randomUUID(),
      sourceRevision: "rev-1",
      normaliserVersion: 1,
      name,
      basis: "mass" as const,
      energyKcal: 240,
      proteinG: 11,
      inScope: true,
      visibility: "public" as const,
      searchText: normaliseSearchText([name, extra.brand ?? ""].join(" ")),
      ...extra,
    });
    ids.bread =
      (
        await db
          .insert(foods)
          .values(synced("Wholemeal Bread", { brand: "Brennans", barcode: "5099349001102" }))
          .returning()
      )[0]?.id ?? "";
    ids.coke =
      (
        await db
          .insert(foods)
          .values(synced("Coke Zero", { basis: "volume", energyKcal: 0.3 }))
          .returning()
      )[0]?.id ?? "";
    ids.slice =
      (
        await db
          .insert(foodServings)
          .values({ foodId: ids.bread, label: "1 slice", amount: 1, unit: "item", grams: 40 })
          .returning()
      )[0]?.id ?? "";
    alice = await signedIn("Alice");
    bob = await signedIn("Bob");
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  const log = (userId: string, items: unknown[], date = "2026-10-26") =>
    diaryService({
      db: database.db,
      scope: webScope({
        id: userId,
        sessionId: "",
        displayName: "",
        timeZone: "Europe/London",
        role: "member",
        authEpoch: 0,
        appTokenId: null,
      }),
      timeZone: "Europe/London",
      now: () => new Date("2026-10-26T12:00:00Z"),
    }).logFoods({ idempotency_key: key(), date, meal: "lunch", items: items as never });

  it("answers 401 on every food route without a session", async () => {
    const anonymous = stack.browser();
    for (const path of [
      "/api/foods/search?q=bread",
      "/api/foods/recent",
      "/api/foods/frequent",
      "/api/foods/mine",
    ]) {
      expect((await anonymous.json(path)).status, path).toBe(401);
    }
    expect((await anonymous.json("/api/foods", { idempotency_key: key(), ...CUSTOM })).status).toBe(401);
  });

  it("lists only the food and exact goal paths on the public listener", async () => {
    const anonymous = stack.browser();
    for (const path of [
      "/api/foods/search",
      "/api/foods/recent",
      "/api/foods/frequent",
      "/api/foods/mine",
      "/api/goals/impact",
    ]) {
      expect((await anonymous.json(path)).status, path).toBe(401);
    }
    for (const path of ["/api/food", "/api/goals/other", "/api/reports/x"]) {
      const res = await anonymous.json(path);
      expect(res.status, path).toBe(404);
      expect(res.body).toEqual({ error: "not_found" });
    }
  });

  it("searches by text and by barcode, with servings and the search_foods shape", async () => {
    const text = matches(
      contract.search,
      await alice.browser.json("/api/foods/search?q=brennans%20wholemeal&limit=5"),
    );
    expect(text.foods[0]).toMatchObject({
      food_id: ids.bread,
      brand: "Brennans",
      servings: [{ serving_id: ids.slice, label: "1 slice", grams: 40, ml: null }],
    });
    const barcode = matches(
      contract.search,
      await alice.browser.json("/api/foods/search?barcode=5099349001102"),
    );
    expect(barcode.foods.map((food) => food.food_id)).toEqual([ids.bread]);
  });

  it("refuses a search with neither or both of q and barcode, or a bad limit", async () => {
    for (const path of [
      "/api/foods/search",
      "/api/foods/search?q=bread&barcode=5099349001102",
      "/api/foods/search?q=bread&limit=0",
      "/api/foods/search?q=bread&limit=21",
      "/api/foods/search?q=bread&limit=two",
      "/api/foods/recent?limit=101",
      "/api/foods/frequent?limit=x",
    ]) {
      const res = await alice.browser.json(path);
      expect(res.status, path).toBe(400);
      expect(matches(contract.error, res).error).toBe("invalid_request");
    }
  });

  it("creates a custom food once per idempotency key, and refuses the key with another body", async () => {
    const body = { idempotency_key: key(), ...CUSTOM };
    const first = await alice.browser.json("/api/foods", body);
    expect(first.status).toBe(200);
    const created = matches(contract.createFood, first);
    expect(created.food).toMatchObject({ name: "Granny's brown bread", source: "custom", basis: "mass" });
    expect(created.warnings.map((warning) => warning.code)).toContain("sugars_above_carbohydrate");

    const replay = await alice.browser.json("/api/foods", body);
    expect(replay).toEqual(first);
    const changed = await alice.browser.json("/api/foods", { ...body, name: "Something else" });
    expect(changed.status).toBe(409);
    expect(matches(contract.error, changed).error).toBe("idempotency_conflict");

    const mine = matches(contract.mine, await alice.browser.json("/api/foods/mine"));
    expect(mine.foods.map((food) => food.food_id)).toEqual([created.food.food_id]);
  });

  it("refuses an invalid custom food", async () => {
    const res = await alice.browser.json("/api/foods", {
      idempotency_key: key(),
      name: "No energy",
      values_per: "100g",
      nutrients: {},
    });
    expect(res.status).toBe(400);
    expect(matches(contract.error, res).error).toBe("invalid_request");
  });

  it("lists recent and frequent foods with the last quantity", async () => {
    await log(alice.userId, [{ food_id: ids.bread, serving_id: ids.slice, count: 2 }]);
    await log(alice.userId, [{ food_id: ids.bread, serving_id: ids.slice, count: 3 }]);
    await log(alice.userId, [{ food_id: ids.coke, millilitres: 330 }]);

    const recent = matches(contract.recent, await alice.browser.json("/api/foods/recent?limit=10"));
    expect(recent.foods.map((row) => row.food.food_id)).toEqual([ids.coke, ids.bread]);
    expect(recent.foods[1]?.last_quantity).toEqual({ serving_id: ids.slice, count: 3 });
    const frequent = matches(contract.frequent, await alice.browser.json("/api/foods/frequent"));
    expect(frequent.foods[0]).toMatchObject({ food: { food_id: ids.bread }, times_logged: 2 });
  });

  it("keeps each user's custom foods and history private on every food route", async () => {
    const created = matches(
      contract.createFood,
      await bob.browser.json("/api/foods", {
        idempotency_key: key(),
        ...CUSTOM,
        name: "Bob's secret loaf",
        barcode: "20000002",
      }),
    );
    const secret = created.food.food_id;
    await log(bob.userId, [{ food_id: secret, grams: 100 }]);
    await log(bob.userId, [{ food_id: ids.coke, millilitres: 500 }]);

    const seen = async (browser: TestBrowser) => {
      const lists = await Promise.all([
        browser.json("/api/foods/search?q=secret%20loaf"),
        browser.json("/api/foods/search?barcode=20000002"),
        browser.json("/api/foods/recent"),
        browser.json("/api/foods/frequent"),
        browser.json("/api/foods/mine"),
      ]);
      return lists.flatMap((res) =>
        (res.body.foods as Array<{ food_id?: string; food?: { food_id: string } }>).map(
          (row) => row.food?.food_id ?? row.food_id,
        ),
      );
    };
    expect(await seen(bob.browser)).toContain(secret);
    const aliceSees = await seen(alice.browser);
    expect(aliceSees).not.toContain(secret);
    // Bob's 500 ml of Coke is not Alice's last quantity.
    const aliceRecent = matches(contract.recent, await alice.browser.json("/api/foods/recent"));
    expect(aliceRecent.foods.find((row) => row.food.food_id === ids.coke)?.last_quantity).toEqual({
      millilitres: 330,
    });
  });

  describe("editing an own food", () => {
    const request = async (
      browser: TestBrowser,
      method: "GET" | "PATCH" | "DELETE",
      id: string,
      body?: unknown,
    ) => {
      const path = `/api/foods/${id}`;
      const res = await browser.json(path, body, { method });
      expect(responseProblems(method, path, res.status, res.body)).toEqual([]);
      return res;
    };
    const create = async (name: string, extra: Record<string, unknown> = {}) =>
      matches(
        contract.createFood,
        await bob.browser.json("/api/foods", {
          idempotency_key: key(),
          name,
          brand: "Eddie's",
          values_per: "serving",
          serving: { label: "6 piece", grams: 162 },
          servings: [{ label: "1 ring", grams: 27 }],
          nutrients: { energy_kcal: 450, energy_kj: 1900, protein_g: 6, carbohydrate_g: 51, fat_g: 25 },
          ...extra,
        }),
      ).food;
    const createMeal = async (name: string, items: unknown[]) =>
      (await bob.browser.json("/api/saved-meals", { idempotency_key: key(), name, items })).body.saved_meal;
    const readMeal = async (id: string) => (await bob.browser.json(`/api/saved-meals/${id}`)).body;

    it("renames a food, finds it by the new name, and keeps its values and logged entries", async () => {
      const food = await create("Onion hoops");
      const logged = await log(bob.userId, [
        { food_id: food.food_id, serving_id: food.servings[0]?.serving_id, count: 1 },
      ]);
      expect(logged.ok && logged.value.items[0]?.food_label).toBe("Onion hoops, Eddie's");
      const before = (await request(bob.browser, "GET", food.food_id)).body;
      expect(before.per_100.energy_kcal * 1.62).toBeCloseTo(450, 9);

      const renamed = await request(bob.browser, "PATCH", food.food_id, {
        name: "Rocket Rings",
        brand: null,
      });
      expect(renamed.status).toBe(200);
      expect(renamed.body.food).toMatchObject({
        name: "Rocket Rings",
        brand: null,
        servings: before.food.servings,
      });
      expect(renamed.body.per_100).toEqual(before.per_100);

      const find = async (q: string) =>
        (await bob.browser.json(`/api/foods/search?q=${q}`)).body.foods.map(
          (row: { food_id: string }) => row.food_id,
        );
      expect(await find("rocket%20rings")).toContain(food.food_id);
      expect(await find("onion%20hoops")).not.toContain(food.food_id);
      const day = await bob.browser.json("/api/diary/days/2026-10-26");
      expect(JSON.stringify(day.body)).toContain("Onion hoops, Eddie's");
    });

    it("changes only the nutrients sent, and kJ with kcal", async () => {
      const food = await create("Nutrient food", {
        nutrients: { energy_kcal: 450, energy_kj: 1900, protein_g: 6, sodium_mg: 400 },
      });
      const read = async () => (await request(bob.browser, "GET", food.food_id)).body;
      const before = await read();
      expect(before.per_100.energy_kj * 1.62).toBeCloseTo(1900, 9);

      const protein = (
        await request(bob.browser, "PATCH", food.food_id, {
          nutrients: { protein_g: 5, salt_g: null },
          values_per_serving: null,
        })
      ).body;
      expect(protein.per_100).toEqual({ ...before.per_100, protein_g: 5, salt_g: null });
      const again = (
        await request(bob.browser, "PATCH", food.food_id, {
          nutrients: { fat_g: 1 },
          values_per_serving: null,
        })
      ).body;
      expect(again.food.quality_notes).not.toContain("Derived: energy_kj");

      const energy = (
        await request(bob.browser, "PATCH", food.food_id, {
          nutrients: { energy_kcal: 100 },
          values_per_serving: null,
        })
      ).body;
      expect(energy.per_100).toMatchObject({ energy_kcal: 100, protein_g: 5, fat_g: 1 });
      expect(energy.per_100.energy_kj).toBeCloseTo(418.4, 1);
      expect(energy.food.food_revision).not.toBe(food.food_revision);
    });

    it("keeps the serving name of an entry when its count changes after a rename", async () => {
      const food = await create("Bowl food");
      const serving = food.servings.find((row) => row.label === "6 piece");
      const logged = await log(bob.userId, [
        { food_id: food.food_id, serving_id: serving?.serving_id, count: 1 },
      ]);
      const entry = logged.ok ? logged.value.items[0] : undefined;
      await request(bob.browser, "PATCH", food.food_id, {
        servings: [{ serving_id: serving?.serving_id, label: "Bowl", grams: 162 }],
      });
      const updated = await bob.browser.json("/api/diary/update-entry", {
        idempotency_key: key(),
        entry_id: entry?.entry_id,
        version: entry?.version,
        quantity: { serving_id: serving?.serving_id, count: 2 },
      });
      expect(updated.status, JSON.stringify(updated.body)).toBe(200);
      expect(updated.body.items[0].serving_label).toBe("6 piece");
    });

    it("refuses to remove a serving when a saved meal has too much of it, and changes nothing", async () => {
      const food = await create("Heavy food", { serving: { label: "Tray", grams: 1000 }, servings: [] });
      await createMeal("Heavy", [
        { food_id: food.food_id, serving_id: food.servings[0]?.serving_id, count: 6 },
      ]);
      const refused = await request(bob.browser, "PATCH", food.food_id, { name: "Light", servings: [] });
      expect(refused).toMatchObject({ status: 409, body: { error: "serving_in_use" } });
      expect((await request(bob.browser, "GET", food.food_id)).body.food).toMatchObject({
        name: "Heavy food",
        servings: food.servings,
      });
    });

    it("remembers the serving the values were typed for, through a resize and a removal", async () => {
      const food = await create("Per food");
      const edit = async (body: unknown) =>
        (await request(bob.browser, "PATCH", food.food_id, body)).body as {
          values_per_serving_id: string | null;
          food: { servings: Array<{ serving_id: string; label: string }> };
        };
      const idOf = (detail: Awaited<ReturnType<typeof edit>>, label: string) =>
        detail.food.servings.find((row) => row.label === label)?.serving_id;
      const six = food.servings.find((row) => row.label === "6 piece")?.serving_id;
      const ring = food.servings.find((row) => row.label === "1 ring")?.serving_id;
      expect((await request(bob.browser, "GET", food.food_id)).body.values_per_serving_id).toBe(six);

      const kept = [
        { serving_id: ring, label: "1 ring", grams: 27 },
        { serving_id: six, label: "6 piece", grams: 162 },
      ];
      const added = await edit({
        servings: [...kept, { label: "Bowl", grams: 50 }],
        nutrients: { energy_kcal: 440 },
        values_per_serving: 2,
      });
      const bowl = idOf(added, "Bowl");
      expect(added.values_per_serving_id).toBe(bowl);
      expect((await edit({ name: "Per bowl" })).values_per_serving_id).toBe(bowl);

      const resized = await edit({ servings: [{ serving_id: bowl, label: "Bowl", grams: 60 }, ...kept] });
      expect(idOf(resized, "Bowl")).not.toBe(bowl);
      expect(resized.values_per_serving_id).toBe(idOf(resized, "Bowl"));

      expect((await edit({ servings: kept })).values_per_serving_id).toBeNull();
      const hundred = await edit({ nutrients: { fat_g: 1 }, values_per_serving: null });
      expect(hundred.values_per_serving_id).toBeNull();
    });

    it("does not take a replacement serving for the one an older food was typed for", async () => {
      const older = async (name: string) => {
        const food = await create(name, { serving: { label: "Slice", grams: 40 }, servings: [] });
        await database.db
          .update(foods)
          .set({
            nutrientMeta: sql`${foods.nutrientMeta} #- '{energy_kcal,serving_id}'`,
          })
          .where(eq(foods.id, food.food_id));
        return { id: food.food_id, slice: food.servings[0]?.serving_id };
      };
      const replaced = await older("Older loaf");
      expect((await request(bob.browser, "GET", replaced.id)).body.values_per_serving_id).toBe(
        replaced.slice,
      );
      const loaf = { servings: [{ label: "Loaf", grams: 800 }] };
      expect((await request(bob.browser, "PATCH", replaced.id, loaf)).body.values_per_serving_id).toBeNull();

      const resized = await older("Older slice");
      const { body } = await request(bob.browser, "PATCH", resized.id, {
        servings: [{ serving_id: resized.slice, label: "Slice", grams: 50 }],
      });
      expect(body.values_per_serving_id).toBe(body.food.servings[0].serving_id);
    });

    it("moves saved meals to a resized serving, and to the amount of a removed one", async () => {
      const food = await create("Serving food");
      const [ring, six] = ["1 ring", "6 piece"].map((label) =>
        food.servings.find((row) => row.label === label),
      );
      const meal = await createMeal("Rings", [
        { food_id: food.food_id, serving_id: six?.serving_id, count: 1 },
        { food_id: food.food_id, serving_id: ring?.serving_id, count: 2 },
      ]);
      expect((await request(bob.browser, "GET", food.food_id)).body.saved_meals).toBe(1);

      const { body } = await request(bob.browser, "PATCH", food.food_id, {
        servings: [
          { serving_id: six?.serving_id, label: "6 rings", grams: 180 },
          { label: "3 rings", grams: 90 },
        ],
      });
      expect(
        body.food.servings.map((row: { label: string; grams: number }) => [row.label, row.grams]),
      ).toEqual([
        ["6 rings", 180],
        ["3 rings", 90],
      ]);
      const after = await readMeal(meal.saved_meal_id);
      expect(after.loggable).toBe(true);
      expect(after.version).toBeGreaterThan(meal.version);
      expect(after.items[0]).toMatchObject({ serving_label: "6 rings", conversion: { amount: 180 } });
      expect(after.items[1].quantity).toEqual({ grams: 54 });
    });

    it("changes a serving label in place, and does not touch the saved meal version", async () => {
      const food = await create("Label food");
      const serving = food.servings.find((row) => row.label === "6 piece");
      const other = food.servings.find((row) => row.label === "1 ring");
      const meal = await createMeal("Labels", [
        { food_id: food.food_id, serving_id: serving?.serving_id, count: 1 },
      ]);
      const { body } = await request(bob.browser, "PATCH", food.food_id, {
        servings: [
          { serving_id: serving?.serving_id, label: "Large", grams: 162 },
          { serving_id: other?.serving_id, label: "1 ring", grams: 27 },
        ],
      });
      expect(body.food.servings).toContainEqual({ ...serving, label: "Large" });
      expect((await readMeal(meal.saved_meal_id)).version).toBe(meal.version);
    });

    it("keeps saved meals loggable when a removed serving held the density", async () => {
      const make = (name: string) =>
        create(name, {
          serving: { label: "Tub", grams: 260, ml: 250 },
          servings: [{ label: "Spoon", ml: 15 }],
          nutrients: { energy_kcal: 100 },
        });
      const food = await make("Dense food");
      const spoon = food.servings.find((row) => row.label === "Spoon");
      const meal = await createMeal("Spoons", [
        { food_id: food.food_id, serving_id: spoon?.serving_id, count: 2 },
      ]);
      expect(meal.items[0].conversion.amount).toBeCloseTo(31.2, 6);

      const keepsSpoon = { servings: [{ serving_id: spoon?.serving_id, label: "Spoon", ml: 15 }] };
      const refused = await request(bob.browser, "PATCH", food.food_id, keepsSpoon);
      expect(refused).toMatchObject({ status: 409, body: { error: "serving_in_use" } });
      expect((await readMeal(meal.saved_meal_id)).loggable).toBe(true);

      expect((await request(bob.browser, "PATCH", food.food_id, { servings: [] })).status).toBe(200);
      const after = await readMeal(meal.saved_meal_id);
      expect(after.loggable).toBe(true);
      expect(after.items[0].quantity.grams).toBeCloseTo(31.2, 6);

      // Without a saved meal the tub can go. A pairing then suggests the grams the spoon stood for.
      const paired = await make("Paired food");
      const pairedSpoon = paired.servings.find((row) => row.label === "Spoon");
      for (const date of ["2026-10-20", "2026-10-21"]) {
        await log(
          bob.userId,
          [
            { food_id: ids.bread, grams: 40 },
            { food_id: paired.food_id, serving_id: pairedSpoon?.serving_id, count: 2 },
          ],
          date,
        );
      }
      const edited = await request(bob.browser, "PATCH", paired.food_id, {
        servings: [{ serving_id: pairedSpoon?.serving_id, label: "Spoon", ml: 15 }],
      });
      expect(edited.status).toBe(200);
      const { body } = await bob.browser.json(
        `/api/foods/pairings?food_id=${ids.bread}&date=2026-10-26&meal=lunch`,
      );
      const suggestion = body.foods.find(
        (row: { food: { food_id: string } }) => row.food.food_id === paired.food_id,
      );
      expect(suggestion?.last_quantity).toEqual({ grams: 31.2 });
    });

    it("deletes a food: it leaves every list, its entries stay, and its saved meals need a replacement", async () => {
      const food = await create("Doomed food", { barcode: "20000009" });
      await log(bob.userId, [{ food_id: food.food_id, grams: 100 }], "2026-10-25");
      const meal = await createMeal("Doomed", [{ food_id: food.food_id, grams: 100 }]);
      const deleted = await request(bob.browser, "DELETE", food.food_id, {});
      expect(deleted.body).toEqual({ food_id: food.food_id, deleted: true });

      for (const path of ["mine", "recent", "frequent", "search?q=doomed", "search?barcode=20000009"]) {
        expect(JSON.stringify((await bob.browser.json(`/api/foods/${path}`)).body), path).not.toContain(
          food.food_id,
        );
      }
      expect(JSON.stringify((await bob.browser.json("/api/diary/days/2026-10-25")).body)).toContain(
        "Doomed food",
      );
      expect((await readMeal(meal.saved_meal_id)).loggable).toBe(false);
      expect((await request(bob.browser, "GET", food.food_id)).status).toBe(404);
      expect((await request(bob.browser, "PATCH", food.food_id, { name: "Back" })).status).toBe(404);
      expect((await request(bob.browser, "DELETE", food.food_id, {})).status).toBe(404);
    });

    it("answers 404 for another user's food, a synced food and a bad id, and changes nothing", async () => {
      const food = await create("Bob's own");
      for (const [browser, id] of [
        [alice.browser, food.food_id],
        [bob.browser, ids.bread],
        [bob.browser, "nope"],
      ] as const) {
        expect((await request(browser, "GET", id)).status).toBe(404);
        expect((await request(browser, "PATCH", id, { name: "Taken" })).status).toBe(404);
        expect((await request(browser, "DELETE", id, {})).status).toBe(404);
      }
      expect((await request(bob.browser, "GET", food.food_id)).body.food.name).toBe("Bob's own");
    });

    it("refuses an empty change, a blank name, bad values, and servings it does not have", async () => {
      const food = await create("Strict food");
      const before = (await request(bob.browser, "GET", food.food_id)).body;
      const serving = { serving_id: food.servings[0]?.serving_id, label: "x", grams: 10 };
      for (const body of [
        {},
        { name: "" },
        { barcode: "12" },
        { name: "Rice\u0000cake" },
        { nutrients: {}, values_per_serving: null },
        { nutrients: { energy_kcal: null }, values_per_serving: null },
        { nutrients: { energy_kcal: -1 }, values_per_serving: null },
        { basis: "volume" },
        { values_per_serving: null },
        { nutrients: { fat_g: 1 } },
        { nutrients: { fat_g: 1 }, values_per_serving: 0 },
        { servings: [{ label: "x" }] },
        { servings: [serving, serving] },
      ]) {
        const res = await request(bob.browser, "PATCH", food.food_id, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      const foreign = { servings: [{ ...serving, serving_id: ids.slice }] };
      const refused = await request(bob.browser, "PATCH", food.food_id, { name: "Changed", ...foreign });
      expect(refused).toMatchObject({ status: 409, body: { error: "serving_not_found" } });
      expect((await request(bob.browser, "GET", food.food_id)).body).toEqual(before);
    });
  });

  it("refuses a cross-site create", async () => {
    // TestBrowser always sends same-origin, so this request is built by hand with Alice's cookies.
    const cookie = [...alice.browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const res = await stack.publicApp.request("/api/foods", {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site", cookie },
      body: JSON.stringify({ idempotency_key: key(), ...CUSTOM }),
    });
    expect(res.status).toBe(403);
    const mine = matches(contract.mine, await alice.browser.json("/api/foods/mine"));
    expect(mine.foods).toHaveLength(1);
  });
});
