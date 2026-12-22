import { type Consumed, logConsumed, type Quantity, type Result } from "@macros/shared";
import type { Entry, EntryInput } from "../repository/diary.ts";
import type { Food, FoodServing } from "../repository/foods.ts";
import type { DataAccess } from "../repository/index.ts";
import { foodFingerprint } from "./fingerprint.ts";
import { nutrientColumns, nutrientsOf, quantityColumns, servingOf } from "./present.ts";
import type { DiaryError } from "./service.ts";

// The transaction-local steps of log_foods. log_foods and log_saved_meal both log through them, and
// saved meal create, edit, and preview check items with them, so every path has the same live policy.

const FOOD_LABEL_MAX = 200;

export interface LoggableFood {
  food: Food;
  servings: FoodServing[];
}

export interface PreparedItem {
  food: Food;
  quantity: Quantity;
  consumed: Consumed;
  serving: FoodServing | undefined;
  // The food's current fingerprint (fingerprint.ts).
  fingerprint: string;
}

// The live policy: a visible food that is not retired, with its live servings only.
export async function loadLoggable(
  data: DataAccess,
  foodIds: readonly string[],
): Promise<Map<string, LoggableFood>> {
  const ids = [...new Set(foodIds)];
  const foods = await data.foods.findMany(ids);
  const servings = await data.foods.liveServings(ids);
  return new Map(foods.map((food) => [food.id, { food, servings: servings.get(food.id) ?? [] }]));
}

// For a write: holds the foods, so an edit of one cannot commit between these reads and the insert.
export async function lockLoggable(
  data: DataAccess,
  foodIds: readonly string[],
): Promise<Map<string, LoggableFood>> {
  await data.foods.lockAccessible([...new Set(foodIds)]);
  return loadLoggable(data, foodIds);
}

// Converts one item from the current food row. The refusal names the item by its index.
export function prepareItem(
  loaded: LoggableFood | undefined,
  foodId: string,
  quantity: Quantity,
  index: number,
): Result<PreparedItem, DiaryError> {
  if (!loaded) {
    return {
      ok: false,
      error: { code: "food_not_found", message: "No food with this id.", item: index, food_ids: [foodId] },
    };
  }
  const { food, servings } = loaded;
  const per100 = nutrientsOf(food);
  const consumed = logConsumed(
    { basis: food.basis, per_100: per100, servings: servings.map(servingOf) },
    quantity,
  );
  if (!consumed.ok) {
    return { ok: false, error: { ...consumed.error, item: index, food_id: food.id } };
  }
  return {
    ok: true,
    value: {
      food,
      quantity,
      consumed: consumed.value,
      serving: servings.find((candidate) => candidate.id === consumed.value.amount.serving_id),
      fingerprint: foodFingerprint({ basis: food.basis, per_100: per100 }),
    },
  };
}

export function entryRow(
  item: PreparedItem,
  target: { date: string; meal: EntryInput["meal"]; operationId: string; timeZone: string },
): EntryInput {
  const { food, consumed } = item;
  return {
    localDate: target.date,
    meal: target.meal,
    foodId: food.id,
    ...quantityColumns(item.quantity),
    amount: consumed.amount.amount,
    ...nutrientColumns(consumed.nutrients),
    basisSnapshot: consumed.snapshot,
    conversion: { via: consumed.amount.via, grams_per_ml: consumed.amount.grams_per_ml },
    foodLabel: foodLabel(food.name, food.brand),
    servingLabel: item.serving?.label ?? null,
    sourceRevision: food.sourceRevision,
    normaliserVersion: food.normaliserVersion,
    operationId: target.operationId,
    resolvedTimeZone: target.timeZone,
  };
}

export async function insertEntries(data: DataAccess, rows: EntryInput[]): Promise<Entry[]> {
  const inserted = await data.entries.insert(rows);
  if (!inserted.ok) {
    // Every food was found through the same scope in this transaction.
    throw new Error(`Entry insert refused: ${inserted.error.code}`);
  }
  return inserted.value;
}

export function quantityFromItem(item: {
  grams?: number;
  millilitres?: number;
  serving_id?: string;
  count?: number;
}): Quantity {
  if (item.grams !== undefined) {
    return { grams: item.grams };
  }
  if (item.millilitres !== undefined) {
    return { millilitres: item.millilitres };
  }
  return { serving_id: item.serving_id ?? "", count: item.count ?? 0 };
}

export function foodLabel(name: string, brand: string | null): string {
  return (brand ? `${name}, ${brand}` : name).slice(0, FOOD_LABEL_MAX);
}
