import { createHash } from "node:crypto";
import type { Basis, Nutrients } from "@macros/shared";
import { canonicalJson } from "../ledger/hash.ts";

// The food_revision search_foods returns and log_foods compares: a hash of exactly what scaling uses,
// so it changes when, and only when, the logged nutrients would change (SDD 13.1).
export function foodFingerprint(food: { basis: Basis; per_100: Nutrients }): string {
  const digest = createHash("sha256")
    .update(canonicalJson({ basis: food.basis, per_100: food.per_100 }))
    .digest("hex");
  return digest.slice(0, 32);
}
