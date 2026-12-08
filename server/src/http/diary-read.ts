import {
  addDays,
  effectiveExercise,
  type getDay,
  goalForDate,
  mcpSchemas,
  NUTRIENT_KEYS,
  type Result,
  remaining,
  resolveDate,
  summariseTotal,
  sumNutrients,
} from "@macros/shared";
import type { z } from "zod";
import { nutrientsOf, presentEntry, presentTotals } from "../diary/present.ts";
import type { DiaryError } from "../diary/service.ts";
import { type HealthStatus, healthStatus } from "../health/claim.ts";
import { earliestLiveStart } from "../health/tokens.ts";
import type { DayRecord, Entry } from "../repository/diary.ts";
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

// Postgres has no year 0, and shared dates stop at 9999.
const FIRST_DATE = "0001-01-01";

export async function readDay(
  deps: DiaryReadDeps,
  input: { date: string; time_zone?: string | undefined },
): Promise<Result<DayOutput, DiaryError>> {
  const result = await readDayWith(deps, input, async () => undefined);
  return result.ok ? { ok: true, value: result.value.day } : result;
}

// The web day view: the get_day output and the day's Apple Health status (SDD 12.3), from one
// snapshot. get_day over MCP leaves the status out.
export async function readWebDay(
  deps: DiaryReadDeps,
  input: { date: string },
): Promise<Result<DayOutput & { health: HealthStatus }, DiaryError>> {
  const result = await readDayWith(deps, input, async (tx, date, entries, record) =>
    healthStatus(date, record, entries, await earliestLiveStart(tx, deps.scope.userId)),
  );
  return result.ok ? { ok: true, value: { ...result.value.day, health: result.value.extra } } : result;
}

async function readDayWith<X>(
  deps: DiaryReadDeps,
  input: { date: string; time_zone?: string | undefined },
  extra: (tx: Executor, date: string, entries: Entry[], record: DayRecord | null) => Promise<X>,
): Promise<Result<{ day: DayOutput; extra: X }, DiaryError>> {
  const resolved = resolveDate(input.date, deps.now(), input.time_zone ?? deps.timeZone);
  if (!resolved.ok) return { ok: false, error: { ...resolved.error } };
  const { date, time_zone } = resolved.value;
  if (date < FIRST_DATE) {
    return {
      ok: false,
      error: { code: "invalid_date", message: "Dates must be in the years 0001 to 9999." },
    };
  }
  // One snapshot: the entries, the day record, and the goals come from the same moment, and the
  // meal totals, the day totals, and remaining are all computed from those same rows.
  const { entries, record, metrics, goals, more } = await deps.db.transaction(
    async (tx) => {
      const data = dataFor(tx, deps.scope);
      const entries = await data.entries.listForDates(date, date);
      const record = await data.days.get(date);
      return {
        entries,
        record,
        metrics: await data.healthMetrics.get(date),
        goals: await data.goals.list(),
        more: await extra(tx, date, entries, record),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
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
  const totals = sumNutrients(entries.map(nutrientsOf));
  const exercise = effectiveExercise(record?.exerciseKcal, metrics?.activeKcal);
  const day: DayOutput = {
    date,
    time_zone,
    meals,
    totals: presentTotals(totals),
    goal: goal
      ? {
          energy_kcal: goal.energy_kcal,
          protein_g: goal.protein_g,
          carbohydrate_g: goal.carbohydrate_g,
          fat_g: goal.fat_g,
        }
      : null,
    remaining: remaining(goal, totals, exercise.kcal),
    water_ml: record?.waterMl ?? null,
    exercise_kcal: record?.exerciseKcal ?? null,
    exercise_source: exercise.source,
    activity: metrics
      ? {
          active_kcal: metrics.activeKcal,
          basal_kcal: metrics.basalKcal,
          steps: metrics.steps,
          weight_kg: metrics.weightKg,
        }
      : null,
    notes: record?.notes ?? null,
    completed: record?.completedAt != null,
    edited_after_completion: record?.editedAfterCompletion ?? false,
  };
  return { ok: true, value: { day, extra: more } };
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

// The days of a month (YYYY-MM) with entries or a completion, for the web's date picker. Years
// 0001 to 9999.
export async function readCalendar(
  deps: Pick<DiaryReadDeps, "db" | "scope">,
  month: string,
): Promise<
  Result<{ month: string; days: { date: string; entries: number; completed: boolean }[] }, DiaryError>
> {
  const match = MONTH.exec(month);
  const year = Number(match?.[1]);
  if (!match || year < 1) {
    return {
      ok: false,
      error: { code: "invalid_request", message: "Use month=YYYY-MM, years 0001 to 9999." },
    };
  }
  const from = `${month}-01`;
  // The last day of the month, without stepping into a year after 9999.
  const to =
    match[2] === "12"
      ? `${match[1]}-12-31`
      : addDays(`${match[1]}-${String(Number(match[2]) + 1).padStart(2, "0")}-01`, -1);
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
  return {
    ok: true,
    value: { month, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) },
  };
}
