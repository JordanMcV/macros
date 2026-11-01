import {
  type Goal,
  NUTRIENT_KEYS,
  type Nutrients,
  remaining,
  summarisePreview,
  summariseTotal,
  sumNutrients,
  unknownNutrients,
} from "@macros/shared";
import type {
  Day,
  Entry,
  Food,
  GoalRow,
  Goals,
  Meal,
  SavedMeal,
  SavedMealItem,
} from "../api/diary-contract.ts";
import { json } from "./fetch.ts";

// Fixtures built with the shared domain functions, so totals and remaining values have the shape
// and the rounding the server sends.

export const TODAY = "2026-10-26";
export const NOW = new Date("2026-10-26T12:00:00Z");

export const ACCOUNT = { user_id: "u1", display_name: "Jordan", role: "member", time_zone: "Europe/Dublin" };

export const nutrients = (values: Partial<Nutrients>): Nutrients => ({ ...unknownNutrients(), ...values });

export const GOAL: GoalRow = {
  effective_from: "2026-10-01",
  energy_kcal: 2200,
  protein_g: 160,
  carbohydrate_g: 220,
  fat_g: 70,
};

export const GOALS: Goals = { today: TODAY, current: GOAL, history: [GOAL] };

// A stable UUID for a readable fixture name, since the shared schemas take UUID ids only.
export function uid(name: string) {
  let hash = 0x811c9dc5;
  const hex: string[] = [];
  for (let round = 0; round < 4; round += 1) {
    for (const char of `${round}:${name}`) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
    hex.push(hash.toString(16).padStart(8, "0"));
  }
  const digits = hex.join("");
  return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-4${digits.slice(13, 16)}-8${digits.slice(17, 20)}-${digits.slice(20, 32)}`;
}

let nextEntry = 1;

export function entry(overrides: Partial<Entry> & { food_label: string }): Entry {
  const id = uid(`entry-${nextEntry++}`);
  return {
    entry_id: id,
    version: 1,
    meal: "breakfast",
    food_id: uid(`food-of-${id}`),
    serving_label: null,
    quantity: { grams: 100 },
    conversion: null,
    nutrients: nutrients({ energy_kcal: 100, protein_g: 5, carbohydrate_g: 10, fat_g: 3 }),
    client: "web",
    ...overrides,
  };
}

export function totalsOf(entries: Entry[]) {
  const totals = sumNutrients(entries.map((item) => item.nutrients));
  return {
    totals,
    wire: {
      entries: totals.entries,
      nutrients: Object.fromEntries(NUTRIENT_KEYS.map((key) => [key, summariseTotal(totals, key)])),
    } as Day["totals"],
  };
}

interface DayOptions {
  entries?: Entry[];
  goal?: GoalRow | null;
  water_ml?: number | null;
  exercise_kcal?: number | null;
  notes?: string | null;
  completed?: boolean;
  edited_after_completion?: boolean;
}

export function makeDay(date: string, options: DayOptions = {}): Day {
  const entries = options.entries ?? [];
  const goal = options.goal === undefined ? GOAL : options.goal;
  const meals = Object.fromEntries(
    (["breakfast", "lunch", "dinner", "snacks"] as Meal[]).map((meal) => {
      const mealEntries = entries.filter((item) => item.meal === meal);
      return [meal, { entries: mealEntries, totals: totalsOf(mealEntries).wire }];
    }),
  ) as Day["meals"];
  const { totals, wire } = totalsOf(entries);
  const exercise = options.exercise_kcal ?? 0;
  return {
    date,
    time_zone: "Europe/Dublin",
    meals,
    totals: wire,
    goal: goal
      ? {
          energy_kcal: goal.energy_kcal,
          protein_g: goal.protein_g,
          carbohydrate_g: goal.carbohydrate_g,
          fat_g: goal.fat_g,
        }
      : null,
    remaining: remaining(goal as Goal | null, totals, exercise),
    water_ml: options.water_ml ?? null,
    exercise_kcal: options.exercise_kcal ?? null,
    notes: options.notes ?? null,
    completed: options.completed ?? false,
    edited_after_completion: options.edited_after_completion ?? false,
  };
}

// The undo result: a diary write result that also names the operation it reversed.
export function undoResult(day: Day, operationId: string, undoneOperationId: string) {
  return json({
    operation_id: operationId,
    undone_operation_id: undoneOperationId,
    date: day.date,
    time_zone: day.time_zone,
    items: [],
    days: [{ date: day.date, totals: day.totals, remaining: day.remaining }],
  });
}

// A diary write result for the day, as every diary write returns it.
export function writeResult(day: Day, operationId = uid("op1"), items: Entry[] = []) {
  return json({
    operation_id: operationId,
    date: day.date,
    time_zone: day.time_zone,
    items,
    days: [{ date: day.date, totals: day.totals, remaining: day.remaining }],
  });
}

export function food(overrides: Partial<Food> & { name: string }): Food {
  return {
    food_id: uid("food-bread"),
    brand: "Brennans",
    barcode: null,
    basis: "mass",
    per_100: nutrients({ energy_kcal: 240, protein_g: 11, carbohydrate_g: 40, fat_g: 3, fibre_g: 6 }),
    servings: [{ serving_id: uid("s-slice"), label: "1 slice", grams: 40, ml: null }],
    source: "off",
    source_revision: "rev-7",
    food_revision: "fp-bread-7",
    preparation: "as_sold",
    quality_notes: [],
    logged_before: false,
    ...overrides,
  };
}

export function savedMealItem(overrides: Partial<SavedMealItem> & { food_label: string }): SavedMealItem {
  return {
    item_id: uid(`item-${overrides.food_label}`),
    position: 0,
    food_id: uid(`food-${overrides.food_label}`),
    serving_label: null,
    quantity: { grams: 100 },
    food_revision: "fp-1",
    revision_changed: false,
    unavailable: null,
    conversion: { basis: "mass", amount: 100, via: "direct", serving_id: null, grams_per_ml: null },
    nutrients: nutrients({ energy_kcal: 100, protein_g: 5, carbohydrate_g: 10, fat_g: 3 }),
    ...overrides,
  };
}

// A saved meal with the totals and the loggable flag that the server derives from its items.
export function savedMeal(
  overrides: Partial<SavedMeal> & { name: string; items: SavedMealItem[] },
): SavedMeal {
  const items = overrides.items.map((item, position) => ({ ...item, position }));
  return {
    saved_meal_id: uid(`saved-${overrides.name}`),
    version: 1,
    totals: summarisePreview(items.map((item) => (item.unavailable === null ? item.nutrients : null))),
    loggable: items.every((item) => item.unavailable === null),
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
    items,
  };
}

export const savedMealList = (savedMeals: SavedMeal[]) =>
  json({ saved_meals: savedMeals, total: savedMeals.length });
