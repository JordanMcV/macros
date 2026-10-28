import { describe, expect, it } from "vitest";
import { cleanText, type FoodDraft, finishFood, type NutrientMeta } from "./food.ts";

const meta = (source_field: string, original_unit: string): NutrientMeta => ({
  source_field,
  original_unit,
  qualifier: null,
  preparation: "as_sold",
});

const draft: FoodDraft = {
  source: "cofid",
  source_id: "11-001",
  source_revision: "2021",
  normaliser_version: 1,
  barcode: null,
  name: "Honey",
  brand: null,
  basis: "mass",
  preparation: "as_sold",
  in_scope: true,
  servings: [],
  warnings: [],
  declared: { energy_kcal: 288, carbohydrate_g: 76.4, sugars_g: 76.4 },
  declared_meta: { energy_kcal: meta("Energy_KCAL", "kcal"), carbohydrate_g: meta("Carbohydrate", "g") },
};

describe("finishFood", () => {
  it("derives missing energy and marks the derived value with its origin", () => {
    const result = finishFood(draft);
    expect(result).toMatchObject({
      kind: "food",
      nutrients: { energy_kcal: 288, energy_kj: 288 * 4.184 },
      nutrient_meta: {
        energy_kcal: meta("Energy_KCAL", "kcal"),
        energy_kj: { ...meta("Energy_KCAL", "kcal"), qualifier: "derived" },
      },
      search_text: "honey",
    });
  });

  it("omits metadata for unknown nutrients and for declared values without metadata", () => {
    const result = finishFood(draft);
    expect(result.kind === "food" && Object.keys(result.nutrient_meta).sort()).toEqual([
      "carbohydrate_g",
      "energy_kcal",
      "energy_kj",
    ]);
  });

  it("rejects a gram nutrient above 100 g on a mass basis", () => {
    expect(finishFood({ ...draft, declared: { sugars_g: 140, carbohydrate_g: 140 } })).toMatchObject({
      kind: "rejection",
      reason: "impossible_values",
      detail: "carbohydrate_g_above_100g, sugars_g_above_100g",
    });
  });

  it("allows more than 100 g per 100 ml on a volume basis", () => {
    expect(
      finishFood({ ...draft, basis: "volume", declared: { sugars_g: 110, carbohydrate_g: 110 } }),
    ).toMatchObject({ kind: "food" });
  });

  it("allows 100 g within the tolerance", () => {
    expect(finishFood({ ...draft, declared: { fat_g: 100.4 } })).toMatchObject({ kind: "food" });
  });

  it("rejects a name without letters or digits, even with a brand", () => {
    expect(finishFood({ ...draft, name: "***", brand: "Acme" })).toMatchObject({
      kind: "rejection",
      reason: "no_name",
    });
  });

  it("adds the brand to the search text", () => {
    expect(finishFood({ ...draft, name: "Clear Honey", brand: "Rowse" })).toMatchObject({
      search_text: "clear honey rowse",
    });
  });
});

describe("cleanText", () => {
  it.each([
    ["  Baked   Beans\n", "Baked Beans"],
    ["   ", null],
    [42, null],
    [null, null],
  ])("cleans %j", (value, expected) => {
    expect(cleanText(value)).toBe(expected);
  });
});
