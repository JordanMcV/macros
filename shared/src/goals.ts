import { roundNutrient } from "./rounding.ts";
import type { Totals } from "./totals.ts";

export const GOAL_KEYS = ["energy_kcal", "protein_g", "carbohydrate_g", "fat_g"] as const;

export type GoalKey = (typeof GOAL_KEYS)[number];

// A null target means the user set no goal for that value.
export type Goal = Record<GoalKey, number | null> & { effective_from: string };

// When some entries lack the nutrient, `remaining` is an upper bound.
export interface RemainingValue {
  goal: number;
  food: number;
  exercise: number;
  remaining: number;
  unknown_entries: number;
}

export type Remaining = Record<GoalKey, RemainingValue | null>;

// The goal with the latest effective_from on or before the date. Null before the first goal.
export function goalForDate<G extends { effective_from: string }>(
  goals: readonly G[],
  date: string,
): G | null {
  let found: G | null = null;
  for (const goal of goals) {
    if (goal.effective_from <= date && (found === null || goal.effective_from > found.effective_from)) {
      found = goal;
    }
  }
  return found;
}

// Remaining = goal - food + exercise, as in MFP. Adherence uses the same formula, unrounded.
export function balance(goal: number, food: number, exercise: number): number {
  return goal - food + exercise;
}

export type ExerciseSource = "manual" | "health";

// The exercise calories a day credits: the manual value when the user set one (0 included), else
// the active energy that the iPhone app read from Apple Health, else none.
export function effectiveExercise(
  manualKcal: number | null | undefined,
  activeKcal: number | null | undefined,
): { kcal: number; source: ExerciseSource | null } {
  if (manualKcal != null) return { kcal: manualKcal, source: "manual" };
  if (activeKcal != null) return { kcal: activeKcal, source: "health" };
  return { kcal: 0, source: null };
}

// Display values, rounded once from unrounded inputs. Exercise adds to energy only; macro targets do
// not grow with exercise.
export function remaining(goal: Goal | null, totals: Totals, exerciseKcal: number): Remaining | null {
  if (goal === null) {
    return null;
  }
  const result = {} as Remaining;
  for (const key of GOAL_KEYS) {
    const target = goal[key];
    const { value: food, unknown } = totals.nutrients[key];
    const exercise = key === "energy_kcal" ? exerciseKcal : 0;
    result[key] =
      target === null
        ? null
        : {
            goal: target,
            food: roundNutrient(key, food),
            exercise: roundNutrient("energy_kcal", exercise),
            remaining: roundNutrient(key, balance(target, food, exercise)),
            unknown_entries: unknown,
          };
  }
  return result;
}
