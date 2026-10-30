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

  it("accepts a numeric food code", () => {
    expect(normalise({ ...cheddar, "Food Code": 12321 })).toMatchObject({ source_id: "12321" });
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
    expect(normalise({ ...cheddar, "Food Code": "12-\u0001321" })).toEqual({
      kind: "rejection",
      source: "cofid",
      source_id: null,
      reason: "control_characters",
      detail: "Food Code contains a control character",
    });
  });

  it("rejects an invalid number instead of storing a valid-looking value", () => {
    expect(normalise({ ...cheddar, "Salt (g)": "-0.1" })).toMatchObject({
      reason: "impossible_values",
      detail: "invalid_value:salt_g",
    });
  });

  it("rejects a non-finite number", () => {
    expect(normalise({ ...cheddar, "Fat (g)": Number.NaN })).toMatchObject({
      reason: "unparseable_value",
    });
  });
});

// The three header rows as the 2021 sheet lays them out, before the first data row.
const NAMES = [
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
const UNITS = [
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
const BASIS = [null, null, null, null, null, null, null, "per 100g"];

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

  it("refuses a sheet without the per 100g row", () => {
    expect(cofidHeader([NAMES, UNITS, []])).toMatchObject({ ok: false, error: { code: "not_per_100g" } });
  });

  it("gives the real layout a header the normaliser accepts", () => {
    const header = cofidHeader([BASIS, NAMES, UNITS]);
    expect(header.ok && createCofidNormaliser(header.value, "2021").ok).toBe(true);
  });

  it("leaves both Energy columns unmatched when the units row is missing", () => {
    const header = cofidHeader([BASIS, NAMES, []]);
    const created = header.ok ? createCofidNormaliser(header.value, "2021") : header;
    expect(created).toMatchObject({ ok: false, error: { code: "missing_columns" } });
    expect(!created.ok && created.error.code === "missing_columns" ? created.error.missing : []).toEqual(
      expect.arrayContaining(["Energy (kcal)", "Energy (kJ)", "Fat (g)", "Starch (g)"]),
    );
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
