import {
  effectiveExercise,
  type Goal,
  goalForDate,
  type mcpSchemas,
  NUTRIENT_KEYS,
  type Nutrients,
  type Quantity,
  remaining,
  roundNutrients,
  type Serving,
  summariseTotal,
  sumNutrients,
  type Totals,
} from "@macros/shared";
import type { z } from "zod";
import type { Entry, EntryInput } from "../repository/diary.ts";
import type { FoodServing } from "../repository/foods.ts";
import type { DataAccess } from "../repository/index.ts";

export type EntryOutput = z.infer<typeof mcpSchemas.entry>;
export type DayOutput = z.infer<typeof mcpSchemas.daySummary>;

type NutrientRow = Pick<
  Entry,
  | "energyKcal"
  | "energyKj"
  | "fatG"
  | "saturatesG"
  | "carbohydrateG"
  | "sugarsG"
  | "fibreG"
  | "proteinG"
  | "saltG"
>;

export function nutrientsOf(row: NutrientRow): Nutrients {
  return {
    energy_kcal: row.energyKcal,
    energy_kj: row.energyKj,
    fat_g: row.fatG,
    saturates_g: row.saturatesG,
    carbohydrate_g: row.carbohydrateG,
    sugars_g: row.sugarsG,
    fibre_g: row.fibreG,
    protein_g: row.proteinG,
    salt_g: row.saltG,
  };
}

export function nutrientColumns(values: Nutrients): NutrientRow {
  return {
    energyKcal: values.energy_kcal,
    energyKj: values.energy_kj,
    fatG: values.fat_g,
    saturatesG: values.saturates_g,
    carbohydrateG: values.carbohydrate_g,
    sugarsG: values.sugars_g,
    fibreG: values.fibre_g,
    proteinG: values.protein_g,
    saltG: values.salt_g,
  };
}

export function servingOf(row: FoodServing): Serving {
  return { id: row.id, grams: row.grams, ml: row.ml };
}

export function quantityColumns(
  quantity: Quantity,
): Pick<EntryInput, "quantity" | "quantityUnit" | "servingId"> {
  if (quantity.grams !== undefined) {
    return { quantity: quantity.grams, quantityUnit: "g", servingId: null };
  }
  if (quantity.millilitres !== undefined) {
    return { quantity: quantity.millilitres, quantityUnit: "ml", servingId: null };
  }
  return { quantity: quantity.count, quantityUnit: "serving", servingId: quantity.serving_id };
}

export function quantityOf(entry: Entry): Quantity | null {
  if (entry.quantity === null) {
    return null;
  }
  if (entry.quantityUnit === "serving" && entry.servingId) {
    return { serving_id: entry.servingId, count: entry.quantity };
  }
  return entry.quantityUnit === "ml" ? { millilitres: entry.quantity } : { grams: entry.quantity };
}

// Nutrients are rounded here, once, for display; the row keeps full precision (rounding.ts).
export function presentEntry(entry: Entry): EntryOutput {
  return {
    entry_id: entry.id,
    version: entry.version,
    meal: entry.meal,
    food_id: entry.foodId,
    food_label: entry.foodLabel,
    serving_label: entry.servingLabel,
    quantity: quantityOf(entry),
    conversion:
      entry.conversion && entry.basisSnapshot && entry.amount !== null
        ? {
            basis: entry.basisSnapshot.basis,
            amount: entry.amount,
            via: entry.conversion.via,
            serving_id: entry.servingId,
            grams_per_ml: entry.conversion.grams_per_ml,
          }
        : null,
    nutrients: roundNutrients(nutrientsOf(entry)),
    client: entry.client,
  };
}

// Display totals with completeness, rounded once.
export function presentTotals(totals: Totals): DayOutput["totals"] {
  return {
    entries: totals.entries,
    nutrients: Object.fromEntries(
      NUTRIENT_KEYS.map((key) => [key, summariseTotal(totals, key)]),
    ) as DayOutput["totals"]["nutrients"],
  };
}

// Totals with completeness and remaining against the goal in force on that date (SDD 14).
export async function summariseDay(data: DataAccess, date: string): Promise<DayOutput> {
  const [entries, record, metrics, goals] = await Promise.all([
    data.entries.listForDates(date, date),
    data.days.get(date),
    data.healthMetrics.get(date),
    data.goals.list(),
  ]);
  const totals = sumNutrients(entries.map(nutrientsOf));
  const goal = goalForDate(goals.map(toGoal), date);
  return {
    date,
    totals: presentTotals(totals),
    remaining: remaining(goal, totals, effectiveExercise(record?.exerciseKcal, metrics?.activeKcal).kcal),
  };
}

function toGoal(row: Awaited<ReturnType<DataAccess["goals"]["list"]>>[number]): Goal {
  return {
    effective_from: row.effectiveFrom,
    energy_kcal: row.energyKcal,
    protein_g: row.proteinG,
    carbohydrate_g: row.carbohydrateG,
    fat_g: row.fatG,
  };
}
