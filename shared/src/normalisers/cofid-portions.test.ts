import { describe, expect, it } from "vitest";
import { COFID_PORTIONS } from "./cofid-portions.ts";

describe("COFID_PORTIONS", () => {
  const entries = [...COFID_PORTIONS.entries()];

  it("lists valid food codes", () => {
    for (const [code] of entries) expect(code).toMatch(/^\d{2}-\d{3,4}$/);
  });

  it("gives each food unique keys, short labels, and a plausible weight", () => {
    for (const [code, servings] of entries) {
      const keys = servings.map((serving) => serving.key);
      expect(new Set(keys).size, code).toBe(keys.length);
      for (const serving of servings) {
        expect(serving.label.length, code).toBeGreaterThan(0);
        expect(serving.label.length, code).toBeLessThanOrEqual(100);
        expect(serving.grams, code).toBeGreaterThan(0);
        expect(serving.grams, code).toBeLessThanOrEqual(500);
      }
    }
  });

  it("offers a medium and a large egg", () => {
    expect(COFID_PORTIONS.get("12-937")?.map((serving) => [serving.label, serving.grams])).toEqual([
      ["1 medium egg", 50],
      ["1 large egg", 58],
    ]);
  });
});
