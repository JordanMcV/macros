import { describe, expect, it } from "vitest";
import {
  checkNutrients,
  deriveNutrients,
  NUTRIENT_KEYS,
  type Nutrients,
  unknownNutrients,
} from "./nutrients.ts";

function nutrients(values: Partial<Nutrients>): Nutrients {
  return { ...unknownNutrients(), ...values };
}

describe("NUTRIENT_KEYS", () => {
  it("lists the nine nutrient columns", () => {
    expect(NUTRIENT_KEYS).toEqual([
      "energy_kcal",
      "energy_kj",
      "fat_g",
      "saturates_g",
      "carbohydrate_g",
      "sugars_g",
      "fibre_g",
      "protein_g",
      "salt_g",
    ]);
  });
});

describe("unknownNutrients", () => {
  it("marks every nutrient unknown", () => {
    expect(Object.values(unknownNutrients()).every((value) => value === null)).toBe(true);
  });
});

describe("deriveNutrients", () => {
  it("keeps declared energy in both units even when they disagree", () => {
    const result = deriveNutrients({ energy_kcal: 374, energy_kj: 1500 });
    expect(result.values.energy_kcal).toBe(374);
    expect(result.values.energy_kj).toBe(1500);
    expect(result.derived).toEqual([]);
  });

  it("derives kJ from kcal with 4.184", () => {
    const result = deriveNutrients({ energy_kcal: 374 });
    expect(result.values.energy_kj).toBe(374 * 4.184);
    expect(result.derived).toEqual(["energy_kj"]);
  });

  it("derives kcal from kJ with 4.184", () => {
    const result = deriveNutrients({ energy_kj: 1565 });
    expect(result.values.energy_kcal).toBe(1565 / 4.184);
    expect(result.derived).toEqual(["energy_kcal"]);
  });

  it("derives zero energy from a measured zero", () => {
    const result = deriveNutrients({ energy_kcal: 0 });
    expect(result.values.energy_kj).toBe(0);
    expect(result.derived).toEqual(["energy_kj"]);
  });

  it("leaves energy unknown when neither unit is given", () => {
    const result = deriveNutrients({ protein_g: 3 });
    expect(result.values.energy_kcal).toBeNull();
    expect(result.values.energy_kj).toBeNull();
    expect(result.derived).toEqual([]);
  });

  it("derives salt from sodium in mg", () => {
    const result = deriveNutrients({ sodium_mg: 400 });
    expect(result.values.salt_g).toBe(1);
    expect(result.derived).toEqual(["salt_g"]);
  });

  it("keeps derived values at full precision", () => {
    expect(deriveNutrients({ sodium_mg: 5 }).values.salt_g).toBe(0.0125);
    expect(deriveNutrients({ energy_kj: 2 }).values.energy_kcal).toBeCloseTo(0.478, 3);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "reports sodium of %d and derives no salt",
    (sodium_mg) => {
      const result = deriveNutrients({ sodium_mg });
      expect(result.values.salt_g).toBeNull();
      expect(result.derived).toEqual([]);
      expect(result.warnings).toEqual([{ code: "invalid_value", nutrient: "sodium_mg", value: sodium_mg }]);
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "reports sodium of %d even when salt is declared",
    (sodium_mg) => {
      const result = deriveNutrients({ salt_g: 1, sodium_mg });
      expect(result.values.salt_g).toBe(1);
      expect(result.warnings).toEqual([{ code: "invalid_value", nutrient: "sodium_mg", value: sodium_mg }]);
    },
  );

  it("has no warnings for valid inputs", () => {
    expect(deriveNutrients({ salt_g: 1, sodium_mg: 400, energy_kcal: 100 }).warnings).toEqual([]);
  });

  it("reports invalid declared energy through the derived unit", () => {
    const { values } = deriveNutrients({ energy_kcal: -10 });
    expect(checkNutrients(values).map((warning) => warning.code)).toEqual(["invalid_value", "invalid_value"]);
  });

  it("keeps declared salt over sodium", () => {
    const result = deriveNutrients({ salt_g: 0.8, sodium_mg: 400 });
    expect(result.values.salt_g).toBe(0.8);
    expect(result.derived).toEqual([]);
  });

  it("keeps a measured zero and an unknown apart", () => {
    const result = deriveNutrients({ fibre_g: 0, sugars_g: null });
    expect(result.values.fibre_g).toBe(0);
    expect(result.values.sugars_g).toBeNull();
    expect(result.values.fat_g).toBeNull();
  });

  it("does not round declared values", () => {
    expect(deriveNutrients({ protein_g: 12.345 }).values.protein_g).toBe(12.345);
  });

  it("does not return the sodium input as a nutrient", () => {
    expect(Object.keys(deriveNutrients({ sodium_mg: 400 }).values)).toEqual([...NUTRIENT_KEYS]);
  });
});

describe("checkNutrients", () => {
  it("accepts consistent values", () => {
    expect(
      checkNutrients(
        nutrients({ carbohydrate_g: 60, sugars_g: 1, fat_g: 8, saturates_g: 1.5, protein_g: 11 }),
      ),
    ).toEqual([]);
  });

  it("accepts a part within the rounding tolerance", () => {
    expect(checkNutrients(nutrients({ carbohydrate_g: 10, sugars_g: 10.5 }))).toEqual([]);
    expect(checkNutrients(nutrients({ fat_g: 3, saturates_g: 3.5 }))).toEqual([]);
  });

  it("warns when sugars exceed carbohydrate beyond the tolerance", () => {
    expect(checkNutrients(nutrients({ carbohydrate_g: 10, sugars_g: 10.6 }))).toEqual([
      { code: "sugars_above_carbohydrate", value: 10.6, limit: 10 },
    ]);
  });

  it("warns when saturates exceed fat beyond the tolerance", () => {
    expect(checkNutrients(nutrients({ fat_g: 2, saturates_g: 5 }))).toEqual([
      { code: "saturates_above_fat", value: 5, limit: 2 },
    ]);
  });

  it("skips a comparison when either side is unknown", () => {
    expect(checkNutrients(nutrients({ sugars_g: 50 }))).toEqual([]);
    expect(checkNutrients(nutrients({ fat_g: 1 }))).toEqual([]);
  });

  it("warns about negative and non-finite values", () => {
    expect(checkNutrients(nutrients({ protein_g: -1, fat_g: Number.NaN }))).toEqual([
      { code: "invalid_value", nutrient: "fat_g", value: Number.NaN },
      { code: "invalid_value", nutrient: "protein_g", value: -1 },
    ]);
  });

  it("does not change the values", () => {
    const values = nutrients({ carbohydrate_g: 10, sugars_g: 20 });
    checkNutrients(values);
    expect(values.sugars_g).toBe(20);
  });
});
