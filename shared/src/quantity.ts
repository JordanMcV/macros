import type { Result } from "./result.ts";

export type Basis = "mass" | "volume";

export type Quantity =
  | { grams: number; millilitres?: never; serving_id?: never; count?: never }
  | { millilitres: number; grams?: never; serving_id?: never; count?: never }
  | { serving_id: string; count: number; grams?: never; millilitres?: never };

export const MAX_AMOUNT = 5000;
export const MAX_SERVINGS = 50;
// Servings that state both grams and millilitres may disagree by this much, inclusive, before the
// density is treated as conflicting. The comparison allows a relative 1e-9 for float error.
export const DENSITY_TOLERANCE = 0.02;
const FLOAT_SLACK = 1e-9;

export interface Serving {
  id: string;
  grams: number | null;
  ml: number | null;
}

// `grams_per_ml` comes from an entry's snapshot when it is not undefined. A number is the density
// frozen at log time; null means none was available then, so a cross-dimension request fails. Either
// way the servings' current density is not used, so a later serving change cannot alter a past entry.
// Undefined (at log time) takes the density from the servings.
export interface FoodUnits {
  basis: Basis;
  servings: readonly Serving[];
  grams_per_ml?: number | null;
}

// `amount` is in grams on a mass basis and in millilitres on a volume basis, at full precision.
// `grams_per_ml` is the density used, or null when no conversion was needed.
export interface ResolvedAmount {
  basis: Basis;
  amount: number;
  via: "direct" | "serving" | "density";
  serving_id: string | null;
  grams_per_ml: number | null;
}

export type QuantityField = "grams" | "millilitres" | "count";

export type QuantityError =
  | { code: "invalid_shape"; message: string }
  | { code: "not_finite" | "not_positive"; field: QuantityField; message: string }
  | { code: "above_limit"; field: QuantityField; limit: number; message: string }
  | { code: "unknown_serving"; serving_id: string; message: string }
  | { code: "no_conversion"; basis: Basis; message: string }
  | { code: "conflicting_density"; densities: number[]; message: string }
  | { code: "invalid_conversion"; message: string };

const QUANTITY_KEYS = ["grams", "millilitres", "serving_id", "count"] as const;

export function validateQuantity(quantity: Quantity): QuantityError | null {
  const present = QUANTITY_KEYS.filter((key) => quantity[key] !== undefined).join(",");
  if (present === "grams") {
    return checkBounds("grams", quantity.grams, MAX_AMOUNT);
  }
  if (present === "millilitres") {
    return checkBounds("millilitres", quantity.millilitres, MAX_AMOUNT);
  }
  if (
    present === "serving_id,count" &&
    typeof quantity.serving_id === "string" &&
    quantity.serving_id !== ""
  ) {
    return checkBounds("count", quantity.count, MAX_SERVINGS);
  }
  return {
    code: "invalid_shape",
    message: "Give exactly one of {grams}, {millilitres}, or {serving_id, count}.",
  };
}

// Converts a request to the food's basis. Millilitres are never treated as grams: a cross-dimension
// request needs a density from the snapshot or from servings that state both grams and millilitres.
export function resolveAmount(food: FoodUnits, quantity: Quantity): Result<ResolvedAmount, QuantityError> {
  const invalid = validateQuantity(quantity);
  if (invalid) {
    return { ok: false, error: invalid };
  }

  if (quantity.grams !== undefined) {
    return convert(food, { grams: quantity.grams, ml: null }, 1, null);
  }
  if (quantity.millilitres !== undefined) {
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

function checkBounds(field: QuantityField, value: unknown, limit: number): QuantityError | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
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
  const same = positive(food.basis === "mass" ? unit.grams : unit.ml);
  const other = positive(food.basis === "mass" ? unit.ml : unit.grams);
  let perUnit = same;
  let density: number | null = null;

  if (perUnit === null && other !== null) {
    const found = gramsPerMillilitre(food);
    if (!found.ok) {
      return found;
    }
    density = found.value;
    if (density !== null) {
      perUnit = food.basis === "mass" ? other * density : other / density;
    }
  }

  if (perUnit === null) {
    return { ok: false, error: noConversion(food.basis, servingId) };
  }
  const amount = perUnit * count;
  if (!(Number.isFinite(amount) && amount > 0)) {
    return {
      ok: false,
      error: {
        code: "invalid_conversion",
        message: "The conversion did not give a finite, positive amount.",
      },
    };
  }
  const via = density !== null ? "density" : servingId ? "serving" : "direct";
  return {
    ok: true,
    value: { basis: food.basis, amount, via, serving_id: servingId, grams_per_ml: density },
  };
}

function gramsPerMillilitre(food: FoodUnits): Result<number | null, QuantityError> {
  if (food.grams_per_ml !== undefined) {
    return { ok: true, value: positive(food.grams_per_ml) };
  }
  return densityOf(food.servings);
}

// The mean density of the servings that state both grams and millilitres, sorted so the result does
// not depend on serving order. Null when no serving states both.
export function densityOf(servings: readonly Serving[]): Result<number | null, QuantityError> {
  const densities = servings
    .flatMap(({ grams, ml }) => {
      const g = positive(grams);
      const v = positive(ml);
      return g !== null && v !== null ? [g / v] : [];
    })
    .filter((density) => Number.isFinite(density) && density > 0)
    .sort((a, b) => a - b);
  const lowest = densities[0];
  const highest = densities.at(-1);
  if (lowest === undefined || highest === undefined) {
    return { ok: true, value: null };
  }
  if (highest > lowest * (1 + DENSITY_TOLERANCE) * (1 + FLOAT_SLACK)) {
    return {
      ok: false,
      error: {
        code: "conflicting_density",
        densities,
        message: "This food's servings give different densities. Log it in its own unit or by a serving.",
      },
    };
  }
  return { ok: true, value: densities.reduce((sum, density) => sum + density, 0) / densities.length };
}

function positive(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value > 0 ? value : null;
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
