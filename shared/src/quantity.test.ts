import { describe, expect, it } from "vitest";
import {
  type FoodUnits,
  MAX_AMOUNT,
  MAX_SERVINGS,
  type Quantity,
  resolveAmount,
  validateQuantity,
} from "./quantity.ts";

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

function amount(food: FoodUnits, quantity: Quantity): number {
  const result = resolveAmount(food, quantity);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value.amount;
}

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

  it.each([
    { grams: 100, millilitres: Number.POSITIVE_INFINITY, serving_id: "missing", count: 330 },
    { grams: 100, millilitres: 100 },
    { grams: 100, count: 2 },
    { serving_id: "s" },
    { count: 2 },
    { serving_id: "", count: 1 },
    { serving_id: 7, count: 1 },
    {},
  ])("rejects a quantity that is not exactly one variant: %j", (quantity) => {
    expect(validateQuantity(quantity as unknown as Quantity)).toMatchObject({ code: "invalid_shape" });
  });

  it("rejects a number given as text", () => {
    expect(validateQuantity({ grams: "100" } as unknown as Quantity)).toMatchObject({ code: "not_finite" });
  });
});

describe("resolveAmount", () => {
  it("scales grams on a mass basis directly", () => {
    expect(resolveAmount(bread, { grams: 50 })).toEqual({
      ok: true,
      value: { basis: "mass", amount: 50, via: "direct", serving_id: null, grams_per_ml: null },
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
      value: { basis: "mass", amount: 80, via: "serving", serving_id: "s_81", grams_per_ml: null },
    });
    expect(amount(cola, { serving_id: "s_12", count: 1 })).toBe(330);
  });

  it("keeps the amount at full precision", () => {
    const food: FoodUnits = { basis: "mass", servings: [{ id: "third", grams: 33.33, ml: null }] };
    expect(amount(food, { serving_id: "third", count: 3 })).toBe(99.99);
    expect(amount(bread, { grams: 0.04 })).toBe(0.04);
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

  it("rejects a mixed quantity instead of picking one variant", () => {
    const mixed = { grams: 100, millilitres: Number.POSITIVE_INFINITY, serving_id: "missing", count: 330 };
    expect(resolveAmount(bread, mixed as unknown as Quantity)).toMatchObject({
      ok: false,
      error: { code: "invalid_shape" },
    });
  });

  describe("serving values", () => {
    it.each([
      [Number.POSITIVE_INFINITY, null],
      [Number.NaN, null],
      [0, null],
      [-40, null],
    ])("treats a serving weight of %d as missing", (grams, ml) => {
      const food: FoodUnits = { basis: "mass", servings: [{ id: "s_bad", grams, ml }] };
      expect(resolveAmount(food, { serving_id: "s_bad", count: 1 })).toMatchObject({
        ok: false,
        error: { code: "no_conversion" },
      });
    });

    it("returns an error, not a throw, when the conversion overflows", () => {
      const food: FoodUnits = {
        basis: "mass",
        servings: [{ id: "s_huge", grams: Number.MAX_VALUE, ml: null }],
      };
      expect(resolveAmount(food, { serving_id: "s_huge", count: 50 })).toMatchObject({
        ok: false,
        error: { code: "invalid_conversion" },
      });
    });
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
        value: {
          basis: "mass",
          amount: expect.closeTo(9.2, 10),
          via: "density",
          serving_id: null,
          grams_per_ml: 0.92,
        },
      });
    });

    it("converts grams to millilitres with a serving that states both", () => {
      expect(amount(milk, { grams: 103.2 })).toBeCloseTo(100, 10);
    });

    it("converts a serving stated in the other dimension", () => {
      expect(resolveAmount(oil, { serving_id: "s_tbsp", count: 2 })).toMatchObject({
        ok: true,
        value: { via: "density", serving_id: "s_tbsp", grams_per_ml: 0.92 },
      });
      expect(amount(oil, { serving_id: "s_tbsp", count: 2 })).toBeCloseTo(27.6, 10);
    });

    it("uses a serving's own basis amount before any density", () => {
      expect(resolveAmount(milk, { serving_id: "s_cup", count: 1 })).toMatchObject({
        value: { amount: 250, via: "serving", grams_per_ml: null },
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

    it("does not take a density from servings with invalid values", () => {
      const food: FoodUnits = {
        basis: "mass",
        servings: [
          { id: "s_zero", grams: 0, ml: 100 },
          { id: "s_inf", grams: Number.POSITIVE_INFINITY, ml: 100 },
        ],
      };
      expect(resolveAmount(food, { millilitres: 10 })).toMatchObject({
        ok: false,
        error: { code: "no_conversion" },
      });
    });

    it("skips an invalid first serving and uses a valid second one", () => {
      const food: FoodUnits = {
        basis: "mass",
        servings: [
          { id: "s_inf", grams: Number.POSITIVE_INFINITY, ml: 100 },
          { id: "s_ok", grams: 103, ml: 100 },
        ],
      };
      expect(resolveAmount(food, { millilitres: 100 })).toMatchObject({
        ok: true,
        value: { amount: 103, grams_per_ml: 1.03 },
      });
    });

    it("uses the mean of densities within 2 %, in any serving order", () => {
      const servings = [
        { id: "a", grams: 103, ml: 100 },
        { id: "b", grams: 104, ml: 100 },
      ];
      const forward = resolveAmount({ basis: "mass", servings }, { millilitres: 100 });
      const reverse = resolveAmount(
        { basis: "mass", servings: [...servings].reverse() },
        { millilitres: 100 },
      );
      expect(forward).toEqual(reverse);
      expect(forward.ok && forward.value.grams_per_ml).toBeCloseTo(1.035, 10);
    });

    it("rejects densities that disagree by more than 2 %, in any serving order", () => {
      const servings = [
        { id: "a", grams: 100, ml: 100 },
        { id: "b", grams: 103, ml: 100 },
      ];
      for (const order of [servings, [...servings].reverse()]) {
        expect(resolveAmount({ basis: "mass", servings: order }, { millilitres: 100 })).toMatchObject({
          ok: false,
          error: { code: "conflicting_density", densities: [1, 1.03] },
        });
      }
    });

    it.each([
      [101.99, true],
      [102, true],
      [102.01, false],
    ])(
      "treats densities 2 %% apart inclusively: %d g per 100 ml against 100 accepted is %s",
      (grams, accepted) => {
        const servings = [
          { id: "a", grams: 100, ml: 100 },
          { id: "b", grams, ml: 100 },
        ];
        for (const order of [servings, [...servings].reverse()]) {
          expect(resolveAmount({ basis: "mass", servings: order }, { millilitres: 100 }).ok).toBe(accepted);
        }
      },
    );

    it("uses no density when the snapshot froze none, whatever the servings say", () => {
      expect(resolveAmount({ ...oil, grams_per_ml: null }, { millilitres: 10 })).toMatchObject({
        ok: false,
        error: { code: "no_conversion" },
      });
    });

    it("uses a stored density instead of the servings", () => {
      expect(resolveAmount({ ...oil, grams_per_ml: 2 }, { millilitres: 10 })).toMatchObject({
        ok: true,
        value: { amount: 20, grams_per_ml: 2 },
      });
    });

    it("does not need a density when the request matches the basis", () => {
      const conflicting: FoodUnits = {
        basis: "mass",
        servings: [
          { id: "a", grams: 100, ml: 100 },
          { id: "b", grams: 200, ml: 100 },
        ],
      };
      expect(amount(conflicting, { grams: 50 })).toBe(50);
    });
  });
});
