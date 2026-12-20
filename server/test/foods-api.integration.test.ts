import { randomUUID } from "node:crypto";
import { normaliseSearchText } from "@macros/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contract, matches } from "../../web/src/test/contract.ts";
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

  it("lists only the exact food and goal paths on the public listener", async () => {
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
    for (const path of ["/api/foods/other", "/api/foods/search/more", "/api/goals/other", "/api/reports/x"]) {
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
