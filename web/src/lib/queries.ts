import { queryOptions } from "@tanstack/react-query";
import { api } from "../api/client.ts";
import { diaryApi } from "../api/diary.ts";

export const queries = {
  account: queryOptions({ queryKey: ["account", "me"], queryFn: api.account }),
  passkeys: queryOptions({ queryKey: ["account", "passkeys"], queryFn: api.passkeys }),
  grants: queryOptions({ queryKey: ["account", "grants"], queryFn: api.grants }),
  adminUsers: queryOptions({ queryKey: ["admin", "users"], queryFn: api.adminUsers }),
  adminInvites: queryOptions({ queryKey: ["admin", "invites"], queryFn: api.adminInvites }),
  recentActivity: queryOptions({ queryKey: ["admin", "audit", "recent"], queryFn: () => api.audit(30) }),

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
  goals: queryOptions({ queryKey: ["goals"], queryFn: diaryApi.goals }),
  goalImpact: (effectiveFrom: string) =>
    queryOptions({
      queryKey: ["goals", "impact", effectiveFrom],
      queryFn: () => diaryApi.goalImpact(effectiveFrom),
    }),
  report: (from: string, to: string) =>
    queryOptions({ queryKey: ["reports", from, to], queryFn: () => diaryApi.report(from, to) }),
};
