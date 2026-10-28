import type { NutrientKey, Result } from "@macros/shared";
import { cleanText, type FoodDraft, finishFood, type NormaliseResult, reject } from "./food.ts";

export const COFID_NORMALISER_VERSION = 1;

export type CofidCell = string | number | null | undefined;

// One row of the Quadram UK Food Labelling Dataset 2021, all values per 100 g of food. The download
// (fnnbri.quadram.ac.uk/labelling/) needs a login, so its header row is unconfirmed. FoodCode,
// FoodName, Energy_KCAL, Protein, Fat, and Carbohydrate are the field names of Quadram's Food
// Labelling API (Technical Documentation 2.0.0, section 6.6). The other columns follow the same style
// and must be checked against the real file before the import.
export interface CofidRow {
  FoodCode: CofidCell;
  FoodName: CofidCell;
  Energy_KCAL?: CofidCell;
  Energy_KJ?: CofidCell;
  Fat?: CofidCell;
  Saturates?: CofidCell;
  Carbohydrate?: CofidCell;
  Sugars?: CofidCell;
  Fibre?: CofidCell;
  Protein?: CofidCell;
  Salt?: CofidCell;
}

const COLUMNS: ReadonlyArray<[column: keyof CofidRow, key: NutrientKey, unit: string]> = [
  ["Energy_KCAL", "energy_kcal", "kcal"],
  ["Energy_KJ", "energy_kj", "kJ"],
  ["Fat", "fat_g", "g"],
  ["Saturates", "saturates_g", "g"],
  ["Carbohydrate", "carbohydrate_g", "g"],
  ["Sugars", "sugars_g", "g"],
  ["Fibre", "fibre_g", "g"],
  ["Protein", "protein_g", "g"],
  ["Salt", "salt_g", "g"],
];

type Cell = { value: number; trace: boolean } | null | "invalid";

export const COFID_HEADER: readonly string[] = ["FoodCode", "FoodName", ...COLUMNS.map(([column]) => column)];

export type CofidHeaderError = { code: "missing_columns"; missing: string[]; message: string };

// Checks the header row before any rows, so a renamed or missing column fails the import instead of
// loading every value as unknown. After that, a key missing from a row is a blank cell.
// `revision` is the dataset edition, for example "2021".
export function createCofidNormaliser(
  header: readonly string[],
  revision: string,
): Result<(row: CofidRow) => NormaliseResult, CofidHeaderError> {
  const present = new Set(header.map((column) => column.trim()));
  const missing = COFID_HEADER.filter((column) => !present.has(column));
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
  return { ok: true, value: (row) => normaliseRow(row, revision) };
}

// CoFID foods are generic: no barcode, no brand, mass basis, always in scope.
function normaliseRow(row: CofidRow, revision: string): NormaliseResult {
  const code = cleanText(typeof row.FoodCode === "number" ? String(row.FoodCode) : row.FoodCode);
  if (code === null) {
    return reject("cofid", null, "no_source_id", "The row has no FoodCode");
  }
  const name = cleanText(row.FoodName);
  if (name === null) {
    return reject("cofid", code, "no_name", "The row has no FoodName");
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
    declared: {},
    declared_meta: {},
  };

  for (const [column, key, unit] of COLUMNS) {
    const cell = parseCell(row[column]);
    if (cell === "invalid") {
      return reject("cofid", code, "unparseable_value", `${column} is ${JSON.stringify(row[column])}`);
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
