import { randomUUID } from "node:crypto";
import { normalisers, searchFoods } from "@macros/shared";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { foodServings, foods, user } from "../src/db/schema.ts";
import {
  barcodeLookupFromConfig,
  createBarcodeLookup,
  LOOKUPS_PER_USER_PER_HOUR,
  REQUESTS_PER_MINUTE,
} from "../src/foods/barcode-lookup.ts";
import { createOffClient } from "../src/foods/off-client.ts";
import { foodService } from "../src/foods/service.ts";
import { FixedWindowCounter } from "../src/http/rate.ts";
import { log } from "../src/log.ts";
import type { UserScope } from "../src/repository/index.ts";
import { mergeSyncedFood } from "../src/repository/synced.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

// A product as the v2 product API returns it, limited to the requested fields.
const offProduct = (code: string, extra: Record<string, unknown> = {}) => ({
  code,
  product_name: "Wholemeal Bread",
  brands: "Brennans",
  countries_tags: ["en:ireland"],
  quantity: "800 g",
  product_quantity_unit: "g",
  serving_size: "1 slice (40 g)",
  serving_quantity: "40",
  serving_quantity_unit: "g",
  last_modified_t: 1792800000,
  rev: 27,
  nutriments: { "energy-kcal_100g": 238, "energy-kj_100g": 1003, proteins_100g: 11.4, salt_100g: 0.9 },
  ...extra,
});
const found = (product: Record<string, unknown>) =>
  new Response(JSON.stringify({ code: product.code, product, status: 1, status_verbose: "product found" }));

// No test reaches the network: the fetch is a stub that answers from a map of barcodes.
function offStub(products: Map<string, Record<string, unknown>>) {
  return vi.fn(async (input: string | URL | Request) => {
    const barcode = new URL(String(input)).pathname.split("/").at(-1) ?? "";
    const product = products.get(barcode);
    return product ? found(product) : new Response("{}", { status: 404 });
  });
}

describe.skipIf(!testDatabaseKind)(`barcode lookup (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const scope: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  const products = new Map<string, Record<string, unknown>>();
  let fetch: ReturnType<typeof offStub>;

  const service = (lookup = true) =>
    foodService({
      db: database.db,
      scope,
      now: () => new Date(),
      barcodeLookup: lookup
        ? createBarcodeLookup({
            db: database.db,
            client: createOffClient({
              fetch: fetch as unknown as typeof globalThis.fetch,
              contact: "me@example.com",
            }),
          })
        : undefined,
    });

  beforeAll(async () => {
    database = await startTestDatabase();
    await database.db
      .insert(user)
      .values({ id: scope.userId, name: "Sam", email: `${scope.userId}@users.macros.invalid` });
  }, 120_000);
  afterAll(() => database?.close());
  beforeEach(() => {
    fetch = offStub(products);
  });

  it("looks up a barcode miss, stores the product, and returns it", async () => {
    products.set("5099349001102", offProduct("5099349001102"));
    const result = await service().search({ barcode: "5099349001102" });
    expect(result.ok && searchFoods.outputSchema.safeParse(result.value).success).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      value: {
        foods: [
          {
            name: "Wholemeal Bread",
            brand: "Brennans",
            barcode: "5099349001102",
            source: "off",
            source_revision: "001792800000.0000000027",
            servings: [{ label: "1 slice (40 g)", grams: 40 }],
          },
        ],
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    // The next search finds it locally.
    expect(await service().search({ barcode: "5099349001102" })).toMatchObject({
      ok: true,
      value: { foods: [{}] },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns an out-of-scope product on its exact barcode, and does not ask again", async () => {
    products.set(
      "3017620422003",
      offProduct("3017620422003", { product_name: "Pate", countries_tags: ["en:france"] }),
    );
    expect(await service().search({ barcode: "3017620422003" })).toMatchObject({
      ok: true,
      value: { foods: [{ name: "Pate", barcode: "3017620422003" }] },
    });
    const [stored] = await database.db.select().from(foods).where(eq(foods.barcode, "3017620422003"));
    expect(stored).toMatchObject({ inScope: false, kind: "synced" });
    expect(await service().search({ barcode: "3017620422003" })).toMatchObject({
      ok: true,
      value: { foods: [{ name: "Pate" }] },
    });
    // Text search still hides it.
    expect(await service().search({ query: "pate" })).toEqual({ ok: true, value: { foods: [] } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("misses quietly when OFF has no product, fails, or the record is rejected", async () => {
    expect(await service().search({ barcode: "5000000000000" })).toEqual({ ok: true, value: { foods: [] } });
    products.set("5000000000017", offProduct("5000000000017", { product_name: "" }));
    expect(await service().search({ barcode: "5000000000017" })).toEqual({ ok: true, value: { foods: [] } });
    expect(await database.db.select().from(foods).where(eq(foods.barcode, "5000000000017"))).toEqual([]);
    fetch.mockImplementationOnce(async () => new Response("busy", { status: 503 }));
    expect(await service().search({ barcode: "5000000000024" })).toEqual({ ok: true, value: { foods: [] } });
  });

  it("misses quietly, and stores nothing, when the product cannot be stored", async () => {
    products.set("5099349009993", offProduct("5099349009993"));
    // The merge writes its rows, then the transaction fails before it commits.
    const failing = new Proxy(database.db, {
      get(target, property, receiver) {
        if (property !== "transaction") return Reflect.get(target, property, receiver);
        return (run: (tx: unknown) => Promise<unknown>) =>
          target.transaction(async (tx) => {
            await run(tx);
            throw new Error("connection lost before commit");
          });
      },
    });
    const warn = vi.spyOn(log, "warn");
    const result = await foodService({
      db: database.db,
      scope,
      now: () => new Date(),
      barcodeLookup: createBarcodeLookup({
        db: failing,
        client: createOffClient({
          fetch: fetch as unknown as typeof globalThis.fetch,
          contact: "me@example.com",
        }),
      }),
    }).search({ barcode: "5099349009993" });
    expect(result).toEqual({ ok: true, value: { foods: [] } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await database.db.select().from(foods).where(eq(foods.barcode, "5099349009993"))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "[Foods] Barcode lookup could not store the product",
      expect.anything(),
    );
    warn.mockRestore();
  });

  it("charges the shared request budget for every request, redirects included", async () => {
    const redirecting = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const hop = Number(url.searchParams.get("hop") ?? 0);
      if (hop < 2) {
        url.searchParams.set("hop", String(hop + 1));
        return new Response(null, { status: 302, headers: { location: url.toString() } });
      }
      return new Response("{}", { status: 404 });
    });
    const lookup = createBarcodeLookup({
      db: database.db,
      client: createOffClient({
        fetch: redirecting as unknown as typeof globalThis.fetch,
        contact: "me@example.com",
      }),
    });
    const outcomes = [];
    for (let index = 0; index < 10; index += 1) {
      outcomes.push(await lookup.lookup(`user-${index}`, `50993490${String(index).padStart(5, "0")}`));
    }
    expect(redirecting).toHaveBeenCalledTimes(REQUESTS_PER_MINUTE);
    expect(outcomes.filter((outcome) => outcome === "limited").length).toBeGreaterThan(0);
  });

  it("does not look up when the lookup is disabled", async () => {
    products.set("5000000000031", offProduct("5000000000031"));
    expect(await service(false).search({ barcode: "5000000000031" })).toEqual({
      ok: true,
      value: { foods: [] },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(
      barcodeLookupFromConfig({ OFF_USER_AGENT_CONTACT: undefined }, database.db, fetch as never),
    ).toBeUndefined();
  });

  it("stops one user at the hourly limit without affecting another", async () => {
    const counter = new FixedWindowCounter();
    for (let index = 0; index < LOOKUPS_PER_USER_PER_HOUR; index += 1) {
      counter.hit("off-lookup:user:busy-user", LOOKUPS_PER_USER_PER_HOUR, 60 * 60 * 1000);
    }
    const lookup = createBarcodeLookup({
      db: database.db,
      counter,
      client: createOffClient({
        fetch: fetch as unknown as typeof globalThis.fetch,
        contact: "me@example.com",
      }),
    });
    expect(await lookup.lookup("busy-user", "5000000000048")).toBe("limited");
    expect(fetch).not.toHaveBeenCalled();
    expect(await lookup.lookup("quiet-user", "5000000000048")).toBe("not_found");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("limits lookups per user", async () => {
    const lookup = createBarcodeLookup({
      db: database.db,
      client: createOffClient({
        fetch: fetch as unknown as typeof globalThis.fetch,
        contact: "me@example.com",
      }),
    });
    const outcomes = [];
    for (let index = 0; index < LOOKUPS_PER_USER_PER_HOUR + 1; index += 1) {
      outcomes.push(await lookup.lookup("rate-user", `7${String(index).padStart(12, "0")}`));
    }
    // The minute-wide limit (10) stops it first; either way OFF sees at most the limit.
    expect(outcomes.filter((outcome) => outcome === "limited").length).toBeGreaterThan(0);
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(LOOKUPS_PER_USER_PER_HOUR);
    expect(fetch.mock.calls.length).toBe(outcomes.filter((outcome) => outcome !== "limited").length);
  });
});

describe.skipIf(!testDatabaseKind)(`synced food merge (${testDatabaseKind})`, () => {
  let database: TestDatabase;

  const normalised = (extra: Record<string, unknown>) => {
    const result = normalisers.normaliseOff(offProduct("5011038000108", extra) as normalisers.OffProduct);
    if (result.kind !== "food") {
      throw new Error(result.detail);
    }
    return result;
  };
  const read = async () => {
    const [food] = await database.db.select().from(foods).where(eq(foods.sourceId, "5011038000108"));
    return food;
  };

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());

  it("inserts, updates only for a newer revision or normaliser, and keeps the id", async () => {
    const first = await mergeSyncedFood(database.db, normalised({}));
    expect(first.outcome).toBe("inserted");
    const newer = await mergeSyncedFood(
      database.db,
      normalised({ rev: 28, nutriments: { "energy-kcal_100g": 240 } }),
    );
    expect(newer).toEqual({ id: first.id, outcome: "updated" });
    expect((await read())?.energyKcal).toBe(240);
    const older = await mergeSyncedFood(
      database.db,
      normalised({ rev: 26, nutriments: { "energy-kcal_100g": 1 } }),
    );
    expect(older).toEqual({ id: first.id, outcome: "unchanged" });
    expect((await read())?.energyKcal).toBe(240);
    const sameRevision = {
      ...normalised({ rev: 28, nutriments: { "energy-kcal_100g": 2 } }),
      normaliser_version: normalisers.OFF_NORMALISER_VERSION + 1,
    };
    expect((await mergeSyncedFood(database.db, sameRevision)).outcome).toBe("updated");
    expect((await read())?.energyKcal).toBe(2);
  });

  it("retires a serving whose weight changed and adds the new one", async () => {
    const food = await read();
    const before = await database.db
      .select()
      .from(foodServings)
      .where(eq(foodServings.foodId, food?.id ?? ""));
    await mergeSyncedFood(database.db, {
      ...normalised({ rev: 29, serving_quantity: "45", serving_size: "1 slice (45 g)" }),
      normaliser_version: normalisers.OFF_NORMALISER_VERSION + 1,
    });
    const live = await database.db
      .select()
      .from(foodServings)
      .where(and(eq(foodServings.foodId, food?.id ?? ""), isNull(foodServings.retiredAt)));
    expect(live).toMatchObject([{ grams: 45, label: "1 slice (45 g)", revision: 2 }]);
    const retired = await database.db
      .select()
      .from(foodServings)
      .where(eq(foodServings.id, before[0]?.id ?? ""));
    expect(retired[0]?.retiredAt).not.toBeNull();
  });
});
