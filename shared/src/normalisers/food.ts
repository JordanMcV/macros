import {
  checkNutrients,
  type DeclaredNutrients,
  deriveNutrients,
  IMPOSSIBLE_VALUE_TOLERANCE_G,
  NUTRIENT_KEYS,
  type NutrientKey,
  type NutrientMeta,
  type Nutrients,
  type Preparation,
} from "../nutrients.ts";
import type { Basis } from "../quantity.ts";
import { normaliseSearchText } from "../search.ts";

export type SourceId = "off" | "cofid";

export type { NutrientMeta, Preparation };

// `key` is stable per source food, so a re-import updates the same serving row.
export interface NormalisedServing {
  key: string;
  label: string;
  amount: number;
  unit: "g" | "ml" | "item";
  grams: number | null;
  ml: number | null;
}

// A problem the normaliser fixed by leaving data out, for the worker to log.
export interface NormaliseWarning {
  code: "serving_dropped";
  reason: "invalid_quantity" | "unitless_volume";
  detail: string;
}

// The canonical row for `foods` (SDD 10.1). Nutrients are per 100 g or per 100 ml, by `basis`.
export interface NormalisedFood {
  kind: "food";
  source: SourceId;
  source_id: string;
  source_revision: string;
  normaliser_version: number;
  barcode: string | null;
  name: string;
  brand: string | null;
  basis: Basis;
  nutrients: Nutrients;
  nutrient_meta: Partial<Record<NutrientKey, NutrientMeta>>;
  preparation: Preparation;
  in_scope: boolean;
  search_text: string;
  servings: NormalisedServing[];
  warnings: NormaliseWarning[];
}

export type RejectionReason =
  | "no_source_id"
  | "invalid_source_id"
  | "no_barcode"
  | "invalid_barcode"
  | "no_name"
  | "name_too_long"
  | "no_revision"
  | "invalid_revision"
  | "unknown_basis"
  | "unparseable_value"
  | "impossible_values"
  | "control_characters"
  | "unparseable_record";

// Written to sync_rejects with the raw payload (SDD 11.5, "Bad record").
export interface Rejection {
  kind: "rejection";
  source: SourceId;
  source_id: string | null;
  reason: RejectionReason;
  detail: string;
}

export type NormaliseResult = NormalisedFood | Rejection;

export interface FoodDraft
  extends Omit<NormalisedFood, "kind" | "nutrients" | "nutrient_meta" | "search_text"> {
  declared: DeclaredNutrients;
  // Metadata for each declared value. `sodium_mg` describes the input that salt is derived from.
  declared_meta: Partial<Record<NutrientKey | "sodium_mg", NutrientMeta>>;
}

const DERIVED_FROM: Partial<Record<NutrientKey, NutrientKey | "sodium_mg">> = {
  energy_kcal: "energy_kj",
  energy_kj: "energy_kcal",
  salt_g: "sodium_mg",
};

export function reject(
  source: SourceId,
  sourceId: string | null,
  reason: RejectionReason,
  detail: string,
): Rejection {
  return { kind: "rejection", source, source_id: sourceId, reason, detail };
}

// Collapses whitespace and bounds the result to `max` characters. The input is cut to a bounded
// length first, so no regex runs over unbounded text.
export function cleanText(value: unknown, max = 200): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = sliceWhole(
    value
      .slice(0, max * 4)
      .toWellFormed()
      .replace(/\s+/g, " ")
      .trim(),
    max,
  ).trim();
  return cleaned === "" ? null : cleaned;
}

// Well-formed text of at most `max` UTF-16 units: a lone surrogate becomes U+FFFD, and the cut never
// splits a surrogate pair. Postgres refuses a lone surrogate in json and jsonb.
export function sliceWhole(text: string, max: number): string {
  let end = Math.min(max, text.length);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end).toWellFormed();
}

// C0 control characters and DEL. The whitespace controls U+0009 to U+000D (tab, newline, carriage
// return) are not counted: cleanText turns them into spaces.
export function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 0x20 && (code < 0x09 || code > 0x0d)) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

// The path of the first text field that holds a control character, or null.
function controlCharacterField(value: unknown, path: string): string | null {
  if (typeof value === "string") {
    return hasControlCharacters(value) ? path : null;
  }
  const entries = Array.isArray(value)
    ? value.map((item, index) => [`${path}[${index}]`, item] as const)
    : value && typeof value === "object"
      ? Object.entries(value).map(([key, item]) => [path ? `${path}.${key}` : key, item] as const)
      : [];
  for (const [itemPath, item] of entries) {
    const found = controlCharacterField(item, itemPath);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

// Rejects control characters in any text field first: Postgres refuses NUL in text, and the others
// are corrupt data. Then derives only what is missing and rejects impossible values. A synced food
// is never clamped.
export function finishFood(draft: FoodDraft): NormaliseResult {
  const field = controlCharacterField(draft, "");
  if (field !== null) {
    return reject(
      draft.source,
      hasControlCharacters(draft.source_id) ? null : draft.source_id,
      "control_characters",
      `${field} contains a control character`,
    );
  }
  const { declared, declared_meta, ...rest } = draft;
  if (normaliseSearchText(draft.name) === "") {
    return reject(
      draft.source,
      draft.source_id,
      "no_name",
      `Name ${JSON.stringify(draft.name)} has no letters or digits`,
    );
  }

  const { values, derived, warnings } = deriveNutrients(declared);
  const problems = [
    ...[...warnings, ...checkNutrients(values)].map((warning) =>
      warning.code === "invalid_value" ? `invalid_value:${warning.nutrient}` : warning.code,
    ),
    ...(draft.basis === "mass" ? massProblems(values) : []),
  ];
  if (problems.length > 0) {
    return reject(draft.source, draft.source_id, "impossible_values", problems.join(", "));
  }

  const nutrient_meta: Partial<Record<NutrientKey, NutrientMeta>> = {};
  for (const key of NUTRIENT_KEYS) {
    if (values[key] === null) {
      continue;
    }
    const origin = derived.includes(key) ? DERIVED_FROM[key] : key;
    const meta = origin ? declared_meta[origin] : undefined;
    if (meta) {
      nutrient_meta[key] = derived.includes(key) ? { ...meta, qualifier: "derived" } : meta;
    }
  }

  const search_text = normaliseSearchText([draft.name, draft.brand ?? ""].join(" "));
  return { kind: "food", ...rest, nutrients: values, nutrient_meta, search_text };
}

// No nutrient measured in grams can exceed 100 g in 100 g of food.
function massProblems(values: Nutrients): string[] {
  return NUTRIENT_KEYS.filter((key) => key.endsWith("_g")).flatMap((key) => {
    const value = values[key];
    return value !== null && value > 100 + IMPOSSIBLE_VALUE_TOLERANCE_G ? [`${key}_above_100g`] : [];
  });
}
