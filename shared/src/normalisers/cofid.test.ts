import { describe, expect, it } from "vitest";
import {
  COFID_HEADER,
  COFID_NORMALISER_VERSION,
  type CofidRow,
  cofidHeader,
  createCofidNormaliser,
} from "./cofid.ts";
import { apple, badCell, badSugars, cheddar, noCode, noName, oats, water } from "./fixtures/cofid.ts";
import type { NormalisedFood, NormaliseResult } from "./food.ts";

const created = createCofidNormaliser(COFID_HEADER, "2021");
if (!created.ok) {
  throw new Error(created.error.message);
}
const normalise = created.value;

function food(result: NormaliseResult): NormalisedFood {
  if (result.kind !== "food") {
    throw new Error(`Rejected: ${result.reason} ${result.detail}`);
  }
  return result;
}

describe("normaliseCofid", () => {
  it("maps a complete row to the canonical shape", () => {
    expect(food(normalise(cheddar))).toEqual({
      kind: "food",
      source: "cofid",
      source_id: "12-321",
      source_revision: "2021",
      normaliser_version: COFID_NORMALISER_VERSION,
      barcode: null,
      name: "Cheese, Cheddar, average",
      brand: null,
      basis: "mass",
      nutrients: {
        energy_kcal: 416,
        energy_kj: 1725,
        fat_g: 34.9,
        saturates_g: 21.7,
        carbohydrate_g: 0.1,
        sugars_g: 0.1,
        fibre_g: 0,
        protein_g: 25.4,
        salt_g: 1.8,
      },
      nutrient_meta: expect.objectContaining({
        energy_kcal: {
          source_field: "Energy (kcal)",
          original_unit: "kcal",
          qualifier: null,
          preparation: "as_sold",
        },
        salt_g: { source_field: "Salt (g)", original_unit: "g", qualifier: null, preparation: "as_sold" },
      }),
      preparation: "as_sold",
      in_scope: true,
      search_text: "cheese cheddar average",
      servings: [],
      warnings: [],
    });
  });

  it("reads numbers given as text", () => {
    expect(food(normalise(oats)).nutrients).toMatchObject({ energy_kcal: 375, fibre_g: 9 });
  });

  it("stores Tr as 0 with the trace qualifier", () => {
    const result = food(normalise(oats));
    expect(result.nutrients.salt_g).toBe(0);
    expect(result.nutrient_meta.salt_g?.qualifier).toBe("trace");
    expect(food(normalise(water)).nutrient_meta.salt_g?.qualifier).toBe("trace");
  });

  it("keeps a measured zero apart from a trace", () => {
    const result = food(normalise(water));
    expect(result.nutrients.fat_g).toBe(0);
    expect(result.nutrient_meta.fat_g?.qualifier).toBeNull();
  });

  it("treats N and blanks as unknown", () => {
    const result = food(normalise(apple));
    expect(result.nutrients.saturates_g).toBeNull();
    expect(result.nutrients.salt_g).toBeNull();
    expect(result.nutrient_meta.saturates_g).toBeUndefined();
  });

  it("adds the household portions listed for the food code", () => {
    expect(food(normalise(apple)).servings).toEqual([
      { key: "apple", label: "1 apple", amount: 1, unit: "item", grams: 140, ml: null },
    ]);
  });

  it("derives a missing kJ value from kcal", () => {
    const result = food(normalise(apple));
    expect(result.nutrients.energy_kj).toBe(51 * 4.184);
    expect(result.nutrient_meta.energy_kj).toEqual({
      source_field: "Energy (kcal)",
      original_unit: "kcal",
      qualifier: "derived",
      preparation: "as_sold",
    });
  });

  it.each(["12-3", "12-32100", "1-321", "12321", " 12-321", "12-321 ", "12_321", "AB-123", "12-３２１"])(
    "refuses the food code %j, which is not NN-NNN or NN-NNNN",
    (code) => {
      expect(normalise({ ...cheddar, "Food Code": code })).toMatchObject({
        kind: "rejection",
        source_id: null,
        reason: "invalid_source_id",
      });
    },
  );

  it("refuses a numeric food code", () => {
    expect(normalise({ ...cheddar, "Food Code": 12321 })).toMatchObject({ reason: "invalid_source_id" });
  });

  it("accepts four-digit food codes", () => {
    expect(normalise({ ...cheddar, "Food Code": "13-1452" })).toMatchObject({
      kind: "food",
      source_id: "13-1452",
    });
  });

  it("tidies whitespace in a name, and refuses a name longer than 200 characters instead of cutting it", () => {
    expect(food(normalise({ ...cheddar, "Food Name": " Cheese,  Cheddar,\taverage " })).name).toBe(
      "Cheese, Cheddar, average",
    );
    expect(food(normalise({ ...cheddar, "Food Name": "a".repeat(200) })).name).toHaveLength(200);
    for (const name of ["a".repeat(201), "a ".repeat(500)]) {
      expect(normalise({ ...cheddar, "Food Name": name })).toMatchObject({
        kind: "rejection",
        reason: "name_too_long",
      });
    }
  });

  it.each([
    ["impossible values", badSugars, "impossible_values", "sugars_above_carbohydrate"],
    ["an unparseable cell", badCell, "unparseable_value", 'Protein (g) is "9.4 g"'],
    ["no name", noName, "no_name", "The row has no Food Name"],
    ["no food code", noCode, "no_source_id", "The row has no Food Code"],
  ] as const)("rejects a row with %s", (_label, row, reason, detail) => {
    expect(normalise(row)).toMatchObject({ kind: "rejection", source: "cofid", reason, detail });
  });

  it("rejects a control character in the name or the food code", () => {
    expect(normalise({ ...cheddar, "Food Name": "Cheese,\u0000 Cheddar" })).toMatchObject({
      kind: "rejection",
      source_id: String(cheddar["Food Code"]),
      reason: "control_characters",
      detail: "name contains a control character",
    });
    // The code itself cannot be stored, so the rejection carries none.
    expect(normalise({ ...cheddar, "Food Code": "12-\u0001321" })).toMatchObject({
      kind: "rejection",
      source: "cofid",
      source_id: null,
      reason: "invalid_source_id",
    });
  });

  it("rejects an invalid number instead of storing a valid-looking value", () => {
    expect(normalise({ ...cheddar, "Salt (g)": "-0.1" })).toMatchObject({
      reason: "impossible_values",
      detail: "invalid_value:salt_g",
    });
  });

  it.each([
    ["kcal above 910", { "Energy (kcal)": 911, "Energy (kJ)": null }, "energy_kcal_above_910"],
    ["kJ above 3,800", { "Energy (kcal)": null, "Energy (kJ)": 3801 }, "energy_kj_above_3800"],
    ["kJ / kcal below 3.9", { "Energy (kcal)": 416, "Energy (kJ)": 1600 }, "energy_kj_kcal_ratio"],
    ["kJ / kcal above 4.4", { "Energy (kcal)": 416, "Energy (kJ)": 1840 }, "energy_kj_kcal_ratio"],
    ["kJ and kcal swapped", { "Energy (kcal)": 1725, "Energy (kJ)": 416 }, "energy_kcal_above_910"],
    ["kcal zero with kJ", { "Energy (kcal)": 0, "Energy (kJ)": 4 }, "energy_kj_kcal_ratio"],
    ["kJ zero with kcal", { "Energy (kcal)": 1, "Energy (kJ)": 0 }, "energy_kj_kcal_ratio"],
  ])("refuses implausible energy: %s", (_label, energy, detail) => {
    expect(normalise({ ...cheddar, ...energy })).toMatchObject({
      kind: "rejection",
      reason: "impossible_values",
      detail: expect.stringContaining(detail),
    });
  });

  it.each([
    ["the densest real food", { "Energy (kcal)": 900.5, "Energy (kJ)": 3702.125 }],
    ["both zero", { "Energy (kcal)": 0, "Energy (kJ)": 0 }],
    ["a ratio of exactly 4.0", { "Energy (kcal)": 0.5, "Energy (kJ)": 2 }],
    ["a ratio of 4.32", { "Energy (kcal)": 100, "Energy (kJ)": 432 }],
    ["0 kcal and 1 kJ, as 0.2 kcal rounds", { "Energy (kcal)": 0, "Energy (kJ)": 1 }],
    ["1 kcal and 5 kJ, as 1.2 kcal rounds", { "Energy (kcal)": 1, "Energy (kJ)": 5 }],
  ])("accepts plausible energy: %s", (_label, energy) => {
    expect(normalise({ ...cheddar, ...energy, "Fat (g)": 99.9, "Saturates (g)": 10 })).toMatchObject({
      kind: "food",
    });
  });

  it("keeps refusing a pair that no rounding explains", () => {
    for (const energy of [
      { "Energy (kcal)": 0, "Energy (kJ)": 4 },
      { "Energy (kcal)": 2, "Energy (kJ)": 20 },
      { "Energy (kcal)": 100, "Energy (kJ)": 100 },
    ]) {
      expect(normalise({ ...cheddar, ...energy }), JSON.stringify(energy)).toMatchObject({
        reason: "impossible_values",
        detail: "energy_kj_kcal_ratio",
      });
    }
  });

  it("holds a derived energy unit to the same maxima", () => {
    expect(normalise({ ...cheddar, "Energy (kcal)": 910, "Energy (kJ)": null })).toMatchObject({
      reason: "impossible_values",
      detail: "energy_kj_above_3800",
    });
    expect(normalise({ ...cheddar, "Energy (kcal)": null, "Energy (kJ)": 3800 })).toMatchObject({
      kind: "food",
      nutrients: { energy_kcal: 3800 / 4.184 },
    });
  });

  it("rejects a non-finite number", () => {
    expect(normalise({ ...cheddar, "Fat (g)": Number.NaN })).toMatchObject({
      reason: "unparseable_value",
    });
  });
});

// The three header rows as the 2021 sheet lays them out, before the first data row.
type Cell = string | number | null;
const NAMES: Cell[] = [
  "Food Code",
  "Food Name",
  "Description",
  "Group",
  "Previous",
  "Main data references",
  "Footnote",
  "Energy ",
  "Energy ",
  "Fat",
  "Saturates",
  "Carbohydrate",
  "Sugars",
  "Starch",
  "Fibre",
  "Protein",
  "Salt",
];
const UNITS: Cell[] = [
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  "(kJ)",
  "(kcal)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
];
const BASIS: Cell[] = [null, null, null, null, null, null, null, "per 100g"];

describe("cofidHeader", () => {
  it("names each column by its name and unit, so the two Energy columns differ", () => {
    expect(cofidHeader([BASIS, NAMES, UNITS])).toEqual({
      ok: true,
      value: [
        "Food Code",
        "Food Name",
        "Description",
        "Group",
        "Previous",
        "Main data references",
        "Footnote",
        "Energy (kJ)",
        "Energy (kcal)",
        "Fat (g)",
        "Saturates (g)",
        "Carbohydrate (g)",
        "Sugars (g)",
        "Starch (g)",
        "Fibre (g)",
        "Protein (g)",
        "Salt (g)",
      ],
    });
  });

  it("refuses per 100g anywhere but H1", () => {
    const movedToI1: Cell[] = [null, null, null, null, null, null, null, null, "per 100g"];
    expect(cofidHeader([movedToI1, NAMES, UNITS])).toMatchObject({
      ok: false,
      error: {
        code: "unexpected_layout",
        message: expect.stringContaining('Cell H1 is "", expected "per 100g".'),
      },
    });
    const alsoAtI1: Cell[] = [...BASIS, "per 100g"];
    expect(cofidHeader([alsoAtI1, NAMES, UNITS])).toMatchObject({
      ok: false,
      error: {
        code: "unexpected_layout",
        message: expect.stringContaining('Cell I1 is "per 100g", expected "".'),
      },
    });
  });

  it("gives the real layout a header the normaliser accepts", () => {
    const header = cofidHeader([BASIS, NAMES, UNITS]);
    expect(header.ok && createCofidNormaliser(header.value, "2021").ok).toBe(true);
  });

  const swap = (row: readonly Cell[], a: number, b: number) => {
    const copy = [...row];
    [copy[a], copy[b]] = [copy[b] as Cell, copy[a] as Cell];
    return copy;
  };
  const at = (row: readonly Cell[], index: number, value: Cell) =>
    row.map((cell, i) => (i === index ? value : cell));

  it.each([
    ["kJ and kcal units swapped", [BASIS, NAMES, swap(UNITS, 7, 8)], "H3"],
    ["Fat and Saturates names swapped", [BASIS, swap(NAMES, 9, 10), UNITS], "J2"],
    ["per 100g spelled differently", [at(BASIS, 7, "per 100 g"), NAMES, UNITS], "H1"],
    ["no per 100g row", [NAMES, UNITS, []], "A1"],
    ["a unit in an identifier column", [BASIS, NAMES, at(UNITS, 0, "(g)")], "A3"],
    ["an extra column after Salt", [BASIS, [...NAMES, "Water"], [...UNITS, "(g)"]], "R2"],
    ["a column missing", [BASIS, NAMES.slice(0, 16), UNITS.slice(0, 16)], "Q2"],
    ["no units row", [BASIS, NAMES, []], "H3"],
  ] as const)("refuses %s", (_label, rows, cell) => {
    const result = cofidHeader(rows);
    expect(result).toMatchObject({ ok: false, error: { code: "unexpected_layout" } });
    expect(!result.ok && result.error.message).toContain(`Cell ${cell} `);
  });
});

describe("createCofidNormaliser", () => {
  it("rejects a header with a renamed or missing column before any row", () => {
    const header = ["Food Code", "FoodName", "Energy (kcal)", "Saturated fat (g)"];
    const result = createCofidNormaliser(header, "2021");
    expect(result).toMatchObject({ ok: false, error: { code: "missing_columns" } });
    expect(!result.ok && result.error.code === "missing_columns" ? result.error.missing : []).toEqual([
      "Food Name",
      "Energy (kJ)",
      "Fat (g)",
      "Saturates (g)",
      "Carbohydrate (g)",
      "Sugars (g)",
      "Fibre (g)",
      "Protein (g)",
      "Salt (g)",
      "Starch (g)",
    ]);
  });

  it("reads rows through padded header cells instead of loading null nutrients", () => {
    const header = [...COFID_HEADER.map((column) => ` ${column} `), "Description"];
    const created = createCofidNormaliser(header, "2021");
    if (!created.ok) {
      throw new Error(created.error.message);
    }
    const padded = Object.fromEntries(
      Object.entries(cheddar).map(([column, value]) => [` ${column} `, value]),
    );
    const result = food(created.value(padded));
    expect(result.source_id).toBe("12-321");
    expect(result.nutrients).toMatchObject({ energy_kcal: 416, fat_g: 34.9, salt_g: 1.8 });
  });

  it.each(["Fat (g)", "Energy (kcal)", "Starch (g)", "Food Code"])(
    "rejects a header that names %s twice",
    (column) => {
      expect(createCofidNormaliser([...COFID_HEADER, ` ${column}`], "2021")).toMatchObject({
        ok: false,
        error: { code: "duplicate_columns", duplicates: [column] },
      });
    },
  );

  it("does not store starch", () => {
    const result = food(normalise({ ...cheddar, "Starch (g)": 12.5 }));
    expect(Object.keys(result.nutrients)).not.toContain("starch_g");
    expect(JSON.stringify(result)).not.toContain("Starch");
  });

  it("reads a long float tail as it is", () => {
    expect(food(normalise({ ...cheddar, "Energy (kJ)": 1725.0833333333333 })).nutrients.energy_kj).toBe(
      1725.0833333333333,
    );
  });

  it("treats a key missing from a row as a blank cell once the header is valid", () => {
    const { "Salt (g)": _salt, ...row } = cheddar;
    expect(food(normalise(row as CofidRow)).nutrients.salt_g).toBeNull();
  });

  it("uses the revision it was created with", () => {
    const later = createCofidNormaliser(COFID_HEADER, "2027");
    expect(later.ok && later.value(cheddar)).toMatchObject({ source_revision: "2027" });
  });
});

describe("trace values", () => {
  it.each(["Trace", "tr", "TR", "trace"])("rejects %j, accepting only Tr", (cell) => {
    expect(normalise({ ...cheddar, "Salt (g)": cell })).toMatchObject({
      kind: "rejection",
      reason: "unparseable_value",
    });
  });
});
