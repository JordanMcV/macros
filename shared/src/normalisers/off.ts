import type { NutrientKey } from "../nutrients.ts";
import type { Basis } from "../quantity.ts";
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

export const OFF_NORMALISER_VERSION = 3;

// Field names follow the Open Food Facts product schema
// (https://openfoodfacts.github.io/documentation/docs/Product-Opener/schemas/schemas/product/) and
// nutrition schema (.../schemas/product_nutrition/). `<nutrient>_100g` is per 100 g, or per 100 ml
// for liquids, in g, except energy in kJ or kcal. `energy_100g` is kJ.
//
// The delta JSONL uses those flat names. The Hugging Face Parquet export
// (huggingface.co/datasets/openfoodfacts/product-database, food.parquet) stores `product_name` as a
// list of {lang, text} and `nutriments` as a list of {name, value, 100g, unit, prepared_*} structs.
// Since product schema 1004 (seen in the deltas on 2026-10-30) a record carries `nutrition` instead
// of `nutriments`: `input_sets` as entered, per source, preparation and basis, and `aggregated_set`,
// which OFF reduces to per 100 g or 100 ml in g, kJ and kcal, naming the input set each value came
// from. Version 2 reads `aggregated_set` when it has label values, and `nutriments` otherwise.
// Version 3 decodes HTML character references in names, brands, and serving labels ("Cheese &amp;
// Onion"), which some OFF records carry.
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

export interface OffNutrientValue {
  value?: number | string | null;
  value_computed?: number | null;
  unit?: string | null;
  modifier?: string | null;
  source?: string | null;
  source_index?: number | null;
}

export interface OffNutrientSet {
  source?: string | null;
  preparation?: string | null;
  per?: string | null;
  nutrients?: Record<string, OffNutrientValue | null> | null;
}

export interface OffNutrition {
  input_sets?: Array<OffNutrientSet | null> | null;
  aggregated_set?: OffNutrientSet | null;
}

export interface OffProduct {
  code?: string | null;
  product_name?: string | OffLocalisedText[] | null;
  product_name_en?: string | null;
  brands?: string | null;
  countries_tags?: string[] | null;
  nutriments?: Record<string, number | string | null> | OffNutrimentEntry[] | null;
  nutrition?: OffNutrition | null;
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

const SERVING_LABEL_MAX = 100;

const INVALID = Symbol("invalid");
type Parsed<T> = T | null | typeof INVALID;

interface Reading {
  value: number;
  unit: string | null;
  // The source field for the metadata, when it is not `<field>_100g`.
  field?: string;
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

  const fields = ["energy", ...FIELDS.map(([field]) => field)];
  const aggregated = aggregatedNutrition(product.nutrition, fields);
  let read: (field: string, preparation: Preparation) => Parsed<Reading>;
  let preparation: Preparation;
  let foodBasis: Basis | null;
  if (aggregated === INVALID) {
    return reject(
      "off",
      code,
      "unknown_basis",
      "The nutrition set is not per 100 g or 100 ml, as sold or prepared",
    );
  }
  if (aggregated !== null) {
    read = (field) => aggregated.read(field);
    preparation = aggregated.preparation;
    foodBasis = aggregated.basis;
  } else {
    const legacy = nutrimentReader(product.nutriments);
    const hasValues = (state: Preparation) => fields.some((field) => legacy(field, state) !== null);
    read = legacy;
    preparation = !hasValues("as_sold") && hasValues("prepared") ? "prepared" : "as_sold";
    foodBasis = preparation === "as_sold" ? packBasis(product) : preparedBasis(product);
  }
  const invalid = fields.filter((field) => read(field, preparation) === INVALID);
  if (invalid.length > 0) {
    return reject("off", code, "unparseable_value", `Invalid values for ${invalid.join(", ")}`);
  }
  // Label values that neither reader can see mean the format has moved on, not that the product lost
  // its nutrition. A rejection keeps the stored values, and many of them trip the 5 % rule.
  // A label value that the chosen reader cannot see means the format has moved on, not that the
  // product lost it: rejecting keeps the stored values, and many rejects trip the 5 % rule. Energy and
  // salt count as groups, because OFF may carry a label value under another field of the group.
  const unread = FIELD_GROUPS.filter(
    (group) =>
      group.some((field) => labelFields(product.nutrition, preparation).has(field)) &&
      !group.some((field) => read(field, preparation) !== null),
  );
  if (unread.length > 0) {
    return reject(
      "off",
      code,
      "unparseable_value",
      `The record has label values this normaliser cannot read: ${unread.map((group) => group.join("/")).join(", ")}`,
    );
  }

  if (foodBasis === null) {
    return reject(
      "off",
      code,
      "unknown_basis",
      "Only prepared values are given, and the serving does not show whether they are per 100 g or per 100 ml",
    );
  }

  const serving = servings(product, foodBasis);
  const draft: FoodDraft = {
    source: "off",
    source_id: code,
    source_revision: offRevision(lastModified, rev ?? 0),
    normaliser_version: OFF_NORMALISER_VERSION,
    barcode: code,
    name,
    brand:
      typeof product.brands === "string"
        ? cleanText(decodeReferences(product.brands.slice(0, 400)).split(",")[0], 100)
        : null,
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
        reading.field ?? field,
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
    declare(draft, "energy_kj", energy.value, energy.field ?? "energy", energy, preparation);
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
    source_field: reading.field ?? `${field}${preparation === "prepared" ? "_prepared" : ""}_100g`,
    original_unit: reading.unit ?? STANDARD_UNIT[field] ?? "g",
    qualifier: null,
    preparation,
  };
  draft.declared_meta[key] = meta;
}

function productName(product: OffProduct): string | null {
  if (Array.isArray(product.product_name)) {
    const names = product.product_name.filter((entry) => offText(entry?.text) !== null);
    const pick =
      names.find((entry) => entry.lang === "en") ?? names.find((entry) => entry.lang === "main") ?? names[0];
    return offText(pick?.text);
  }
  return offText(product.product_name_en) ?? offText(product.product_name);
}

const NAMED_REFERENCES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
const CHARACTER_REFERENCE = /&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi;

// Display text with HTML character references decoded.
function offText(value: unknown, max = 200): string | null {
  return typeof value === "string" ? cleanText(decodeReferences(value.slice(0, max * 8)), max) : null;
}

// Decodes HTML character references once. A numeric reference to a control character, a surrogate, or
// no character at all stays as written, so it cannot smuggle in what cleanText and finishFood refuse.
function decodeReferences(text: string): string {
  return text.replace(CHARACTER_REFERENCE, (reference, decimal, hex, named) => {
    if (named !== undefined) {
      return NAMED_REFERENCES[named.toLowerCase()] ?? reference;
    }
    const point = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex, 16);
    const valid =
      point >= 0x20 &&
      point <= 0x10ffff &&
      !(point >= 0x7f && point <= 0x9f) &&
      !(point >= 0xd800 && point <= 0xdfff);
    return valid ? String.fromCodePoint(point) : reference;
  });
}

// Units OFF uses in `aggregated_set`, to the unit `<field>_100g` would use: g for masses, kJ or kcal
// for energy.
const AGGREGATED_SCALE: Record<string, Record<string, number>> = {
  "energy-kcal": { kcal: 1 },
  "energy-kj": { kj: 1 },
  energy: { kj: 1 },
};
const MASS_SCALE: Record<string, number> = { g: 1, mg: 0.001, µg: 0.000_001, mcg: 0.000_001 };

// The label values of `nutrition.aggregated_set`, or null when it has none (the caller then reads
// `nutriments`), or INVALID when its basis or preparation is not one this normaliser knows. A value
// counts only when the input set it names gave it (`value`, not just `value_computed`), that set is
// not OFF's estimate from ingredients, and it matches the entry's source and the aggregate's
// preparation; anything derived is derived again here, and marked so.
function aggregatedNutrition(
  nutrition: OffProduct["nutrition"],
  fields: readonly string[],
):
  | { basis: Basis; preparation: Preparation; read: (field: string) => Parsed<Reading> }
  | null
  | typeof INVALID {
  const set = nutrition && typeof nutrition === "object" ? nutrition.aggregated_set : null;
  const nutrients = set && typeof set === "object" ? set.nutrients : null;
  if (!nutrients || typeof nutrients !== "object") {
    return null;
  }
  const inputs = Array.isArray(nutrition?.input_sets) ? nutrition.input_sets : [];
  const labelled = (field: string): OffNutrientValue | null => {
    const entry = Object.hasOwn(nutrients, field) ? nutrients[field] : null;
    if (!entry || typeof entry !== "object" || entry.source === "estimate") {
      return null;
    }
    const input = typeof entry.source_index === "number" ? inputs[entry.source_index] : null;
    // The input set must be the one the entry claims, from the label or the manufacturer, and in the
    // aggregate's preparation. Its basis may differ: OFF scales a per-serving set to the aggregate's.
    if (
      !input ||
      typeof input !== "object" ||
      input.source === "estimate" ||
      input.source !== entry.source ||
      input.preparation !== set?.preparation
    ) {
      return null;
    }
    const given = input.nutrients && Object.hasOwn(input.nutrients, field) ? input.nutrients[field] : null;
    return given && typeof given === "object" && given.value !== undefined && given.value !== null
      ? entry
      : null;
  };
  if (!fields.some((field) => labelled(field) !== null)) {
    return null;
  }
  const basis = set?.per === "100g" ? "mass" : set?.per === "100ml" ? "volume" : null;
  const preparation =
    set?.preparation === "as_sold" || set?.preparation === "prepared" ? set.preparation : null;
  if (basis === null || preparation === null) {
    return INVALID;
  }
  return {
    basis,
    preparation,
    read(field) {
      const entry = labelled(field);
      if (entry === null) {
        return null;
      }
      const value = parseNumber(entry.value);
      if (value === null || value === INVALID) {
        return value;
      }
      const unit = cleanText(entry.unit, 20);
      const scale = (AGGREGATED_SCALE[field] ?? MASS_SCALE)[unit?.toLowerCase() ?? ""];
      if (scale === undefined) {
        return INVALID;
      }
      return { value: value * scale, unit, field: `nutrition.aggregated_set.${field}` };
    },
  };
}

const FIELD_GROUPS: ReadonlyArray<readonly string[]> = [
  ["energy-kcal", "energy-kj", "energy"],
  ["fat"],
  ["saturated-fat"],
  ["carbohydrates"],
  ["sugars"],
  ["fiber"],
  ["proteins"],
  ["salt", "sodium"],
];

// The fields that an input set from the label or the manufacturer gives a value for, in the chosen
// preparation.
function labelFields(nutrition: OffProduct["nutrition"], preparation: Preparation): Set<string> {
  const found = new Set<string>();
  const sets =
    nutrition && typeof nutrition === "object" && Array.isArray(nutrition.input_sets)
      ? nutrition.input_sets
      : [];
  for (const set of sets) {
    if (!set || typeof set !== "object" || set.source === "estimate" || set.preparation !== preparation) {
      continue;
    }
    const nutrients = set.nutrients && typeof set.nutrients === "object" ? set.nutrients : {};
    for (const [field, entry] of Object.entries(nutrients)) {
      if (entry && typeof entry === "object" && entry.value !== undefined && entry.value !== null) {
        found.add(field);
      }
    }
  }
  return found;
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
// liquids. Only unit words are read from the quantity text, never amounts.
function packBasis(product: OffProduct): Basis {
  const unit = cleanText(product.product_quantity_unit)?.toLowerCase();
  if (unit === "ml") {
    return "volume";
  }
  if (unit === "g") {
    return "mass";
  }
  const units = unitWords(product.quantity);
  return units.has("volume") && !units.has("mass") ? "volume" : "mass";
}

// Prepared: the dry pack says nothing about the made-up food, so the basis comes from the serving,
// which describes the prepared state: the structured unit, or else the only unit word in its label.
function preparedBasis(product: OffProduct): Basis | null {
  const unit = cleanText(product.serving_quantity_unit)?.toLowerCase();
  if (unit === "ml") {
    return "volume";
  }
  if (unit === "g") {
    return "mass";
  }
  const units = unitWords(product.serving_size);
  if (units.size !== 1) {
    return null;
  }
  return units.has("volume") ? "volume" : "mass";
}

// Servings come only from the structured serving_quantity and serving_quantity_unit. The
// serving_size text is the display label and is never read for amounts. A stated unit wins. Without
// one, the quantity counts as grams on a mass basis (the Parquet export has no unit column); on a
// volume basis it is dropped, because OFF has stored millilitres as grams for liquids.
function servings(
  product: OffProduct,
  basis: Basis,
): { servings: NormalisedServing[]; warnings: NormaliseWarning[] } {
  const stated = cleanText(product.serving_quantity_unit)?.toLowerCase();
  const quantity = parseNumber(product.serving_quantity);
  if (quantity === null || (stated !== undefined && stated !== "g" && stated !== "ml")) {
    return { servings: [], warnings: [] };
  }
  const drop = (reason: NormaliseWarning["reason"], detail: string) => ({
    servings: [],
    warnings: [{ code: "serving_dropped" as const, reason, detail }],
  });
  if (quantity === INVALID || !(quantity > 0)) {
    return drop(
      "invalid_quantity",
      `serving_quantity ${JSON.stringify(product.serving_quantity)} is not a positive number`,
    );
  }
  if (stated === undefined && basis === "volume") {
    return drop("unitless_volume", `serving_quantity ${quantity} has no unit on a volume-basis food`);
  }
  const unit = stated ?? "g";
  const label = offText(product.serving_size, SERVING_LABEL_MAX) ?? `${quantity} ${unit}`;
  // A label that only restates the quantity ("330 ml") counts in that unit; any other label is an item.
  const plain = label.split(" ").join("").toLowerCase() === `${quantity}${unit}`;
  const serving: NormalisedServing = {
    key: "serving",
    label,
    amount: plain ? quantity : 1,
    unit: plain ? unit : "item",
    grams: unit === "g" ? quantity : null,
    ml: unit === "ml" ? quantity : null,
  };
  return { servings: [serving], warnings: [] };
}

const UNIT_WORD = /(?<!\p{L})(kg|g|ml|cl|dl|l)(?![\p{L}\p{N}])/giu;
const UNIT_TEXT_MAX = 200;

// The dimensions named by unit words in a bounded prefix of the text.
function unitWords(text: unknown): Set<"mass" | "volume"> {
  const found = new Set<"mass" | "volume">();
  if (typeof text !== "string") {
    return found;
  }
  for (const match of text.slice(0, UNIT_TEXT_MAX).matchAll(UNIT_WORD)) {
    found.add(["kg", "g"].includes((match[1] ?? "").toLowerCase()) ? "mass" : "volume");
  }
  return found;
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
