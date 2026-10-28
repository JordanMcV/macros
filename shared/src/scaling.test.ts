import { describe, expect, it } from "vitest";
import { deriveNutrients, type Nutrients, unknownNutrients } from "./nutrients.ts";
import type { Serving } from "./quantity.ts";
import { roundNutrients } from "./rounding.ts";
import { type BasisSnapshot, editConsumed, logConsumed, scaleNutrients } from "./scaling.ts";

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

describe("logConsumed", () => {
  const oats = {
    basis: "mass" as const,
    per_100: oatsPer100,
    servings: [{ id: "s_40", grams: 40, ml: null }],
  };

  it("returns the resolved amount, the consumed nutrients, and the snapshot to store", () => {
    const result = logConsumed(oats, { serving_id: "s_40", count: 2 });
    expect(result).toMatchObject({
      ok: true,
      value: {
        amount: { basis: "mass", amount: 80, via: "serving", serving_id: "s_40" },
        snapshot: { basis: "mass", per_100: oatsPer100, grams_per_ml: null },
      },
    });
    expect(result.ok && result.value.nutrients.energy_kcal).toBeCloseTo(299.2, 10);
  });

  it("returns the quantity rejection unchanged", () => {
    expect(logConsumed(oats, { millilitres: 100 })).toMatchObject({
      ok: false,
      error: { code: "no_conversion" },
    });
  });

  it("uses the food basis for a volume food", () => {
    const cola = {
      basis: "volume" as const,
      per_100: { ...unknownNutrients(), energy_kcal: 0.3 },
      servings: [{ id: "can", grams: null, ml: 330 }],
    };
    const result = logConsumed(cola, { serving_id: "can", count: 1 });
    expect(result).toMatchObject({ ok: true, value: { amount: { amount: 330 } } });
    expect(result.ok && result.value.nutrients.energy_kcal).toBeCloseTo(0.99, 10);
  });

  it("freezes the food's density even when the logged quantity does not need it", () => {
    const milk = {
      basis: "volume" as const,
      per_100: { ...unknownNutrients(), energy_kcal: 46 },
      servings: [{ id: "cup", grams: 258, ml: 250 }],
    };
    expect(logConsumed(milk, { millilitres: 200 })).toMatchObject({
      ok: true,
      value: { amount: { via: "direct", grams_per_ml: null }, snapshot: { grams_per_ml: 1.032 } },
    });
  });

  it("freezes no density when the servings conflict, and refuses a request that needs one", () => {
    const food = {
      basis: "mass" as const,
      per_100: oatsPer100,
      servings: [
        { id: "a", grams: 100, ml: 100 },
        { id: "b", grams: 200, ml: 100 },
      ],
    };
    expect(logConsumed(food, { grams: 50 })).toMatchObject({
      ok: true,
      value: { snapshot: { grams_per_ml: null } },
    });
    expect(logConsumed(food, { millilitres: 50 })).toMatchObject({
      ok: false,
      error: { code: "conflicting_density" },
    });
  });
});

describe("editConsumed", () => {
  const per100 = { ...unknownNutrients(), energy_kcal: 100 };
  const servings: Serving[] = [{ id: "s_40", grams: 40, ml: null }];

  it("rescales from the entry's own snapshot, not the current food", () => {
    const snapshot: BasisSnapshot = {
      basis: "mass",
      per_100: { ...oatsPer100, energy_kcal: 360 },
      grams_per_ml: null,
    };
    expect(editConsumed(snapshot, servings, { grams: 100 })).toMatchObject({
      ok: true,
      value: { nutrients: { energy_kcal: 360 }, snapshot },
    });
  });

  it("converts with the frozen density, so a later serving change cannot alter the entry", () => {
    const frozen: BasisSnapshot = { basis: "mass", per_100: per100, grams_per_ml: 1 };
    const changedServings: Serving[] = [{ id: "s_d", grams: 200, ml: 100 }];
    expect(editConsumed(frozen, changedServings, { millilitres: 200 })).toMatchObject({
      ok: true,
      value: { nutrients: { energy_kcal: 200 } },
    });
    expect(editConsumed({ ...frozen, grams_per_ml: 2 }, changedServings, { millilitres: 200 })).toMatchObject(
      {
        ok: true,
        value: { nutrients: { energy_kcal: 400 } },
      },
    );
  });

  it("refuses a cross-dimension edit when no density was frozen at log time", () => {
    const logged = logConsumed({ basis: "mass", per_100: per100, servings }, { grams: 50 });
    expect(logged.ok && logged.value.snapshot.grams_per_ml).toBeNull();
    const snapshot = logged.ok
      ? logged.value.snapshot
      : { basis: "mass" as const, per_100: per100, grams_per_ml: null };
    const laterServings: Serving[] = [...servings, { id: "s_new", grams: 100, ml: 100 }];
    expect(editConsumed(snapshot, laterServings, { millilitres: 100 })).toMatchObject({
      ok: false,
      error: { code: "no_conversion" },
    });
  });

  it("still converts a serving count with the servings", () => {
    const snapshot: BasisSnapshot = { basis: "mass", per_100: per100, grams_per_ml: null };
    expect(editConsumed(snapshot, servings, { serving_id: "s_40", count: 3 })).toMatchObject({
      ok: true,
      value: { amount: { amount: 120 }, nutrients: { energy_kcal: 120 } },
    });
  });
});
