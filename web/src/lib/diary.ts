import {
  addDays,
  type GoalKey,
  isIsoDate,
  localDate,
  NUTRIENT_DECIMALS,
  type NutrientKey,
  roundNutrient,
  roundQuantity,
} from "@macros/shared";
import type { Entry, Food, Meal, TotalSummary } from "../api/diary-contract.ts";

export const MEAL_ORDER: readonly Meal[] = ["breakfast", "lunch", "dinner", "snacks"];

export const MEAL_LABEL: Record<Meal, string> = {
  breakfast: "Breakfast",
  lunch: "Lunch",
  dinner: "Dinner",
  snacks: "Snacks",
};

export const isMeal = (value: unknown): value is Meal => MEAL_ORDER.includes(value as Meal);

export const MACROS = ["protein_g", "carbohydrate_g", "fat_g"] as const satisfies readonly GoalKey[];

export const NUTRIENT_LABEL: Record<NutrientKey, string> = {
  energy_kcal: "Energy",
  energy_kj: "Energy (kJ)",
  fat_g: "Fat",
  saturates_g: "Saturates",
  carbohydrate_g: "Carbs",
  sugars_g: "Sugars",
  fibre_g: "Fibre",
  protein_g: "Protein",
  salt_g: "Salt",
};

// The day in the user's profile time zone, as the server resolves "today" (SDD 10.5).
export const todayIn = (timeZone: string) => localDate(new Date(), timeZone);

export const isDiaryDate = (value: string) => isIsoDate(value);

export { addDays };

// ISO dates are calendar dates, so they are formatted in UTC to keep the day as written.
const dayFormat = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const weekdayFormat = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });
const shortDayFormat = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const longDayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const monthFormat = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

const utc = (date: string) => new Date(`${date}T00:00:00Z`);

// "Mon 26 Oct 2026"
export const formatDay = (date: string) => dayFormat.format(utc(date)).replace(",", "");
// "Mon"
export const formatWeekday = (date: string) => weekdayFormat.format(utc(date));
// "Mon 26 Oct"
export const formatShortDay = (date: string) => shortDayFormat.format(utc(date)).replace(",", "");
// "1 October 2026"
export const formatLongDay = (date: string) => longDayFormat.format(utc(date));
// "October 2026", for "2026-10"
export const formatMonth = (month: string) => monthFormat.format(utc(`${month}-01`));

// Numbers rounded with the shared display rules: "2,200", "43.6", "160", "0.25". `fixed` keeps the
// trailing zero, as a label does ("32.0 g").
export function formatNutrient(key: NutrientKey, value: number, { fixed = false } = {}) {
  const decimals = NUTRIENT_DECIMALS[key];
  return new Intl.NumberFormat("en-GB", {
    minimumFractionDigits: fixed ? decimals : 0,
    maximumFractionDigits: decimals,
  }).format(roundNutrient(key, value));
}

export const formatKcal = (value: number) => formatNutrient("energy_kcal", value);

export const unitOf = (key: NutrientKey) =>
  key === "energy_kcal" ? "kcal" : key === "energy_kj" ? "kJ" : "g";

// SDD 14: a total with unknown entries reads as a minimum.
export function describeTotal(key: NutrientKey, total: TotalSummary) {
  const unit = unitOf(key);
  if (total.kind === "unknown") return "unknown";
  const value = `${formatNutrient(key, total.value)} ${unit}`;
  return total.kind === "at_least" ? `at least ${value}` : value;
}

export const entriesText = (count: number) => `${count} ${count === 1 ? "entry" : "entries"}`;

const listFormat = new Intl.ListFormat("en-GB", { type: "conjunction" });

export const joinList = (items: string[]) => listFormat.format(items);

// "Protein is unknown for 2 entries and fat for 1 entry, so those totals are minimums."
export function unknownNote(totals: [NutrientKey, TotalSummary][]) {
  const parts = totals
    .filter(([, total]) => total.kind !== "complete")
    .map(([key, total], index) => {
      const name = index === 0 ? NUTRIENT_LABEL[key] : NUTRIENT_LABEL[key].toLowerCase();
      if (total.kind === "complete") return "";
      const count = total.kind === "unknown" ? "every entry" : entriesText(total.unknown_entries);
      return index === 0 ? `${name} is unknown for ${count}` : `${name} for ${count}`;
    });
  if (parts.length === 0) return null;
  return `${joinList(parts)}, so ${parts.length === 1 ? "that total is a minimum" : "those totals are minimums"}.`;
}

export type EntryQuantity = NonNullable<Entry["quantity"]>;

export type QuantityParts =
  | { kind: "serving"; servingId: string; count: number }
  | { kind: "grams"; value: number }
  | { kind: "millilitres"; value: number };

export function quantityParts(quantity: EntryQuantity): QuantityParts {
  if ("serving_id" in quantity)
    return { kind: "serving", servingId: quantity.serving_id, count: quantity.count };
  if ("grams" in quantity) return { kind: "grams", value: quantity.grams };
  return { kind: "millilitres", value: quantity.millilitres };
}

// "50 g", "200 ml", "1 slice (40 g)", "2 × 1 slice (40 g)", or "Quick add". The serving's size comes
// from the entry's conversion (the amount for all servings), unless the label already states it.
export function describeQuantity(entry: Pick<Entry, "quantity" | "serving_label" | "conversion">) {
  if (!entry.quantity) return "Quick add";
  const parts = quantityParts(entry.quantity);
  if (parts.kind === "grams") return `${roundQuantity(parts.value)} g`;
  if (parts.kind === "millilitres") return `${roundQuantity(parts.value)} ml`;
  const base = entry.serving_label ?? "serving";
  const conversion = entry.conversion;
  const size =
    conversion && parts.count > 0 && !/\(.*\)/.test(base)
      ? ` (${roundQuantity(conversion.amount / parts.count)} ${conversion.basis === "mass" ? "g" : "ml"})`
      : "";
  const label = `${base}${size}`;
  return parts.count === 1 ? label : `${roundQuantity(parts.count)} × ${label}`;
}

// Entries store the writer's label: "web", "ios" for the iPhone app, or an MCP client's name.
const CLIENT_NAMES: Record<string, string> = { ios: "iPhone" };

export const describeClient = (client: string) =>
  client === "web" ? "web" : `via ${CLIENT_NAMES[client] ?? client}`;

const GOAL_NAMES: Partial<Record<NutrientKey, string>> = {
  energy_kcal: "energy",
  protein_g: "protein",
  carbohydrate_g: "carbs",
  fat_g: "fat",
};

// "protein unknown", for the entry line.
export function entryUnknowns(entry: Pick<Entry, "nutrients">) {
  const missing = (Object.keys(GOAL_NAMES) as NutrientKey[]).filter((key) => entry.nutrients[key] === null);
  return missing.length ? `${joinList(missing.map((key) => GOAL_NAMES[key] as string))} unknown` : null;
}

// "1 slice (40 g)", from a serving label and its size.
export function servingText(serving: Food["servings"][number]) {
  const size =
    serving.grams !== null
      ? `${roundQuantity(serving.grams)} g`
      : serving.ml !== null
        ? `${roundQuantity(serving.ml)} ml`
        : null;
  if (!size || serving.label.includes(size)) return serving.label;
  return `${serving.label} (${size})`;
}

export const SOURCE_LABEL: Record<Food["source"], string> = {
  off: "Open Food Facts",
  cofid: "CoFID generic food",
  custom: "Your food",
};

// "Brennans · 800 g loaf · Open Food Facts"
export function foodMeta(food: Food) {
  return [food.brand, SOURCE_LABEL[food.source]].filter(Boolean).join(" · ");
}

// One key per user action. A retry of that action sends the same key, so it is applied once.
export const newIdempotencyKey = () => crypto.randomUUID();
