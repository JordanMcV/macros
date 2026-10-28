import { NUTRIENT_KEYS, type NutrientKey, type Nutrients } from "./nutrients.ts";

// Display rules. Halves round away from zero, as on food labels.
//
// - Quantities in grams or millilitres: 1 decimal.
// - Energy (kcal and kJ): integer.
// - Salt: 2 decimals, because labels declare small salt values to 2 decimals.
// - Other nutrients in grams: 1 decimal.
// - Percentages: 1 decimal. Rounded shares do not always sum to exactly 100.
//
// No value is stored rounded. Per-100 values, derived values, resolved amounts, and consumed amounts
// keep full precision, and totals, averages, and balances are computed from unrounded values. Only a
// result returned for display is rounded, once: summariseTotal, remaining, and periodStats do it
// themselves, and any other displayed value goes through roundNutrients, roundNutrient, or
// roundQuantity.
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

export function roundNutrients(values: Nutrients): Nutrients {
  const rounded = { ...values };
  for (const key of NUTRIENT_KEYS) {
    const value = values[key];
    rounded[key] = value === null ? null : roundNutrient(key, value);
  }
  return rounded;
}
