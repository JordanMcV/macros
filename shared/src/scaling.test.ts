import { describe, expect, it } from "vitest";
import { type Nutrients, unknownNutrients } from "./nutrients.ts";
import type { Serving } from "./quantity.ts";
import { type BasisSnapshot, consumedFromSnapshot, scaleNutrients } from "./scaling.ts";

const oatsPer100: Nutrients = {
  energy_kcal: 374,
  energy_kj: 1582,
  fat_g: 8,
  saturates_g: 1.5,
  carbohydrate_g: 60,
  sugars_g: 1.1,
  fibre_g: 9,
  protein_g: 11,
  salt_g: 0.01,
};

describe("scaleNutrients", () => {
  it("scales per-100 values to the consumed amount", () => {
    expect(scaleNutrients(oatsPer100, 50)).toEqual({
      energy_kcal: 187,
      energy_kj: 791,
      fat_g: 4,
      saturates_g: 0.8,
      carbohydrate_g: 30,
      sugars_g: 0.6,
      fibre_g: 4.5,
      protein_g: 5.5,
      salt_g: 0.01,
    });
  });

  it("applies the rounding rule per nutrient", () => {
    const result = scaleNutrients(
      { ...unknownNutrients(), energy_kcal: 47, salt_g: 0.1, protein_g: 3.4 },
      33.3,
    );
    expect(result.energy_kcal).toBe(16);
    expect(result.salt_g).toBe(0.03);
    expect(result.protein_g).toBe(1.1);
  });

  it("keeps unknowns unknown and zeros zero", () => {
    const result = scaleNutrients({ ...unknownNutrients(), fibre_g: 0 }, 250);
    expect(result.fibre_g).toBe(0);
    expect(result.protein_g).toBeNull();
  });
});

describe("consumedFromSnapshot", () => {
  const snapshot: BasisSnapshot = { basis: "mass", per_100: oatsPer100 };
  const servings: Serving[] = [{ id: "s_40", grams: 40, ml: null }];

  it("returns the resolved amount and the consumed nutrients", () => {
    const result = consumedFromSnapshot(snapshot, servings, { serving_id: "s_40", count: 2 });
    expect(result).toMatchObject({
      ok: true,
      value: {
        amount: { basis: "mass", amount: 80, via: "serving", serving_id: "s_40" },
        nutrients: { energy_kcal: 299, protein_g: 8.8 },
      },
    });
  });

  it("rescales an edited entry from its own snapshot, not the current food", () => {
    const entrySnapshot: BasisSnapshot = { basis: "mass", per_100: { ...oatsPer100, energy_kcal: 360 } };
    const result = consumedFromSnapshot(entrySnapshot, servings, { grams: 100 });
    expect(result).toMatchObject({ ok: true, value: { nutrients: { energy_kcal: 360 } } });
  });

  it("returns the quantity rejection unchanged", () => {
    expect(consumedFromSnapshot(snapshot, servings, { millilitres: 100 })).toMatchObject({
      ok: false,
      error: { code: "no_conversion" },
    });
  });

  it("uses the snapshot basis for a volume food", () => {
    const cola: BasisSnapshot = { basis: "volume", per_100: { ...unknownNutrients(), energy_kcal: 0.3 } };
    const result = consumedFromSnapshot(cola, [{ id: "can", grams: null, ml: 330 }], {
      serving_id: "can",
      count: 1,
    });
    expect(result).toMatchObject({
      ok: true,
      value: { amount: { amount: 330 }, nutrients: { energy_kcal: 1 } },
    });
  });
});
