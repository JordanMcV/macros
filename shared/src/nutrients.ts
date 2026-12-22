export const NUTRIENT_KEYS = [
  "energy_kcal",
  "energy_kj",
  "fat_g",
  "saturates_g",
  "carbohydrate_g",
  "sugars_g",
  "fibre_g",
  "protein_g",
  "salt_g",
] as const;

export type NutrientKey = (typeof NUTRIENT_KEYS)[number];

// Null means unknown. Zero means measured zero.
export type Nutrients = Record<NutrientKey, number | null>;

export type NutrientQualifier = "trace" | "derived" | "estimated";

export type Preparation = "as_sold" | "prepared";

// Stored per nutrient in foods.nutrient_meta (SDD 10.2).
export interface NutrientMeta {
  source_field: string;
  original_unit: string | null;
  qualifier: NutrientQualifier | null;
  preparation: Preparation;
  // On the energy of a custom food: the serving the user typed the values for, or null for per 100.
  // Missing on foods created before the food editor.
  serving_id?: string | null;
}

export const KJ_PER_KCAL = 4.184;
export const SALT_PER_SODIUM = 2.5;
// Half of the coarsest label rounding step (1 g for values of 10 g and above).
export const IMPOSSIBLE_VALUE_TOLERANCE_G = 0.5;

export interface DeclaredNutrients extends Partial<Nutrients> {
  sodium_mg?: number | null;
}

// `warnings` reports an invalid sodium input, which values cannot show when salt is declared.
export interface DerivedNutrients {
  values: Nutrients;
  derived: NutrientKey[];
  warnings: NutrientWarning[];
}

export function unknownNutrients(): Nutrients {
  return Object.fromEntries(NUTRIENT_KEYS.map((key) => [key, null])) as Nutrients;
}

// Declared values are kept as given, and declared salt wins over sodium. Only a missing energy unit or
// a missing salt value is derived, at full precision. An invalid energy input gives an invalid derived
// value, which checkNutrients reports. Supplied sodium is checked on its own, and invalid sodium is
// never turned into salt.
export function deriveNutrients(declared: DeclaredNutrients): DerivedNutrients {
  const values = unknownNutrients();
  for (const key of NUTRIENT_KEYS) {
    values[key] = declared[key] ?? null;
  }
  const derived: NutrientKey[] = [];

  if (values.energy_kcal === null && values.energy_kj !== null) {
    values.energy_kcal = values.energy_kj / KJ_PER_KCAL;
    derived.push("energy_kcal");
  } else if (values.energy_kj === null && values.energy_kcal !== null) {
    values.energy_kj = values.energy_kcal * KJ_PER_KCAL;
    derived.push("energy_kj");
  }

  const warnings: NutrientWarning[] = [];
  const sodiumMg = declared.sodium_mg ?? null;
  if (sodiumMg !== null && !isValidAmount(sodiumMg)) {
    warnings.push({ code: "invalid_value", nutrient: "sodium_mg", value: sodiumMg });
  } else if (values.salt_g === null && sodiumMg !== null) {
    values.salt_g = (sodiumMg / 1000) * SALT_PER_SODIUM;
    derived.push("salt_g");
  }

  return { values, derived, warnings };
}

export type NutrientWarning =
  | { code: "invalid_value"; nutrient: NutrientKey | "sodium_mg"; value: number }
  | { code: "sugars_above_carbohydrate"; value: number; limit: number }
  | { code: "saturates_above_fat"; value: number; limit: number };

// Checks per-100 values. The caller rejects a synced food with warnings and returns them as advisory
// for a custom food. Values are never changed.
export function checkNutrients(values: Nutrients): NutrientWarning[] {
  const warnings: NutrientWarning[] = [];
  for (const key of NUTRIENT_KEYS) {
    const value = values[key];
    if (value !== null && !isValidAmount(value)) {
      warnings.push({ code: "invalid_value", nutrient: key, value });
    }
  }
  const { sugars_g, carbohydrate_g, saturates_g, fat_g } = values;
  if (
    sugars_g !== null &&
    carbohydrate_g !== null &&
    sugars_g > carbohydrate_g + IMPOSSIBLE_VALUE_TOLERANCE_G
  ) {
    warnings.push({ code: "sugars_above_carbohydrate", value: sugars_g, limit: carbohydrate_g });
  }
  if (saturates_g !== null && fat_g !== null && saturates_g > fat_g + IMPOSSIBLE_VALUE_TOLERANCE_G) {
    warnings.push({ code: "saturates_above_fat", value: saturates_g, limit: fat_g });
  }
  return warnings;
}

function isValidAmount(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}
