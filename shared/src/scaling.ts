import { NUTRIENT_KEYS, type Nutrients, unknownNutrients } from "./nutrients.ts";
import {
  type Basis,
  type Quantity,
  type QuantityError,
  type ResolvedAmount,
  resolveAmount,
  type Serving,
} from "./quantity.ts";
import type { Result } from "./result.ts";
import { roundNutrient } from "./rounding.ts";

export interface BasisSnapshot {
  basis: Basis;
  per_100: Nutrients;
}

export interface Consumed {
  amount: ResolvedAmount;
  nutrients: Nutrients;
}

export function scaleNutrients(per100: Nutrients, amount: number): Nutrients {
  const consumed = unknownNutrients();
  for (const key of NUTRIENT_KEYS) {
    const value = per100[key];
    consumed[key] = value === null ? null : roundNutrient(key, (value * amount) / 100);
  }
  return consumed;
}

// Logging passes a snapshot of the current food. A quantity edit passes the entry's own
// basis_snapshot, so later changes to the food row never reach an existing entry (SDD 10.4).
// Servings only convert the quantity; their ids are stable and a changed weight is a new serving.
export function consumedFromSnapshot(
  snapshot: BasisSnapshot,
  servings: readonly Serving[],
  quantity: Quantity,
): Result<Consumed, QuantityError> {
  const resolved = resolveAmount({ basis: snapshot.basis, servings }, quantity);
  if (!resolved.ok) {
    return resolved;
  }
  return {
    ok: true,
    value: { amount: resolved.value, nutrients: scaleNutrients(snapshot.per_100, resolved.value.amount) },
  };
}
