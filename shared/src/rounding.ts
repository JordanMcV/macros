import type { NutrientKey } from "./nutrients.ts";

// Every stored or reported number goes through these rules. Halves round away from zero, as on
// food labels.
//
// - Quantities in grams or millilitres: 1 decimal.
// - Energy (kcal and kJ): integer.
// - Salt: 2 decimals, because labels declare small salt values to 2 decimals.
// - Other nutrients in grams: 1 decimal.
// - Percentages: 1 decimal. Rounded shares do not always sum to exactly 100.
//
// Consumed amounts are rounded when an entry is scaled. Totals, averages, and remaining values sum
// the rounded amounts and round again with the same rule.
export const QUANTITY_DECIMALS = 1;
export const PERCENT_DECIMALS = 1;
export const NUTRIENT_DECIMALS: Readonly<Record<NutrientKey, number>> = {
  energy_kcal: 0,
  energy_kj: 0,
  fat_g: 1,
  saturates_g: 1,
  carbohydrate_g: 1,
  sugars_g: 1,
  fibre_g: 1,
  protein_g: 1,
  salt_g: 2,
};

export function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot round a non-finite value: ${value}`);
  }
  const factor = 10 ** decimals;
  // toPrecision(15) drops binary noise first, so 1.005 rounds to 1.01 and not 1.
  const shifted = Number((Math.abs(value) * factor).toPrecision(15));
  const rounded = (Math.sign(value) * Math.round(shifted)) / factor;
  return rounded === 0 ? 0 : rounded;
}

export function roundQuantity(value: number): number {
  return roundTo(value, QUANTITY_DECIMALS);
}

export function roundNutrient(key: NutrientKey, value: number): number {
  return roundTo(value, NUTRIENT_DECIMALS[key]);
}

export function roundPercent(value: number): number {
  return roundTo(value, PERCENT_DECIMALS);
}
