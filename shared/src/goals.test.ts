import { describe, expect, it } from "vitest";
import { balance, type Goal, goalForDate, remaining } from "./goals.ts";
import { unknownNutrients } from "./nutrients.ts";
import { sumNutrients } from "./totals.ts";

const october: Goal = {
  effective_from: "2026-10-20",
  energy_kcal: 2000,
  protein_g: 150,
  carbohydrate_g: 200,
  fat_g: 70,
};
const september: Goal = {
  effective_from: "2026-09-01",
  energy_kcal: 2200,
  protein_g: 160,
  carbohydrate_g: 220,
  fat_g: 70,
};
const energyOnly: Goal = {
  effective_from: "2026-10-26",
  energy_kcal: 1900,
  protein_g: null,
  carbohydrate_g: null,
  fat_g: null,
};
const goals = [october, september, energyOnly];

describe("goalForDate", () => {
  it("returns no goal before the first one", () => {
    expect(goalForDate(goals, "2026-08-31")).toBeNull();
    expect(goalForDate([], "2026-10-26")).toBeNull();
  });

  it("applies a goal from its effective date", () => {
    expect(goalForDate(goals, "2026-09-01")?.energy_kcal).toBe(2200);
    expect(goalForDate(goals, "2026-10-26")?.energy_kcal).toBe(1900);
  });

  it("picks the latest effective date on or before the date, in any input order", () => {
    expect(goalForDate(goals, "2026-10-19")?.energy_kcal).toBe(2200);
    expect(goalForDate(goals, "2026-10-25")?.energy_kcal).toBe(2000);
    expect(goalForDate(goals, "2027-01-01")?.energy_kcal).toBe(1900);
  });
});

describe("remaining", () => {
  const day = sumNutrients([
    { ...unknownNutrients(), energy_kcal: 1450, protein_g: 110, carbohydrate_g: 140, fat_g: 55.3 },
    { ...unknownNutrients(), energy_kcal: 0, carbohydrate_g: 0, fat_g: 0 },
  ]);

  it("computes goal - food + exercise for energy", () => {
    expect(remaining(september, day, 300)?.energy_kcal).toEqual({
      goal: 2200,
      food: 1450,
      exercise: 300,
      remaining: 1050,
      unknown_entries: 0,
    });
  });

  it("does not add exercise to macro targets", () => {
    expect(remaining(september, day, 300)?.fat_g).toEqual({
      goal: 70,
      food: 55.3,
      exercise: 0,
      remaining: 14.7,
      unknown_entries: 0,
    });
  });

  it("goes negative when over the goal", () => {
    expect(remaining(october, sumNutrients([{ ...unknownNutrients(), energy_kcal: 2100 }]), 0)).toMatchObject(
      { energy_kcal: { remaining: -100 } },
    );
  });

  it("rounds once, from unrounded food and exercise", () => {
    const food = sumNutrients([
      { ...unknownNutrients(), energy_kcal: 1000.4 },
      { ...unknownNutrients(), energy_kcal: 1000.4 },
    ]);
    expect(remaining(october, food, 0.6)?.energy_kcal).toEqual({
      goal: 2000,
      food: 2001,
      exercise: 1,
      remaining: 0,
      unknown_entries: 0,
    });
    expect(balance(2000, 2000.8, 0.6)).toBeCloseTo(-0.2, 10);
  });

  it("carries the unknown entry count", () => {
    expect(remaining(september, day, 0)?.protein_g).toMatchObject({ remaining: 50, unknown_entries: 1 });
  });

  it("returns null for a value without a target", () => {
    const result = remaining(energyOnly, day, 0);
    expect(result?.energy_kcal?.remaining).toBe(450);
    expect(result?.protein_g).toBeNull();
  });

  it("returns null without a goal", () => {
    expect(remaining(null, day, 0)).toBeNull();
  });
});
