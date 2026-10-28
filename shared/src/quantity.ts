import type { Result } from "./result.ts";
import { roundQuantity } from "./rounding.ts";

export type Basis = "mass" | "volume";

export type Quantity = { grams: number } | { millilitres: number } | { serving_id: string; count: number };

export const MAX_AMOUNT = 5000;
export const MAX_SERVINGS = 50;

export interface Serving {
  id: string;
  grams: number | null;
  ml: number | null;
}

export interface FoodUnits {
  basis: Basis;
  servings: readonly Serving[];
}

// `amount` is in grams on a mass basis and in millilitres on a volume basis.
export interface ResolvedAmount {
  basis: Basis;
  amount: number;
  via: "direct" | "serving" | "density";
  serving_id: string | null;
}

export type QuantityField = "grams" | "millilitres" | "count";

export type QuantityError =
  | { code: "not_finite" | "not_positive"; field: QuantityField; message: string }
  | { code: "above_limit"; field: QuantityField; limit: number; message: string }
  | { code: "too_small"; message: string }
  | { code: "unknown_serving"; serving_id: string; message: string }
  | { code: "no_conversion"; basis: Basis; message: string };

export function validateQuantity(quantity: Quantity): QuantityError | null {
  if ("grams" in quantity) {
    return checkBounds("grams", quantity.grams, MAX_AMOUNT);
  }
  if ("millilitres" in quantity) {
    return checkBounds("millilitres", quantity.millilitres, MAX_AMOUNT);
  }
  return checkBounds("count", quantity.count, MAX_SERVINGS);
}

// Converts a request to the food's basis. Millilitres are never treated as grams: a cross-dimension
// request needs a density, taken from the first serving that states both grams and millilitres.
export function resolveAmount(food: FoodUnits, quantity: Quantity): Result<ResolvedAmount, QuantityError> {
  const invalid = validateQuantity(quantity);
  if (invalid) {
    return { ok: false, error: invalid };
  }

  if ("grams" in quantity) {
    return convert(food, { grams: quantity.grams, ml: null }, 1, null);
  }
  if ("millilitres" in quantity) {
    return convert(food, { grams: null, ml: quantity.millilitres }, 1, null);
  }

  const serving = food.servings.find((candidate) => candidate.id === quantity.serving_id);
  if (!serving) {
    return {
      ok: false,
      error: {
        code: "unknown_serving",
        serving_id: quantity.serving_id,
        message: `Serving ${quantity.serving_id} does not belong to this food.`,
      },
    };
  }
  return convert(food, serving, quantity.count, serving.id);
}

function checkBounds(field: QuantityField, value: number, limit: number): QuantityError | null {
  if (!Number.isFinite(value)) {
    return { code: "not_finite", field, message: `${field} must be a finite number.` };
  }
  if (value <= 0) {
    return { code: "not_positive", field, message: `${field} must be greater than zero.` };
  }
  if (value > limit) {
    return { code: "above_limit", field, limit, message: `${field} must be at most ${limit}.` };
  }
  return null;
}

function convert(
  food: FoodUnits,
  unit: { grams: number | null; ml: number | null },
  count: number,
  servingId: string | null,
): Result<ResolvedAmount, QuantityError> {
  const same = food.basis === "mass" ? unit.grams : unit.ml;
  const other = food.basis === "mass" ? unit.ml : unit.grams;
  let perUnit: number | null = same;
  let via: ResolvedAmount["via"] = servingId ? "serving" : "direct";

  if (perUnit === null && other !== null) {
    const density = gramsPerMillilitre(food.servings);
    if (density !== null) {
      perUnit = food.basis === "mass" ? other * density : other / density;
      via = "density";
    }
  }

  if (perUnit === null) {
    return { ok: false, error: noConversion(food.basis, servingId) };
  }

  const amount = roundQuantity(perUnit * count);
  if (amount <= 0) {
    return {
      ok: false,
      error: { code: "too_small", message: "The amount rounds to zero. Log at least 0.1 g or 0.1 ml." },
    };
  }
  return { ok: true, value: { basis: food.basis, amount, via, serving_id: servingId } };
}

function gramsPerMillilitre(servings: readonly Serving[]): number | null {
  const serving = servings.find(({ grams, ml }) => grams !== null && grams > 0 && ml !== null && ml > 0);
  return serving?.grams && serving.ml ? serving.grams / serving.ml : null;
}

function noConversion(basis: Basis, servingId: string | null): QuantityError {
  const [need, unit] = basis === "mass" ? ["grams", "g"] : ["millilitres", "ml"];
  const subject = servingId
    ? `Serving ${servingId} has no amount in ${unit}`
    : `This food is per 100 ${unit}`;
  return {
    code: "no_conversion",
    basis,
    message: `${subject}, and no serving states both grams and millilitres to convert with. Log it in ${need} or by a serving with a ${unit} amount.`,
  };
}
