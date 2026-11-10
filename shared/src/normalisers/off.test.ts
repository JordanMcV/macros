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
  deltaOatsSchema1004,
  deltaSmoothieSchema1004,
  parquetBeans,
  parquetMilk,
} from "./fixtures/off.ts";
import type { NormalisedFood, NormaliseResult } from "./food.ts";
import { normaliseOff, OFF_NORMALISER_VERSION, offRevision } from "./off.ts";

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

  it("decodes HTML character references in the name, brand, and serving label", () => {
    const result = food(
      normaliseOff({
        ...deltaBread,
        product_name_en: null,
        product_name: "Cheese &amp; Onion &#8211; &quot;Big&quot; &#x27;Bag&#X27;",
        brands: "M&amp;S, Other",
        serving_size: "1 bag &lt;25 g&gt;",
        serving_quantity: 25,
        serving_quantity_unit: "g",
      }),
    );
    expect(result.name).toBe("Cheese & Onion \u2013 \"Big\" 'Bag'");
    expect(result.brand).toBe("M&S");
    expect(result.search_text).toBe("cheese onion big bag m s");
    expect(result.servings[0]?.label).toBe("1 bag <25 g>");
  });

  it("decodes references once, and leaves control, surrogate, and unknown references as written", () => {
    const name = (product_name: string) =>
      food(normaliseOff({ ...deltaBread, product_name_en: null, product_name })).name;
    expect(name("Fish &amp;amp; Chips")).toBe("Fish &amp; Chips");
    expect(name("Bread &#1; &#xD800; &#1114112; &copy;")).toBe("Bread &#1; &#xD800; &#1114112; &copy;");
    expect(name("Bread&nbsp;&nbsp;Roll")).toBe("Bread Roll");
  });

  it("decodes the brands list before taking the first brand", () => {
    expect(food(normaliseOff({ ...deltaBread, brands: "Acme&#44; Other" })).brand).toBe("Acme");
  });

  it("reads numbers given as strings", () => {
    expect(food(normaliseOff(deltaCrisps)).source_revision).toBe(offRevision(1792650000, 9));
  });

  it("treats a missing rev as zero", () => {
    const { rev: _rev, ...noRev } = deltaBread;
    expect(food(normaliseOff(noRev)).source_revision).toBe("001792800000.0000000000");
  });
});

describe("normaliseOff on product schema 1004 (nutrition sets)", () => {
  it("reads label values from the aggregated set and derives the rest", () => {
    const result = food(normaliseOff(deltaOatsSchema1004));
    expect(result).toMatchObject({
      normaliser_version: OFF_NORMALISER_VERSION,
      basis: "mass",
      preparation: "as_sold",
      nutrients: {
        energy_kcal: 374,
        fat_g: 8,
        saturates_g: 1.5,
        carbohydrate_g: 60,
        // OFF's estimate from ingredients is not a declared value.
        sugars_g: null,
        fibre_g: 9,
        protein_g: 11,
        salt_g: 0.02,
      },
    });
    // kJ was computed by OFF, and salt from sodium: both are derived here, and marked so.
    expect(result.nutrients.energy_kj).toBeCloseTo(1565, 0);
    expect(result.nutrient_meta.energy_kj?.qualifier).toBe("derived");
    expect(result.nutrient_meta.salt_g).toMatchObject({
      source_field: "nutrition.aggregated_set.sodium",
      qualifier: "derived",
    });
    expect(result.nutrient_meta.fat_g).toEqual({
      source_field: "nutrition.aggregated_set.fat",
      original_unit: "g",
      qualifier: null,
      preparation: "as_sold",
    });
  });

  it("takes a volume basis from values OFF scaled from a serving to 100 ml", () => {
    expect(food(normaliseOff(deltaSmoothieSchema1004))).toMatchObject({
      basis: "volume",
      nutrients: { energy_kcal: 60, sugars_g: 12, carbohydrate_g: 13 },
      in_scope: true,
    });
  });

  it("reads prepared values with the basis of their set", () => {
    const prepared = structuredClone(deltaSmoothieSchema1004);
    if (prepared.nutrition?.aggregated_set) {
      prepared.nutrition.aggregated_set.preparation = "prepared";
      prepared.nutrition.aggregated_set.per = "100g";
    }
    const input = prepared.nutrition?.input_sets?.[0];
    if (input) {
      input.preparation = "prepared";
    }
    expect(food(normaliseOff(prepared))).toMatchObject({ basis: "mass", preparation: "prepared" });
  });

  it("rejects a set that is not per 100 g or 100 ml", () => {
    const perServing = structuredClone(deltaSmoothieSchema1004);
    if (perServing.nutrition?.aggregated_set) {
      perServing.nutrition.aggregated_set.per = "serving";
    }
    expect(normaliseOff(perServing)).toMatchObject({ kind: "rejection", reason: "unknown_basis" });
  });

  it("rejects a value in a unit it does not know", () => {
    const odd = structuredClone(deltaSmoothieSchema1004);
    const sugars = odd.nutrition?.aggregated_set?.nutrients?.sugars;
    if (sugars) {
      sugars.unit = "oz";
    }
    expect(normaliseOff(odd)).toMatchObject({
      kind: "rejection",
      reason: "unparseable_value",
      detail: "Invalid values for sugars",
    });
  });

  it("falls back to nutriments when the aggregated set has only estimates", () => {
    const estimated = {
      ...deltaBread,
      nutrition: {
        input_sets: [
          { source: "estimate", per: "100g", preparation: "as_sold", nutrients: { sugars: { value: 1 } } },
        ],
        aggregated_set: {
          per: "100g",
          preparation: "as_sold",
          nutrients: { sugars: { unit: "g", value: 1, source: "estimate", source_index: 0 } },
        },
      },
    };
    expect(food(normaliseOff(estimated)).nutrients).toMatchObject({ energy_kcal: 238, sugars_g: 2.7 });
  });

  it("stores no nutrients, not zeros, when the sets and nutriments are empty", () => {
    const empty = {
      ...deltaOatsSchema1004,
      nutriments: {},
      nutrition: { input_sets: [], aggregated_set: { per: "100g", preparation: "as_sold", nutrients: {} } },
    };
    const result = food(normaliseOff(empty));
    expect(Object.values(result.nutrients).every((value) => value === null)).toBe(true);
    expect(result.nutrient_meta).toEqual({});
  });

  it("stores no nutrients when OFF has only its own estimate", () => {
    const estimated = {
      ...deltaOatsSchema1004,
      nutrition: {
        input_sets: [
          { source: "estimate", per: "100g", preparation: "as_sold", nutrients: { sugars: { value: 1 } } },
        ],
        aggregated_set: {
          per: "100g",
          preparation: "as_sold",
          nutrients: { sugars: { unit: "g", value: 1, source: "estimate", source_index: 0 } },
        },
      },
    };
    expect(Object.values(food(normaliseOff(estimated)).nutrients).every((value) => value === null)).toBe(
      true,
    );
  });

  it("rejects label values it cannot read, rather than storing none", () => {
    const unreadable = structuredClone(deltaOatsSchema1004);
    if (unreadable.nutrition) {
      unreadable.nutrition.aggregated_set = null;
    }
    expect(normaliseOff(unreadable)).toMatchObject({
      kind: "rejection",
      reason: "unparseable_value",
      detail: expect.stringMatching(
        /^The record has label values this normaliser cannot read: energy-kcal\/energy-kj\/energy, fat, /,
      ),
    });
  });

  it("counts a value only when the input set it names is the label's, in the set's preparation", () => {
    const misattributed = structuredClone(deltaOatsSchema1004);
    const sets = misattributed.nutrition?.input_sets ?? [];
    const aggregated = misattributed.nutrition?.aggregated_set?.nutrients ?? {};
    // Claims the label, but points at OFF's estimate.
    const estimate = sets[1]?.nutrients ?? {};
    estimate.fat = { value: 99 };
    aggregated.fat = { unit: "g", value: 99, source: "packaging", source_index: 1 };
    // Points at a prepared set while the aggregate is as sold.
    sets.push({
      source: "packaging",
      preparation: "prepared",
      per: "100g",
      nutrients: { "saturated-fat": { value: 0.1 } },
    });
    aggregated["saturated-fat"] = { unit: "g", value: 0.1, source: "packaging", source_index: 2 };
    // Neither is counted, so the label's own fat and saturates go unread, and the record is refused.
    expect(normaliseOff(misattributed)).toMatchObject({
      kind: "rejection",
      detail: "The record has label values this normaliser cannot read: fat, saturated-fat",
    });
  });

  it("rejects a record when any one label value cannot be read", () => {
    const partly = structuredClone(deltaOatsSchema1004);
    const aggregated = partly.nutrition?.aggregated_set?.nutrients;
    if (aggregated) {
      delete aggregated.fat;
    }
    expect(normaliseOff(partly)).toMatchObject({
      kind: "rejection",
      reason: "unparseable_value",
      detail: "The record has label values this normaliser cannot read: fat",
    });
  });

  it("accepts a label energy or salt read through another field of its group", () => {
    const viaKj = structuredClone(deltaOatsSchema1004);
    const aggregated = viaKj.nutrition?.aggregated_set?.nutrients;
    if (aggregated) {
      // The label's kcal reaches the aggregate only as kJ, and its sodium only as salt.
      delete aggregated["energy-kcal"];
      aggregated.salt = { unit: "g", value: 0.02, source: "packaging", source_index: 0 };
      delete aggregated.sodium;
    }
    const input = viaKj.nutrition?.input_sets?.[0]?.nutrients;
    if (input) {
      input["energy-kj"] = { unit: "kJ", value: 1565 };
      input.salt = { unit: "g", value: 0.02 };
    }
    expect(normaliseOff(viaKj)).toMatchObject({ kind: "food", nutrients: { energy_kj: 1565, salt_g: 0.02 } });
  });

  it("does not count a value OFF only computed", () => {
    const computedOnly = structuredClone(deltaSmoothieSchema1004);
    const input = computedOnly.nutrition?.input_sets?.[0]?.nutrients;
    if (input) {
      input.sugars = { unit: "g", value_computed: 30 };
    }
    expect(food(normaliseOff(computedOnly)).nutrients.sugars_g).toBeNull();
  });
});

describe("normaliseOff on Parquet records", () => {
  it("prefers the English name from the localised list", () => {
    const beans = food(normaliseOff(parquetBeans));
    expect(beans.name).toBe("Baked Beans in Tomato Sauce");
    expect(beans.nutrients).toMatchObject({ energy_kcal: 79, energy_kj: 335, fibre_g: 3.7, saturates_g: 0 });
    // The Parquet export has serving_quantity but no unit: grams on a mass basis.
    expect(beans.servings).toEqual([
      { key: "serving", label: "1/2 can (207 g)", amount: 1, unit: "item", grams: 207, ml: null },
    ]);
    expect(beans.warnings).toEqual([]);
  });

  it("falls back to the main name", () => {
    expect(food(normaliseOff(parquetMilk)).name).toBe("Avonmore Low Fat Milk");
  });

  it("reads a volume pack size from the unit word", () => {
    const milk = food(normaliseOff(parquetMilk));
    expect(milk.basis).toBe("volume");
    // A unitless quantity on a volume basis may be millilitres stored as grams, so it is dropped.
    expect(milk.servings).toEqual([]);
    expect(milk.warnings).toEqual([
      { code: "serving_dropped", reason: "unitless_volume", detail: expect.any(String) },
    ]);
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

  it.each([
    ["name", { product_name: "Brennans\u0000 Bread", product_name_en: null }, "name"],
    ["brand", { brands: "Bren\u0007nans" }, "brand"],
    ["serving label", { serving_size: "1 slice\u001b[31m (40 g)" }, "servings[0].label"],
    [
      "nutrient unit",
      { nutriments: { "energy-kcal_100g": 238, "energy-kcal_unit": "kcal\u007f" } },
      "declared_meta.energy_kcal.original_unit",
    ],
  ] as const)("rejects a control character in the %s", (_label, change, field) => {
    expect(normaliseOff({ ...deltaBread, ...change })).toEqual({
      kind: "rejection",
      source: "off",
      source_id: "5099349001102",
      reason: "control_characters",
      detail: `${field} contains a control character`,
    });
  });

  it("turns tabs and line breaks in text into spaces", () => {
    const result = food(
      normaliseOff({
        ...deltaBread,
        product_name: "Brennans\tWholemeal\r\nBread",
        product_name_en: null,
        brands: "Brennans\n",
        serving_size: "1 slice\t(40 g)",
      }),
    );
    expect(result).toMatchObject({ name: "Brennans Wholemeal Bread", brand: "Brennans" });
    expect(result.servings[0]?.label).toBe("1 slice (40 g)");
  });

  it("makes text well formed, replacing a lone surrogate", () => {
    const result = food(
      normaliseOff({ ...deltaBread, product_name: "Brennans\ud800 Bread", product_name_en: null }),
    );
    expect(result.name).toBe("Brennans\ufffd Bread");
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

describe("servings", () => {
  const serving = (
    serving_size: string | null,
    serving_quantity?: string | number,
    serving_quantity_unit?: string,
  ) => normaliseOff({ ...deltaBread, serving_size, serving_quantity, serving_quantity_unit });

  const awkward = [
    "1e3 g",
    "1'234 g",
    "- 1\u20442 g",
    "\u0664\u0660 g",
    "\uff14\uff10 g",
    "40g (\uff15g)",
    "-40 g",
    "1 234 g",
    "30-40 g",
  ];

  it.each(awkward)("never reads an amount from the text %j", (text) => {
    expect(food(serving(text)).servings).toEqual([]);
    expect(food(serving(text, "40", "g")).servings).toEqual([
      { key: "serving", label: text, amount: 1, unit: "item", grams: 40, ml: null },
    ]);
  });

  it("accepts a product with only serving text, with no serving", () => {
    expect(food(serving("1 slice (40 g)"))).toMatchObject({ servings: [], warnings: [] });
    expect(food(serving("1 slice (40 g)")).nutrients.energy_kcal).toBe(238);
  });

  it("takes a unitless quantity as grams on a mass basis", () => {
    expect(food(serving("1 slice (40 g)", "40")).servings).toEqual([
      { key: "serving", label: "1 slice (40 g)", amount: 1, unit: "item", grams: 40, ml: null },
    ]);
  });

  it("drops a unitless quantity on a volume basis, but keeps one with a stated unit", () => {
    const cola = (serving_quantity_unit: string | undefined) =>
      food(normaliseOff({ ...deltaCola, serving_quantity: "330", serving_quantity_unit }));
    expect(cola(undefined)).toMatchObject({
      servings: [],
      warnings: [{ code: "serving_dropped", reason: "unitless_volume" }],
    });
    expect(cola("ml").servings[0]).toMatchObject({ ml: 330, grams: null });
    expect(cola("g").servings[0]).toMatchObject({ grams: 330, ml: null });
  });

  it("gives no serving for a unit other than g or ml", () => {
    expect(food(serving("1 cup", "8", "oz")).servings).toEqual([]);
  });

  it("uses the quantity as the label when there is no text, and counts a plain label in its unit", () => {
    expect(food(serving(null, "40", "g")).servings).toEqual([
      { key: "serving", label: "40 g", amount: 40, unit: "g", grams: 40, ml: null },
    ]);
    expect(food(serving("330ML", "330", "ml")).servings[0]).toMatchObject({ amount: 330, unit: "ml" });
  });

  it.each(["-40", "0", "lots", Number.NaN])(
    "drops the serving with a warning for the quantity %j",
    (quantity) => {
      expect(food(serving("1 slice", quantity, "g"))).toMatchObject({
        servings: [],
        warnings: [
          {
            code: "serving_dropped",
            reason: "invalid_quantity",
            detail: expect.stringContaining("serving_quantity"),
          },
        ],
      });
    },
  );

  it("bounds the label and handles very long text quickly", () => {
    const huge = `${"9".repeat(500_000)} g ${" ".repeat(500_000)}`;
    const started = performance.now();
    const result = food(serving(huge, "40", "g"));
    expect(performance.now() - started).toBeLessThan(200);
    expect(result.servings[0]?.label.length).toBeLessThanOrEqual(100);
    expect(food(normaliseOff({ ...deltaBread, quantity: huge, product_quantity_unit: null })).basis).toBe(
      "mass",
    );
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
    expect(gravy.servings).toEqual([]);
    expect(
      food(
        normaliseOff({
          ...deltaGravy,
          serving_size: "1 mug",
          serving_quantity: "250",
          serving_quantity_unit: "ml",
        }),
      ),
    ).toMatchObject({ basis: "volume", servings: [{ label: "1 mug", ml: 250, grams: null }] });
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
