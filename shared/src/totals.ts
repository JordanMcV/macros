import { NUTRIENT_KEYS, type NutrientKey, type Nutrients } from "./nutrients.ts";
import { roundNutrient } from "./rounding.ts";

// `value` sums the known amounts at full precision. `unknown` counts entries where the nutrient is null.
export interface NutrientTotal {
  value: number;
  unknown: number;
}

export interface Totals {
  entries: number;
  nutrients: Record<NutrientKey, NutrientTotal>;
}

export type TotalSummary =
  | { kind: "complete"; value: number }
  | { kind: "at_least"; value: number; unknown_entries: number }
  | { kind: "unknown"; unknown_entries: number };

export function sumNutrients(entries: readonly Nutrients[]): Totals {
  return mergeTotals(
    entries.map((entry) => ({
      entries: 1,
      nutrients: perNutrient((key) => ({ value: entry[key] ?? 0, unknown: entry[key] === null ? 1 : 0 })),
    })),
  );
}

export function mergeTotals(parts: readonly Totals[]): Totals {
  return {
    entries: parts.reduce((sum, part) => sum + part.entries, 0),
    nutrients: perNutrient((key) => ({
      value: parts.reduce((sum, part) => sum + part.nutrients[key].value, 0),
      unknown: parts.reduce((sum, part) => sum + part.nutrients[key].unknown, 0),
    })),
  };
}

// Display data for "at least 73 g protein, 1 entry unknown", rounded. The caller writes the words.
export function summariseTotal(totals: Totals, key: NutrientKey): TotalSummary {
  const { unknown } = totals.nutrients[key];
  const value = roundNutrient(key, totals.nutrients[key].value);
  if (unknown === 0) {
    return { kind: "complete", value };
  }
  if (unknown === totals.entries) {
    return { kind: "unknown", unknown_entries: unknown };
  }
  return { kind: "at_least", value, unknown_entries: unknown };
}

function perNutrient(build: (key: NutrientKey) => NutrientTotal): Record<NutrientKey, NutrientTotal> {
  return Object.fromEntries(NUTRIENT_KEYS.map((key) => [key, build(key)])) as Record<
    NutrientKey,
    NutrientTotal
  >;
}
