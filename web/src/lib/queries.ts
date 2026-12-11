import { queryOptions } from "@tanstack/react-query";
import { api } from "../api/client.ts";
import { diaryApi } from "../api/diary.ts";
import type { Meal, SavedMeal } from "../api/diary-contract.ts";

// The server pages saved meals by 20, and a user has at most 100, so the lists read every page.
async function allSavedMeals() {
  const savedMeals: SavedMeal[] = [];
  for (;;) {
    const page = await diaryApi.savedMeals(savedMeals.length);
    savedMeals.push(...page.saved_meals);
    if (page.saved_meals.length === 0 || savedMeals.length >= page.total) return savedMeals;
  }
}

export const queries = {
  account: queryOptions({ queryKey: ["account", "me"], queryFn: api.account }),
  passkeys: queryOptions({ queryKey: ["account", "passkeys"], queryFn: api.passkeys }),
  grants: queryOptions({ queryKey: ["account", "grants"], queryFn: api.grants }),
  appTokens: queryOptions({ queryKey: ["account", "app-tokens"], queryFn: api.appTokens }),

  day: (date: string) =>
    queryOptions({ queryKey: ["diary", "day", date], queryFn: () => diaryApi.day(date) }),
  calendar: (month: string) =>
    queryOptions({ queryKey: ["diary", "calendar", month], queryFn: () => diaryApi.calendar(month) }),
  foodSearch: (text: string) =>
    queryOptions({
      queryKey: ["foods", "search", text],
      queryFn: () => diaryApi.searchFoods(text),
      staleTime: 60_000,
    }),
  recentFoods: queryOptions({ queryKey: ["foods", "recent"], queryFn: diaryApi.recentFoods }),
  frequentFoods: queryOptions({ queryKey: ["foods", "frequent"], queryFn: diaryApi.frequentFoods }),
  myFoods: queryOptions({ queryKey: ["foods", "mine"], queryFn: diaryApi.myFoods }),
  // A hint only: a failure hides the section, so no retries.
  foodPairings: (foodId: string, date: string, meal: Meal) =>
    queryOptions({
      queryKey: ["foods", "pairings", foodId, date, meal],
      queryFn: () => diaryApi.foodPairings(foodId, date, meal),
      retry: false,
    }),
  // Another tab can change saved meals, so they refetch when the window gets focus again.
  savedMeals: queryOptions({
    queryKey: ["saved-meals", "list"],
    queryFn: allSavedMeals,
    refetchOnWindowFocus: true,
  }),
  savedMeal: (id: string) =>
    queryOptions({
      queryKey: ["saved-meals", "one", id],
      queryFn: () => diaryApi.savedMeal(id),
      refetchOnWindowFocus: true,
    }),
  goals: queryOptions({ queryKey: ["goals"], queryFn: diaryApi.goals }),
  goalImpact: (effectiveFrom: string) =>
    queryOptions({
      queryKey: ["goals", "impact", effectiveFrom],
      queryFn: () => diaryApi.goalImpact(effectiveFrom),
    }),
  report: (from: string, to: string) =>
    queryOptions({ queryKey: ["reports", from, to], queryFn: () => diaryApi.report(from, to) }),
};
