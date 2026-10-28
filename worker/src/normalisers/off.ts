import type { Basis, NutrientKey } from "@macros/shared";
import {
  cleanText,
  type FoodDraft,
  finishFood,
  type NormalisedServing,
  type NormaliseResult,
  type NutrientMeta,
  type Preparation,
  reject,
} from "./food.ts";

export const OFF_NORMALISER_VERSION = 1;

// Field names follow the Open Food Facts product schema
// (https://openfoodfacts.github.io/documentation/docs/Product-Opener/schemas/schemas/product/) and
// nutrition schema (.../schemas/product_nutrition/). `<nutrient>_100g` is per 100 g, or per 100 ml
// for liquids, in g, except energy in kJ or kcal. `energy_100g` is kJ.
//
// The delta JSONL uses those flat names. The Hugging Face Parquet export
// (huggingface.co/datasets/openfoodfacts/product-database, food.parquet) stores `product_name` as a
// list of {lang, text} and `nutriments` as a list of {name, value, 100g, unit, prepared_*} structs.
// Raw records are untrusted, so every field is read defensively.
export interface OffLocalisedText {
  lang?: string | null;
  text?: string | null;
}

export interface OffNutrimentEntry {
  name?: string | null;
  value?: number | null;
  "100g"?: number | null;
  serving?: number | null;
  unit?: string | null;
  prepared_value?: number | null;
  prepared_100g?: number | null;
  prepared_serving?: number | null;
  prepared_unit?: string | null;
}

export interface OffProduct {
  code?: string | null;
  product_name?: string | OffLocalisedText[] | null;
  product_name_en?: string | null;
  brands?: string | null;
  countries_tags?: string[] | null;
  nutriments?: Record<string, number | string | null> | OffNutrimentEntry[] | null;
  serving_size?: string | null;
  serving_quantity?: string | number | null;
  serving_quantity_unit?: string | null;
  quantity?: string | null;
  product_quantity?: string | number | null;
  product_quantity_unit?: string | null;
  nutrition_data_per?: string | null;
  nutrition_data_prepared_per?: string | null;
  last_modified_t?: number | string | null;
  rev?: number | string | null;
}

const IN_SCOPE_COUNTRIES = ["en:united-kingdom", "en:ireland"];

const FIELDS: ReadonlyArray<[offName: string, key: NutrientKey | "sodium_mg"]> = [
  ["energy-kcal", "energy_kcal"],
  ["energy-kj", "energy_kj"],
  ["fat", "fat_g"],
  ["saturated-fat", "saturates_g"],
  ["carbohydrates", "carbohydrate_g"],
  ["sugars", "sugars_g"],
  ["fiber", "fibre_g"],
  ["proteins", "protein_g"],
  ["salt", "salt_g"],
  ["sodium", "sodium_mg"],
];

const STANDARD_UNIT: Record<string, string> = { "energy-kcal": "kcal", "energy-kj": "kJ", energy: "kJ" };

interface Reading {
  value: number;
  unit: string | null;
}

// Revision: last_modified_t, then rev, zero-padded so the text sorts in revision order.
export function offRevision(lastModified: number, rev: number): string {
  return `${String(lastModified).padStart(12, "0")}.${String(rev).padStart(10, "0")}`;
}

export function normaliseOff(product: OffProduct): NormaliseResult {
  const code = typeof product.code === "string" ? product.code.trim() : "";
  if (code === "") {
    return reject("off", null, "no_barcode", "The record has no code");
  }
  if (!/^\d{1,24}$/.test(code)) {
    return reject("off", code, "invalid_barcode", `Code ${JSON.stringify(code)} is not digits`);
  }

  const name = productName(product);
  if (name === null) {
    return reject("off", code, "no_name", "The record has no product name");
  }

  const lastModified = toInteger(product.last_modified_t);
  if (lastModified === null) {
    return reject("off", code, "no_revision", "The record has no last_modified_t");
  }

  const read = nutrimentReader(product.nutriments);
  const hasValues = (state: Preparation) =>
    ["energy", ...FIELDS.map(([field]) => field)].some((field) => read(field, state) !== null);
  const preparation: Preparation = !hasValues("as_sold") && hasValues("prepared") ? "prepared" : "as_sold";
  const draft: FoodDraft = {
    source: "off",
    source_id: code,
    source_revision: offRevision(lastModified, toInteger(product.rev) ?? 0),
    normaliser_version: OFF_NORMALISER_VERSION,
    barcode: code,
    name,
    brand: typeof product.brands === "string" ? cleanText(product.brands.split(",")[0]) : null,
    basis: basis(product),
    preparation,
    in_scope: Array.isArray(product.countries_tags)
      ? product.countries_tags.some((tag) => IN_SCOPE_COUNTRIES.includes(tag))
      : false,
    servings: servings(product),
    declared: {},
    declared_meta: {},
  };

  for (const [field, key] of FIELDS) {
    const reading = read(field, preparation);
    if (reading) {
      declare(
        draft,
        key,
        key === "sodium_mg" ? reading.value * 1000 : reading.value,
        field,
        reading,
        preparation,
      );
    }
  }
  // energy_100g is energy-kj when declared, or computed by OFF from kcal. Use it only when neither
  // unit is declared, so a computed value is never stored as declared.
  const energy = read("energy", preparation);
  if (energy && draft.declared.energy_kj === undefined && draft.declared.energy_kcal === undefined) {
    declare(draft, "energy_kj", energy.value, "energy", energy, preparation);
  }

  return finishFood(draft);
}

function declare(
  draft: FoodDraft,
  key: NutrientKey | "sodium_mg",
  value: number,
  field: string,
  reading: Reading,
  preparation: Preparation,
): void {
  draft.declared[key] = value;
  const meta: NutrientMeta = {
    source_field: `${field}${preparation === "prepared" ? "_prepared" : ""}_100g`,
    original_unit: reading.unit ?? STANDARD_UNIT[field] ?? "g",
    qualifier: null,
    preparation,
  };
  draft.declared_meta[key] = meta;
}

function productName(product: OffProduct): string | null {
  if (Array.isArray(product.product_name)) {
    const names = product.product_name.filter((entry) => cleanText(entry?.text) !== null);
    const pick =
      names.find((entry) => entry.lang === "en") ?? names.find((entry) => entry.lang === "main") ?? names[0];
    return cleanText(pick?.text);
  }
  return cleanText(product.product_name_en) ?? cleanText(product.product_name);
}

function nutrimentReader(
  nutriments: OffProduct["nutriments"],
): (field: string, preparation: Preparation) => Reading | null {
  if (Array.isArray(nutriments)) {
    return (field, preparation) => {
      const entry = nutriments.find((candidate) => candidate?.name === field);
      const value = toNumber(preparation === "prepared" ? entry?.prepared_100g : entry?.["100g"]);
      const unit = preparation === "prepared" ? entry?.prepared_unit : entry?.unit;
      return value === null ? null : { value, unit: cleanText(unit) };
    };
  }
  const flat = nutriments && typeof nutriments === "object" ? nutriments : {};
  return (field, preparation) => {
    const suffix = preparation === "prepared" ? "_prepared" : "";
    const value = toNumber(flat[`${field}${suffix}_100g`]);
    return value === null ? null : { value, unit: cleanText(flat[`${field}${suffix}_unit`]) };
  };
}

// Mass unless the pack size is clearly a volume. OFF's _100g values are per 100 ml for liquids.
function basis(product: OffProduct): Basis {
  const unit = cleanText(product.product_quantity_unit)?.toLowerCase();
  if (unit === "ml") {
    return "volume";
  }
  if (unit === "g") {
    return "mass";
  }
  const amounts = parseAmounts(product.quantity);
  return amounts.ml !== null && amounts.grams === null ? "volume" : "mass";
}

// OFF once stored ml as g in serving_quantity, so the unit must be stated, or the amount is read from
// the serving_size text.
function servings(product: OffProduct): NormalisedServing[] {
  const label = cleanText(product.serving_size);
  const amounts = parseAmounts(label);
  const quantity = toNumber(product.serving_quantity);
  const unit = cleanText(product.serving_quantity_unit)?.toLowerCase();
  if (quantity !== null && quantity > 0 && unit === "g") {
    amounts.grams = quantity;
  } else if (quantity !== null && quantity > 0 && unit === "ml") {
    amounts.ml = quantity;
  }
  if (amounts.grams === null && amounts.ml === null) {
    return [];
  }

  const plain = label?.match(/^(\d+(?:[.,]\d+)?)\s*(g|ml)$/i);
  const plainUnit = plain?.[2]?.toLowerCase() as "g" | "ml" | undefined;
  return [
    {
      key: "serving",
      label: label ?? (amounts.grams !== null ? `${amounts.grams} g` : `${amounts.ml} ml`),
      amount: plain?.[1] ? Number(plain[1].replace(",", ".")) : 1,
      unit: plainUnit ?? "item",
      grams: amounts.grams,
      ml: amounts.ml,
    },
  ];
}

const AMOUNT = /(\d+(?:[.,]\d+)?)\s*(kg|g|ml|cl|dl|l)\b/gi;
const FACTORS: Record<string, [dimension: "grams" | "ml", factor: number]> = {
  kg: ["grams", 1000],
  g: ["grams", 1],
  ml: ["ml", 1],
  cl: ["ml", 10],
  dl: ["ml", 100],
  l: ["ml", 1000],
};

// The first mass and the first volume in a text such as "1 glass (250 ml)" or "6 x 330 ml".
export function parseAmounts(text: unknown): { grams: number | null; ml: number | null } {
  const found: { grams: number | null; ml: number | null } = { grams: null, ml: null };
  if (typeof text !== "string") {
    return found;
  }
  for (const match of text.matchAll(AMOUNT)) {
    const [dimension, factor] = FACTORS[match[2]?.toLowerCase() ?? ""] ?? [];
    const value = Number(match[1]?.replace(",", "."));
    if (dimension && factor && found[dimension] === null && value > 0) {
      found[dimension] = Math.round(value * factor * 1000) / 1000;
    }
  }
  return found;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value)) {
    return Number(value);
  }
  return null;
}

function toInteger(value: unknown): number | null {
  const number = toNumber(value);
  return number !== null && Number.isInteger(number) && number >= 0 ? number : null;
}
