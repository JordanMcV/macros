import type { NutrientKey } from "../nutrients.ts";
import type { Result } from "../result.ts";
import {
  cleanText,
  type FoodDraft,
  finishFood,
  hasControlCharacters,
  type NormaliseResult,
  reject,
} from "./food.ts";

export const COFID_NORMALISER_VERSION = 1;

export type CofidCell = string | number | null | undefined;

// One row of the Quadram UK Composition of Foods Labelling dataset 2021 (sheet "Labelling dataset"),
// keyed by the header that cofidHeader builds, all values per 100 g of food.
export type CofidRow = Readonly<Record<string, CofidCell>>;

const FOOD_CODE = "Food Code";
const FOOD_NAME = "Food Name";

const COLUMNS: ReadonlyArray<[column: string, key: NutrientKey, unit: string]> = [
  ["Energy (kcal)", "energy_kcal", "kcal"],
  ["Energy (kJ)", "energy_kj", "kJ"],
  ["Fat (g)", "fat_g", "g"],
  ["Saturates (g)", "saturates_g", "g"],
  ["Carbohydrate (g)", "carbohydrate_g", "g"],
  ["Sugars (g)", "sugars_g", "g"],
  ["Fibre (g)", "fibre_g", "g"],
  ["Protein (g)", "protein_g", "g"],
  ["Salt (g)", "salt_g", "g"],
];

// Starch is read for the header check only, so a change in the layout is caught. It is not stored:
// the app has no starch nutrient.
const CHECKED_ONLY = ["Starch (g)"];

type Cell = { value: number; trace: boolean } | null | "invalid";

export const COFID_HEADER: readonly string[] = [
  FOOD_CODE,
  FOOD_NAME,
  ...COLUMNS.map(([column]) => column),
  ...CHECKED_ONLY,
];

export type CofidHeaderError =
  | { code: "not_per_100g"; message: string }
  | { code: "missing_columns"; missing: string[]; message: string }
  | { code: "duplicate_columns"; duplicates: string[]; message: string };

// The sheet has three header rows: "per 100g" over the nutrients, the column names, and the units.
// Two columns are both named "Energy", so a column's header is its name and its unit together, for
// example "Energy (kJ)" or "Fat (g)".
export function cofidHeader(rows: readonly (readonly CofidCell[])[]): Result<string[], CofidHeaderError> {
  const [basis = [], names = [], units = []] = rows;
  const text = (cell: CofidCell) => (cell === null || cell === undefined ? "" : String(cell).trim());
  if (!basis.some((cell) => /^per 100\s?g$/i.test(text(cell)))) {
    return {
      ok: false,
      error: { code: "not_per_100g", message: 'The labelling dataset has no "per 100g" header row.' },
    };
  }
  const width = Math.max(names.length, units.length);
  return {
    ok: true,
    value: Array.from({ length: width }, (_, index) =>
      [text(names[index]), text(units[index])].filter(Boolean).join(" "),
    ),
  };
}

// Checks the header row before any rows, so a renamed or missing column fails the import instead of
// loading every value as unknown. After that, a key missing from a row is a blank cell.
// `revision` is the dataset edition, for example "2021".
export function createCofidNormaliser(
  header: readonly string[],
  revision: string,
): Result<(row: CofidRow) => NormaliseResult, CofidHeaderError> {
  const columns = new Map<string, string>();
  const duplicates: string[] = [];
  for (const cell of header) {
    const name = cell.trim();
    if (COFID_HEADER.includes(name)) {
      if (columns.has(name)) {
        duplicates.push(name);
      }
      columns.set(name, cell);
    }
  }
  if (duplicates.length > 0) {
    return {
      ok: false,
      error: {
        code: "duplicate_columns",
        duplicates,
        message: `The labelling dataset has more than one column named ${duplicates.join(", ")}.`,
      },
    };
  }
  const missing = COFID_HEADER.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: "missing_columns",
        missing,
        message: `The labelling dataset has no column ${missing.join(", ")}. Check the column map in cofid.ts.`,
      },
    };
  }
  // Rows are read through the header as the file spells it, so padded header cells still match.
  return { ok: true, value: (row) => normaliseRow((column) => row[columns.get(column) ?? column], revision) };
}

// CoFID foods are generic: no barcode, no brand, mass basis, always in scope.
function normaliseRow(cellOf: (column: string) => CofidCell, revision: string): NormaliseResult {
  const foodCode = cellOf(FOOD_CODE);
  const code = cleanText(typeof foodCode === "number" ? String(foodCode) : foodCode);
  if (code === null) {
    return reject("cofid", null, "no_source_id", "The row has no Food Code");
  }
  if (hasControlCharacters(code)) {
    return reject("cofid", null, "control_characters", "Food Code contains a control character");
  }
  const name = cleanText(cellOf(FOOD_NAME));
  if (name === null) {
    return reject("cofid", code, "no_name", "The row has no Food Name");
  }

  const draft: FoodDraft = {
    source: "cofid",
    source_id: code,
    source_revision: revision,
    normaliser_version: COFID_NORMALISER_VERSION,
    barcode: null,
    name,
    brand: null,
    basis: "mass",
    preparation: "as_sold",
    in_scope: true,
    servings: [],
    warnings: [],
    declared: {},
    declared_meta: {},
  };

  for (const [column, key, unit] of COLUMNS) {
    const raw = cellOf(column);
    const cell = parseCell(raw);
    if (cell === "invalid") {
      return reject("cofid", code, "unparseable_value", `${column} is ${JSON.stringify(raw)}`);
    }
    if (cell !== null) {
      draft.declared[key] = cell.value;
      draft.declared_meta[key] = {
        source_field: column,
        original_unit: unit,
        qualifier: cell.trace ? "trace" : null,
        preparation: "as_sold",
      };
    }
  }

  return finishFood(draft);
}

// "N" (not determined) and blanks are unknown. "Tr" (trace) is a measured zero. Any other text,
// including "Trace", is invalid.
function parseCell(cell: CofidCell): Cell {
  if (cell === null || cell === undefined) {
    return null;
  }
  if (typeof cell === "number") {
    return Number.isFinite(cell) ? { value: cell, trace: false } : "invalid";
  }
  const text = cell.trim();
  if (text === "" || text === "N") {
    return null;
  }
  if (text === "Tr") {
    return { value: 0, trace: true };
  }
  return /^-?\d+(?:\.\d+)?$/.test(text) ? { value: Number(text), trace: false } : "invalid";
}
