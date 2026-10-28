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

// `grams_per_ml` is the density fixed for this entry: the one used at log time, or null until a
// conversion needs one.
export interface BasisSnapshot {
  basis: Basis;
  per_100: Nutrients;
  grams_per_ml: number | null;
}

// `snapshot` is what the entry stores. It records the density if this conversion fixed it.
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

// Logging passes a snapshot of the current food. A quantity edit passes the entry's own
// basis_snapshot, so later changes to the food row never reach an existing entry (SDD 10.4). A
// density in the snapshot replaces the servings' density. Servings otherwise only convert a serving
// count; their ids are stable and a changed weight is a new serving.
export function consumedFromSnapshot(
  snapshot: BasisSnapshot,
  servings: readonly Serving[],
  quantity: Quantity,
): Result<Consumed, QuantityError> {
  const resolved = resolveAmount(
    { basis: snapshot.basis, servings, grams_per_ml: snapshot.grams_per_ml },
    quantity,
  );
  if (!resolved.ok) {
    return resolved;
  }
  return {
    ok: true,
    value: {
      amount: resolved.value,
      nutrients: scaleNutrients(snapshot.per_100, resolved.value.amount),
      snapshot: { ...snapshot, grams_per_ml: snapshot.grams_per_ml ?? resolved.value.grams_per_ml },
    },
  };
}
