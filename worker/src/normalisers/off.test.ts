import { describe, expect, it } from "vitest";
import {
  deltaBread,
  deltaCola,
  deltaCrisps,
  deltaFrance,
  deltaGravy,
  deltaImpossible,
  deltaNoCode,
  deltaNoName,
  parquetBeans,
  parquetMilk,
} from "./fixtures/off.ts";
import type { NormalisedFood, NormaliseResult } from "./food.ts";
import { normaliseOff, OFF_NORMALISER_VERSION, offRevision, parseAmounts } from "./off.ts";

function food(result: NormaliseResult): NormalisedFood {
  if (result.kind !== "food") {
    throw new Error(`Rejected: ${result.reason} ${result.detail}`);
  }
  return result;
}

describe("normaliseOff on delta records", () => {
  it("maps a complete product to the canonical shape", () => {
    expect(food(normaliseOff(deltaBread))).toEqual({
      kind: "food",
      source: "off",
      source_id: "5099349001102",
      source_revision: "001792800000.0000000027",
      normaliser_version: OFF_NORMALISER_VERSION,
      barcode: "5099349001102",
      name: "Brennans Wholemeal Bread",
      brand: "Brennans",
      basis: "mass",
      nutrients: {
        energy_kcal: 238,
        energy_kj: 1003,
        fat_g: 3.2,
        saturates_g: 0.6,
        carbohydrate_g: 38.1,
        sugars_g: 2.7,
        fibre_g: 7.5,
        protein_g: 11.4,
        salt_g: 0.9,
      },
      nutrient_meta: expect.objectContaining({
        energy_kj: {
          source_field: "energy-kj_100g",
          original_unit: "kJ",
          qualifier: null,
          preparation: "as_sold",
        },
        salt_g: { source_field: "salt_100g", original_unit: "g", qualifier: null, preparation: "as_sold" },
      }),
      preparation: "as_sold",
      in_scope: true,
      search_text: "brennans wholemeal bread brennans",
      servings: [{ key: "serving", label: "1 slice (40 g)", amount: 1, unit: "item", grams: 40, ml: null }],
      warnings: [],
    });
  });

  it("keeps declared values and derives only what is missing", () => {
    const crisps = food(normaliseOff(deltaCrisps));
    expect(crisps.nutrients.energy_kcal).toBe(527);
    expect(crisps.nutrients.energy_kj).toBe(527 * 4.184);
    expect(crisps.nutrients.salt_g).toBe(1.5);
    expect(crisps.nutrients.fibre_g).toBeNull();
    expect(crisps.nutrient_meta.energy_kj).toEqual({
      source_field: "energy-kcal_100g",
      original_unit: "kcal",
      qualifier: "derived",
      preparation: "as_sold",
    });
    expect(crisps.nutrient_meta.salt_g).toEqual({
      source_field: "sodium_100g",
      original_unit: "mg",
      qualifier: "derived",
      preparation: "as_sold",
    });
    expect(crisps.nutrient_meta.fibre_g).toBeUndefined();
  });

  it("does not store OFF's computed energy_100g as declared kJ", () => {
    expect(food(normaliseOff(deltaCrisps)).nutrient_meta.energy_kj?.qualifier).toBe("derived");
  });

  it("uses energy_100g as kJ when neither unit is declared", () => {
    const result = food(normaliseOff({ ...deltaCola, nutriments: { energy_100g: 418, proteins_100g: 1 } }));
    expect(result.nutrients.energy_kj).toBe(418);
    expect(result.nutrients.energy_kcal).toBe(418 / 4.184);
    expect(result.nutrient_meta.energy_kj?.source_field).toBe("energy_100g");
  });

  it("uses a volume basis for a product sold by volume", () => {
    const cola = food(normaliseOff(deltaCola));
    expect(cola.basis).toBe("volume");
    expect(cola.servings).toEqual([
      { key: "serving", label: "330 ml", amount: 330, unit: "ml", grams: null, ml: 330 },
    ]);
    expect(cola.nutrients.sugars_g).toBe(0);
  });

  it("flags a product with only prepared values", () => {
    const gravy = food(normaliseOff(deltaGravy));
    expect(gravy.preparation).toBe("prepared");
    expect(gravy.nutrients.energy_kcal).toBe(16);
    expect(gravy.nutrient_meta.salt_g).toEqual({
      source_field: "salt_prepared_100g",
      original_unit: "g",
      qualifier: null,
      preparation: "prepared",
    });
  });

  it("prefers as-sold values when both states are present", () => {
    const both = {
      ...deltaGravy,
      nutriments: { ...(deltaGravy.nutriments as Record<string, number>), "energy-kcal_100g": 340 },
    };
    const result = food(normaliseOff(both));
    expect(result.preparation).toBe("as_sold");
    expect(result.nutrients.energy_kcal).toBe(340);
    expect(result.nutrients.salt_g).toBeNull();
  });

  it("keeps a product outside the UK and Ireland, out of scope", () => {
    const spread = food(normaliseOff(deltaFrance));
    expect(spread.in_scope).toBe(false);
    expect(spread.search_text).toBe("pate a tartiner aux noisettes ferrero");
  });

  it("accepts a product with no nutrition data as all unknown", () => {
    const result = food(normaliseOff({ ...deltaNoName, product_name: "Plain flour" }));
    expect(Object.values(result.nutrients).every((value) => value === null)).toBe(true);
    expect(result.nutrient_meta).toEqual({});
  });

  it("reads numbers given as strings", () => {
    expect(food(normaliseOff(deltaCrisps)).source_revision).toBe(offRevision(1792650000, 9));
  });

  it("treats a missing rev as zero", () => {
    const { rev: _rev, ...noRev } = deltaBread;
    expect(food(normaliseOff(noRev)).source_revision).toBe("001792800000.0000000000");
  });
});

describe("normaliseOff on Parquet records", () => {
  it("prefers the English name from the localised list", () => {
    const beans = food(normaliseOff(parquetBeans));
    expect(beans.name).toBe("Baked Beans in Tomato Sauce");
    expect(beans.nutrients).toMatchObject({ energy_kcal: 79, energy_kj: 335, fibre_g: 3.7, saturates_g: 0 });
    expect(beans.servings).toEqual([
      { key: "serving", label: "1/2 can (207 g)", amount: 1, unit: "item", grams: 207, ml: null },
    ]);
  });

  it("falls back to the main name", () => {
    expect(food(normaliseOff(parquetMilk)).name).toBe("Avonmore Low Fat Milk");
  });

  it("reads a volume pack size and a serving that states both grams and millilitres", () => {
    const milk = food(normaliseOff(parquetMilk));
    expect(milk.basis).toBe("volume");
    expect(milk.servings[0]).toMatchObject({ grams: 258, ml: 250 });
    expect(milk.nutrients.fibre_g).toBeNull();
  });

  it("does not trust serving_quantity without a unit", () => {
    const result = food(normaliseOff({ ...parquetMilk, serving_size: "1 glass" }));
    expect(result.servings).toEqual([]);
  });
});

describe("normaliseOff rejections", () => {
  it.each([
    ["no barcode", deltaNoCode, "no_barcode"],
    ["a non-numeric barcode", { ...deltaBread, code: "ABC-123" }, "invalid_barcode"],
    ["no usable name", deltaNoName, "no_name"],
    ["a name with only punctuation", { ...deltaBread, product_name: "--", product_name_en: null }, "no_name"],
    ["no revision", { ...deltaBread, last_modified_t: null }, "no_revision"],
    ["impossible values", deltaImpossible, "impossible_values"],
    ["a negative value", { ...deltaBread, nutriments: { proteins_100g: -2 } }, "impossible_values"],
    ["negative sodium", { ...deltaBread, nutriments: { sodium_100g: -0.001 } }, "impossible_values"],
  ] as const)("rejects a record with %s", (_label, record, reason) => {
    expect(normaliseOff(record)).toMatchObject({ kind: "rejection", source: "off", reason });
  });

  it("explains which values are impossible", () => {
    expect(normaliseOff(deltaImpossible)).toMatchObject({
      source_id: "5098765432109",
      detail: "sugars_above_carbohydrate, fat_g_above_100g",
    });
  });

  it("survives fields of the wrong type", () => {
    const messy = {
      ...deltaBread,
      brands: 42,
      countries_tags: "en:ireland",
      nutriments: "none",
    } as unknown as typeof deltaBread;
    expect(food(normaliseOff(messy))).toMatchObject({ brand: null, in_scope: false, nutrient_meta: {} });
  });
});

describe("parseAmounts", () => {
  it.each([
    ["1 slice (40 g)", { grams: 40, ml: null, invalid: [] }],
    ["6 x 330 ml", { grams: null, ml: 330, invalid: [] }],
    ["1 glass (250 ml / 258 g)", { grams: 258, ml: 250, invalid: [] }],
    ["2 L", { grams: null, ml: 2000, invalid: [] }],
    ["1.5kg", { grams: 1500, ml: null, invalid: [] }],
    ["25 cl", { grams: null, ml: 250, invalid: [] }],
    ["2,5 l", { grams: null, ml: 2500, invalid: [] }],
    ["0.33 l", { grams: null, ml: 0.33 * 1000, invalid: [] }],
    [".5 g", { grams: 0.5, ml: null, invalid: [] }],
    ["1/2 g", { grams: 0.5, ml: null, invalid: [] }],
    ["1/2 can (207 g)", { grams: 207, ml: null, invalid: [] }],
    ["1 large egg", { grams: null, ml: null, invalid: [] }],
    ["30-40 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["0 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["-40 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["1/0 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["1,000 g", { grams: null, ml: null, invalid: ["grams"] }],
    [`${"9".repeat(310)} g`, { grams: null, ml: null, invalid: ["grams"] }],
    ["-40 g (40 g)", { grams: null, ml: null, invalid: ["grams"] }],
    ["1 1/2 g", { grams: 1.5, ml: null, invalid: [] }],
    ["2 x 1/2 l", { grams: null, ml: 500, invalid: [] }],
    ["30 - 40 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["30\u201340 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["30\u2014 40 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["\u22125 g", { grams: null, ml: null, invalid: ["grams"] }],
    ["1 bar (\u221235 g)", { grams: null, ml: null, invalid: ["grams"] }],
  ])("reads %j", (text, expected) => {
    expect(parseAmounts(text)).toEqual(expected);
  });
});

describe("parseAmounts whitelist", () => {
  it.each([
    "- 40 g",
    "\u2212 40 g",
    "30\u201540 g",
    "30\uff0d40 g",
    "30 \u2212 40 g",
    "1/2 - 3/4 g",
    "1 1/2 - 2 g",
    ".5 - 1 g",
    "1 234 g",
    "1\u00a0234 g",
    "1\u202f234 g",
    "1 234,5 g",
    "1.000 g",
    "40  g",
    "40 g or 50 g",
  ])("gives no amount for %j", (text) => {
    expect(parseAmounts(text)).toEqual({ grams: null, ml: null, invalid: ["grams"] });
  });

  it.each([
    ["250 ml (258 g)", { grams: 258, ml: 250, invalid: [] }],
    ["1.5kg", { grams: 1500, ml: null, invalid: [] }],
    ["6x330ml", { grams: null, ml: 330, invalid: [] }],
    ["1 slice (40g)", { grams: 40, ml: null, invalid: [] }],
    ["Wholegrain 500g", { grams: 500, ml: null, invalid: [] }],
    ["50 ml (prepared)", { grams: null, ml: 50, invalid: [] }],
    ["10 eggs", { grams: null, ml: null, invalid: [] }],
  ])("reads %j", (text, expected) => {
    expect(parseAmounts(text)).toEqual(expected);
  });

  it("keeps the valid dimension apart from an invalid one", () => {
    expect(parseAmounts("250 ml (1,000 g)")).toEqual({ grams: null, ml: 250, invalid: ["grams"] });
  });
});

describe("serving amounts", () => {
  const serving = (
    serving_size: string | null,
    serving_quantity?: string | number,
    serving_quantity_unit?: string,
  ) => normaliseOff({ ...deltaBread, serving_size, serving_quantity, serving_quantity_unit });

  it("never invents an amount from a negative, leading-dot, or fraction token", () => {
    expect(food(serving("-40 g", undefined, undefined))).toMatchObject({
      servings: [],
      warnings: [{ code: "serving_dropped" }],
    });
    for (const text of ["- 40 g", "1 234 g", "30\u201540 g", "250 ml (1,000 g)"]) {
      expect(food(serving(text, undefined, undefined))).toMatchObject({
        servings: [],
        warnings: [{ code: "serving_dropped", detail: expect.stringContaining("no single amount") }],
      });
    }
    expect(food(serving(".5 g", undefined, undefined)).servings[0]).toMatchObject({
      grams: 0.5,
      amount: 0.5,
      unit: "g",
    });
    expect(food(serving("1/2 g", undefined, undefined)).servings[0]).toMatchObject({ grams: 0.5 });
    expect(food(serving(`${"9".repeat(310)} g`, undefined, undefined)).servings).toEqual([]);
  });

  it("drops a serving whose text contradicts the structured quantity and keeps the product", () => {
    for (const [size, quantity] of [
      ["0 g", "40"],
      ["1 slice (45 g)", "40"],
      ["1 slice (40 g)", "-40"],
      ["1 slice (40 g)", "lots"],
    ] as const) {
      const result = food(serving(size, quantity, "g"));
      expect(result.servings).toEqual([]);
      expect(result.nutrients.energy_kcal).toBe(238);
      expect(result.warnings).toEqual([{ code: "serving_dropped", detail: expect.stringContaining(size) }]);
    }
  });

  it("has no warnings when the serving is consistent", () => {
    expect(food(normaliseOff(deltaBread)).warnings).toEqual([]);
  });

  it("accepts agreeing text and structured quantity", () => {
    expect(food(serving("1 slice (40 g)", "40.2", "g")).servings[0]).toMatchObject({ grams: 40.2 });
    expect(food(serving("1 slice", "40", "g")).servings[0]).toMatchObject({ grams: 40, label: "1 slice" });
  });
});

describe("revision bounds", () => {
  it.each([
    [999_999_999_999, 1, "999999999999.0000000001"],
    [1_792_800_000, 9_999_999_999, "001792800000.9999999999"],
    ["0001792800000", "27", "001792800000.0000000027"],
  ])("accepts last_modified_t %j and rev %j", (last_modified_t, rev, expected) => {
    expect(food(normaliseOff({ ...deltaBread, last_modified_t, rev })).source_revision).toBe(expected);
  });

  it.each([
    [1_000_000_000_000, 1],
    [1_792_800_000, 10_000_000_000],
    [2 ** 53 + 2, 1],
    ["1".repeat(30), 1],
    [1.5, 1],
    [-1, 1],
    [1_792_800_000, "x"],
  ])("rejects last_modified_t %j with rev %j", (last_modified_t, rev) => {
    expect(normaliseOff({ ...deltaBread, last_modified_t, rev })).toMatchObject({
      kind: "rejection",
      reason: "invalid_revision",
    });
  });

  it("orders revision text the same as the revisions", () => {
    const revisions: Array<[number, number]> = [
      [999_999_999_998, 9_999_999_999],
      [999_999_999_999, 0],
      [999_999_999_999, 1],
      [999_999_999_999, 9_999_999_999],
      [0, 0],
      [1_792_800_000, 27],
    ];
    const byNumber = [...revisions].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const byText = [...revisions].sort((a, b) => (offRevision(...a) < offRevision(...b) ? -1 : 1));
    expect(byText).toEqual(byNumber);
  });

  it("refuses to format an out-of-range revision", () => {
    expect(() => offRevision(1_000_000_000_000, 0)).toThrow(RangeError);
  });
});

describe("invalid nutrient values", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, "abc", {}])("rejects a supplied value of %j", (value) => {
    const record = {
      ...deltaBread,
      nutriments: { "energy-kcal_100g": 200, fat_100g: value },
    } as unknown as typeof deltaBread;
    expect(normaliseOff(record)).toMatchObject({
      kind: "rejection",
      reason: "unparseable_value",
      detail: "Invalid values for fat",
    });
  });

  it("rejects NaN in a Parquet nutriment", () => {
    expect(
      normaliseOff({ ...parquetBeans, nutriments: [{ name: "fat", "100g": Number.NaN, unit: "g" }] }),
    ).toMatchObject({ kind: "rejection", reason: "unparseable_value" });
  });

  it.each([null, ""])("treats %j as absent", (value) => {
    const record = {
      ...deltaBread,
      nutriments: { "energy-kcal_100g": 200, fat_100g: value },
    } as unknown as typeof deltaBread;
    expect(food(normaliseOff(record)).nutrients.fat_g).toBeNull();
  });

  it("reports invalid sodium even when salt is declared", () => {
    expect(normaliseOff({ ...deltaBread, nutriments: { salt_100g: 1, sodium_100g: -0.4 } })).toMatchObject({
      kind: "rejection",
      reason: "impossible_values",
      detail: "invalid_value:sodium_mg",
    });
  });
});

describe("prepared nutrition", () => {
  it("takes the basis from the prepared serving, not the dry pack", () => {
    const gravy = food(normaliseOff(deltaGravy));
    expect(gravy.basis).toBe("volume");
    expect(gravy.servings[0]).toMatchObject({ ml: 50, grams: null });
  });

  it("rejects prepared values when the basis cannot be established", () => {
    for (const serving_size of [null, "1 portion", "50 ml (52 g)"]) {
      expect(normaliseOff({ ...deltaGravy, serving_size })).toMatchObject({
        kind: "rejection",
        reason: "unknown_basis",
      });
    }
  });

  it("reads prepared values from a Parquet record", () => {
    const record = {
      ...parquetBeans,
      serving_size: "1 bowl (250 g)",
      nutriments: [
        { name: "energy-kcal", prepared_100g: 62, prepared_unit: "kcal" },
        { name: "proteins", prepared_100g: 2.1, prepared_unit: "g" },
      ],
    };
    const result = food(normaliseOff(record));
    expect(result).toMatchObject({ preparation: "prepared", basis: "mass" });
    expect(result.nutrients).toMatchObject({ energy_kcal: 62, protein_g: 2.1 });
    expect(result.nutrient_meta.energy_kcal).toEqual({
      source_field: "energy-kcal_prepared_100g",
      original_unit: "kcal",
      qualifier: null,
      preparation: "prepared",
    });
  });
});

describe("scope", () => {
  it("is out of scope with empty or missing country tags", () => {
    expect(food(normaliseOff({ ...deltaBread, countries_tags: [] })).in_scope).toBe(false);
    expect(food(normaliseOff({ ...deltaBread, countries_tags: null })).in_scope).toBe(false);
  });
});
