import { type Nutrients, unknownNutrients } from "@macros/shared";
import { describe, expect, it } from "vitest";
import { foodFingerprint } from "./fingerprint.ts";

const per100: Nutrients = { ...unknownNutrients(), energy_kcal: 238, protein_g: 11.4 };

describe("foodFingerprint", () => {
  it("is stable and short", () => {
    expect(foodFingerprint({ basis: "mass", per_100: per100 })).toBe(
      foodFingerprint({ basis: "mass", per_100: { ...per100 } }),
    );
    expect(foodFingerprint({ basis: "mass", per_100: per100 })).toMatch(/^[0-9a-f]{32}$/);
  });

  it("changes with any nutrient or the basis", () => {
    const base = foodFingerprint({ basis: "mass", per_100: per100 });
    expect(foodFingerprint({ basis: "volume", per_100: per100 })).not.toBe(base);
    expect(foodFingerprint({ basis: "mass", per_100: { ...per100, energy_kcal: 239 } })).not.toBe(base);
    expect(foodFingerprint({ basis: "mass", per_100: { ...per100, fat_g: 0 } })).not.toBe(base);
  });
});
