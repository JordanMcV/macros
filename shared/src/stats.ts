import { addDays, dayCount, isIsoDate } from "./dates.ts";
import { balance, type Goal, goalForDate } from "./goals.ts";
import { NUTRIENT_KEYS, type NutrientKey } from "./nutrients.ts";
import { roundNutrient, roundPercent } from "./rounding.ts";
import { mergeTotals, type Totals } from "./totals.ts";

// Atwater general factors. Fibre and alcohol are left out of the split.
export const KCAL_PER_GRAM = { protein_g: 4, carbohydrate_g: 4, fat_g: 9 } as const;

export type MacroKey = keyof typeof KCAL_PER_GRAM;

export interface PeriodDay {
  date: string;
  totals: Totals;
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
  averages: Record<NutrientKey, PeriodAverage> | null;
  adherence: Adherence;
  macro_split: MacroSplit | null;
}

// `percent` is days_within_goal over the determinate days (within plus over). A day with unknown
// energy entries is indeterminate, unless its known food already exceeds the allowance.
export interface Adherence {
  days_with_goal: number;
  days_within_goal: number;
  days_over_goal: number;
  days_indeterminate: number;
  percent: number | null;
}

// Shares of the known macro energy. `complete` is false when any logged entry lacks a macro, and the
// split must then be shown as partial. `shares` is null when the known macro energy is zero.
export interface MacroSplit {
  complete: boolean;
  unknown_entries: Record<MacroKey, number>;
  shares: Record<MacroKey, { kcal: number; percent: number }> | null;
}

// A day counts as logged when it has at least one entry. Averages, adherence, and the macro split
// leave out `today`, the day in progress, unless it is the only logged day. They use unrounded
// values; the result is rounded once. Days omitted from `days` are not logged.
export function periodStats(
  from: string,
  to: string,
  days: readonly PeriodDay[],
  goals: readonly Goal[],
  today: string,
): PeriodStats {
  const span = dayCount(from, to);
  const seen = new Set<string>();
  for (const day of days) {
    if (!isIsoDate(day.date) || day.date < from || day.date > to || seen.has(day.date)) {
      throw new RangeError(`Day ${day.date} is invalid, outside ${from}..${to}, or repeated`);
    }
    seen.add(day.date);
  }

  const logged = days.filter(isLogged);
  const settled = logged.filter((day) => day.date !== today);
  const pool = settled.length > 0 ? settled : logged;
  const sum = mergeTotals(pool.map((day) => day.totals));
  return {
    days: span,
    logged_days: logged.length,
    averages: averages(pool, sum),
    adherence: adherence(pool, goals),
    macro_split: pool.length === 0 ? null : macroSplit(sum),
  };
}

export type DayAdherence = "within" | "over" | "indeterminate" | "no_goal" | "not_logged";

export function isLogged(day: Pick<PeriodDay, "totals">): boolean {
  return day.totals.entries > 0;
}

export interface LoggingStreak {
  current: number;
  longest: number;
}

// Runs of consecutive logged days, up to `today`. `dates` are the logged dates, ascending and
// distinct. A run that ends yesterday is still current: today can extend it until the day is over.
export function loggingStreak(dates: readonly string[], today: string): LoggingStreak {
  let run = 0;
  let longest = 0;
  let last: string | null = null;
  for (const date of dates) {
    if (date > today) {
      break;
    }
    run = last !== null && addDays(last, 1) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    last = date;
  }
  const current = last !== null && (last === today || addDays(last, 1) === today) ? run : 0;
  return { current, longest };
}

// One day against the energy goal in force on it, at full precision: over when the known food
// already exceeds goal + exercise, indeterminate when some entries have unknown energy, else within.
// periodStats counts with this function, so per-day labels and the totals cannot disagree.
export function dayAdherence(day: PeriodDay, goals: readonly Goal[]): DayAdherence {
  if (!isLogged(day)) {
    return "not_logged";
  }
  const target = goalForDate(goals, day.date)?.energy_kcal ?? null;
  if (target === null) {
    return "no_goal";
  }
  const energy = day.totals.nutrients.energy_kcal;
  if (balance(target, energy.value, day.exercise_kcal) < 0) {
    return "over";
  }
  return energy.unknown > 0 ? "indeterminate" : "within";
}

function adherence(logged: readonly PeriodDay[], goals: readonly Goal[]): Adherence {
  const result = { days_with_goal: 0, days_within_goal: 0, days_over_goal: 0, days_indeterminate: 0 };
  for (const day of logged) {
    const label = dayAdherence(day, goals);
    if (label === "no_goal" || label === "not_logged") {
      continue;
    }
    result.days_with_goal += 1;
    if (label === "over") {
      result.days_over_goal += 1;
    } else if (label === "indeterminate") {
      result.days_indeterminate += 1;
    } else {
      result.days_within_goal += 1;
    }
  }
  const determinate = result.days_within_goal + result.days_over_goal;
  return {
    ...result,
    percent: determinate === 0 ? null : roundPercent((result.days_within_goal / determinate) * 100),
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

function macroSplit(totals: Totals): MacroSplit {
  const keys = Object.keys(KCAL_PER_GRAM) as MacroKey[];
  const kcal = (key: MacroKey) => totals.nutrients[key].value * KCAL_PER_GRAM[key];
  const total = keys.reduce((sum, key) => sum + kcal(key), 0);
  const unknown_entries = Object.fromEntries(
    keys.map((key) => [key, totals.nutrients[key].unknown]),
  ) as Record<MacroKey, number>;
  return {
    complete: keys.every((key) => unknown_entries[key] === 0),
    unknown_entries,
    shares:
      total === 0
        ? null
        : (Object.fromEntries(
            keys.map((key) => [
              key,
              {
                kcal: roundNutrient("energy_kcal", kcal(key)),
                percent: roundPercent((kcal(key) / total) * 100),
              },
            ]),
          ) as MacroSplit["shares"]),
  };
}
