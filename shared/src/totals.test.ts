import { describe, expect, it } from "vitest";
import { type Nutrients, unknownNutrients } from "./nutrients.ts";
import { mergeTotals, summarisePreview, summariseTotal, sumNutrients } from "./totals.ts";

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

  it("keeps the sum at full precision", () => {
    const totals = sumNutrients([entry({ protein_g: 0.123 }), entry({ protein_g: 0.234 })]);
    expect(totals.nutrients.protein_g.value).toBeCloseTo(0.357, 12);
    expect(
      mergeTotals([totals, sumNutrients([entry({ protein_g: 0.001 })])]).nutrients.protein_g.value,
    ).toBeCloseTo(0.358, 12);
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

describe("merging without intermediate rounding", () => {
  it("gives the same display total as summing every entry directly", () => {
    const entries = Array.from({ length: 20 }, () =>
      entry({ energy_kcal: 100.1, protein_g: 3.81, salt_g: 0.081 }),
    );
    const meals = [0, 5, 10, 15].map((start) => sumNutrients(entries.slice(start, start + 5)));
    const merged = mergeTotals(meals);
    const direct = sumNutrients(entries);
    for (const key of ["energy_kcal", "protein_g", "salt_g"] as const) {
      expect(summariseTotal(merged, key)).toEqual(summariseTotal(direct, key));
    }
    expect(summariseTotal(merged, "energy_kcal")).toEqual({ kind: "complete", value: 2002 });
    expect(summariseTotal(merged, "protein_g")).toEqual({ kind: "complete", value: 76.2 });
    expect(summariseTotal(merged, "salt_g")).toEqual({ kind: "complete", value: 1.62 });
  });
});

describe("summariseTotal", () => {
  it("rounds the value for display", () => {
    const totals = sumNutrients([
      entry({ protein_g: 0.1, salt_g: 0.002 }),
      entry({ protein_g: 0.2, salt_g: 0.003 }),
    ]);
    expect(summariseTotal(totals, "protein_g")).toEqual({ kind: "complete", value: 0.3 });
    expect(summariseTotal(totals, "salt_g")).toEqual({ kind: "complete", value: 0.01 });
  });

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

describe("summarisePreview", () => {
  it("is complete when every item can be logged and is known", () => {
    const totals = summarisePreview([entry({ energy_kcal: 100 }), entry({ energy_kcal: 50.04 })]);
    expect(totals.items).toBe(2);
    expect(totals.unavailable_items).toBe(0);
    expect(totals.nutrients.energy_kcal).toEqual({ kind: "complete", value: 150 });
  });

  it("counts an item that cannot be logged apart from a missing nutrient, and is never complete", () => {
    const totals = summarisePreview([entry({ energy_kcal: 100 }), entry({ protein_g: 3 }), null]);
    expect(totals.unavailable_items).toBe(1);
    expect(totals.nutrients.energy_kcal).toEqual({
      kind: "at_least",
      value: 100,
      unknown_items: 1,
      unavailable_items: 1,
    });
    expect(totals.nutrients.fat_g).toEqual({ kind: "unknown", unknown_items: 2, unavailable_items: 1 });
  });

  it("is unknown when no item can be logged", () => {
    expect(summarisePreview([null]).nutrients.energy_kcal).toEqual({
      kind: "unknown",
      unknown_items: 0,
      unavailable_items: 1,
    });
  });

  it("gives a missing nutrient a lower bound, as day totals do", () => {
    expect(
      summarisePreview([entry({ energy_kcal: 10, protein_g: 1 }), entry({ energy_kcal: 5 })]).nutrients
        .protein_g,
    ).toEqual({ kind: "at_least", value: 1, unknown_items: 1, unavailable_items: 0 });
  });
});
