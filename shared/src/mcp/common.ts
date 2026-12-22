import { z } from "zod";
import { isIsoDate, isTimeZone } from "../dates.ts";
import { GOAL_KEYS, type RemainingValue } from "../goals.ts";
import { NUTRIENT_KEYS, type Nutrients } from "../nutrients.ts";
import { MAX_AMOUNT, MAX_SERVINGS, type Quantity, type ResolvedAmount } from "../quantity.ts";
import type { PeriodStats } from "../stats.ts";
import type { PreviewTotals, TotalSummary } from "../totals.ts";

// Food names, labels, and notes are untrusted text. Results carry them only as bounded data fields.
export const FOOD_NAME_MAX = 200;
export const BRAND_MAX = 100;
export const LABEL_MAX = 100;
export const NOTES_MAX = 2000;
export const QUERY_MAX = 200;
export const ID_MAX = 64;

export const MAX_LOG_ITEMS = 20;
export const MAX_DELETE_ENTRIES = 50;
export const MAX_SUMMARY_DAYS = 366;
export const MAX_ENERGY_KCAL = 10_000;
export const MAX_NUTRIENT_G = 2000;
export const MAX_WATER_ML = 20_000;

export const SAVED_MEAL_NAME_MAX = 100;
export const MAX_SAVED_MEAL_ITEMS = 20;
export const MAX_SAVED_MEALS = 100;
export const MAX_LIST_SAVED_MEALS = 20;

export const MEALS = ["breakfast", "lunch", "dinner", "snacks"] as const;
export const SCOPES = ["macros:read", "macros:write"] as const;

// Food, serving, entry, and operation ids are database UUIDs. Anything else is refused here, before
// it can reach a uuid column as a server error.
export const id = z
  .string()
  .max(ID_MAX)
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a lowercase UUID");
export const idempotencyKey = z
  .string()
  .min(8)
  .max(128)
  .describe("A key you make once per request. Send the same key again when you retry this request.");
export const meal = z.enum(MEALS);
// The patterns carry into the advertised JSON Schema; the refinements add what a pattern cannot
// express (calendar validity, a zone the runtime knows). The zone pattern is lexical only: one to
// three capitalised segments, so "GMT", "Eire", and "America/Argentina/Buenos_Aires" pass.
export const dateInput = z
  .string()
  .regex(/^(?:today|yesterday|\d{4}-\d{2}-\d{2})$/)
  .refine((value) => value === "today" || value === "yesterday" || isIsoDate(value), {
    message: 'Use YYYY-MM-DD, "today", or "yesterday"',
  })
  .describe('An ISO date (YYYY-MM-DD), preferred. "today" and "yesterday" also work.');
export const timeZone = z
  .string()
  .max(64)
  .regex(/^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z0-9][A-Za-z0-9_+-]*){0,2}$/)
  .refine(isTimeZone, { message: "Use an IANA time zone, for example Europe/Dublin" })
  .describe("IANA time zone for today and yesterday, when the user is away from their usual zone.");
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isIsoDate, { message: "Use YYYY-MM-DD" });
// Postgres text cannot hold U+0000.
export const boundedText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((text) => !text.includes("\u0000"), { message: "Text cannot contain a null character" });

const grams = z.number().positive().max(MAX_AMOUNT);
const millilitres = z.number().positive().max(MAX_AMOUNT);
const servingCount = z.number().positive().max(MAX_SERVINGS);

// Exactly one variant: strict objects reject extra keys, so a mixed quantity fails.
export const quantity = z.union([
  z.strictObject({ grams }),
  z.strictObject({ millilitres }),
  z.strictObject({ serving_id: id, count: servingCount }),
]);

export const nutrients = z.record(z.enum(NUTRIENT_KEYS), z.number().nullable());

export const totalSummary = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("complete"), value: z.number() }),
  z.object({ kind: z.literal("at_least"), value: z.number(), unknown_entries: z.number().int().positive() }),
  z.object({ kind: z.literal("unknown"), unknown_entries: z.number().int().positive() }),
]);

export const totals = z.object({
  entries: z.number().int().nonnegative(),
  nutrients: z.record(z.enum(NUTRIENT_KEYS), totalSummary),
});

const remainingValue = z.object({
  goal: z.number(),
  food: z.number(),
  exercise: z.number(),
  remaining: z.number(),
  unknown_entries: z.number().int().nonnegative(),
});

export const remaining = z.record(z.enum(GOAL_KEYS), remainingValue.nullable()).nullable();

export const conversion = z.object({
  basis: z.enum(["mass", "volume"]),
  amount: z.number().positive(),
  via: z.enum(["direct", "serving", "density"]),
  serving_id: id.nullable(),
  grams_per_ml: z.number().positive().nullable(),
});

export const entry = z.object({
  entry_id: id,
  version: z.number().int().positive(),
  meal,
  food_id: id.nullable(),
  food_label: boundedText(FOOD_NAME_MAX),
  serving_label: boundedText(LABEL_MAX).nullable(),
  quantity: quantity.nullable(),
  conversion: conversion.nullable(),
  nutrients,
  client: boundedText(LABEL_MAX),
});

export const daySummary = z.object({
  date: isoDate,
  totals,
  remaining,
});

// Every diary write returns the operation, the resolved date and zone, the affected entries, and the
// new totals and remaining values for each affected day (SDD 13.1).
export const diaryWriteResult = z.object({
  operation_id: id,
  date: isoDate,
  time_zone: z.string(),
  items: z.array(entry),
  days: z.array(daySummary).min(1).max(2),
});

const count = z.number().int().nonnegative();

// Saved meals (SDD 10.7). The name is trimmed and bounded data, like a food name.
export const savedMealName = z.string().trim().min(1).max(SAVED_MEAL_NAME_MAX);

const [byGrams, byMillilitres, byServing] = quantity.options;
// A food and exactly one quantity, as in log_foods. The server takes the food_revision itself.
export const savedMealItemInput = z.union([
  byGrams.extend({ food_id: id }),
  byMillilitres.extend({ food_id: id }),
  byServing.extend({ food_id: id }),
]);

export const previewTotal = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("complete"), value: z.number() }),
  z.object({
    kind: z.literal("at_least"),
    value: z.number(),
    unknown_items: count,
    unavailable_items: count,
  }),
  z.object({ kind: z.literal("unknown"), unknown_items: count, unavailable_items: count }),
]);

export const previewTotals = z.object({
  items: count,
  unavailable_items: count.describe("Items that cannot be logged. Their amounts are unknown."),
  nutrients: z.record(z.enum(NUTRIENT_KEYS), previewTotal),
});

// A live serving of a food, as search_foods returns it.
export const servingResult = z.object({
  serving_id: id,
  label: boundedText(LABEL_MAX),
  grams: z.number().positive().nullable(),
  ml: z.number().positive().nullable(),
});

export const savedMealItem = z.object({
  item_id: id,
  position: count,
  food_id: id,
  food_label: boundedText(FOOD_NAME_MAX),
  serving_label: boundedText(LABEL_MAX).nullable(),
  quantity,
  food_revision: z.string().max(64),
  revision_changed: z
    .boolean()
    .describe("The food's nutrients changed since the item was saved. The log uses the current values."),
  // Null when the item can be logged; otherwise the log_foods error code that refuses it.
  unavailable: z.string().max(64).nullable(),
  conversion: conversion.nullable(),
  nutrients: nutrients.nullable(),
});

export const savedMeal = z.object({
  saved_meal_id: id,
  name: boundedText(SAVED_MEAL_NAME_MAX),
  version: z.number().int().positive(),
  items: z.array(savedMealItem).min(1).max(MAX_SAVED_MEAL_ITEMS),
  totals: previewTotals,
  loggable: z.boolean().describe("False when an item cannot be logged. The user must replace it first."),
  created_at: z.string(),
  updated_at: z.string(),
});

const macroShare = z.object({ kcal: z.number(), percent: z.number() });

export const periodStats = z.object({
  days: z.number().int().positive(),
  logged_days: count,
  averages: z
    .record(z.enum(NUTRIENT_KEYS), z.object({ value: z.number(), days_with_unknown: count }))
    .nullable(),
  adherence: z.object({
    days_with_goal: count,
    days_within_goal: count,
    days_over_goal: count,
    days_indeterminate: count,
    percent: z.number().nullable(),
  }),
  macro_split: z
    .object({
      complete: z.boolean(),
      unknown_entries: z.object({ protein_g: count, carbohydrate_g: count, fat_g: count }),
      shares: z.object({ protein_g: macroShare, carbohydrate_g: macroShare, fat_g: macroShare }).nullable(),
    })
    .nullable(),
});

// Compile-time checks that the schemas match the domain types.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
type _Checks = [
  Assert<Same<z.infer<typeof nutrients>, Nutrients>>,
  Assert<Same<z.infer<typeof totalSummary>, TotalSummary>>,
  Assert<Same<z.infer<typeof previewTotals>, PreviewTotals>>,
  Assert<Same<z.infer<typeof remainingValue>, RemainingValue>>,
  Assert<Same<z.infer<typeof conversion>, ResolvedAmount>>,
  Assert<Same<z.infer<typeof periodStats>, PeriodStats>>,
  Assert<z.infer<typeof quantity> extends Quantity ? true : false>,
];
