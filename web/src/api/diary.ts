import type {
  CalendarMonth,
  CopyMealRequest,
  CopyMealResult,
  CreateFoodRequest,
  CreateFoodResult,
  CreateSavedMealRequest,
  CreateSavedMealResult,
  Day,
  DeleteEntriesRequest,
  DeleteEntriesResult,
  DeleteSavedMealRequest,
  DeleteSavedMealResult,
  EditSavedMealRequest,
  FoodPairings,
  FoodSearchResult,
  FrequentFoods,
  GoalImpact,
  Goals,
  LogFoodsRequest,
  LogFoodsResult,
  LogSavedMealRequest,
  LogSavedMealResult,
  Meal,
  MyFoods,
  QuickAddRequest,
  QuickAddResult,
  RecentFoods,
  Report,
  SavedMeal,
  SavedMealDetail,
  SavedMealList,
  SetDayRequest,
  SetDayResult,
  SetGoalRequest,
  UndoRequest,
  UndoResult,
  UpdateEntryRequest,
  UpdateEntryResult,
} from "./diary-contract.ts";
import { request } from "./http.ts";

const enc = encodeURIComponent;
const query = (values: Record<string, string | number>) =>
  new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)])).toString();

// The diary API (diary-contract.ts). Writes post the MCP tool input as it is.
export const diaryApi = {
  day: (date: string) => request<Day>("GET", `/api/diary/days/${enc(date)}`),
  calendar: (month: string) => request<CalendarMonth>("GET", `/api/diary/calendar?${query({ month })}`),

  logFoods: (body: LogFoodsRequest) => request<LogFoodsResult>("POST", "/api/diary/log-foods", body),
  logSavedMeal: (body: LogSavedMealRequest) =>
    request<LogSavedMealResult>("POST", "/api/diary/log-saved-meal", body),
  quickAdd: (body: QuickAddRequest) => request<QuickAddResult>("POST", "/api/diary/quick-add", body),
  updateEntry: (body: UpdateEntryRequest) =>
    request<UpdateEntryResult>("POST", "/api/diary/update-entry", body),
  deleteEntries: (body: DeleteEntriesRequest) =>
    request<DeleteEntriesResult>("POST", "/api/diary/delete-entries", body),
  copyMeal: (body: CopyMealRequest) => request<CopyMealResult>("POST", "/api/diary/copy-meal", body),
  setDay: (body: SetDayRequest) => request<SetDayResult>("POST", "/api/diary/set-day", body),
  undo: (body: UndoRequest) => request<UndoResult>("POST", "/api/diary/undo", body),

  searchFoods: (text: string) => {
    const params: Record<string, string | number> = /^\d{8,14}$/.test(text)
      ? { barcode: text, limit: 20 }
      : { q: text, limit: 20 };
    return request<FoodSearchResult>("GET", `/api/foods/search?${query(params)}`);
  },
  recentFoods: () => request<RecentFoods>("GET", `/api/foods/recent?${query({ limit: 100 })}`),
  frequentFoods: () => request<FrequentFoods>("GET", `/api/foods/frequent?${query({ limit: 30 })}`),
  myFoods: () => request<MyFoods>("GET", "/api/foods/mine"),
  foodPairings: (foodId: string, date: string, meal: Meal) =>
    request<FoodPairings>("GET", `/api/foods/pairings?${query({ food_id: foodId, date, meal })}`),
  createFood: (body: CreateFoodRequest) => request<CreateFoodResult>("POST", "/api/foods", body),

  savedMeals: (offset: number) => request<SavedMealList>("GET", `/api/saved-meals?${query({ offset })}`),
  savedMeal: (id: string) => request<SavedMealDetail>("GET", `/api/saved-meals/${enc(id)}`),
  createSavedMeal: (body: CreateSavedMealRequest) =>
    request<CreateSavedMealResult>("POST", "/api/saved-meals", body),
  editSavedMeal: (id: string, body: EditSavedMealRequest) =>
    request<SavedMeal>("PATCH", `/api/saved-meals/${enc(id)}`, body),
  deleteSavedMeal: (id: string, body: DeleteSavedMealRequest) =>
    request<DeleteSavedMealResult>("DELETE", `/api/saved-meals/${enc(id)}`, body),

  goals: () => request<Goals>("GET", "/api/goals"),
  goalImpact: (effectiveFrom: string) =>
    request<GoalImpact>("GET", `/api/goals/impact?${query({ effective_from: effectiveFrom })}`),
  setGoal: (body: SetGoalRequest) => request<Goals>("POST", "/api/goals", body),

  report: (from: string, to: string) => request<Report>("GET", `/api/reports?${query({ from, to })}`),
};
