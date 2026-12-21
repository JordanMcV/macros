import {
  addDays,
  type DayAdherence,
  dayAdherence,
  dayCount,
  effectiveExercise,
  getSummary,
  goalForDate,
  isLogged,
  type LoggingStreak,
  localDate,
  loggingStreak,
  mcpSchemas,
  type PeriodDay,
  periodStats,
  type Result,
  resolveDate,
  sumNutrients,
} from "@macros/shared";
import { z } from "zod";
import { nutrientsOf, presentTotals } from "../diary/present.ts";
import { type GoalRow, type GoalValues, goalValues, toRow } from "../goals/service.ts";
import type { Entry } from "../repository/diary.ts";
import { databaseNow, dataFor, type Executor, type UserScope } from "../repository/index.ts";

export interface ReportServiceDeps {
  db: Executor;
  scope: UserScope;
  timeZone: string;
}

export type ReportError = { code: string; message: string };
type SummaryOutput = z.infer<typeof getSummary.outputSchema>;

// The web contract's report (web/src/api/diary-contract.ts): the get_summary output, each day's goal
// and adherence, the goal in force on `to`, and the streak as of today, whatever the range.
export type ReportDay = SummaryOutput["days"][number] & {
  logged: boolean;
  goal: GoalValues | null;
  adherence: DayAdherence;
};
export type Report = Omit<SummaryOutput, "days"> & {
  days: ReportDay[];
  goal: GoalRow | null;
  streak: LoggingStreak;
};

// Postgres has no year 0, and shared dates stop at 9999.
export const FIRST_DATE = "0001-01-01";

const invalid = (message: string): { ok: false; error: ReportError } => ({
  ok: false,
  error: { code: "invalid_request", message },
});

export function reportService(deps: ReportServiceDeps) {
  const { db, scope } = deps;

  return {
    // Every day from `from` to `to`, at most 366. Stats and per-day adherence come from the same
    // full-precision totals and the same shared functions, so they cannot disagree (SDD 14).
    async summary(raw: z.input<typeof getSummary.inputSchema>): Promise<Result<Report, ReportError>> {
      const parsed = getSummary.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(z.prettifyError(parsed.error));
      }
      const zone = parsed.data.time_zone ?? deps.timeZone;
      const now = await databaseNow(db);
      const from = resolveDate(parsed.data.from, now, zone);
      const to = resolveDate(parsed.data.to, now, zone);
      if (!from.ok || !to.ok) {
        return invalid((from.ok ? null : from.error.message) ?? (to.ok ? "" : to.error.message));
      }
      if (from.value.date < FIRST_DATE || to.value.date < FIRST_DATE) {
        return invalid("Dates must be in the years 0001 to 9999.");
      }
      if (
        to.value.date < from.value.date ||
        dayCount(from.value.date, to.value.date) > mcpSchemas.MAX_SUMMARY_DAYS
      ) {
        return invalid(`to must be on or after from, at most ${mcpSchemas.MAX_SUMMARY_DAYS} days.`);
      }

      const today = localDate(now, zone);
      const data = dataFor(db, scope);
      const [entries, records, metricRows, goalRows, loggedDates] = await Promise.all([
        data.entries.listForDates(from.value.date, to.value.date),
        data.days.listForDates(from.value.date, to.value.date),
        data.healthMetrics.listForDates(from.value.date, to.value.date),
        data.goals.list(),
        data.days.loggedDates(FIRST_DATE, today),
      ]);
      const goals = goalRows.map(toRow);
      const byDate = new Map<string, Entry[]>();
      for (const entry of entries) {
        byDate.set(entry.localDate, [...(byDate.get(entry.localDate) ?? []), entry]);
      }
      const exerciseByDate = new Map(records.map((record) => [record.localDate, record.exerciseKcal]));
      const metricsByDate = new Map(metricRows.map((row) => [row.localDate, row]));

      const days: PeriodDay[] = [];
      // By count, not by date comparison: the day after 9999-12-31 does not exist.
      for (let index = 0; index < dayCount(from.value.date, to.value.date); index += 1) {
        const date = addDays(from.value.date, index);
        days.push({
          date,
          totals: sumNutrients((byDate.get(date) ?? []).map(nutrientsOf)),
          exercise_kcal: effectiveExercise(exerciseByDate.get(date), metricsByDate.get(date)?.activeKcal)
            .kcal,
        });
      }

      const goalOnTo = goalForDate(goals, to.value.date);
      return {
        ok: true,
        value: {
          from: from.value.date,
          to: to.value.date,
          time_zone: zone,
          days: days.map((day) => ({
            date: day.date,
            totals: presentTotals(day.totals),
            exercise_kcal: day.exercise_kcal,
            logged: isLogged(day),
            goal: goalValues(goalForDate(goals, day.date)),
            adherence: dayAdherence(day, goals),
          })),
          stats: periodStats(from.value.date, to.value.date, days, goals, today),
          streak: loggingStreak(loggedDates, today),
          goal: goalOnTo
            ? (goals.find((row) => row.effective_from === goalOnTo.effective_from) ?? null)
            : null,
        },
      };
    },
  };
}

export type ReportService = ReturnType<typeof reportService>;
