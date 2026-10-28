import { describe, expect, it } from "vitest";
import { COFID_NORMALISER_VERSION, normaliseCofid } from "./cofid.ts";
import { apple, badCell, badSugars, cheddar, noCode, noName, oats, water } from "./fixtures/cofid.ts";
import type { NormalisedFood, NormaliseResult } from "./food.ts";

function food(result: NormaliseResult): NormalisedFood {
  if (result.kind !== "food") {
    throw new Error(`Rejected: ${result.reason} ${result.detail}`);
  }
  return result;
}

describe("normaliseCofid", () => {
  it("maps a complete row to the canonical shape", () => {
    expect(food(normaliseCofid(cheddar, "2021"))).toEqual({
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
          source_field: "Energy_KCAL",
          original_unit: "kcal",
          qualifier: null,
          preparation: "as_sold",
        },
        salt_g: { source_field: "Salt", original_unit: "g", qualifier: null, preparation: "as_sold" },
      }),
      preparation: "as_sold",
      in_scope: true,
      search_text: "cheese cheddar average",
      servings: [],
    });
  });

  it("reads numbers given as text", () => {
    expect(food(normaliseCofid(oats, "2021")).nutrients).toMatchObject({ energy_kcal: 375, fibre_g: 9 });
  });

  it("stores Tr as 0 with the trace qualifier", () => {
    const result = food(normaliseCofid(oats, "2021"));
    expect(result.nutrients.salt_g).toBe(0);
    expect(result.nutrient_meta.salt_g?.qualifier).toBe("trace");
    expect(food(normaliseCofid(water, "2021")).nutrient_meta.salt_g?.qualifier).toBe("trace");
  });

  it("keeps a measured zero apart from a trace", () => {
    const result = food(normaliseCofid(water, "2021"));
    expect(result.nutrients.fat_g).toBe(0);
    expect(result.nutrient_meta.fat_g?.qualifier).toBeNull();
  });

  it("treats N and blanks as unknown", () => {
    const result = food(normaliseCofid(apple, "2021"));
    expect(result.nutrients.saturates_g).toBeNull();
    expect(result.nutrients.salt_g).toBeNull();
    expect(result.nutrient_meta.saturates_g).toBeUndefined();
  });

  it("derives a missing kJ value from kcal", () => {
    const result = food(normaliseCofid(apple, "2021"));
    expect(result.nutrients.energy_kj).toBe(51 * 4.184);
    expect(result.nutrient_meta.energy_kj).toEqual({
      source_field: "Energy_KCAL",
      original_unit: "kcal",
      qualifier: "derived",
      preparation: "as_sold",
    });
  });

  it("accepts a numeric food code", () => {
    expect(normaliseCofid({ ...cheddar, FoodCode: 12321 }, "2021")).toMatchObject({ source_id: "12321" });
  });

  it.each([
    ["impossible values", badSugars, "impossible_values", "sugars_above_carbohydrate"],
    ["an unparseable cell", badCell, "unparseable_value", 'Protein is "9.4 g"'],
    ["no name", noName, "no_name", "The row has no FoodName"],
    ["no food code", noCode, "no_source_id", "The row has no FoodCode"],
  ] as const)("rejects a row with %s", (_label, row, reason, detail) => {
    expect(normaliseCofid(row, "2021")).toMatchObject({ kind: "rejection", source: "cofid", reason, detail });
  });

  it("rejects an invalid number instead of storing a valid-looking value", () => {
    expect(normaliseCofid({ ...cheddar, Salt: "-0.1" }, "2021")).toMatchObject({
      reason: "impossible_values",
      detail: "invalid_value",
    });
  });

  it("rejects a non-finite number", () => {
    expect(normaliseCofid({ ...cheddar, Fat: Number.NaN }, "2021")).toMatchObject({
      reason: "unparseable_value",
    });
  });
});
