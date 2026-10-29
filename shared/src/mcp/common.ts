import { z } from "zod";
import { isIsoDate, isTimeZone } from "../dates.ts";
import { GOAL_KEYS, type RemainingValue } from "../goals.ts";
import { NUTRIENT_KEYS, type Nutrients } from "../nutrients.ts";
import { MAX_AMOUNT, MAX_SERVINGS, type Quantity, type ResolvedAmount } from "../quantity.ts";
import type { PeriodStats } from "../stats.ts";
import type { TotalSummary } from "../totals.ts";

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

export const MEALS = ["breakfast", "lunch", "dinner", "snacks"] as const;
export const SCOPES = ["macros:read", "macros:write"] as const;

// Food, serving, entry, and operation ids are database UUIDs. Anything else is refused here, before
// it can reach a uuid column as a server error.
export const id = z
  .string()
  .max(ID_MAX)
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "must be a UUID");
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
export const boundedText = (max: number) => z.string().max(max);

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
const macroShare = z.object({ kcal: z.number(), percent: z.number() });

export const periodStats = z.object({
  days: z.number().int().positive(),
  logged_days: count,
  completed_days: count,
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
  Assert<Same<z.infer<typeof remainingValue>, RemainingValue>>,
  Assert<Same<z.infer<typeof conversion>, ResolvedAmount>>,
  Assert<Same<z.infer<typeof periodStats>, PeriodStats>>,
  Assert<z.infer<typeof quantity> extends Quantity ? true : false>,
];
