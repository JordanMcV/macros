// The JSON API for the web diary (plan M4), as the server implements it in server/src/api (diary,
// foods, saved meals, goals, reports). JSON fields are snake_case. Errors use { error: "<code>", message?, issues? }.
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
//   - 400 not_quick_add: a label or value change on a food entry.
//   - 404 not_found: an entry or an operation the user cannot see.
//   - 404 food_not_found: a food the user cannot see, with food_ids.
//   - 409 version_conflict (with current_version), undo_conflict, undo_expired (after 7 days),
//     not_undoable (set_day and create_food), already_undone, idempotency_conflict.
// - Undo of an undo is a redo: the SPA offers Redo with the undo result's operation_id.

import type {
  copyMeal,
  createFood,
  createSavedMeal,
  deleteEntries,
  deleteSavedMeal,
  editSavedMeal,
  GoalKey,
  getDay,
  getSavedMeal,
  getSummary,
  listSavedMeals,
  logFoods,
  logSavedMeal,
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
export type Food = Output<typeof searchFoods>["foods"][number];

// --- Day ---

// GET /api/diary/days/:date -> the get_day output. Entry `client` is "web" or the connected app's
// name, for example "Claude"; the day view shows "via Claude".
export type Day = Output<typeof getDay>;

// GET /api/diary/calendar?month=YYYY-MM -> the days of that month with entries, for the date
// picker. Days without entries are left out.
export interface CalendarMonth {
  month: string;
  days: { date: IsoDate; entries: number }[];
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

// POST /api/diary/set-day. Water, exercise, notes. Not undoable.
export type SetDayRequest = Input<typeof setDay>;
export type SetDayResult = Output<typeof setDay>;

// POST /api/diary/undo
export type UndoRequest = Input<typeof undo>;
export type UndoResult = Output<typeof undo>;

// POST /api/diary/log-saved-meal. Logs every item of a saved meal with current food data, as one
// operation that one undo reverses. 409 version_conflict when the saved meal changed, 409
// saved_meal_item_unavailable (with item, item_id, food_id, reason) when an item cannot be logged,
// 404 not_found when the saved meal is gone.
export type LogSavedMealRequest = Input<typeof logSavedMeal>;
export type LogSavedMealResult = Output<typeof logSavedMeal>;

// --- Saved meals (SDD 10.7; server/src/api/saved-meals.ts) ---

export type SavedMeal = z.infer<typeof mcpSchemas.savedMeal>;
export type SavedMealItem = SavedMeal["items"][number];
export type PreviewTotals = z.infer<typeof mcpSchemas.previewTotals>;
export type PreviewTotal = PreviewTotals["nutrients"][keyof PreviewTotals["nutrients"]];

// GET /api/saved-meals?q=<part of the name>&offset=<n> -> 20 saved meals per page, by name, with
// `total`, the number that match.
export type SavedMealList = Output<typeof listSavedMeals>;

// GET /api/saved-meals/:id -> one saved meal, or 404 not_found. Each item also has its food's live
// servings, basis, and unrounded values per 100, for the editor's serving picker and preview.
export type SavedMealDetail = z.output<typeof getSavedMeal.outputSchema>;
export type SavedMealDetailItem = SavedMealDetail["items"][number];

// POST /api/saved-meals. Body = the create_saved_meal input: explicit items, or from_date with
// diary_meal. 409 name_taken, 409 saved_meal_limit, 400 no_items or too_many_items (with
// food_entries and quick_add_entry_ids), and the log_foods item codes. Not undoable.
export type CreateSavedMealRequest = Input<typeof createSavedMeal>;
export type CreateSavedMealResult = Output<typeof createSavedMeal>;

// PATCH /api/saved-meals/:id { version, name?, items? }. Answers the SavedMeal. No idempotency key:
// the version guards a repeat. 409 version_conflict (with current_version), 409 name_taken.
export type EditSavedMealRequest = z.input<typeof editSavedMeal.inputSchema>;

// DELETE /api/saved-meals/:id { version }. 409 version_conflict. Logged entries stay.
export type DeleteSavedMealRequest = z.input<typeof deleteSavedMeal.inputSchema>;
export type DeleteSavedMealResult = z.output<typeof deleteSavedMeal.outputSchema>;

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

// GET /api/foods/recent?limit=<1..100>. Foods the user logged, newest first, one row per food.
export interface RecentFoods {
  foods: RecentFood[];
}

// GET /api/foods/frequent?limit=<1..100>. Foods the user logged most in the last 90 days.
export interface FrequentFoods {
  foods: (RecentFood & { times_logged: number })[];
}

// GET /api/foods/pairings?food_id=&date=&meal=. Foods logged in the same meal as food_id in at
// least 2 meals dated in the 90 days up to date, most shared first, at most 5. Foods already in that
// meal on that date are left out. A retired serving comes back as grams or millilitres. `slots` is how many meals had food_id; last_quantity is from the newest shared meal.
export interface FoodPairings {
  slots: number;
  foods: { food: Food; last_quantity: Quantity; times_paired: number }[];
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
// and adherence added, and the goal in force on `to` for the macro table. At most 366 days. streak
// counts days in a row with an entry, up to today, whatever the range.
export type Report = Omit<Output<typeof getSummary>, "days"> & {
  days: ReportDay[];
  goal: GoalRow | null;
  streak: { current: number; longest: number };
};
