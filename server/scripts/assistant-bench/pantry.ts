import { randomUUID } from "node:crypto";
import { normaliseSearchText } from "@macros/shared";
import { user } from "../../src/db/auth-schema.ts";
import type { Db } from "../../src/db/client.ts";
import { foodServings, foods, userProfiles } from "../../src/db/schema.ts";
import { toolServices } from "../../src/mcp/tools.ts";
import { dataFor, type UserScope } from "../../src/repository/index.ts";

// Simulated food data: a small database with the user's usual foods and near misses beside them
// (raw and cooked, dry and boiled, light and full fat), so the model has to choose.
interface PantryFood {
  name: string;
  brand?: string;
  source: "cofid" | "off";
  basis: "mass" | "volume";
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  servings?: { label: string; grams: number; ml?: number }[];
}

export const PANTRY = {
  eggRaw: {
    name: "Eggs, chicken, whole, raw",
    source: "cofid",
    basis: "mass",
    kcal: 131,
    protein: 12.6,
    carbs: 0.2,
    fat: 9,
    servings: [
      { label: "1 medium egg", grams: 50 },
      { label: "1 large egg", grams: 58 },
    ],
  },
  eggFried: {
    name: "Eggs, chicken, whole, fried in sunflower oil",
    source: "cofid",
    basis: "mass",
    kcal: 191,
    protein: 13.6,
    carbs: 0,
    fat: 15,
    servings: [{ label: "1 medium egg", grams: 50 }],
  },
  eggScrambledMilk: {
    name: "Eggs, chicken, whole, scrambled, with semi-skimmed milk",
    source: "cofid",
    basis: "mass",
    kcal: 160,
    protein: 11.6,
    carbs: 1.1,
    fat: 12.3,
  },
  eggScrambledPlain: {
    name: "Eggs, chicken, whole, scrambled, without milk",
    source: "cofid",
    basis: "mass",
    kcal: 170,
    protein: 13.1,
    carbs: 0.2,
    fat: 12.9,
  },
  breadWholemeal: {
    name: "Wholemeal bread",
    brand: "Brennans",
    source: "off",
    basis: "mass",
    kcal: 238,
    protein: 11.4,
    carbs: 38.1,
    fat: 3.2,
    servings: [{ label: "1 slice (40 g)", grams: 40 }],
  },
  breadWhite: {
    name: "White bread",
    brand: "Brennans",
    source: "off",
    basis: "mass",
    kcal: 235,
    protein: 8.5,
    carbs: 45,
    fat: 1.9,
    servings: [{ label: "1 slice (38 g)", grams: 38 }],
  },
  butter: {
    name: "Butter, salted",
    source: "cofid",
    basis: "mass",
    kcal: 744,
    protein: 0.6,
    carbs: 0.6,
    fat: 82.2,
    servings: [{ label: "1 portion (10 g)", grams: 10 }],
  },
  milkSemi: {
    name: "Semi-skimmed milk",
    brand: "Avonmore",
    source: "off",
    basis: "volume",
    kcal: 46,
    protein: 3.5,
    carbs: 4.8,
    fat: 1.6,
    servings: [
      { label: "1 glass (250 ml)", grams: 258, ml: 250 },
      { label: "1 pint (568 ml)", grams: 586, ml: 568 },
    ],
  },
  milkWhole: {
    name: "Whole milk",
    brand: "Avonmore",
    source: "off",
    basis: "volume",
    kcal: 64,
    protein: 3.3,
    carbs: 4.7,
    fat: 3.6,
    servings: [{ label: "1 glass (250 ml)", grams: 258, ml: 250 }],
  },
  oatDrink: {
    name: "Oat drink barista edition",
    brand: "Oatly",
    source: "off",
    basis: "volume",
    kcal: 61,
    protein: 1,
    carbs: 6.6,
    fat: 3,
  },
  porridge: {
    name: "Porridge oats",
    brand: "Flahavan's",
    source: "off",
    basis: "mass",
    kcal: 370,
    protein: 11,
    carbs: 60,
    fat: 8,
    servings: [{ label: "1 serving (40 g)", grams: 40 }],
  },
  banana: {
    name: "Bananas, flesh only",
    source: "cofid",
    basis: "mass",
    kcal: 95,
    protein: 1.2,
    carbs: 20.3,
    fat: 0.3,
    servings: [{ label: "1 medium banana", grams: 100 }],
  },
  yoghurtGreek0: {
    name: "Greek style yoghurt 0% fat",
    brand: "Fage",
    source: "off",
    basis: "mass",
    kcal: 54,
    protein: 10.3,
    carbs: 3,
    fat: 0,
    servings: [{ label: "1 pot (170 g)", grams: 170 }],
  },
  yoghurtGreekFull: {
    name: "Greek style yoghurt, full fat",
    source: "cofid",
    basis: "mass",
    kcal: 133,
    protein: 5.7,
    carbs: 4.8,
    fat: 10.2,
  },
  honey: {
    name: "Honey",
    source: "cofid",
    basis: "mass",
    kcal: 288,
    protein: 0.4,
    carbs: 76.4,
    fat: 0,
    servings: [{ label: "1 teaspoon", grams: 7 }],
  },
  blueberries: {
    name: "Blueberries, raw",
    source: "cofid",
    basis: "mass",
    kcal: 68,
    protein: 0.9,
    carbs: 15.3,
    fat: 0.2,
  },
  chickenGrilled: {
    name: "Chicken, breast, grilled, without skin, meat only",
    source: "cofid",
    basis: "mass",
    kcal: 148,
    protein: 32,
    carbs: 0,
    fat: 2.2,
  },
  chickenRaw: {
    name: "Chicken breast fillets, raw",
    brand: "Manor Farm",
    source: "off",
    basis: "mass",
    kcal: 106,
    protein: 24,
    carbs: 0,
    fat: 1.1,
  },
  riceBoiled: {
    name: "Rice, basmati, white, boiled",
    source: "cofid",
    basis: "mass",
    kcal: 141,
    protein: 3,
    carbs: 31,
    fat: 0.4,
  },
  riceDry: {
    name: "Basmati rice",
    brand: "Tilda",
    source: "off",
    basis: "mass",
    kcal: 355,
    protein: 8.5,
    carbs: 78,
    fat: 0.6,
  },
  // Generic look-alikes of food eaten out, so a lookup case shows whether the model settles for them.
  popcornSweet: {
    name: "Popcorn, sweet",
    source: "cofid",
    basis: "mass",
    kcal: 480,
    protein: 4.7,
    carbs: 77.8,
    fat: 20,
  },
  popcornSalted: {
    name: "Popcorn, salted",
    source: "cofid",
    basis: "mass",
    kcal: 593,
    protein: 6.2,
    carbs: 48.6,
    fat: 42.8,
  },
  nachos: {
    name: "Nachos, with cheese",
    source: "cofid",
    basis: "mass",
    kcal: 306,
    protein: 8,
    carbs: 33,
    fat: 16,
  },
  mozzarella: {
    name: "Mozzarella",
    brand: "Galbani",
    source: "off",
    basis: "mass",
    kcal: 253,
    protein: 18,
    carbs: 1,
    fat: 19.5,
    servings: [{ label: "1 ball (125 g)", grams: 125 }],
  },
  mozzarellaLight: {
    name: "Mozzarella, light",
    brand: "Dunnes Stores",
    source: "off",
    basis: "mass",
    kcal: 163,
    protein: 19,
    carbs: 1,
    fat: 9,
    servings: [{ label: "1 ball (125 g)", grams: 125 }],
  },
  tomato: {
    name: "Tomatoes, standard, raw",
    source: "cofid",
    basis: "mass",
    kcal: 14,
    protein: 0.7,
    carbs: 3.1,
    fat: 0.3,
    servings: [{ label: "1 medium tomato", grams: 85 }],
  },
  apple: {
    name: "Apples, eating, raw, flesh and skin",
    source: "cofid",
    basis: "mass",
    kcal: 51,
    protein: 0.6,
    carbs: 11.6,
    fat: 0.5,
    servings: [{ label: "1 medium apple", grams: 112 }],
  },
  appleSauce: {
    name: "Apple sauce",
    brand: "Bramwells",
    source: "off",
    basis: "mass",
    kcal: 98,
    protein: 0.2,
    carbs: 24,
    fat: 0,
  },
  crisps: {
    name: "Cheese & onion crisps",
    brand: "Tayto",
    source: "off",
    basis: "mass",
    kcal: 527,
    protein: 6.5,
    carbs: 52,
    fat: 32,
    servings: [{ label: "1 bag (25 g)", grams: 25 }],
  },
  stout: {
    name: "Stout",
    brand: "Guinness",
    source: "off",
    basis: "volume",
    kcal: 35,
    protein: 0.3,
    carbs: 3.2,
    fat: 0,
    servings: [{ label: "1 pint (568 ml)", grams: 576, ml: 568 }],
  },
} satisfies Record<string, PantryFood>;

export type PantryKey = keyof typeof PANTRY;
export type FoodIds = Record<PantryKey, string> & { servings: Record<PantryKey, string[]> };

export async function seedPantry(db: Db): Promise<FoodIds> {
  const ids = { servings: {} } as FoodIds;
  for (const [key, food] of Object.entries(PANTRY) as [PantryKey, PantryFood][]) {
    const [row] = await db
      .insert(foods)
      .values({
        kind: "synced",
        source: food.source,
        sourceId: randomUUID(),
        sourceRevision: "bench-1",
        normaliserVersion: 1,
        name: food.name,
        brand: food.brand ?? null,
        basis: food.basis,
        visibility: "public",
        searchText: normaliseSearchText(food.brand ? `${food.name} ${food.brand}` : food.name),
        energyKcal: food.kcal,
        proteinG: food.protein,
        carbohydrateG: food.carbs,
        fatG: food.fat,
      })
      .returning();
    if (!row) throw new Error("food insert returned no row");
    ids[key] = row.id;
    ids.servings[key] = [];
    for (const serving of food.servings ?? []) {
      const [servingRow] = await db
        .insert(foodServings)
        .values({
          foodId: row.id,
          label: serving.label,
          amount: 1,
          unit: "item",
          grams: serving.grams,
          ml: serving.ml,
        })
        .returning();
      if (servingRow) ids.servings[key].push(servingRow.id);
    }
  }
  return ids;
}

export const TIME_ZONE = "Europe/London";

export interface BenchUser {
  scope: UserScope;
  timeZone: string;
}

export async function seedUser(db: Db): Promise<BenchUser> {
  const userId = randomUUID();
  await db.insert(user).values({ id: userId, name: "Bench", email: `${userId}@users.macros.invalid` });
  await db.insert(userProfiles).values({ userId, displayName: "Bench", timeZone: TIME_ZONE, role: "member" });
  return {
    scope: { userId, client: "assistant-bench", clientLabel: "Assistant", grantId: null },
    timeZone: TIME_ZONE,
  };
}

type Item = { food: PantryKey; grams?: number; millilitres?: number; serving?: number; count?: number };

export async function logItems(
  db: Db,
  who: BenchUser,
  ids: FoodIds,
  date: string,
  meal: string,
  items: Item[],
) {
  const services = toolServices(db, who);
  const result = await services.diary.logFoods({
    idempotency_key: randomUUID(),
    date,
    meal: meal as "breakfast",
    items: items.map((item) => {
      const food_id = ids[item.food];
      if (item.grams !== undefined) return { food_id, grams: item.grams };
      if (item.millilitres !== undefined) return { food_id, millilitres: item.millilitres };
      const serving_id = ids.servings[item.food][item.serving ?? 0];
      if (!serving_id) throw new Error(`${item.food} has no serving ${item.serving ?? 0}`);
      return { food_id, serving_id, count: item.count ?? 1 };
    }),
  });
  if (!result.ok) throw new Error(`seed log failed: ${JSON.stringify(result.error)}`);
}

// The user's past week: it makes these foods logged_before, as on a real account.
export async function seedHistory(db: Db, who: BenchUser, ids: FoodIds, daysAgo: (n: number) => string) {
  for (const n of [2, 3, 4, 5]) {
    const date = daysAgo(n);
    await logItems(db, who, ids, date, "breakfast", [
      { food: "porridge" },
      { food: "milkSemi", millilitres: 200 },
      { food: "banana" },
    ]);
    await logItems(db, who, ids, date, "lunch", [
      { food: "mozzarella" },
      { food: "tomato" },
      { food: "breadWholemeal", count: 2 },
    ]);
    await logItems(db, who, ids, date, "dinner", [
      { food: "chickenGrilled", grams: 150 },
      { food: "riceBoiled", grams: 200 },
    ]);
  }
  await logItems(db, who, ids, daysAgo(3), "snacks", [{ food: "crisps" }, { food: "yoghurtGreek0" }]);
  await logItems(db, who, ids, daysAgo(6), "breakfast", [
    { food: "eggFried", count: 2 },
    { food: "breadWholemeal" },
  ]);

  const saved = await toolServices(db, who).savedMeals.create({
    idempotency_key: randomUUID(),
    name: "Usual breakfast",
    items: [
      { food_id: ids.porridge, serving_id: ids.servings.porridge[0] as string, count: 1 },
      { food_id: ids.milkSemi, millilitres: 200 },
      { food_id: ids.banana, serving_id: ids.servings.banana[0] as string, count: 1 },
    ],
  });
  if (!saved.ok) throw new Error(`seed saved meal failed: ${JSON.stringify(saved.error)}`);

  await dataFor(db, who.scope).goals.upsert({
    effectiveFrom: daysAgo(30),
    energyKcal: 1800,
    proteinG: 140,
    carbohydrateG: 200,
    fatG: 64,
  });
}
