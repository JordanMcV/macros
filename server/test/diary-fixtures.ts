import { randomUUID } from "node:crypto";
import { normaliseSearchText } from "@macros/shared";
import type { Db } from "../src/db/client.ts";
import { foodServings, foods } from "../src/db/schema.ts";
import { dataFor } from "../src/repository/index.ts";

let keyCounter = 0;
export const idempotencyKey = () => `test-key-${randomUUID().slice(0, 8)}-${++keyCounter}`;

const synced = (name: string, extra: Partial<typeof foods.$inferInsert>) => ({
  kind: "synced" as const,
  source: "off" as const,
  sourceId: randomUUID(),
  sourceRevision: "rev-1",
  normaliserVersion: 1,
  name,
  basis: "mass" as const,
  visibility: "public" as const,
  searchText: normaliseSearchText(name),
  ...extra,
});

// Two synced foods with servings, for the transport tests (HTTP and MCP).
export async function seedFoods(db: Db) {
  const [bread] = await db
    .insert(foods)
    .values(
      synced("Wholemeal bread", {
        brand: "Brennans",
        energyKcal: 238,
        proteinG: 11.4,
        fatG: 3.2,
        carbohydrateG: 38.1,
      }),
    )
    .returning();
  const [milk] = await db
    .insert(foods)
    .values(
      synced("Low fat milk", { basis: "volume", energyKcal: 46, proteinG: 3.4, fatG: 1.5, carbohydrateG: 5 }),
    )
    .returning();
  if (!bread || !milk) throw new Error("food insert returned no row");
  const [slice, cup] = await db
    .insert(foodServings)
    .values([
      { foodId: bread.id, label: "1 slice (40 g)", amount: 1, unit: "item", grams: 40 },
      { foodId: milk.id, label: "1 cup", amount: 1, unit: "item", grams: 258, ml: 250 },
    ])
    .returning();
  if (!slice || !cup) throw new Error("serving insert returned no row");
  return { bread: bread.id, slice: slice.id, milk: milk.id, cup: cup.id };
}

// A custom food only its owner may see or log.
export async function seedCustomFood(db: Db, userId: string, name = "Private flapjack") {
  const custom = await dataFor(db, {
    userId,
    client: "web",
    clientLabel: "web",
    grantId: null,
  }).foods.createCustom({
    name,
    basis: "mass",
    energyKcal: 450,
  });
  return custom.food.id;
}
