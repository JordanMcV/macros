import { describe, expect, it } from "vitest";
import { deriveNutrients, type Nutrients, unknownNutrients } from "./nutrients.ts";
import type { Serving } from "./quantity.ts";
import { roundNutrients } from "./rounding.ts";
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
    expect(roundNutrients(scaleNutrients(oatsPer100, 50))).toEqual({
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

  it("keeps full precision", () => {
    const result = scaleNutrients({ ...unknownNutrients(), energy_kcal: 47, salt_g: 0.1 }, 33.3);
    expect(result.energy_kcal).toBeCloseTo(15.651, 10);
    expect(result.salt_g).toBeCloseTo(0.0333, 10);
  });

  it("keeps unknowns unknown and zeros zero", () => {
    const result = scaleNutrients({ ...unknownNutrients(), fibre_g: 0 }, 250);
    expect(result.fibre_g).toBe(0);
    expect(result.protein_g).toBeNull();
  });

  it("does not lose small derived values before scaling", () => {
    const per100 = deriveNutrients({ energy_kj: 2, sodium_mg: 1 }).values;
    const consumed = scaleNutrients(per100, 500);
    expect(consumed.energy_kcal).toBeCloseTo(2.39, 2);
    expect(consumed.salt_g).toBeCloseTo(0.0125, 10);
    expect(roundNutrients(consumed)).toMatchObject({ energy_kcal: 2, energy_kj: 10, salt_g: 0.01 });
  });
});

describe("consumedFromSnapshot", () => {
  const snapshot: BasisSnapshot = { basis: "mass", per_100: oatsPer100, grams_per_ml: null };
  const servings: Serving[] = [{ id: "s_40", grams: 40, ml: null }];

  it("returns the resolved amount, the consumed nutrients, and the snapshot to store", () => {
    const result = consumedFromSnapshot(snapshot, servings, { serving_id: "s_40", count: 2 });
    expect(result).toMatchObject({
      ok: true,
      value: {
        amount: { basis: "mass", amount: 80, via: "serving", serving_id: "s_40" },
        snapshot,
      },
    });
    expect(result.ok && result.value.nutrients.energy_kcal).toBeCloseTo(299.2, 10);
  });

  it("rescales an edited entry from its own snapshot, not the current food", () => {
    const entrySnapshot: BasisSnapshot = { ...snapshot, per_100: { ...oatsPer100, energy_kcal: 360 } };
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
    const cola: BasisSnapshot = {
      basis: "volume",
      per_100: { ...unknownNutrients(), energy_kcal: 0.3 },
      grams_per_ml: null,
    };
    const result = consumedFromSnapshot(cola, [{ id: "can", grams: null, ml: 330 }], {
      serving_id: "can",
      count: 1,
    });
    expect(result).toMatchObject({ ok: true, value: { amount: { amount: 330 } } });
    expect(result.ok && result.value.nutrients.energy_kcal).toBeCloseTo(0.99, 10);
  });

  describe("density", () => {
    const per100 = { ...unknownNutrients(), energy_kcal: 100 };
    const denseServings: Serving[] = [{ id: "s_d", grams: 200, ml: 100 }];

    it("records the density used at log time in the snapshot", () => {
      const result = consumedFromSnapshot(
        { basis: "mass", per_100: per100, grams_per_ml: null },
        [{ id: "s_d", grams: 100, ml: 100 }],
        { millilitres: 200 },
      );
      expect(result).toMatchObject({ ok: true, value: { snapshot: { grams_per_ml: 1 } } });
    });

    it("uses the stored density for an edit, so a later serving change cannot alter the entry", () => {
      const atLogTime = consumedFromSnapshot(
        { basis: "mass", per_100: per100, grams_per_ml: 1 },
        denseServings,
        { millilitres: 200 },
      );
      const withoutStoredDensity = consumedFromSnapshot(
        { basis: "mass", per_100: per100, grams_per_ml: null },
        denseServings,
        { millilitres: 200 },
      );
      expect(atLogTime).toMatchObject({ ok: true, value: { nutrients: { energy_kcal: 200 } } });
      expect(withoutStoredDensity).toMatchObject({ ok: true, value: { nutrients: { energy_kcal: 400 } } });
    });

    it("leaves the snapshot density null when no conversion was needed", () => {
      const result = consumedFromSnapshot(
        { basis: "mass", per_100: per100, grams_per_ml: null },
        denseServings,
        {
          grams: 50,
        },
      );
      expect(result).toMatchObject({ ok: true, value: { snapshot: { grams_per_ml: null } } });
    });
  });
});
