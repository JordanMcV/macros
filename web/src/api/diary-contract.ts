// The JSON API for the web diary (plan M4). Every endpoint here is Missing: the server implements it
// in M2. JSON fields are snake_case. Errors use { error: "<code>", message?, issues? }.
//
// The writes reuse the MCP tools in shared/src/mcp/tools.ts. Each write endpoint takes exactly the
// tool's input schema as its body and answers with exactly the tool's output schema, so the server
// can run one handler for both, and the web, the MCP tools, and the API cannot drift apart. The
// server validates every body with the tool's zod schema. Reads reuse the shared schemas where a
// tool returns the same thing.
//
// Common rules:
// - Every route needs a session: 401 unauthenticated otherwise (see contract.ts).
// - Every write carries an idempotency_key. The same key with the same body returns the stored
//   result. The same key with a different body answers 409 idempotency_conflict. The SPA builds the
//   whole body with a new key when the user acts, and a retry resends that body unchanged.
// - Every diary write answers with the operation id, the resolved date and time zone, the affected
//   entries, and the new day totals and remaining values with completeness (DiaryWriteResult).
// - The SPA always sends explicit ISO dates. "today" and "yesterday" stay MCP conveniences.
// - Error codes and statuses, as the diary and food services on m2/diary return them
//   (server/src/diary, server/src/foods, server/src/ledger):
//   - 400 invalid_request, with the zod issues in the message.
//   - 400 invalid_date and invalid_time_zone (shared/src/dates.ts).
//   - 400 the QuantityError codes of shared/src/quantity.ts: invalid_shape, not_finite,
//     not_positive, above_limit, unknown_serving, no_conversion, conflicting_density,
//     invalid_conversion.
//   - 400 not_rescalable: a quantity change on a quick-add entry.
//   - 404 not_found: an entry or an operation the user cannot see.
//   - 404 food_not_found: a food the user cannot see, with food_ids.
//   - 409 version_conflict (with current_version), undo_conflict, undo_expired (after 7 days),
//     not_undoable (set_day and create_food), already_undone, idempotency_conflict.
// - Undo of an undo is a redo: the SPA offers Redo with the undo result's operation_id.

import type {
  copyMeal,
  createFood,
  deleteEntries,
  GoalKey,
  getDay,
  getSummary,
  logFoods,
  mcpSchemas,
  Quantity,
  quickAdd,
  searchFoods,
  setDay,
  undo,
  updateEntry,
} from "@macros/shared";
import type { z } from "zod";

export type IsoDate = string;

type Input<T extends { inputSchema: z.ZodType }> = z.input<T["inputSchema"]>;
type Output<T extends { outputSchema: z.ZodType }> = z.output<T["outputSchema"]>;

export type Meal = z.infer<typeof mcpSchemas.meal>;
export type Entry = z.infer<typeof mcpSchemas.entry>;
export type Totals = z.infer<typeof mcpSchemas.totals>;
export type TotalSummary = z.infer<typeof mcpSchemas.totalSummary>;
export type Remaining = z.infer<typeof mcpSchemas.remaining>;
export type DaySummary = z.infer<typeof mcpSchemas.daySummary>;
export type DiaryWriteResult = z.infer<typeof mcpSchemas.diaryWriteResult>;
export type PeriodStats = z.infer<typeof mcpSchemas.periodStats>;
// food_revision is the fingerprint of the food's basis and nutrients that log_foods compares (shared
// on m2/diary). This branch's shared schema predates it; the intersection goes when they merge.
export type Food = Output<typeof searchFoods>["foods"][number] & { food_revision: string };

// --- Day ---

// GET /api/diary/days/:date -> the get_day output. Entry `client` is "web" or the connected app's
// name, for example "Claude"; the day view shows "via Claude".
export type Day = Output<typeof getDay>;

// GET /api/diary/calendar?month=YYYY-MM -> the days of that month with entries or a completion,
// for the date picker. Days with neither are left out.
export interface CalendarMonth {
  month: string;
  days: { date: IsoDate; entries: number; completed: boolean }[];
}

// --- Diary writes: POST, body = the tool input, response = the tool output ---

// POST /api/diary/log-foods
export type LogFoodsRequest = Input<typeof logFoods>;
export type LogFoodsResult = Output<typeof logFoods>;

// POST /api/diary/quick-add
export type QuickAddRequest = Input<typeof quickAdd>;
export type QuickAddResult = Output<typeof quickAdd>;

// POST /api/diary/update-entry
export type UpdateEntryRequest = Input<typeof updateEntry>;
export type UpdateEntryResult = Output<typeof updateEntry>;

// POST /api/diary/delete-entries. "Remove all" in the meal menu sends every entry id of the meal.
export type DeleteEntriesRequest = Input<typeof deleteEntries>;
export type DeleteEntriesResult = Output<typeof deleteEntries>;

// POST /api/diary/copy-meal. "Copy from a date" and "Copy to a date" in the meal menu.
export type CopyMealRequest = Input<typeof copyMeal>;
export type CopyMealResult = Output<typeof copyMeal>;

// POST /api/diary/set-day. Water, exercise, notes, completion. Not undoable.
export type SetDayRequest = Input<typeof setDay>;
export type SetDayResult = Output<typeof setDay>;

// POST /api/diary/undo
export type UndoRequest = Input<typeof undo>;
export type UndoResult = Output<typeof undo>;

// --- Foods ---

// GET /api/foods/search?q=<text>&limit=<1..20> or ?barcode=<digits> -> the search_foods output.
export interface FoodSearchResult {
  foods: Food[];
}

// The quantity of the user's last entry of this food, so the serving picker starts there.
export interface RecentFood {
  food: Food;
  last_quantity: Quantity;
  last_logged_at: string;
}

// GET /api/foods/recent?limit=<1..50>. Foods the user logged, newest first, one row per food.
export interface RecentFoods {
  foods: RecentFood[];
}

// GET /api/foods/frequent?limit=<1..50>. Foods the user logged most in the last 90 days.
export interface FrequentFoods {
  foods: (RecentFood & { times_logged: number })[];
}

// GET /api/foods/mine. The user's custom foods, by name.
export interface MyFoods {
  foods: Food[];
}

// POST /api/foods -> the create_food output. Body = the create_food input.
export type CreateFoodRequest = Input<typeof createFood>;
export type CreateFoodResult = Omit<Output<typeof createFood>, "food"> & { food: Food };

// --- Goals (SDD 14) ---

export type GoalValues = Record<GoalKey, number | null>;

export interface GoalRow extends GoalValues {
  effective_from: IsoDate;
}

// GET /api/goals -> every goal row, newest effective_from first, and the one in force today in the
// user's time zone. current is null before the first goal.
export interface Goals {
  today: IsoDate;
  current: GoalRow | null;
  history: GoalRow[];
}

// GET /api/goals/impact?effective_from=YYYY-MM-DD -> what a goal from that date restates: the
// logged days from effective_from up to today, which the page shows before a backdated save.
export interface GoalImpact {
  effective_from: IsoDate;
  logged_days: number;
}

// POST /api/goals. Sets the goal from effective_from on. A row with the same effective_from is
// replaced. energy_kcal is required; a null macro means no target for it. 400 invalid_request for
// an effective_from after today, or a value out of range (energy 0 to 10,000 kcal, macros 0 to
// 2,000 g). Answers the new Goals.
export interface SetGoalRequest extends GoalValues {
  idempotency_key: string;
  effective_from: IsoDate;
  energy_kcal: number;
}

// --- Reports (SDD 14) ---

// "within" and "over" compare energy with the goal plus exercise, at full precision. A day with
// unknown energy entries is "indeterminate" unless its known energy is already over.
export type DayAdherence = "within" | "over" | "indeterminate" | "no_goal" | "not_logged";

export type ReportDay = Output<typeof getSummary>["days"][number] & {
  logged: boolean;
  goal: GoalValues | null;
  adherence: DayAdherence;
};

// GET /api/reports?from=YYYY-MM-DD&to=YYYY-MM-DD -> the get_summary output, with each day's goal
// and adherence added, and the goal in force on `to` for the macro table. At most 366 days.
export type Report = Omit<Output<typeof getSummary>, "days"> & {
  days: ReportDay[];
  goal: GoalRow | null;
};
