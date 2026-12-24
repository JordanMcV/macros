import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localDate } from "@macros/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { responseProblems } from "../../web/src/test/contract.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedFoods } from "./diary-fixtures.ts";
import { appRequest, fixtureMetadataFetch, issueAppLinkCode, pkcePair, seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

// The iPhone app's contract fixtures (ios/Fixtures/README.md): real responses of the routes the app
// calls, through the public app with an app token. Every run checks them against the web contract
// schemas; IOS_FIXTURES=write also saves them for the Swift tests.
const FIXTURES = fileURLToPath(new URL("../../ios/Fixtures/", import.meta.url));
const WRITE = process.env.IOS_FIXTURES === "write";

const FIXTURE_TOKEN = "A".repeat(43);

const DAY = "2026-11-02";
const EMPTY_DAY = "2026-11-03";

describe.skipIf(!testDatabaseKind)(`iOS contract fixtures (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  const saved = new Map<string, unknown>();

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
    if (!WRITE) return;
    mkdirSync(FIXTURES, { recursive: true });
    for (const [name, body] of saved)
      writeFileSync(`${FIXTURES}${name}.json`, `${JSON.stringify(body, null, 2)}\n`);
  });

  it("captures every response the app decodes", async () => {
    const food = await seedFoods(database.db);
    const { authenticator } = await seedUser(database.db, { name: "Sam" });
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);

    const expectOk = (name: string, res: { status: number; body: unknown }, method: string, path: string) => {
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
      expect(responseProblems(method, path.split("?")[0] ?? path, res.status, res.body)).toEqual([]);
      saved.set(name, res.body);
      return res.body as any;
    };

    // Sign-in: the code from the link page, exchanged by the app.
    const pkce = pkcePair();
    const issued = await issueAppLinkCode(browser, authenticator, pkce.challenge, "fixture-state");
    const code = new URL(issued.body.redirect).searchParams.get("code");
    const exchange = await appRequest(stack.publicApp, undefined, "/api/app/token", {
      body: { code, verifier: pkce.verifier, device_name: "Sam's iPhone" },
    });
    const { token } = expectOk("app-token", exchange, "POST", "/api/app/token");
    // The saved fixture carries a fixed placeholder, never a token the server issued.
    saved.set("app-token", { ...exchange.body, token: FIXTURE_TOKEN });
    const get = (path: string) => appRequest(stack.publicApp, token, path);
    const post = (path: string, body: unknown) => appRequest(stack.publicApp, token, path, { body });
    expectOk("app-me", await get("/api/app/me"), "GET", "/api/app/me");

    // The web sets the goal and creates the custom food and the saved meal (P2 in the app).
    expect(
      (
        await browser.json("/api/goals", {
          idempotency_key: idempotencyKey(),
          effective_from: "2026-01-01",
          energy_kcal: 2000,
          protein_g: 120,
          carbohydrate_g: 250,
          fat_g: 70,
        })
      ).status,
    ).toBe(200);
    const custom = await browser.json("/api/foods", {
      idempotency_key: idempotencyKey(),
      name: "Granny's brown bread",
      values_per: "serving",
      serving: { label: "1 slice", grams: 45 },
      nutrients: { energy_kcal: 110, protein_g: 4, carbohydrate_g: 19, fat_g: 1.5 },
    });
    expect(custom.status).toBe(200);
    const meal = await browser.json("/api/saved-meals", {
      idempotency_key: idempotencyKey(),
      name: "Toast and milk",
      items: [
        { food_id: food.bread, serving_id: food.slice, count: 2 },
        { food_id: food.milk, millilitres: 200 },
      ],
    });
    expect(meal.status, JSON.stringify(meal.body)).toBe(200);

    // A day with entries in several meals, a quick add, water, and Health activity.
    for (const [meal, items] of [
      ["breakfast", [{ food_id: food.bread, serving_id: food.slice, count: 2 }]],
      [
        "lunch",
        [
          {
            food_id: custom.body.food.food_id,
            serving_id: custom.body.food.servings[0].serving_id,
            count: 1,
          },
        ],
      ],
      ["dinner", [{ food_id: food.bread, grams: 80 }]],
      // A second request, so the milk sorts after the bread: entries logged together share
      // recorded_at and then sort by id.
      ["dinner", [{ food_id: food.milk, millilitres: 250 }]],
    ] as const) {
      const logged = await post("/api/diary/log-foods", {
        idempotency_key: idempotencyKey(),
        date: DAY,
        meal,
        items,
      });
      if (meal === "breakfast") expectOk("log-foods", logged, "POST", "/api/diary/log-foods");
      else expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    }
    expectOk(
      "quick-add",
      await post("/api/diary/quick-add", {
        idempotency_key: idempotencyKey(),
        date: DAY,
        meal: "snacks",
        label: "Biscuit",
        energy_kcal: 80,
        protein_g: 1,
      }),
      "POST",
      "/api/diary/quick-add",
    );
    expectOk(
      "set-day",
      await post("/api/diary/set-day", { idempotency_key: idempotencyKey(), date: DAY, water_ml: 1500 }),
      "POST",
      "/api/diary/set-day",
    );
    const metrics = await appRequest(stack.publicApp, token, `/api/health/days/${DAY}`, {
      method: "PUT",
      body: { active_kcal: 350, basal_kcal: 1600, steps: 8421, weight_kg: 72.5 },
    });
    expect(metrics.status).toBe(204);

    expectOk("day", await get(`/api/diary/days/${DAY}`), "GET", `/api/diary/days/${DAY}`);
    expectOk("day-empty", await get(`/api/diary/days/${EMPTY_DAY}`), "GET", `/api/diary/days/${EMPTY_DAY}`);
    expectOk("foods-search", await get("/api/foods/search?q=bread"), "GET", "/api/foods/search");
    expectOk("foods-recent", await get("/api/foods/recent"), "GET", "/api/foods/recent");
    expectOk("foods-frequent", await get("/api/foods/frequent"), "GET", "/api/foods/frequent");
    expectOk("foods-mine", await get("/api/foods/mine"), "GET", "/api/foods/mine");
    expectOk("saved-meals", await get("/api/saved-meals"), "GET", "/api/saved-meals");
    expectOk(
      "saved-meal",
      await get(`/api/saved-meals/${meal.body.saved_meal.saved_meal_id}`),
      "GET",
      "/api/saved-meals/x",
    );
    const changes = expectOk("changes", await get("/api/diary/changes"), "GET", "/api/diary/changes");
    expect(changes.dates).toEqual([DAY]);

    // The other writes the app sends, on another date, so the day above stays as it is.
    const OTHER = "2026-11-04";
    const copied = expectOk(
      "copy-meal",
      await post("/api/diary/copy-meal", {
        idempotency_key: idempotencyKey(),
        from_date: DAY,
        to_date: OTHER,
        meal: "dinner",
      }),
      "POST",
      "/api/diary/copy-meal",
    );
    const items = copied.items as { entry_id: string; version: number; food_id: string }[];
    const first = items.find((item) => item.food_id === food.milk);
    const second = items.find((item) => item.food_id === food.bread);
    if (!first || !second) throw new Error("copy-meal did not copy the milk and the bread");
    const updated = expectOk(
      "update-entry",
      await post("/api/diary/update-entry", {
        idempotency_key: idempotencyKey(),
        entry_id: first.entry_id,
        version: first.version,
        quantity: { millilitres: 300 },
      }),
      "POST",
      "/api/diary/update-entry",
    );
    const conflict = await post("/api/diary/update-entry", {
      idempotency_key: idempotencyKey(),
      entry_id: first.entry_id,
      version: first.version,
      meal: "lunch",
    });
    expect(conflict.status).toBe(409);
    expect(responseProblems("POST", "/api/diary/update-entry", conflict.status, conflict.body)).toEqual([]);
    saved.set("error-version-conflict", conflict.body);
    expect(updated.items[0].version).toBe(first.version + 1);
    const deleted = expectOk(
      "delete-entries",
      await post("/api/diary/delete-entries", {
        idempotency_key: idempotencyKey(),
        entry_ids: [second.entry_id],
      }),
      "POST",
      "/api/diary/delete-entries",
    );
    expectOk(
      "undo",
      await post("/api/diary/undo", {
        idempotency_key: idempotencyKey(),
        operation_id: deleted.operation_id,
      }),
      "POST",
      "/api/diary/undo",
    );
    expectOk(
      "log-saved-meal",
      await post("/api/diary/log-saved-meal", {
        idempotency_key: idempotencyKey(),
        saved_meal_id: meal.body.saved_meal.saved_meal_id,
        version: meal.body.saved_meal.version,
        date: OTHER,
        diary_meal: "breakfast",
      }),
      "POST",
      "/api/diary/log-saved-meal",
    );

    // The bread and the milk now share dinner on two days, so each pairs with the other. Pairings count
    // meals up to the target date, so it is after both dinners.
    const pairings = expectOk(
      "food-pairings",
      await get(`/api/foods/pairings?food_id=${food.milk}&date=2026-11-05&meal=dinner`),
      "GET",
      "/api/foods/pairings",
    );
    expect(pairings.foods.map((row: { food: { food_id: string } }) => row.food.food_id)).toEqual([
      food.bread,
    ]);

    // The native Foods, Saved meals, Goals and Reports screens.
    const created = expectOk(
      "food-create",
      await post("/api/foods", {
        idempotency_key: idempotencyKey(),
        name: "Seeded rye",
        brand: "Village Bakery",
        barcode: "5012345678900",
        values_per: "100g",
        serving: { label: "1 slice", grams: 30 },
        nutrients: { energy_kcal: 240, protein_g: 8.5, carbohydrate_g: 41, fat_g: 3.2, fibre_g: 7 },
      }),
      "POST",
      "/api/foods",
    );
    const foodPath = `/api/foods/${created.food.food_id}`;
    expectOk("food-detail", await get(foodPath), "GET", foodPath);
    const porridge = expectOk(
      "saved-meal-create",
      await post("/api/saved-meals", {
        idempotency_key: idempotencyKey(),
        name: "Porridge",
        items: [{ food_id: food.milk, millilitres: 250 }],
      }),
      "POST",
      "/api/saved-meals",
    ).saved_meal;
    const mealPath = `/api/saved-meals/${porridge.saved_meal_id}`;
    const patched = expectOk(
      "saved-meal-patch",
      await appRequest(stack.publicApp, token, mealPath, {
        method: "PATCH",
        body: {
          version: porridge.version,
          name: "Porridge with rye",
          items: [
            { item_id: porridge.items[0].item_id, food_id: food.milk, millilitres: 300 },
            {
              food_id: created.food.food_id,
              serving_id: created.food.servings[0].serving_id,
              count: 1,
            },
          ],
        },
      }),
      "PATCH",
      mealPath,
    );
    const stale = await appRequest(stack.publicApp, token, mealPath, {
      method: "PATCH",
      body: { version: porridge.version, name: "Other" },
    });
    expect(stale.status).toBe(409);
    expect(responseProblems("PATCH", mealPath, stale.status, stale.body)).toEqual([]);
    saved.set("error-saved-meal-version-conflict", stale.body);
    expectOk(
      "saved-meal-delete",
      await appRequest(stack.publicApp, token, mealPath, {
        method: "DELETE",
        body: { version: patched.version },
      }),
      "DELETE",
      mealPath,
    );
    expectOk(
      "food-patch",
      await appRequest(stack.publicApp, token, foodPath, {
        method: "PATCH",
        body: {
          name: "Dark rye",
          servings: [{ serving_id: created.food.servings[0].serving_id, label: "1 thick slice", grams: 45 }],
        },
      }),
      "PATCH",
      foodPath,
    );
    expectOk(
      "food-delete",
      await appRequest(stack.publicApp, token, foodPath, { method: "DELETE", body: {} }),
      "DELETE",
      foodPath,
    );

    const supplementPath = "/api/supplements/0f0e0d0c-0b0a-4908-8706-050403020100";
    const { supplement } = expectOk(
      "supplement-save",
      await appRequest(stack.publicApp, token, supplementPath, {
        method: "PUT",
        body: {
          name: "Calcium, magnesium, D3",
          brand: "Sample brand",
          form: "tablet",
          dose_count: 1,
          every_day: true,
          label_count: 2,
          nutrients: [
            { name: "Vitamin D3", amount: 10, unit: "µg", nrv_percent: 200 },
            { name: "Glucosamine sulphate", amount: 500, unit: "mg", nrv_percent: null },
          ],
        },
      }),
      "PUT",
      supplementPath,
    );
    const takePath = `/api/supplements/days/${localDate(new Date(), "Europe/London")}/take`;
    expectOk(
      "supplement-day",
      await post(takePath, { supplement_ids: [supplement.supplement_id] }),
      "POST",
      takePath,
    );
    await post(`/api/supplements/days/${DAY}/take`, { supplement_ids: [supplement.supplement_id] });
    expectOk(
      "supplement-doses",
      await get(`/api/supplements/doses?dates=${DAY}`),
      "GET",
      "/api/supplements/doses",
    );

    expectOk("goals", await get("/api/goals"), "GET", "/api/goals");
    expectOk(
      "goal-impact",
      await get("/api/goals/impact?effective_from=2026-11-01"),
      "GET",
      "/api/goals/impact",
    );
    expectOk(
      "goal-set",
      await post("/api/goals", {
        idempotency_key: idempotencyKey(),
        effective_from: "2026-11-01",
        energy_kcal: 2200,
        protein_g: 140,
        carbohydrate_g: 260,
        fat_g: 75,
      }),
      "POST",
      "/api/goals",
    );
    // The web asks for the period that ends today. A fixed end keeps the logged days inside it.
    for (const [days, from] of [
      [7, "2026-10-29"],
      [30, "2026-10-06"],
      [90, "2026-08-07"],
    ] as const) {
      expectOk(`reports-${days}`, await get(`/api/reports?from=${from}&to=${OTHER}`), "GET", "/api/reports");
    }

    // Errors the app maps.
    const forbidden = await get("/api/account");
    expect(forbidden.status).toBe(403);
    saved.set("error-forbidden-for-app-token", forbidden.body);
    const used = await appRequest(stack.publicApp, undefined, "/api/app/token", {
      body: { code, verifier: pkce.verifier, device_name: "Sam's iPhone" },
    });
    expect(used.status).toBe(400);
    saved.set("error-invalid-code", used.body);
    expect((await post("/api/app/token/revoke", {})).status).toBe(204);
    const revoked = await get("/api/app/me");
    expect(revoked.status).toBe(401);
    saved.set("error-unauthenticated", revoked.body);
  });
});
