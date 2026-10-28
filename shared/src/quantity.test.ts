import { describe, expect, it } from "vitest";
import { type FoodUnits, MAX_AMOUNT, MAX_SERVINGS, resolveAmount, validateQuantity } from "./quantity.ts";

const bread: FoodUnits = { basis: "mass", servings: [{ id: "s_81", grams: 40, ml: null }] };
const cola: FoodUnits = { basis: "volume", servings: [{ id: "s_12", grams: null, ml: 330 }] };
const milk: FoodUnits = {
  basis: "volume",
  servings: [
    { id: "s_glass", grams: null, ml: 200 },
    { id: "s_cup", grams: 258, ml: 250 },
  ],
};
const oil: FoodUnits = {
  basis: "mass",
  servings: [
    { id: "s_tbsp", grams: null, ml: 15 },
    { id: "s_density", grams: 92, ml: 100 },
  ],
};
const egg: FoodUnits = { basis: "mass", servings: [{ id: "s_egg", grams: null, ml: null }] };

describe("validateQuantity", () => {
  it.each([{ grams: 50 }, { millilitres: 0.1 }, { serving_id: "s", count: 0.5 }])(
    "accepts %j",
    (quantity) => {
      expect(validateQuantity(quantity)).toBeNull();
    },
  );

  it("accepts the bounds themselves", () => {
    expect(validateQuantity({ grams: MAX_AMOUNT })).toBeNull();
    expect(validateQuantity({ millilitres: MAX_AMOUNT })).toBeNull();
    expect(validateQuantity({ serving_id: "s", count: MAX_SERVINGS })).toBeNull();
  });

  it.each([
    [{ grams: 0 }, "not_positive", "grams"],
    [{ grams: -5 }, "not_positive", "grams"],
    [{ millilitres: Number.NaN }, "not_finite", "millilitres"],
    [{ grams: Number.POSITIVE_INFINITY }, "not_finite", "grams"],
    [{ grams: 5000.1 }, "above_limit", "grams"],
    [{ millilitres: 6000 }, "above_limit", "millilitres"],
    [{ serving_id: "s", count: 330 }, "above_limit", "count"],
    [{ serving_id: "s", count: 0 }, "not_positive", "count"],
  ] as const)("rejects %j with %s", (quantity, code, field) => {
    expect(validateQuantity(quantity)).toMatchObject({ code, field });
  });

  it("states the limit it broke", () => {
    expect(validateQuantity({ serving_id: "s", count: 51 })).toMatchObject({ limit: 50 });
  });
});

describe("resolveAmount", () => {
  it("scales grams on a mass basis directly", () => {
    expect(resolveAmount(bread, { grams: 50 })).toEqual({
      ok: true,
      value: { basis: "mass", amount: 50, via: "direct", serving_id: null },
    });
  });

  it("scales millilitres on a volume basis directly", () => {
    expect(resolveAmount(cola, { millilitres: 330 })).toMatchObject({
      ok: true,
      value: { basis: "volume", amount: 330, via: "direct" },
    });
  });

  it("multiplies a serving by its count", () => {
    expect(resolveAmount(bread, { serving_id: "s_81", count: 2 })).toEqual({
      ok: true,
      value: { basis: "mass", amount: 80, via: "serving", serving_id: "s_81" },
    });
    expect(resolveAmount(cola, { serving_id: "s_12", count: 1 })).toMatchObject({
      ok: true,
      value: { basis: "volume", amount: 330, via: "serving" },
    });
  });

  it("rounds the resolved amount to 1 decimal", () => {
    const food: FoodUnits = { basis: "mass", servings: [{ id: "third", grams: 33.33, ml: null }] };
    expect(resolveAmount(food, { serving_id: "third", count: 3 })).toMatchObject({ value: { amount: 100 } });
    expect(resolveAmount(bread, { grams: 12.34 })).toMatchObject({ value: { amount: 12.3 } });
  });

  it("rejects a serving that is not on the food", () => {
    expect(resolveAmount(bread, { serving_id: "s_12", count: 1 })).toMatchObject({
      ok: false,
      error: { code: "unknown_serving", serving_id: "s_12" },
    });
  });

  it("rejects an invalid quantity before resolving", () => {
    expect(resolveAmount(bread, { serving_id: "s_81", count: 330 })).toMatchObject({
      ok: false,
      error: { code: "above_limit" },
    });
  });

  it("rejects an amount that rounds to zero", () => {
    expect(resolveAmount(bread, { grams: 0.04 })).toMatchObject({ ok: false, error: { code: "too_small" } });
  });

  describe("across dimensions", () => {
    it("never treats millilitres as grams without a density", () => {
      const result = resolveAmount(bread, { millilitres: 100 });
      expect(result).toMatchObject({ ok: false, error: { code: "no_conversion", basis: "mass" } });
      expect(result.ok ? "" : result.error.message).toContain("Log it in grams");
    });

    it("rejects grams on a volume food without a density", () => {
      expect(resolveAmount(cola, { grams: 100 })).toMatchObject({
        ok: false,
        error: { code: "no_conversion", basis: "volume" },
      });
    });

    it("converts millilitres to grams with a serving that states both", () => {
      expect(resolveAmount(oil, { millilitres: 10 })).toEqual({
        ok: true,
        value: { basis: "mass", amount: 9.2, via: "density", serving_id: null },
      });
    });

    it("converts grams to millilitres with a serving that states both", () => {
      expect(resolveAmount(milk, { grams: 103.2 })).toMatchObject({
        ok: true,
        value: { basis: "volume", amount: 100, via: "density" },
      });
    });

    it("converts a serving stated in the other dimension", () => {
      expect(resolveAmount(oil, { serving_id: "s_tbsp", count: 2 })).toEqual({
        ok: true,
        value: { basis: "mass", amount: 27.6, via: "density", serving_id: "s_tbsp" },
      });
    });

    it("uses a serving's own basis amount before any density", () => {
      expect(resolveAmount(milk, { serving_id: "s_cup", count: 1 })).toMatchObject({
        value: { amount: 250, via: "serving" },
      });
    });

    it("rejects a serving in the other dimension when no density exists", () => {
      const food: FoodUnits = { basis: "mass", servings: [{ id: "s_shot", grams: null, ml: 25 }] };
      const result = resolveAmount(food, { serving_id: "s_shot", count: 1 });
      expect(result).toMatchObject({ ok: false, error: { code: "no_conversion" } });
      expect(result.ok ? "" : result.error.message).toContain("Serving s_shot has no amount in g");
    });

    it("rejects a serving with no amount at all", () => {
      expect(resolveAmount(egg, { serving_id: "s_egg", count: 1 })).toMatchObject({
        ok: false,
        error: { code: "no_conversion" },
      });
    });

    it("ignores servings with a zero amount as a density source", () => {
      const food: FoodUnits = { basis: "mass", servings: [{ id: "s_bad", grams: 0, ml: 100 }] };
      expect(resolveAmount(food, { millilitres: 10 })).toMatchObject({ ok: false });
    });
  });
});
