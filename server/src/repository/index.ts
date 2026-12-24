import { daysFor, entriesFor, goalsFor, historyFor } from "./diary.ts";
import { foodsFor } from "./foods.ts";
import { healthMetricsFor } from "./health-metrics.ts";
import { operationsFor } from "./operations.ts";
import { savedMealsFor } from "./saved-meals.ts";
import type { Executor, UserScope } from "./scope.ts";
import { supplementsFor } from "./supplements.ts";

// Built once per request (or per transaction) from the request's user (SDD 10.6).
export function dataFor(executor: Executor, scope: UserScope) {
  return {
    scope,
    foods: foodsFor(executor, scope),
    entries: entriesFor(executor, scope),
    history: historyFor(executor, scope),
    goals: goalsFor(executor, scope),
    days: daysFor(executor, scope),
    healthMetrics: healthMetricsFor(executor, scope),
    operations: operationsFor(executor, scope),
    savedMeals: savedMealsFor(executor, scope),
    supplements: supplementsFor(executor, scope),
  };
}

export type DataAccess = ReturnType<typeof dataFor>;
export type { Executor, UserScope } from "./scope.ts";
export { databaseNow, mcpScope, WEB_CLIENT, webScope } from "./scope.ts";
