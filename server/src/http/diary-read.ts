import {
  addDays,
  type getDay,
  goalForDate,
  mcpSchemas,
  NUTRIENT_KEYS,
  type Result,
  resolveDate,
  summariseTotal,
  sumNutrients,
} from "@macros/shared";
import type { z } from "zod";
import { nutrientsOf, presentEntry, summariseDay } from "../diary/present.ts";
import type { DiaryError } from "../diary/service.ts";
import type { Entry } from "../repository/diary.ts";
import { dataFor, type Executor, type UserScope } from "../repository/index.ts";

// The diary reads (get_day and the web calendar). They sit in the transport layer until they move
// to server/src/diary; they use only the repository, the service's presenters, and shared code.

type DayOutput = z.infer<typeof getDay.outputSchema>;
type Totals = DayOutput["totals"];

export interface DiaryReadDeps {
  db: Executor;
  scope: UserScope;
  timeZone: string;
  now: () => Date;
}

function totalsOf(entries: readonly Entry[]): Totals {
  const totals = sumNutrients(entries.map(nutrientsOf));
  return {
    entries: totals.entries,
    nutrients: Object.fromEntries(
      NUTRIENT_KEYS.map((key) => [key, summariseTotal(totals, key)]),
    ) as Totals["nutrients"],
  };
}

export async function readDay(
  deps: DiaryReadDeps,
  input: { date: string; time_zone?: string | undefined },
): Promise<Result<DayOutput, DiaryError>> {
  const resolved = resolveDate(input.date, deps.now(), input.time_zone ?? deps.timeZone);
  if (!resolved.ok) return { ok: false, error: { ...resolved.error } };
  const { date, time_zone } = resolved.value;
  const data = dataFor(deps.db, deps.scope);
  const [entries, record, goals, summary] = await Promise.all([
    data.entries.listForDates(date, date),
    data.days.get(date),
    data.goals.list(),
    summariseDay(data, date),
  ]);
  const goal = goalForDate(
    goals.map((row) => ({
      effective_from: row.effectiveFrom,
      energy_kcal: row.energyKcal,
      protein_g: row.proteinG,
      carbohydrate_g: row.carbohydrateG,
      fat_g: row.fatG,
    })),
    date,
  );
  const meals = Object.fromEntries(
    mcpSchemas.MEALS.map((meal) => {
      const inMeal = entries.filter((entry) => entry.meal === meal);
      return [meal, { entries: inMeal.map(presentEntry), totals: totalsOf(inMeal) }];
    }),
  ) as DayOutput["meals"];
  return {
    ok: true,
    value: {
      date,
      time_zone,
      meals,
      totals: summary.totals,
      goal: goal
        ? {
            energy_kcal: goal.energy_kcal,
            protein_g: goal.protein_g,
            carbohydrate_g: goal.carbohydrate_g,
            fat_g: goal.fat_g,
          }
        : null,
      remaining: summary.remaining,
      water_ml: record?.waterMl ?? null,
      exercise_kcal: record?.exerciseKcal ?? null,
      notes: record?.notes ?? null,
      completed: record?.completedAt != null,
      edited_after_completion: record?.editedAfterCompletion ?? false,
    },
  };
}

// The days of a month (YYYY-MM) with entries or a completion, for the web's date picker.
export async function readCalendar(deps: Pick<DiaryReadDeps, "db" | "scope">, month: string) {
  const from = `${month}-01`;
  const to = addDays(`${nextMonth(month)}-01`, -1);
  const data = dataFor(deps.db, deps.scope);
  const [entries, records] = await Promise.all([
    data.entries.listForDates(from, to),
    data.days.listForDates(from, to),
  ]);
  const days = new Map<string, { date: string; entries: number; completed: boolean }>();
  const day = (date: string) => days.get(date) ?? { date, entries: 0, completed: false };
  for (const entry of entries) {
    const current = day(entry.localDate);
    days.set(entry.localDate, { ...current, entries: current.entries + 1 });
  }
  for (const record of records) {
    if (record.completedAt) days.set(record.localDate, { ...day(record.localDate), completed: true });
  }
  return { month, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

function nextMonth(month: string): string {
  const [year = 0, index = 0] = month.split("-").map(Number);
  return index === 12 ? `${year + 1}-01` : `${year}-${String(index + 1).padStart(2, "0")}`;
}
