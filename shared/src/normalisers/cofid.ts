import type { NutrientKey } from "../nutrients.ts";
import type { Result } from "../result.ts";
import { COFID_PORTIONS } from "./cofid-portions.ts";
import { type FoodDraft, finishFood, type NormaliseResult, reject } from "./food.ts";

// Version 2 adds household portions from cofid-portions.ts.
export const COFID_NORMALISER_VERSION = 2;

export type CofidCell = string | number | null | undefined;

// One row of the Quadram UK Composition of Foods Labelling dataset 2021 (sheet "Labelling dataset"),
// keyed by the header that cofidHeader builds, all values per 100 g of food.
export type CofidRow = Readonly<Record<string, CofidCell>>;

const FOOD_CODE = "Food Code";
const FOOD_NAME = "Food Name";
const FOOD_CODE_PATTERN = /^\d{2}-\d{3,4}$/;
const NAME_MAX = 200;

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
  | { code: "unexpected_layout"; message: string }
  | { code: "missing_columns"; missing: string[]; message: string }
  | { code: "duplicate_columns"; duplicates: string[]; message: string };

// The three header rows of the 2021 sheet, cell by cell from A1 to Q3: "per 100g" at H1, the column
// names in row 2, and the units in row 3. Any other layout is refused, so a moved, renamed, or
// re-labelled column (for example kJ and kcal swapped) cannot load values under the wrong nutrient.
const LAYOUT_NAMES = [
  FOOD_CODE,
  FOOD_NAME,
  "Description",
  "Group",
  "Previous",
  "Main data references",
  "Footnote",
  "Energy",
  "Energy",
  "Fat",
  "Saturates",
  "Carbohydrate",
  "Sugars",
  "Starch",
  "Fibre",
  "Protein",
  "Salt",
];
const FIRST_NUTRIENT = 7;
const LAYOUT_UNITS = [
  ...Array<string>(FIRST_NUTRIENT).fill(""),
  "(kJ)",
  "(kcal)",
  ...Array<string>(8).fill("(g)"),
];
const LAYOUT_BASIS = [...Array<string>(FIRST_NUTRIENT).fill(""), "per 100g"];

const cellRef = (column: number, row: number) => `${String.fromCharCode(65 + column)}${row}`;

// Checks the layout and returns each column's header: its name and unit together, because two
// columns are both named "Energy" ("Energy (kJ)", "Energy (kcal)", "Fat (g)", ...).
export function cofidHeader(rows: readonly (readonly CofidCell[])[]): Result<string[], CofidHeaderError> {
  const text = (cell: CofidCell) => (cell === null || cell === undefined ? "" : String(cell).trim());
  const expected = [LAYOUT_BASIS, LAYOUT_NAMES, LAYOUT_UNITS];
  for (const [index, wanted] of expected.entries()) {
    const row = rows[index] ?? [];
    const width = Math.max(row.length, LAYOUT_NAMES.length);
    for (let column = 0; column < width; column += 1) {
      const actual = text(row[column]);
      const want = wanted[column] ?? "";
      if (actual !== want) {
        const cell = cellRef(column, index + 1);
        return {
          ok: false,
          error: {
            code: "unexpected_layout",
            message: `Cell ${column < 26 ? cell : `${index + 1}:${column + 1}`} is ${JSON.stringify(actual.slice(0, 40))}, expected ${JSON.stringify(want)}. This is not the 2021 labelling dataset layout.`,
          },
        };
      }
    }
  }
  return {
    ok: true,
    value: LAYOUT_NAMES.map((name, column) => [name, LAYOUT_UNITS[column]].filter(Boolean).join(" ")),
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
  const code = cellOf(FOOD_CODE);
  if (code === null || code === undefined || (typeof code === "string" && code.trim() === "")) {
    return reject("cofid", null, "no_source_id", "The row has no Food Code");
  }
  if (typeof code !== "string" || !FOOD_CODE_PATTERN.test(code)) {
    return reject(
      "cofid",
      null,
      "invalid_source_id",
      `Food Code ${JSON.stringify(String(code).slice(0, 20))} is not NN-NNN or NN-NNNN`,
    );
  }
  const rawName = cellOf(FOOD_NAME);
  if (typeof rawName !== "string" || rawName.trim() === "") {
    return reject("cofid", code, "no_name", "The row has no Food Name");
  }
  // Whitespace is tidied; a long name is refused rather than cut.
  const name = rawName.length > NAME_MAX * 4 ? null : rawName.replace(/\s+/g, " ").trim();
  if (name === null || name.length > NAME_MAX) {
    return reject("cofid", code, "name_too_long", `Food Name is longer than ${NAME_MAX} characters`);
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
    servings: [...(COFID_PORTIONS.get(code) ?? [])],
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

  // Checked on the final values, so a derived energy unit is held to the same bounds.
  const result = finishFood(draft);
  if (result.kind === "food") {
    const energy = energyProblems(result.nutrients.energy_kcal, result.nutrients.energy_kj);
    if (energy.length > 0) {
      return reject("cofid", code, "impossible_values", energy.join(", "));
    }
  }
  return result;
}

// Label energy: fat, the densest component, gives 900 kcal per 100 g, and the label factors put
// kJ / kcal between about 4.0 and 4.3. The bounds leave a little room around both. The ratio is
// tested over the values the published figures could have been rounded from (each +/- 0.5, not
// below 0), so small energies such as 0.2 kcal printed as 0 kcal and 1 kJ still pass.
const MAX_KCAL = 910;
const MAX_KJ = 3800;
const KJ_PER_KCAL_RANGE = [3.9, 4.4] as const;
const ROUNDING = 0.5;

function energyProblems(kcal: number | null, kj: number | null): string[] {
  const problems: string[] = [];
  if (kcal !== null && kcal > MAX_KCAL) problems.push(`energy_kcal_above_${MAX_KCAL}`);
  if (kj !== null && kj > MAX_KJ) problems.push(`energy_kj_above_${MAX_KJ}`);
  if (kcal !== null && kj !== null && !ratioPossible(kcal, kj)) problems.push("energy_kj_kcal_ratio");
  return problems;
}

function ratioPossible(kcal: number, kj: number): boolean {
  const kcalLow = Math.max(0, kcal - ROUNDING);
  const kjLow = Math.max(0, kj - ROUNDING);
  // Both could be 0: a food with no energy.
  if (kcalLow === 0 && kjLow === 0) return true;
  const lowest = kjLow / (kcal + ROUNDING);
  const highest = kcalLow === 0 ? Number.POSITIVE_INFINITY : (kj + ROUNDING) / kcalLow;
  const [low, high] = KJ_PER_KCAL_RANGE;
  return highest >= low && lowest <= high;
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
