import type { Basis, NutrientKey } from "@macros/shared";
import {
  cleanText,
  type FoodDraft,
  finishFood,
  type NormalisedServing,
  type NormaliseResult,
  type NormaliseWarning,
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

// Fixed widths that hold every realistic value. Wider inputs are rejected, so the text order of a
// revision always equals its numeric order and every value is an exact integer.
export const MAX_LAST_MODIFIED = 999_999_999_999;
export const MAX_REV = 9_999_999_999;

// A serving amount in the text and the structured serving_quantity may differ by this much.
const SERVING_TOLERANCE = 0.01;

const INVALID = Symbol("invalid");
type Parsed<T> = T | null | typeof INVALID;

interface Reading {
  value: number;
  unit: string | null;
}

export function offRevision(lastModified: number, rev: number): string {
  if (!inRange(lastModified, MAX_LAST_MODIFIED) || !inRange(rev, MAX_REV)) {
    throw new RangeError(`Revision ${lastModified}.${rev} is out of range`);
  }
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

  const lastModified = parseCount(product.last_modified_t, MAX_LAST_MODIFIED);
  const rev = parseCount(product.rev, MAX_REV);
  if (lastModified === null) {
    return reject("off", code, "no_revision", "The record has no last_modified_t");
  }
  if (lastModified === INVALID || rev === INVALID) {
    return reject(
      "off",
      code,
      "invalid_revision",
      `last_modified_t ${JSON.stringify(product.last_modified_t)} or rev ${JSON.stringify(product.rev)} is not an integer in range`,
    );
  }

  const read = nutrimentReader(product.nutriments);
  const fields = ["energy", ...FIELDS.map(([field]) => field)];
  const hasValues = (state: Preparation) => fields.some((field) => read(field, state) !== null);
  const preparation: Preparation = !hasValues("as_sold") && hasValues("prepared") ? "prepared" : "as_sold";
  const invalid = fields.filter((field) => read(field, preparation) === INVALID);
  if (invalid.length > 0) {
    return reject("off", code, "unparseable_value", `Invalid values for ${invalid.join(", ")}`);
  }

  const serving = servings(product);
  const foodBasis = preparation === "as_sold" ? packBasis(product) : preparedBasis(product);
  if (foodBasis === null) {
    return reject(
      "off",
      code,
      "unknown_basis",
      "Only prepared values are given, and the serving does not show whether they are per 100 g or per 100 ml",
    );
  }

  const draft: FoodDraft = {
    source: "off",
    source_id: code,
    source_revision: offRevision(lastModified, rev ?? 0),
    normaliser_version: OFF_NORMALISER_VERSION,
    barcode: code,
    name,
    brand: typeof product.brands === "string" ? cleanText(product.brands.split(",")[0]) : null,
    basis: foodBasis,
    preparation,
    in_scope: Array.isArray(product.countries_tags)
      ? product.countries_tags.some((tag) => IN_SCOPE_COUNTRIES.includes(tag))
      : false,
    servings: serving.servings,
    warnings: serving.warnings,
    declared: {},
    declared_meta: {},
  };

  for (const [field, key] of FIELDS) {
    const reading = read(field, preparation);
    if (reading !== null && reading !== INVALID) {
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
  if (
    energy !== null &&
    energy !== INVALID &&
    draft.declared.energy_kj === undefined &&
    draft.declared.energy_kcal === undefined
  ) {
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

// Absent values are null. A value that is present but not a finite number is INVALID.
function nutrimentReader(
  nutriments: OffProduct["nutriments"],
): (field: string, preparation: Preparation) => Parsed<Reading> {
  const reading = (raw: unknown, unit: unknown): Parsed<Reading> => {
    const value = parseNumber(raw);
    return value === null || value === INVALID ? value : { value, unit: cleanText(unit) };
  };
  if (Array.isArray(nutriments)) {
    return (field, preparation) => {
      const entry = nutriments.find((candidate) => candidate?.name === field);
      return preparation === "prepared"
        ? reading(entry?.prepared_100g, entry?.prepared_unit)
        : reading(entry?.["100g"], entry?.unit);
    };
  }
  const flat = nutriments && typeof nutriments === "object" ? nutriments : {};
  return (field, preparation) => {
    const suffix = preparation === "prepared" ? "_prepared" : "";
    return reading(flat[`${field}${suffix}_100g`], flat[`${field}${suffix}_unit`]);
  };
}

// As sold: mass unless the pack size is clearly a volume. OFF's _100g values are per 100 ml for
// liquids.
function packBasis(product: OffProduct): Basis {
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

// Prepared: the dry pack says nothing about the made-up food, so the basis comes from the serving,
// which describes the prepared state. A serving in exactly one dimension decides it.
function preparedBasis(product: OffProduct): Basis | null {
  const amounts = parseAmounts(product.serving_size);
  if (amounts.ml !== null && amounts.grams === null) {
    return "volume";
  }
  if (amounts.grams !== null && amounts.ml === null) {
    return "mass";
  }
  return null;
}

// OFF once stored ml as g in serving_quantity, so it is used only with a stated unit. The serving is
// dropped with a warning when its text holds an amount outside the whitelist, or when the structured
// quantity is invalid or disagrees with the text; the per-100 values stay valid.
function servings(product: OffProduct): { servings: NormalisedServing[]; warnings: NormaliseWarning[] } {
  const label = cleanText(product.serving_size);
  const text = parseAmounts(label);
  const amounts = { grams: text.grams, ml: text.ml };
  const unit = cleanText(product.serving_quantity_unit)?.toLowerCase();
  const quantity = parseNumber(product.serving_quantity);
  const drop = (detail: string) => ({
    servings: [],
    warnings: [{ code: "serving_dropped" as const, detail }],
  });
  if (text.invalid.length > 0) {
    return drop(
      `serving_size ${JSON.stringify(product.serving_size)} has no single amount in ${text.invalid.join(" and ")}`,
    );
  }
  if ((unit === "g" || unit === "ml") && quantity !== null) {
    const dimension = unit === "g" ? "grams" : "ml";
    const stated = text[dimension];
    const contradicted =
      quantity === INVALID ||
      !(quantity > 0) ||
      (stated !== null && Math.abs(stated - quantity) > SERVING_TOLERANCE * quantity);
    if (contradicted) {
      return drop(
        `serving_size ${JSON.stringify(product.serving_size)} disagrees with serving_quantity ${JSON.stringify(product.serving_quantity)} ${unit}`,
      );
    }
    amounts[dimension] = quantity;
  }
  if (amounts.grams === null && amounts.ml === null) {
    return { servings: [], warnings: [] };
  }

  const plain = label?.match(/^\S+\s*(g|ml)$/i)?.[1]?.toLowerCase() as "g" | "ml" | undefined;
  const plainAmount = plain === "g" ? amounts.grams : plain === "ml" ? amounts.ml : null;
  const serving: NormalisedServing = {
    key: "serving",
    label: label ?? (amounts.grams !== null ? `${amounts.grams} g` : `${amounts.ml} ml`),
    amount: plainAmount ?? 1,
    unit: plainAmount !== null && plain ? plain : "item",
    grams: amounts.grams,
    ml: amounts.ml,
  };
  return { servings: [serving], warnings: [] };
}

// Units of mass and volume, as whole words.
const UNIT = /(?<!\p{L})(kg|g|ml|cl|dl|l)(?![\p{L}\p{N}])/giu;
// The numeric phrase right before a unit: digits, separators, signs, dashes, spaces, and a slash
// between digits. Anything in it beyond one whitelisted amount means no amount.
const PHRASE = /(?:[\d.,+\u2212\p{Pd}\s]|(?<=\d)\/(?=\d))+$/u;
// The whitelist: an integer, a decimal with "." or ",", a leading-separator decimal (".5"), a simple
// fraction ("1/2"), or a mixed fraction ("1 1/2").
const WHITELIST = /^(?:\d+(?:[.,]\d+)?|[.,]\d+|\d+\/\d+|\d+\s\d+\/\d+)$/;
// "1,000" and "1.000" may be grouping or a decimal, so they are not amounts.
const GROUPED = /^\d{1,3}[.,]\d{3}$/;
const FACTORS: Record<string, [dimension: "grams" | "ml", factor: number]> = {
  kg: ["grams", 1000],
  g: ["grams", 1],
  ml: ["ml", 1],
  cl: ["ml", 10],
  dl: ["ml", 100],
  l: ["ml", 1000],
};

export interface ParsedAmounts {
  grams: number | null;
  ml: number | null;
  // Dimensions whose text holds something other than one whitelisted amount: a sign, a range,
  // grouping, a zero or non-finite value, or a second amount.
  invalid: Array<"grams" | "ml">;
}

// One mass and one volume at most, as in "1 glass (250 ml / 258 g)" or "6 x 330 ml".
export function parseAmounts(text: unknown): ParsedAmounts {
  const found: ParsedAmounts = { grams: null, ml: null, invalid: [] };
  if (typeof text !== "string") {
    return found;
  }
  const seen = { grams: 0, ml: 0 };
  for (const match of text.matchAll(UNIT)) {
    const [dimension, factor] = FACTORS[(match[1] ?? "").toLowerCase()] ?? [];
    const phrase = PHRASE.exec(text.slice(0, match.index))?.[0] ?? "";
    const amount = phrase.trim();
    if (!dimension || !factor || amount === "") {
      continue;
    }
    seen[dimension] += 1;
    const value = amountValue(amount, phrase.length - phrase.trimEnd().length) * factor;
    if (seen[dimension] === 1 && Number.isFinite(value) && value > 0) {
      found[dimension] = value;
    } else {
      found[dimension] = null;
      if (!found.invalid.includes(dimension)) {
        found.invalid.push(dimension);
      }
    }
  }
  return found;
}

// NaN unless `amount` is on the whitelist with at most one space before the unit.
function amountValue(amount: string, spacesBeforeUnit: number): number {
  if (spacesBeforeUnit > 1 || !WHITELIST.test(amount) || GROUPED.test(amount)) {
    return Number.NaN;
  }
  const fraction = amount.match(/^(?:(\d+)\s)?(\d+)\/(\d+)$/);
  if (fraction) {
    return Number(fraction[1] ?? 0) + Number(fraction[2]) / Number(fraction[3]);
  }
  return Number(amount.replace(",", ".").replace(/^\./, "0."));
}

function parseNumber(value: unknown): Parsed<number> {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : INVALID;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") {
      return null;
    }
    const number = Number(text);
    return /^-?\d+(?:\.\d+)?$/.test(text) && Number.isFinite(number) ? number : INVALID;
  }
  return INVALID;
}

function parseCount(value: unknown, max: number): Parsed<number> {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string") {
    const text = value.trim().replace(/^0+(?=\d)/, "");
    return /^\d+$/.test(text) && text.length <= String(max).length && inRange(Number(text), max)
      ? Number(text)
      : INVALID;
  }
  return typeof value === "number" && inRange(value, max) ? value : INVALID;
}

function inRange(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}
