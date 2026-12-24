import { z } from "zod";

// The vitamins and minerals the app knows by name. The key joins the same nutrient from different
// supplements, and the iPhone app maps it to the Apple Health type. Any other nutrient has no key.
const KNOWN = {
  vitamin_a: ["Vitamin A", "retinol"],
  thiamin: ["Vitamin B1", "b1", "thiamin", "thiamine"],
  riboflavin: ["Vitamin B2", "b2", "riboflavin"],
  niacin: ["Niacin", "vitamin b3", "b3", "nicotinamide", "niacinamide"],
  pantothenic_acid: ["Pantothenic acid", "vitamin b5", "b5"],
  vitamin_b6: ["Vitamin B6", "b6", "pyridoxine"],
  biotin: ["Biotin", "vitamin b7", "b7", "vitamin h"],
  folate: ["Folic acid", "folate", "folacin", "vitamin b9", "b9"],
  vitamin_b12: ["Vitamin B12", "b12", "cobalamin", "cyanocobalamin", "methylcobalamin"],
  vitamin_c: ["Vitamin C", "ascorbic acid"],
  vitamin_d: ["Vitamin D", "vitamin d3", "vitamin d2", "d3", "cholecalciferol"],
  vitamin_e: ["Vitamin E"],
  vitamin_k: ["Vitamin K", "vitamin k1", "vitamin k2"],
  calcium: ["Calcium"],
  chloride: ["Chloride"],
  chromium: ["Chromium"],
  copper: ["Copper"],
  iodine: ["Iodine"],
  iron: ["Iron"],
  magnesium: ["Magnesium"],
  manganese: ["Manganese"],
  molybdenum: ["Molybdenum"],
  phosphorus: ["Phosphorus"],
  potassium: ["Potassium"],
  selenium: ["Selenium"],
  sodium: ["Sodium"],
  zinc: ["Zinc"],
  caffeine: ["Caffeine"],
} as const;
export type NutrientKey = keyof typeof KNOWN;

const normalized = (name: string) =>
  name
    .replace(/\([^)]*\)|\*/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

const BY_NAME = new Map(
  Object.entries(KNOWN).flatMap(([key, names]) =>
    names.map((name) => [normalized(name), { key: key as NutrientKey, name: names[0] as string }] as const),
  ),
);

// "Thiamin (Vit B1)" and "Vitamin B1" are the same nutrient. The match is on the whole name, so that
// "Sodium hyaluronate" is not sodium.
export function identify(name: string): { key: NutrientKey | null; name: string } {
  return BY_NAME.get(normalized(name)) ?? { key: null, name: name.trim() };
}

export const UNITS = ["g", "mg", "µg"] as const;
export const FORMS = ["tablet", "capsule", "gummy", "sachet", "scoop", "drop", "spray", "ml"] as const;
export const MAX_NUTRIENTS = 60;
export const MAX_COUNT = 100;

export interface SupplementNutrient {
  key: NutrientKey | null;
  name: string;
  amount: number;
  unit: (typeof UNITS)[number];
  // The share of the daily reference as the label prints it. Null when the label prints none.
  nrv_percent: number | null;
}

export const nutrientInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  amount: z.number().positive().max(100_000),
  unit: z.enum(UNITS),
  nrv_percent: z.number().nonnegative().max(100_000).nullable().default(null),
});

const clean = (value: number) => Number(value.toPrecision(12));

// The nutrients of `count` pieces, from amounts that are for `labelCount` pieces.
export function scaleNutrients(
  nutrients: SupplementNutrient[],
  count: number,
  labelCount: number,
): SupplementNutrient[] {
  const factor = count / labelCount;
  return nutrients.map((nutrient) => ({
    ...nutrient,
    amount: clean(nutrient.amount * factor),
    nrv_percent: nutrient.nrv_percent === null ? null : clean(nutrient.nrv_percent * factor),
  }));
}
