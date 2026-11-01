import {
  type getSavedMeal,
  type mcpSchemas,
  type Quantity,
  roundNutrients,
  summarisePreview,
} from "@macros/shared";
import type { z } from "zod";
import { foodFingerprint } from "../diary/fingerprint.ts";
import { foodLabel, type LoggableFood, loadLoggable, prepareItem } from "../diary/items.ts";
import { nutrientsOf } from "../diary/present.ts";
import type { Food, FoodServing } from "../repository/foods.ts";
import type { DataAccess } from "../repository/index.ts";
import type { SavedMeal, SavedMealItem, SavedMealItemInput } from "../repository/saved-meals.ts";

export type SavedMealOutput = z.infer<typeof mcpSchemas.savedMeal>;
export type SavedMealDetail = z.infer<typeof getSavedMeal.outputSchema>;

// Shown for an item whose food the user can no longer reference at all.
const UNKNOWN_FOOD = "Unavailable food";

export function savedItemQuantity(
  item: Pick<SavedMealItem, "quantity" | "quantityUnit" | "servingId">,
): Quantity {
  if (item.quantityUnit === "serving" && item.servingId) {
    return { serving_id: item.servingId, count: item.quantity };
  }
  return item.quantityUnit === "ml" ? { millilitres: item.quantity } : { grams: item.quantity };
}

export function itemColumns(
  quantity: Quantity,
): Pick<SavedMealItemInput, "quantity" | "quantityUnit" | "servingId"> {
  if (quantity.grams !== undefined) {
    return { quantity: quantity.grams, quantityUnit: "g", servingId: null };
  }
  if (quantity.millilitres !== undefined) {
    return { quantity: quantity.millilitres, quantityUnit: "ml", servingId: null };
  }
  return { quantity: quantity.count, quantityUnit: "serving", servingId: quantity.serving_id };
}

interface Lookups {
  loggable: Map<string, LoggableFood>;
  foods: Map<string, Food>;
  servings: Map<string, FoodServing>;
}

// Each saved meal with its items and a preview from current food data. Every item goes through the
// same conversion as a log, at full precision; an item the log would refuse is an unknown
// contribution and makes the saved meal not loggable (SDD 10.7).
export async function presentSavedMeals(
  data: DataAccess,
  rows: readonly SavedMeal[],
): Promise<SavedMealOutput[]> {
  const { items, lookups } = await load(data, rows);
  return rows.map((row) =>
    presentSavedMeal(
      row,
      items.filter((item) => item.savedMealId === row.id),
      lookups,
    ),
  );
}

// One saved meal for the editor: each item also lists the live servings of its food, its basis, and
// its unrounded nutrients per 100. A food that can no longer be logged (retired, or not visible to
// the user) lists none of these.
export async function presentSavedMealDetail(data: DataAccess, row: SavedMeal): Promise<SavedMealDetail> {
  const { items, lookups } = await load(data, [row]);
  const presented = presentSavedMeal(row, items, lookups);
  return {
    ...presented,
    items: presented.items.map((item) => {
      const loggable = lookups.loggable.get(item.food_id);
      return {
        ...item,
        servings: (loggable?.servings ?? []).map((serving) => ({
          serving_id: serving.id,
          label: serving.label,
          grams: serving.grams,
          ml: serving.ml,
        })),
        basis: loggable?.food.basis ?? null,
        per_100: loggable ? nutrientsOf(loggable.food) : null,
      };
    }),
  };
}

// The owned saved meals' items, and their foods through the same visibility rules as a log.
async function load(data: DataAccess, rows: readonly SavedMeal[]) {
  const items = await data.savedMeals.items(rows.map((row) => row.id));
  const foodIds = [...new Set(items.map((item) => item.foodId))];
  const loggable = await loadLoggable(data, foodIds);
  const referenced = await data.foods.referenced(foodIds);
  const lookups: Lookups = {
    loggable,
    foods: new Map(referenced.foods.map((food) => [food.id, food])),
    servings: new Map(referenced.servings.map((serving) => [serving.id, serving])),
  };
  return { items, lookups };
}

function presentSavedMeal(
  row: SavedMeal,
  items: readonly SavedMealItem[],
  lookups: Lookups,
): SavedMealOutput {
  const prepared = items.map((item, index) =>
    prepareItem(lookups.loggable.get(item.foodId), item.foodId, savedItemQuantity(item), index),
  );
  const totals = summarisePreview(
    prepared.map((result) => (result.ok ? result.value.consumed.nutrients : null)),
  );
  return {
    saved_meal_id: row.id,
    name: row.name,
    version: row.version,
    items: items.map((item, index) => {
      const result = prepared[index];
      const food = lookups.foods.get(item.foodId);
      const consumed = result?.ok ? result.value.consumed : null;
      return {
        item_id: item.id,
        position: item.position,
        food_id: item.foodId,
        food_label: food ? foodLabel(food.name, food.brand) : UNKNOWN_FOOD,
        serving_label: item.servingId ? (lookups.servings.get(item.servingId)?.label ?? null) : null,
        quantity: savedItemQuantity(item),
        food_revision: item.foodRevision,
        revision_changed:
          food !== undefined &&
          foodFingerprint({ basis: food.basis, per_100: nutrientsOf(food) }) !== item.foodRevision,
        unavailable: result && !result.ok ? result.error.code : null,
        conversion: consumed
          ? {
              basis: consumed.snapshot.basis,
              amount: consumed.amount.amount,
              via: consumed.amount.via,
              serving_id: consumed.amount.serving_id,
              grams_per_ml: consumed.amount.grams_per_ml,
            }
          : null,
        nutrients: consumed ? roundNutrients(consumed.nutrients) : null,
      };
    }),
    totals,
    loggable: totals.unavailable_items === 0,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}
