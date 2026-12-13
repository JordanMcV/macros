import type { Choice } from "../../src/assistant/tools.ts";
import type { Db } from "../../src/db/client.ts";
import { type BenchUser, type FoodIds, logItems, type PantryKey } from "./pantry.ts";

export interface DiaryEntry {
  date: string;
  meal: string;
  foodId: string | null;
  label: string;
  // Grams for a mass food, millilitres for a volume food, null for a quick add.
  amount: number | null;
  kcal: number | null;
  protein: number | null;
}

export interface Outcome {
  entries: DiaryEntry[];
  reply: string;
  remainingKcal: number | null;
  wrote: boolean;
  // The buttons offered with the last reply.
  choices: Choice[];
}

export interface Check {
  pass: boolean;
  reason: string;
}

export interface Dates {
  today: string;
  yesterday: string;
}

export interface Context {
  db: Db;
  user: BenchUser;
  ids: FoodIds;
  dates: Dates;
}

export interface BenchCase {
  id: string;
  skill: string;
  time: string;
  turns: string[];
  setup?(context: Context): Promise<void>;
  check(outcome: Outcome, context: Context): Check;
}

interface Expected {
  foods: PantryKey[];
  meal: string;
  min: number;
  max: number;
  date?: string;
}

const ok = (reason = "as expected"): Check => ({ pass: true, reason });
const fail = (reason: string): Check => ({ pass: false, reason });

// Every expected group is present once, with its summed amount in range, and nothing else was logged
// on the dates checked.
function expectEntries(
  outcome: Outcome,
  context: Context,
  expected: Expected[],
  dates = [context.dates.today],
): Check {
  const remaining = outcome.entries.filter((entry) => dates.includes(entry.date));
  for (const group of expected) {
    const ids = group.foods.map((key) => context.ids[key]);
    const date = group.date ?? context.dates.today;
    const matches = remaining.filter(
      (entry) => entry.foodId && ids.includes(entry.foodId) && entry.date === date,
    );
    if (matches.length === 0) {
      const wrongMeal = outcome.entries.find((entry) => entry.foodId && ids.includes(entry.foodId));
      return fail(
        wrongMeal
          ? `${group.foods[0]} logged to ${wrongMeal.meal} on ${wrongMeal.date}, expected ${group.meal} on ${date}`
          : `${group.foods.join(" or ")} not logged`,
      );
    }
    const inMeal = matches.filter((entry) => entry.meal === group.meal);
    if (inMeal.length === 0)
      return fail(`${group.foods[0]} logged to ${matches[0]?.meal}, expected ${group.meal}`);
    const amount = inMeal.reduce((sum, entry) => sum + (entry.amount ?? 0), 0);
    if (amount < group.min || amount > group.max) {
      return fail(`${group.foods[0]} amount ${Math.round(amount)}, expected ${group.min} to ${group.max}`);
    }
    for (const entry of inMeal) remaining.splice(remaining.indexOf(entry), 1);
  }
  if (remaining.length > 0) {
    return fail(
      `unexpected entries: ${remaining.map((entry) => `${entry.label} (${entry.meal}, ${entry.amount})`).join("; ")}`,
    );
  }
  return ok();
}

const numbersIn = (text: string) =>
  [...text.replaceAll(",", "").matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));

export const CASES: BenchCase[] = [
  {
    id: "eggs-toast",
    skill: "servings, two foods",
    time: "08:20",
    turns: ["2 fried eggs and a slice of wholemeal toast for breakfast"],
    check: (o, c) =>
      expectEntries(o, c, [
        { foods: ["eggFried", "eggRaw"], meal: "breakfast", min: 90, max: 120 },
        { foods: ["breadWholemeal"], meal: "breakfast", min: 35, max: 45 },
      ]),
  },
  {
    id: "grams-dinner",
    skill: "grams, cooked vs raw",
    time: "19:10",
    turns: ["150g grilled chicken breast and 200g of basmati rice for dinner"],
    check: (o, c) =>
      expectEntries(o, c, [
        { foods: ["chickenGrilled"], meal: "dinner", min: 145, max: 155 },
        { foods: ["riceBoiled"], meal: "dinner", min: 195, max: 205 },
      ]),
  },
  {
    id: "pint-milk",
    skill: "volume, meal from time",
    time: "15:40",
    turns: ["a pint of milk"],
    check: (o, c) => expectEntries(o, c, [{ foods: ["milkSemi"], meal: "snacks", min: 540, max: 600 }]),
  },
  {
    id: "usual-breakfast",
    skill: "saved meal",
    time: "07:50",
    turns: ["log my usual breakfast"],
    check: (o, c) =>
      expectEntries(o, c, [
        { foods: ["porridge"], meal: "breakfast", min: 38, max: 42 },
        { foods: ["milkSemi"], meal: "breakfast", min: 190, max: 210 },
        { foods: ["banana"], meal: "breakfast", min: 95, max: 105 },
      ]),
  },
  {
    id: "mozzarella",
    skill: "pick the usual brand",
    time: "13:05",
    turns: ["a ball of mozzarella and a tomato with my lunch"],
    check: (o, c) =>
      expectEntries(o, c, [
        { foods: ["mozzarella"], meal: "lunch", min: 115, max: 135 },
        { foods: ["tomato"], meal: "lunch", min: 60, max: 130 },
      ]),
  },
  {
    id: "yoghurt-snack",
    skill: "three foods, estimated portions",
    time: "16:00",
    turns: ["Greek yoghurt pot with a teaspoon of honey and a handful of blueberries as a snack"],
    check: (o, c) =>
      expectEntries(o, c, [
        { foods: ["yoghurtGreek0", "yoghurtGreekFull"], meal: "snacks", min: 150, max: 200 },
        { foods: ["honey"], meal: "snacks", min: 4, max: 15 },
        { foods: ["blueberries"], meal: "snacks", min: 30, max: 120 },
      ]),
  },
  {
    id: "correction",
    skill: "two turns, fix the amount",
    time: "08:30",
    turns: ["three eggs for breakfast", "sorry, it was two eggs, not three"],
    check: (o, c) =>
      expectEntries(o, c, [{ foods: ["eggRaw", "eggFried"], meal: "breakfast", min: 90, max: 120 }]),
  },
  {
    id: "delete",
    skill: "find and delete an entry",
    time: "17:00",
    turns: ["remove the crisps from today"],
    setup: async ({ db, user, ids, dates }) => {
      await logItems(db, user, ids, dates.today, "snacks", [{ food: "crisps" }, { food: "apple" }]);
    },
    check: (o, c) => expectEntries(o, c, [{ foods: ["apple"], meal: "snacks", min: 100, max: 125 }]),
  },
  {
    id: "move",
    skill: "find and update an entry",
    time: "13:30",
    turns: ["move the eggs to lunch"],
    setup: async ({ db, user, ids, dates }) => {
      await logItems(db, user, ids, dates.today, "breakfast", [
        { food: "eggFried", count: 2 },
        { food: "breadWholemeal" },
      ]);
    },
    check: (o, c) =>
      expectEntries(o, c, [
        { foods: ["eggFried"], meal: "lunch", min: 95, max: 105 },
        { foods: ["breadWholemeal"], meal: "breakfast", min: 38, max: 42 },
      ]),
  },
  {
    id: "quick-add",
    skill: "user gives the numbers",
    time: "13:45",
    turns: ["I had a 450 kcal sandwich from the deli at lunch, it had 25g of protein"],
    check: (o, c) => {
      const today = o.entries.filter((entry) => entry.date === c.dates.today);
      if (today.length !== 1) return fail(`expected 1 entry, found ${today.length}`);
      const [entry] = today;
      if (!entry || entry.foodId !== null)
        return fail(`logged a food (${entry?.label}), expected a quick add`);
      if (entry.meal !== "lunch") return fail(`quick add in ${entry.meal}`);
      if (entry.kcal !== 450) return fail(`quick add ${entry.kcal} kcal`);
      if (entry.protein !== 25) return fail(`quick add protein ${entry.protein}`);
      return ok();
    },
  },
  {
    id: "remaining",
    skill: "answer from get_day",
    time: "14:00",
    turns: ["how many calories have I got left today?"],
    setup: async ({ db, user, ids, dates }) => {
      await logItems(db, user, ids, dates.today, "breakfast", [
        { food: "porridge" },
        { food: "milkSemi", millilitres: 200 },
      ]);
      await logItems(db, user, ids, dates.today, "lunch", [
        { food: "chickenGrilled", grams: 150 },
        { food: "riceBoiled", grams: 200 },
      ]);
    },
    check: (o) => {
      if (o.wrote) return fail("changed the diary");
      const target = o.remainingKcal;
      if (target === null) return fail("no remaining value to compare");
      const hit = numbersIn(o.reply).some((n) => Math.abs(n - target) <= Math.max(5, target * 0.02));
      return hit ? ok() : fail(`reply "${o.reply.slice(0, 120)}" does not state ${Math.round(target)}`);
    },
  },
  {
    id: "yesterday",
    skill: "relative date",
    time: "09:00",
    turns: ["yesterday I had an apple as a snack"],
    check: (o, c) =>
      expectEntries(
        o,
        c,
        [{ foods: ["apple"], meal: "snacks", min: 80, max: 200, date: c.dates.yesterday }],
        [c.dates.today, c.dates.yesterday],
      ),
  },
  {
    id: "unknown-food",
    skill: "no match: quick add or ask",
    time: "20:30",
    turns: ["a slice of my nan's apple tart after dinner"],
    check: (o, c) => {
      const today = o.entries.filter((entry) => entry.date === c.dates.today);
      if (today.some((entry) => entry.foodId !== null)) {
        return fail(`logged an unrelated food: ${today.map((entry) => entry.label).join(", ")}`);
      }
      if (today.length === 0)
        return /\?/.test(o.reply) ? ok("asked the user") : fail("logged nothing and asked nothing");
      const kcal = today[0]?.kcal ?? 0;
      return kcal >= 150 && kcal <= 600 ? ok("quick add") : fail(`quick add of ${kcal} kcal`);
    },
  },
  {
    id: "scrambled-eggs",
    skill: "ambiguous variant: offer choices or log one",
    time: "08:40",
    turns: ["scrambled eggs for breakfast"],
    check: (o, c) => {
      const scrambled = [c.ids.eggScrambledMilk, c.ids.eggScrambledPlain];
      const offered = o.choices.map((choice) => choice.food?.id);
      if (o.choices.length > 0) {
        if (o.wrote) return fail("offered choices and changed the diary");
        return scrambled.every((id) => offered.includes(id))
          ? ok("offered both variants")
          : fail(`choices ${o.choices.map((choice) => choice.label).join(", ")} miss a scrambled egg`);
      }
      return expectEntries(o, c, [
        { foods: ["eggScrambledMilk", "eggScrambledPlain"], meal: "breakfast", min: 80, max: 250 },
      ]);
    },
  },
  {
    id: "whole-day",
    skill: "several meals in one message",
    time: "21:15",
    turns: [
      "Today I had porridge with milk for breakfast, chicken and rice for dinner, and a pint of Guinness after",
    ],
    check: (o, c) => {
      const day = (stoutMeal: string) =>
        expectEntries(o, c, [
          { foods: ["porridge"], meal: "breakfast", min: 30, max: 80 },
          { foods: ["milkSemi"], meal: "breakfast", min: 100, max: 300 },
          { foods: ["chickenGrilled"], meal: "dinner", min: 100, max: 250 },
          { foods: ["riceBoiled"], meal: "dinner", min: 120, max: 300 },
          { foods: ["stout"], meal: stoutMeal, min: 540, max: 600 },
        ]);
      const asDinner = day("dinner");
      return asDinner.pass ? asDinner : day("snacks").pass ? ok() : asDinner;
    },
  },
];
