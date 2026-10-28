import { describe, expect, it } from "vitest";
import { roundNutrient, roundPercent, roundQuantity, roundTo } from "./rounding.ts";

describe("roundTo", () => {
  it.each([
    [1.005, 2, 1.01],
    [1.45, 1, 1.5],
    [4.35, 1, 4.4],
    [0.285, 2, 0.29],
    [2.5, 0, 3],
    [-2.5, 0, -3],
    [-1.45, 1, -1.5],
    [0.1 + 0.2, 1, 0.3],
    [187.49999, 0, 187],
    [123456.789, 1, 123456.8],
    [5, 2, 5],
  ])("rounds %d to %d decimals as %d", (value, decimals, expected) => {
    expect(roundTo(value, decimals)).toBe(expected);
  });

  it("never returns negative zero", () => {
    expect(Object.is(roundTo(-0.0001, 1), 0)).toBe(true);
    expect(Object.is(roundTo(-0, 0), 0)).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("rejects %d", (value) => {
    expect(() => roundTo(value, 1)).toThrow(RangeError);
  });
});

describe("rounding rules", () => {
  it("rounds quantities to 1 decimal", () => {
    expect(roundQuantity(33.35)).toBe(33.4);
    expect(roundQuantity(99.99)).toBe(100);
  });

  it("rounds energy to an integer", () => {
    expect(roundNutrient("energy_kcal", 186.5)).toBe(187);
    expect(roundNutrient("energy_kj", 782.4)).toBe(782);
  });

  it("rounds salt to 2 decimals and other grams to 1 decimal", () => {
    expect(roundNutrient("salt_g", 0.125)).toBe(0.13);
    expect(roundNutrient("protein_g", 6.75)).toBe(6.8);
    expect(roundNutrient("sugars_g", 0.04)).toBe(0);
  });

  it("rounds percentages to 1 decimal", () => {
    expect(roundPercent(33.333)).toBe(33.3);
  });
});
