import { and, asc, between, eq } from "drizzle-orm";
import { healthDayMetrics } from "../db/schema.ts";
import type { Executor, UserScope } from "./scope.ts";

export type HealthDayMetrics = typeof healthDayMetrics.$inferSelect;
export type HealthMetricValues = Pick<HealthDayMetrics, "activeKcal" | "basalKcal" | "steps" | "weightKg">;

// The activity totals the iPhone app reads from Apple Health, one row per day.
export function healthMetricsFor(executor: Executor, scope: UserScope) {
  const owned = eq(healthDayMetrics.userId, scope.userId);
  return {
    async get(localDate: string): Promise<HealthDayMetrics | null> {
      const [row] = await executor
        .select()
        .from(healthDayMetrics)
        .where(and(owned, eq(healthDayMetrics.localDate, localDate)));
      return row ?? null;
    },

    listForDates(from: string, to: string): Promise<HealthDayMetrics[]> {
      return executor
        .select()
        .from(healthDayMetrics)
        .where(and(owned, between(healthDayMetrics.localDate, from, to)))
        .orderBy(asc(healthDayMetrics.localDate));
    },

    // Replaces the day's values: Health is the source, so a value it no longer has becomes null.
    async put(localDate: string, values: HealthMetricValues): Promise<void> {
      await executor
        .insert(healthDayMetrics)
        .values({ ...values, userId: scope.userId, localDate })
        .onConflictDoUpdate({
          target: [healthDayMetrics.userId, healthDayMetrics.localDate],
          set: { ...values, updatedAt: new Date() },
        });
    },
  };
}
