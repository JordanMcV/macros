import { describe, expect, it } from "vitest";
import { type Nutrients, unknownNutrients } from "./nutrients.ts";
import { mergeTotals, summariseTotal, sumNutrients } from "./totals.ts";

function entry(values: Partial<Nutrients>): Nutrients {
  return { ...unknownNutrients(), ...values };
}

describe("sumNutrients", () => {
  it("sums known values and counts unknown entries per nutrient", () => {
    const totals = sumNutrients([
      entry({ energy_kcal: 187, protein_g: 5.5 }),
      entry({ energy_kcal: 94, protein_g: 7 }),
      entry({ energy_kcal: 250 }),
    ]);
    expect(totals.entries).toBe(3);
    expect(totals.nutrients.energy_kcal).toEqual({ value: 531, unknown: 0 });
    expect(totals.nutrients.protein_g).toEqual({ value: 12.5, unknown: 1 });
    expect(totals.nutrients.fat_g).toEqual({ value: 0, unknown: 3 });
  });

  it("counts a measured zero as known", () => {
    expect(sumNutrients([entry({ sugars_g: 0 })]).nutrients.sugars_g).toEqual({ value: 0, unknown: 0 });
  });

  it("removes floating point noise with the rounding rule", () => {
    const totals = sumNutrients([
      entry({ protein_g: 0.1 }),
      entry({ protein_g: 0.2 }),
      entry({ salt_g: 0.01 }),
    ]);
    expect(totals.nutrients.protein_g.value).toBe(0.3);
    expect(totals.nutrients.salt_g.value).toBe(0.01);
  });

  it("returns complete zeros for no entries", () => {
    const totals = sumNutrients([]);
    expect(totals.entries).toBe(0);
    expect(totals.nutrients.energy_kcal).toEqual({ value: 0, unknown: 0 });
  });
});

describe("mergeTotals", () => {
  it("combines meal totals into a day total", () => {
    const breakfast = sumNutrients([entry({ energy_kcal: 187, protein_g: 5.5 }), entry({ energy_kcal: 94 })]);
    const lunch = sumNutrients([entry({ energy_kcal: 610, protein_g: 30.2 })]);
    const day = mergeTotals([breakfast, lunch]);
    expect(day.entries).toBe(3);
    expect(day.nutrients.energy_kcal).toEqual({ value: 891, unknown: 0 });
    expect(day.nutrients.protein_g).toEqual({ value: 35.7, unknown: 1 });
  });
});

describe("summariseTotal", () => {
  const totals = sumNutrients([
    entry({ energy_kcal: 400, protein_g: 73, fat_g: 10 }),
    entry({ energy_kcal: 200, fat_g: 5 }),
  ]);

  it("reports a complete total", () => {
    expect(summariseTotal(totals, "energy_kcal")).toEqual({ kind: "complete", value: 600 });
  });

  it("reports a lower bound when some entries are unknown", () => {
    expect(summariseTotal(totals, "protein_g")).toEqual({ kind: "at_least", value: 73, unknown_entries: 1 });
  });

  it("reports unknown when every entry is unknown", () => {
    expect(summariseTotal(totals, "fibre_g")).toEqual({ kind: "unknown", unknown_entries: 2 });
  });

  it("reports a complete zero for an empty day", () => {
    expect(summariseTotal(sumNutrients([]), "protein_g")).toEqual({ kind: "complete", value: 0 });
  });
});
