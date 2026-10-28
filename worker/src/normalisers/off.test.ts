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
    ["1 slice (40 g)", { grams: 40, ml: null }],
    ["6 x 330 ml", { grams: null, ml: 330 }],
    ["1 glass (250 ml / 258 g)", { grams: 258, ml: 250 }],
    ["2 L", { grams: null, ml: 2000 }],
    ["1.5kg", { grams: 1500, ml: null }],
    ["25 cl", { grams: null, ml: 250 }],
    ["2,5 l", { grams: null, ml: 2500 }],
    ["0.33 l", { grams: null, ml: 0.33 * 1000 }],
    ["1 large egg", { grams: null, ml: null }],
    ["0 g", { grams: null, ml: null }],
  ])("reads %j", (text, expected) => {
    expect(parseAmounts(text)).toEqual(expected);
  });
});
