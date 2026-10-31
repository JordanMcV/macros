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

// A saved meal preview (SDD 10.7). An item that cannot be logged is an unknown contribution to every
// nutrient, counted apart from items that lack a nutrient, so a total with one is never complete.
export type PreviewTotalSummary =
  | { kind: "complete"; value: number }
  | { kind: "at_least"; value: number; unknown_items: number; unavailable_items: number }
  | { kind: "unknown"; unknown_items: number; unavailable_items: number };

export interface PreviewTotals {
  items: number;
  unavailable_items: number;
  nutrients: Record<NutrientKey, PreviewTotalSummary>;
}

// `items` holds each item's consumed amounts at full precision, or null when it cannot be logged.
export function summarisePreview(items: readonly (Nutrients | null)[]): PreviewTotals {
  const known = sumNutrients(items.filter((item): item is Nutrients => item !== null));
  const unavailable = items.length - known.entries;
  return {
    items: items.length,
    unavailable_items: unavailable,
    nutrients: Object.fromEntries(
      NUTRIENT_KEYS.map((key): [NutrientKey, PreviewTotalSummary] => {
        const summary = summariseTotal(known, key);
        if (unavailable === 0 && summary.kind === "complete") {
          return [key, summary];
        }
        const counts = { unknown_items: known.nutrients[key].unknown, unavailable_items: unavailable };
        return counts.unknown_items + unavailable === items.length
          ? [key, { kind: "unknown", ...counts }]
          : [key, { kind: "at_least", value: roundNutrient(key, known.nutrients[key].value), ...counts }];
      }),
    ) as Record<NutrientKey, PreviewTotalSummary>,
  };
}

function perNutrient(build: (key: NutrientKey) => NutrientTotal): Record<NutrientKey, NutrientTotal> {
  return Object.fromEntries(NUTRIENT_KEYS.map((key) => [key, build(key)])) as Record<
    NutrientKey,
    NutrientTotal
  >;
}
