import { describe, expect, it } from "vitest";
import type { Goal } from "./goals.ts";
import { type Nutrients, unknownNutrients } from "./nutrients.ts";
import { dayAdherence, loggingStreak, type PeriodDay, periodStats } from "./stats.ts";
import { sumNutrients } from "./totals.ts";

function day(date: string, entries: Partial<Nutrients>[], exercise_kcal = 0): PeriodDay {
  return {
    date,
    totals: sumNutrients(entries.map((entry) => ({ ...unknownNutrients(), ...entry }))),
    exercise_kcal,
  };
}

// A today after every test date, so no test day is in progress unless a test says so.
const LATER = "2026-12-31";

const goals: Goal[] = [
  { effective_from: "2026-10-02", energy_kcal: 2200, protein_g: 150, carbohydrate_g: 250, fat_g: 70 },
];

const week = [
  day("2026-10-01", [{ energy_kcal: 2000, protein_g: 100, carbohydrate_g: 200, fat_g: 70 }]),
  day("2026-10-02", [{ energy_kcal: 2500, protein_g: 120, carbohydrate_g: 250, fat_g: 90 }], 200),
  day("2026-10-03", []),
  day("2026-10-04", []),
  day("2026-10-05", [
    { energy_kcal: 1000, carbohydrate_g: 100, fat_g: 30 },
    { energy_kcal: 800, carbohydrate_g: 80, fat_g: 30, protein_g: 0 },
  ]),
];

describe("periodStats", () => {
  const stats = periodStats("2026-10-01", "2026-10-07", week, goals, LATER);

  it("counts days in the range and the logged days, which have at least one entry", () => {
    expect(stats.days).toBe(7);
    expect(stats.logged_days).toBe(3);
  });

  it("averages over logged days, leaving out days with no entries", () => {
    expect(stats.averages?.energy_kcal).toEqual({ value: 2100, days_with_unknown: 0 });
    expect(stats.averages?.carbohydrate_g).toEqual({ value: 210, days_with_unknown: 0 });
  });

  it("leaves today out of the averages, adherence, and split, but counts it as logged", () => {
    const result = periodStats("2026-10-01", "2026-10-07", week, goals, "2026-10-05");
    expect(result.logged_days).toBe(3);
    expect(result.averages?.energy_kcal).toEqual({ value: 2250, days_with_unknown: 0 });
    expect(result.adherence).toMatchObject({ days_with_goal: 1, days_over_goal: 1 });
    expect(result.macro_split?.complete).toBe(true);
  });

  it("uses today when it is the only logged day", () => {
    const only = [day("2026-10-05", [{ energy_kcal: 900 }])];
    const result = periodStats("2026-10-01", "2026-10-07", only, goals, "2026-10-05");
    expect(result.averages?.energy_kcal).toEqual({ value: 900, days_with_unknown: 0 });
    expect(result.adherence).toMatchObject({ days_with_goal: 1, days_within_goal: 1 });
  });

  it("counts days where an average nutrient is partly unknown", () => {
    expect(stats.averages?.protein_g).toEqual({ value: 73.3, days_with_unknown: 1 });
    expect(stats.averages?.fibre_g).toEqual({ value: 0, days_with_unknown: 3 });
  });

  it("measures adherence with goal - food + exercise on logged days that have a goal", () => {
    expect(stats.adherence).toEqual({
      days_with_goal: 2,
      days_within_goal: 1,
      days_over_goal: 1,
      days_indeterminate: 0,
      percent: 50,
    });
  });

  it("treats a day with unknown energy as indeterminate and leaves it out of the percentage", () => {
    const result = periodStats(
      "2026-10-02",
      "2026-10-03",
      [day("2026-10-02", [{ energy_kcal: 1900 }, {}]), day("2026-10-03", [{ energy_kcal: 1500 }])],
      goals,
      LATER,
    );
    expect(result.adherence).toEqual({
      days_with_goal: 2,
      days_within_goal: 1,
      days_over_goal: 0,
      days_indeterminate: 1,
      percent: 100,
    });
  });

  it("counts a day with unknown energy as over when the known food already exceeds the allowance", () => {
    const result = periodStats(
      "2026-10-02",
      "2026-10-02",
      [day("2026-10-02", [{ energy_kcal: 2300 }, {}])],
      goals,
      LATER,
    );
    expect(result.adherence).toMatchObject({ days_over_goal: 1, days_indeterminate: 0, percent: 0 });
  });

  it("reports no percentage when every day is indeterminate", () => {
    const result = periodStats(
      "2026-10-02",
      "2026-10-02",
      [day("2026-10-02", [{ energy_kcal: 1900 }, {}])],
      goals,
      LATER,
    );
    expect(result.adherence.percent).toBeNull();
  });

  it("compares the unrounded balance", () => {
    const flat: Goal[] = [
      { effective_from: "2026-10-01", energy_kcal: 2000, protein_g: null, carbohydrate_g: null, fat_g: null },
    ];
    const result = periodStats(
      "2026-10-02",
      "2026-10-02",
      [day("2026-10-02", [{ energy_kcal: 2001 }], 0.6)],
      flat,
      LATER,
    );
    expect(result.adherence).toMatchObject({ days_within_goal: 0, days_over_goal: 1 });
  });

  it("counts a day just at the goal as within it", () => {
    const result = periodStats(
      "2026-10-02",
      "2026-10-02",
      [day("2026-10-02", [{ energy_kcal: 2400 }], 200)],
      goals,
      LATER,
    );
    expect(result.adherence).toMatchObject({ days_with_goal: 1, days_within_goal: 1, percent: 100 });
  });

  it("marks the split partial when a logged entry lacks a macro", () => {
    expect(stats.macro_split).toEqual({
      complete: false,
      unknown_entries: { protein_g: 1, carbohydrate_g: 0, fat_g: 0 },
      shares: {
        protein_g: { kcal: 880, percent: 16.4 },
        carbohydrate_g: { kcal: 2520, percent: 46.8 },
        fat_g: { kcal: 1980, percent: 36.8 },
      },
    });
  });

  it("splits macro energy with 4, 4, and 9 kcal per gram when every macro is known", () => {
    const result = periodStats(
      "2026-10-01",
      "2026-10-01",
      [day("2026-10-01", [{ protein_g: 25, carbohydrate_g: 50, fat_g: 20 }])],
      goals,
      LATER,
    );
    expect(result.macro_split).toEqual({
      complete: true,
      unknown_entries: { protein_g: 0, carbohydrate_g: 0, fat_g: 0 },
      shares: {
        protein_g: { kcal: 100, percent: 20.8 },
        carbohydrate_g: { kcal: 200, percent: 41.7 },
        fat_g: { kcal: 180, percent: 37.5 },
      },
    });
  });

  it("never presents a split over unknown protein as complete", () => {
    const result = periodStats(
      "2026-10-01",
      "2026-10-01",
      [day("2026-10-01", [{ carbohydrate_g: 100, fat_g: 0 }])],
      goals,
      LATER,
    );
    expect(result.macro_split).toEqual({
      complete: false,
      unknown_entries: { protein_g: 1, carbohydrate_g: 0, fat_g: 0 },
      shares: {
        protein_g: { kcal: 0, percent: 0 },
        carbohydrate_g: { kcal: 400, percent: 100 },
        fat_g: { kcal: 0, percent: 0 },
      },
    });
  });

  it.each([
    ["carbohydrate", { protein_g: 20, fat_g: 10 }, { protein_g: 0, carbohydrate_g: 1, fat_g: 0 }],
    ["fat", { protein_g: 20, carbohydrate_g: 50 }, { protein_g: 0, carbohydrate_g: 0, fat_g: 1 }],
  ] as const)("marks the split partial when %s is unknown", (_label, values, unknown_entries) => {
    const result = periodStats("2026-10-01", "2026-10-01", [day("2026-10-01", [values])], goals, LATER);
    expect(result.macro_split).toMatchObject({ complete: false, unknown_entries });
  });

  it("gives no shares when the known macro energy is zero", () => {
    const result = periodStats(
      "2026-10-03",
      "2026-10-03",
      [day("2026-10-03", [{ energy_kcal: 0, protein_g: 0, carbohydrate_g: 0, fat_g: 0 }])],
      goals,
      LATER,
    );
    expect(result.macro_split).toEqual({
      complete: true,
      unknown_entries: { protein_g: 0, carbohydrate_g: 0, fat_g: 0 },
      shares: null,
    });
  });

  it("returns empty results when nothing is logged", () => {
    const result = periodStats("2026-10-01", "2026-10-07", [day("2026-10-04", [])], goals, LATER);
    expect(result).toEqual({
      days: 7,
      logged_days: 0,
      averages: null,
      adherence: {
        days_with_goal: 0,
        days_within_goal: 0,
        days_over_goal: 0,
        days_indeterminate: 0,
        percent: null,
      },
      macro_split: null,
    });
  });

  it("reports no adherence before the first goal", () => {
    const result = periodStats(
      "2026-09-01",
      "2026-09-30",
      [day("2026-09-10", [{ energy_kcal: 1 }])],
      goals,
      LATER,
    );
    expect(result.adherence.percent).toBeNull();
    expect(result.logged_days).toBe(1);
  });

  it("rejects invalid days, days outside the range, and repeated days", () => {
    expect(() => periodStats("2026-10-01", "2026-10-07", [day("2026-10-3", [])], goals, LATER)).toThrow(
      RangeError,
    );
    expect(() => periodStats("2026-10-01", "2026-10-07", [day("2026-10-08", [])], goals, LATER)).toThrow(
      RangeError,
    );
    expect(() =>
      periodStats("2026-10-01", "2026-10-07", [day("2026-10-02", []), day("2026-10-02", [])], goals, LATER),
    ).toThrow(RangeError);
  });

  it("rejects a reversed range", () => {
    expect(() => periodStats("2026-10-07", "2026-10-01", [], goals, LATER)).toThrow(RangeError);
  });
});

describe("dayAdherence", () => {
  it.each([
    ["not logged", day("2026-10-02", []), "not_logged"],
    ["before the first goal", day("2026-10-01", [{ energy_kcal: 100 }]), "no_goal"],
    ["within", day("2026-10-02", [{ energy_kcal: 2200 }]), "within"],
    ["over", day("2026-10-02", [{ energy_kcal: 2201 }]), "over"],
    ["within thanks to exercise", day("2026-10-02", [{ energy_kcal: 2300 }], 100), "within"],
    ["indeterminate", day("2026-10-02", [{ energy_kcal: 1000 }, {}]), "indeterminate"],
    ["over despite unknown entries", day("2026-10-02", [{ energy_kcal: 2300 }, {}]), "over"],
  ] as const)("labels a day %s", (_label, input, expected) => {
    expect(dayAdherence(input, goals)).toBe(expected);
  });

  it("agrees with the period counts", () => {
    const labels = week.map((input) => dayAdherence(input, goals));
    const stats = periodStats("2026-10-01", "2026-10-07", week, goals, LATER);
    expect(labels.filter((label) => label === "within")).toHaveLength(stats.adherence.days_within_goal);
    expect(labels.filter((label) => label === "over")).toHaveLength(stats.adherence.days_over_goal);
    expect(labels.filter((label) => label === "indeterminate")).toHaveLength(
      stats.adherence.days_indeterminate,
    );
  });
});

describe("loggingStreak", () => {
  const today = "2026-12-17";

  it("counts the days in a row up to today, and the longest run", () => {
    const dates = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-15", "2026-12-16", today];
    expect(loggingStreak(dates, today)).toEqual({ current: 3, longest: 4 });
  });

  it("keeps yesterday's streak while today has no entry", () => {
    expect(loggingStreak(["2026-12-15", "2026-12-16"], today)).toEqual({ current: 2, longest: 2 });
  });

  it("ends the streak after a full day with no entry", () => {
    expect(loggingStreak(["2026-12-14", "2026-12-15"], today)).toEqual({ current: 0, longest: 2 });
    expect(loggingStreak(["2026-12-14", "2026-12-15", today], today)).toEqual({ current: 1, longest: 2 });
  });

  it("counts across the end of a month and a year", () => {
    const dates = ["2026-12-30", "2026-12-31", "2027-01-01"];
    expect(loggingStreak(dates, "2027-01-01")).toEqual({ current: 3, longest: 3 });
  });

  it("ignores days after today, and is zero with no entries", () => {
    expect(loggingStreak([today, "2026-12-18"], today)).toEqual({ current: 1, longest: 1 });
    expect(loggingStreak(["2026-12-18"], today)).toEqual({ current: 0, longest: 0 });
    expect(loggingStreak([], today)).toEqual({ current: 0, longest: 0 });
  });
});
