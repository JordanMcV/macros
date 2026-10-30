import { normalisers } from "@macros/shared";
import { describe, expect, it } from "vitest";
import { OFF_SEED_CHECKS, type SeedStats, seedProblems } from "./seed.ts";

const snapshotAt = new Date("2026-10-30T10:00:00Z");
const good: SeedStats = {
  rows: 250_000,
  codes: 249_900,
  withEnergy: 200_000,
  newestModified: new Date("2026-10-30T09:00:00Z"),
};
const product = (code: string, name: string, kcal: number) =>
  normalisers.normaliseOff({
    code,
    product_name: name,
    countries_tags: ["en:united-kingdom"],
    last_modified_t: 1793000000,
    rev: 1,
    nutriments: { "energy-kcal_100g": kcal },
  });
const sample = OFF_SEED_CHECKS.sample.map((entry) => ({
  code: entry.code,
  result: product(entry.code, `Some ${entry.name} product`, entry.kcal),
}));

describe("seedProblems", () => {
  it("passes a plausible snapshot", () => {
    expect(seedProblems(good, sample, snapshotAt)).toEqual([]);
  });

  it("reports row counts, energy coverage and duplicates out of bounds", () => {
    expect(seedProblems({ ...good, rows: 1_000, codes: 900, withEnergy: 100 }, sample, snapshotAt)).toEqual([
      "1000 rows, outside 150000 to 600000",
      "energy on 100 of 1000 rows, under 40 %",
      "100 duplicate codes, over 1 %",
    ]);
  });

  it("reports a newest edit that does not fit the snapshot time", () => {
    const at = (iso: string) => seedProblems({ ...good, newestModified: new Date(iso) }, sample, snapshotAt);
    expect(at("2026-10-31T11:00:00Z")).toHaveLength(1);
    expect(at("2026-10-26T00:00:00Z")).toHaveLength(1);
    expect(seedProblems({ ...good, newestModified: null }, sample, snapshotAt)).toEqual([
      "newest edit none does not match the snapshot time 2026-10-30T10:00:00.000Z",
    ]);
  });

  it("needs two of the known products, by name word and energy within 15 %", () => {
    const [first, second, third] = OFF_SEED_CHECKS.sample;
    if (!first || !second || !third) {
      throw new Error("The sample has three products");
    }
    const changed = [
      { code: first.code, result: product(first.code, "Something else", first.kcal) },
      { code: second.code, result: product(second.code, `A ${second.name}`, second.kcal * 1.2) },
      { code: third.code, result: product(third.code, `A ${third.name}`, third.kcal * 1.1) },
    ];
    expect(seedProblems(good, changed, snapshotAt)).toEqual(["1 of 3 known products match"]);
    expect(seedProblems(good, sample.slice(1), snapshotAt)).toEqual([]);
    expect(seedProblems(good, [], snapshotAt)).toEqual(["0 of 3 known products match"]);
  });
});
