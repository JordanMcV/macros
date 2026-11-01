import { type NutrientKey, type Nutrients, roundQuantity } from "@macros/shared";
import type { Food, Meal, PreviewTotals, SavedMealItem } from "../api/diary-contract.ts";
import { isApiError } from "../api/http.ts";
import {
  basisUnit,
  preview,
  quantityFor,
  UNIT_LABEL,
  type Unit,
  type UnitOption,
  unitKey,
  unitOf,
  unitOptionsFor,
} from "../components/FoodBrowser.tsx";
import { formatKcal, joinList, MEAL_LABEL, NUTRIENT_LABEL } from "./diary.ts";
import { writeError } from "./writes.tsx";

// MAX_SAVED_MEAL_ITEMS and SAVED_MEAL_NAME_MAX in shared/src/mcp/common.ts. Importing them would
// bundle zod; a test checks them.
export const SAVED_MEAL_ITEM_LIMIT = 20;
export const SAVED_MEAL_NAME_LIMIT = 100;

export const itemsText = (count: number) => `${count} ${count === 1 ? "item" : "items"}`;

const KEYS = ["energy_kcal", "protein_g", "carbohydrate_g", "fat_g"] as const;
const SHORT = { protein_g: "P", carbohydrate_g: "C", fat_g: "F" } as const;
const wholeGrams = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });

// "4 items · P at least 14 g · C 73 g · F 18 g", for a saved meal row.
export function summaryText(totals: PreviewTotals) {
  const macros = (["protein_g", "carbohydrate_g", "fat_g"] as const).map((key) => {
    const total = totals.nutrients[key];
    if (total.kind === "unknown") return `${SHORT[key]} unknown`;
    const value = `${wholeGrams.format(total.value)} g`;
    return `${SHORT[key]} ${total.kind === "at_least" ? `at least ${value}` : value}`;
  });
  return [itemsText(totals.items), ...macros].join(" · ");
}

// "Protein unknown for 1 item", for each of energy and the macros that an item lacks.
export function unknownText(totals: PreviewTotals) {
  const parts = KEYS.flatMap((key) => {
    const total = totals.nutrients[key];
    if (total.kind === "complete" || total.unknown_items === 0) return [];
    return [`${NUTRIENT_LABEL[key]} unknown for ${itemsText(total.unknown_items)}`];
  });
  return parts.length ? parts.join(" · ") : null;
}

// "Protein is unknown for Greek style yogurt, so the protein total is a minimum."
export function unknownItemsNote(items: { name: string; nutrients: Nutrients | null }[]) {
  const parts = KEYS.flatMap((key) => {
    const names = items
      .filter((item) => item.nutrients && item.nutrients[key] === null)
      .map((item) => item.name);
    if (names.length === 0) return [];
    return [{ key, text: joinList(names) }];
  });
  if (parts.length === 0) return null;
  const sentence = parts
    .map((part, index) =>
      index === 0
        ? `${NUTRIENT_LABEL[part.key]} is unknown for ${part.text}`
        : `${NUTRIENT_LABEL[part.key].toLowerCase()} for ${part.text}`,
    )
    .join("; ");
  const only = parts[0] as (typeof parts)[number];
  return parts.length === 1
    ? `${sentence}, so the ${NUTRIENT_LABEL[only.key].toLowerCase()} total is a minimum.`
    : `${sentence}, so those totals are minimums.`;
}

// The energy for a saved meal row: the value, and whether it is a minimum.
export function energyOf(totals: PreviewTotals) {
  const total = totals.nutrients.energy_kcal;
  return total.kind === "unknown"
    ? { value: "unknown", atLeast: false }
    : { value: formatKcal(total.value), atLeast: total.kind === "at_least" };
}

const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

// "Lunch, 31 Oct"
export const defaultName = (meal: Meal, date: string) =>
  `${MEAL_LABEL[meal]}, ${shortDate.format(new Date(`${date}T00:00:00Z`))}`;

const SAVED_MEAL_ERRORS: Record<string, string> = {
  name_taken: "Another saved meal has this name. Choose a different name.",
  saved_meal_limit: "You have 100 saved meals, the most allowed. Delete one first.",
  version_conflict: "This saved meal changed in another tab. The page now shows the latest version.",
  not_found: "This saved meal no longer exists.",
  item_not_found: "An item of this saved meal changed in another tab. Reload the page.",
  saved_meal_item_unavailable: "An item of this saved meal cannot be logged now. Replace the item first.",
  no_items: "This diary meal has no food entries to save.",
  too_many_items: `This diary meal has more than ${SAVED_MEAL_ITEM_LIMIT} foods. A saved meal holds at most ${SAVED_MEAL_ITEM_LIMIT}.`,
};

export const savedMealError = (error: unknown) =>
  (isApiError(error) && SAVED_MEAL_ERRORS[error.code]) || writeError(error);

// --- Editor items ---

// An item in the editor: one the saved meal has, or a food the user picked. `amount` is the text of
// the amount field.
export type DraftItem = {
  key: string;
  unit: Unit;
  amount: string;
} & ({ kind: "saved"; item: SavedMealItem } | { kind: "food"; food: Food });

export function savedDraft(item: SavedMealItem): DraftItem {
  const start = unitOf(item.quantity);
  return { key: item.item_id, kind: "saved", item, unit: start.unit, amount: String(start.amount) };
}

export const foodDraft = (food: Food, unit: Unit, amount: number): DraftItem => ({
  key: crypto.randomUUID(),
  kind: "food",
  food,
  unit,
  amount: String(amount),
});

export const draftName = (draft: DraftItem) =>
  draft.kind === "food" ? draft.food.name : draft.item.food_label;

export const draftFoodId = (draft: DraftItem) =>
  draft.kind === "food" ? draft.food.food_id : draft.item.food_id;

export const draftUnavailable = (draft: DraftItem) =>
  draft.kind === "saved" && draft.item.unavailable !== null;

// The units an item offers. A saved item carries no food servings, so it offers its own unit and
// the food's basis unit.
export function draftOptions(draft: DraftItem): UnitOption[] {
  if (draft.kind === "food") return unitOptionsFor(draft.food);
  const { item } = draft;
  const own = unitOf(item.quantity).unit;
  const options: UnitOption[] = [{ unit: own, label: unitLabel(item, own) }];
  if (item.conversion) {
    const basis = basisUnit(item.conversion.basis);
    if (unitKey(basis) !== unitKey(own))
      options.push({
        unit: basis,
        label: UNIT_LABEL[item.conversion.basis === "mass" ? "grams" : "millilitres"],
      });
  }
  return options;
}

function unitLabel(item: SavedMealItem, unit: Unit) {
  if (unit.kind !== "serving") return UNIT_LABEL[unit.kind];
  const label = item.serving_label ?? "Serving";
  const conversion = item.conversion;
  const count = "count" in item.quantity ? item.quantity.count : 1;
  if (!conversion || /\(.*\)/.test(label)) return label;
  return `${label} (${roundQuantity(conversion.amount / count)} ${conversion.basis === "mass" ? "g" : "ml"})`;
}

const amountLimit = (unit: Unit) => (unit.kind === "serving" ? 50 : 5000);

export function draftValid(draft: DraftItem) {
  const value = Number(draft.amount);
  return draft.amount.trim() !== "" && value > 0 && value <= amountLimit(draft.unit);
}

export const draftQuantity = (draft: DraftItem) => quantityFor(draft.unit, Number(draft.amount));

// The item's nutrients at the amount the editor shows, or null when it cannot be logged. A saved
// item scales its server preview by the amount in the food's basis unit.
export function draftNutrients(draft: DraftItem): Nutrients | null {
  if (!draftValid(draft)) return null;
  if (draft.kind === "food") {
    const result = preview(draft.food, draftQuantity(draft));
    return "nutrients" in result && result.nutrients ? result.nutrients : null;
  }
  const { item } = draft;
  if (item.unavailable !== null || !item.conversion || !item.nutrients) return null;
  const own = unitOf(item.quantity);
  const value = Number(draft.amount);
  const amount =
    unitKey(draft.unit) === unitKey(own.unit) ? (item.conversion.amount / own.amount) * value : value;
  const scale = amount / item.conversion.amount;
  return Object.fromEntries(
    Object.entries(item.nutrients).map(([key, nutrient]) => [
      key,
      nutrient === null ? null : nutrient * scale,
    ]),
  ) as Record<NutrientKey, number | null>;
}

// The edit request's item: a kept item names its item_id, so the server keeps its saved food
// revision while the food and quantity stay the same.
export function draftRequestItem(draft: DraftItem) {
  return {
    ...(draft.kind === "saved" ? { item_id: draft.item.item_id } : {}),
    food_id: draftFoodId(draft),
    ...draftQuantity(draft),
  };
}

// True when the editor still holds exactly the saved meal's items, in order, at their amounts.
export function keepsItems(drafts: DraftItem[], items: SavedMealItem[]) {
  return (
    drafts.length === items.length &&
    drafts.every((draft, index) => {
      const item = items[index];
      if (draft.kind !== "saved" || !item || draft.item.item_id !== item.item_id) return false;
      const saved = unitOf(item.quantity);
      return unitKey(draft.unit) === unitKey(saved.unit) && Number(draft.amount) === saved.amount;
    })
  );
}
