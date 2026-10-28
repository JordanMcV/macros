import { dayCount, isIsoDate } from "./dates.ts";
import { type Goal, goalForDate, remaining } from "./goals.ts";
import { NUTRIENT_KEYS, type NutrientKey } from "./nutrients.ts";
import { roundNutrient, roundPercent } from "./rounding.ts";
import { mergeTotals, type Totals } from "./totals.ts";

// Atwater general factors. Fibre and alcohol are left out of the split.
export const KCAL_PER_GRAM = { protein_g: 4, carbohydrate_g: 4, fat_g: 9 } as const;

export type MacroKey = keyof typeof KCAL_PER_GRAM;

export interface PeriodDay {
  date: string;
  totals: Totals;
  completed: boolean;
  exercise_kcal: number;
}

// `value` is the mean of the known daily totals. It is a lower bound when days_with_unknown > 0.
export interface PeriodAverage {
  value: number;
  days_with_unknown: number;
}

export interface PeriodStats {
  days: number;
  logged_days: number;
  completed_days: number;
  averages: Record<NutrientKey, PeriodAverage> | null;
  adherence: { days_with_goal: number; days_within_goal: number; percent: number | null };
  macro_split: Record<MacroKey, { kcal: number; percent: number }> | null;
}

// A day counts as logged when it has an entry or is marked complete; a completed empty day is a real
// zero. Averages, adherence, and the macro split use logged days only. A logged day is within its
// goal when remaining energy (goal - food + exercise) is zero or more. Days omitted from `days` are
// not logged.
export function periodStats(
  from: string,
  to: string,
  days: readonly PeriodDay[],
  goals: readonly Goal[],
): PeriodStats {
  const span = dayCount(from, to);
  const seen = new Set<string>();
  for (const day of days) {
    if (!isIsoDate(day.date) || day.date < from || day.date > to || seen.has(day.date)) {
      throw new RangeError(`Day ${day.date} is invalid, outside ${from}..${to}, or repeated`);
    }
    seen.add(day.date);
  }

  const logged = days.filter((day) => day.totals.entries > 0 || day.completed);
  const completedDays = days.filter((day) => day.completed).length;

  let daysWithGoal = 0;
  let daysWithinGoal = 0;
  for (const day of logged) {
    const energy = remaining(goalForDate(goals, day.date), day.totals, day.exercise_kcal)?.energy_kcal;
    if (energy) {
      daysWithGoal += 1;
      daysWithinGoal += energy.remaining >= 0 ? 1 : 0;
    }
  }

  const sum = mergeTotals(logged.map((day) => day.totals));
  return {
    days: span,
    logged_days: logged.length,
    completed_days: completedDays,
    averages: averages(logged, sum),
    adherence: {
      days_with_goal: daysWithGoal,
      days_within_goal: daysWithinGoal,
      percent: daysWithGoal === 0 ? null : roundPercent((daysWithinGoal / daysWithGoal) * 100),
    },
    macro_split: macroSplit(sum),
  };
}

function averages(logged: readonly PeriodDay[], sum: Totals): Record<NutrientKey, PeriodAverage> | null {
  if (logged.length === 0) {
    return null;
  }
  const result = {} as Record<NutrientKey, PeriodAverage>;
  for (const key of NUTRIENT_KEYS) {
    result[key] = {
      value: roundNutrient(key, sum.nutrients[key].value / logged.length),
      days_with_unknown: logged.filter((day) => day.totals.nutrients[key].unknown > 0).length,
    };
  }
  return result;
}

function macroSplit(totals: Totals): PeriodStats["macro_split"] {
  const keys = Object.keys(KCAL_PER_GRAM) as MacroKey[];
  const kcal = Object.fromEntries(
    keys.map((key) => [key, totals.nutrients[key].value * KCAL_PER_GRAM[key]]),
  ) as Record<MacroKey, number>;
  const total = keys.reduce((sum, key) => sum + kcal[key], 0);
  if (total === 0) {
    return null;
  }
  return Object.fromEntries(
    keys.map((key) => [
      key,
      { kcal: roundNutrient("energy_kcal", kcal[key]), percent: roundPercent((kcal[key] / total) * 100) },
    ]),
  ) as Record<MacroKey, { kcal: number; percent: number }>;
}
