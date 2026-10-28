import { NUTRIENT_KEYS, type Nutrients, unknownNutrients } from "./nutrients.ts";
import {
  type Basis,
  densityOf,
  type Quantity,
  type QuantityError,
  type ResolvedAmount,
  resolveAmount,
  type Serving,
} from "./quantity.ts";
import type { Result } from "./result.ts";

// `grams_per_ml` is the density frozen for this entry at log time, or null when the food had none.
export interface BasisSnapshot {
  basis: Basis;
  per_100: Nutrients;
  grams_per_ml: number | null;
}

// `snapshot` is what the entry stores.
export interface Consumed {
  amount: ResolvedAmount;
  nutrients: Nutrients;
  snapshot: BasisSnapshot;
}

// Full precision: consumed amounts are stored unrounded (see rounding.ts).
export function scaleNutrients(per100: Nutrients, amount: number): Nutrients {
  const consumed = unknownNutrients();
  for (const key of NUTRIENT_KEYS) {
    const value = per100[key];
    consumed[key] = value === null ? null : (value * amount) / 100;
  }
  return consumed;
}

// Logs from the current food and freezes its density in the snapshot, even when this quantity does
// not need it, so a later cross-dimension edit converts as the food did at log time. Conflicting
// densities freeze none; a request that needs one fails with conflicting_density.
export function logConsumed(
  food: { basis: Basis; per_100: Nutrients; servings: readonly Serving[] },
  quantity: Quantity,
): Result<Consumed, QuantityError> {
  const density = densityOf(food.servings);
  const snapshot: BasisSnapshot = {
    basis: food.basis,
    per_100: food.per_100,
    grams_per_ml: density.ok ? density.value : null,
  };
  return consume(snapshot, resolveAmount({ basis: food.basis, servings: food.servings }, quantity));
}

// A quantity edit rescales from the entry's own snapshot (SDD 10.4). Servings only convert a serving
// count; their ids are stable and a changed weight is a new serving. Their current density is never
// used: only the frozen one, so an entry logged without a density refuses a cross-dimension edit.
export function editConsumed(
  snapshot: BasisSnapshot,
  servings: readonly Serving[],
  quantity: Quantity,
): Result<Consumed, QuantityError> {
  return consume(
    snapshot,
    resolveAmount({ basis: snapshot.basis, servings, grams_per_ml: snapshot.grams_per_ml }, quantity),
  );
}

function consume(
  snapshot: BasisSnapshot,
  resolved: Result<ResolvedAmount, QuantityError>,
): Result<Consumed, QuantityError> {
  if (!resolved.ok) {
    return resolved;
  }
  return {
    ok: true,
    value: {
      amount: resolved.value,
      nutrients: scaleNutrients(snapshot.per_100, resolved.value.amount),
      snapshot,
    },
  };
}
