import {
  copyMeal,
  createFood,
  createSavedMeal,
  deleteCustomFood,
  deleteEntries,
  deleteSavedMeal,
  editCustomFood,
  editSavedMeal,
  getCustomFood,
  getDay,
  getSavedMeal,
  getSummary,
  listSavedMeals,
  logFoods,
  logSavedMeal,
  mcpSchemas,
  quickAdd,
  searchFoods,
  setDay,
  undo,
  updateEntry,
} from "@macros/shared";
import { expect } from "vitest";
import { z } from "zod";

// The diary API (api/diary-contract.ts) as zod schemas, built from the MCP tool schemas wherever the
// contract reuses them. The fetch mock checks every request body and every JSON response of these
// routes against them, and the server's route tests check real responses with the same schemas, so
// a fixture, a page, or a route cannot drift from the contract.

const { isoDate, idempotencyKey, quantity } = mcpSchemas;
const food = searchFoods.outputSchema.shape.foods.element;
const recentRow = z.object({ food, last_quantity: quantity, last_logged_at: z.string() });

const goalValues = z.object({
  energy_kcal: z.number().nullable(),
  protein_g: z.number().nullable(),
  carbohydrate_g: z.number().nullable(),
  fat_g: z.number().nullable(),
});
const goalRow = goalValues.extend({ effective_from: isoDate });
const goals = z.object({ today: isoDate, current: goalRow.nullable(), history: z.array(goalRow) });
const setGoal = z.strictObject({
  idempotency_key: idempotencyKey,
  effective_from: isoDate,
  energy_kcal: z.number().nonnegative().max(10_000),
  protein_g: z.number().nonnegative().max(2000).nullable(),
  carbohydrate_g: z.number().nonnegative().max(2000).nullable(),
  fat_g: z.number().nonnegative().max(2000).nullable(),
});

const reportDay = getSummary.outputSchema.shape.days.element.extend({
  logged: z.boolean(),
  goal: goalValues.nullable(),
  adherence: z.enum(["within", "over", "indeterminate", "no_goal", "not_logged"]),
});
const report = getSummary.outputSchema.extend({
  days: z.array(reportDay),
  goal: goalRow.nullable(),
  streak: z.strictObject({ current: z.int().min(0), longest: z.int().min(0) }),
});

const calendar = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  days: z.array(z.object({ date: isoDate, entries: z.number().int().nonnegative() })),
});

export const errorBody = z.object({
  error: z.string(),
  message: z.string().optional(),
  issues: z.unknown().optional(),
});

const recent = z.object({ foods: z.array(recentRow) });
const frequent = z.object({
  foods: z.array(recentRow.extend({ times_logged: z.number().int().positive() })),
});
const mine = z.object({ foods: z.array(food) });
const pairings = z.object({
  slots: z.number().int().nonnegative(),
  foods: z.array(z.object({ food, last_quantity: quantity, times_paired: z.number().int().min(2) })),
});
const impact = z.object({ effective_from: isoDate, logged_days: z.number().int().nonnegative() });

// The response schemas by name, for the server's route tests (server/test/*-api.integration.test.ts).
export const contract = {
  day: getDay.outputSchema,
  calendar,
  search: searchFoods.outputSchema,
  recent,
  frequent,
  mine,
  pairings,
  createFood: createFood.outputSchema,
  goals,
  impact,
  report,
  error: errorBody,
};

// Asserts that a response body matches its contract schema, and returns it typed.
export function matches<S extends z.ZodType>(schema: S, response: { status: number; body: unknown }) {
  const parsed = schema.safeParse(response.body);
  expect(parsed.success, parsed.success ? "" : z.prettifyError(parsed.error)).toBe(true);
  return response.body as z.infer<S>;
}

interface Route {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: RegExp;
  request?: z.ZodType;
  response: z.ZodType;
}

const write = (path: string, tool: { inputSchema: z.ZodType; outputSchema: z.ZodType }): Route => ({
  method: "POST",
  path: new RegExp(`^${path}$`),
  request: tool.inputSchema,
  response: tool.outputSchema,
});

// After the named food lists in DIARY_ROUTES, which it also matches.
const OWN_FOOD = /^\/api\/foods\/[^/]+$/;
const SAVED_MEAL = /^\/api\/saved-meals\/[^/]+$/;

export const DIARY_ROUTES: Route[] = [
  { method: "GET", path: /^\/api\/diary\/days\/[^/]+$/, response: getDay.outputSchema },
  { method: "GET", path: /^\/api\/diary\/calendar$/, response: calendar },
  write("/api/diary/log-foods", logFoods),
  write("/api/diary/log-saved-meal", logSavedMeal),
  write("/api/diary/quick-add", quickAdd),
  write("/api/diary/update-entry", updateEntry),
  write("/api/diary/delete-entries", deleteEntries),
  write("/api/diary/copy-meal", copyMeal),
  write("/api/diary/set-day", setDay),
  write("/api/diary/undo", undo),
  { method: "GET", path: /^\/api\/foods\/search$/, response: searchFoods.outputSchema },
  { method: "GET", path: /^\/api\/foods\/recent$/, response: recent },
  { method: "GET", path: /^\/api\/foods\/frequent$/, response: frequent },
  { method: "GET", path: /^\/api\/foods\/mine$/, response: mine },
  { method: "GET", path: /^\/api\/foods\/pairings$/, response: pairings },
  write("/api/foods", createFood),
  { method: "GET", path: OWN_FOOD, response: getCustomFood.outputSchema },
  {
    method: "PATCH",
    path: OWN_FOOD,
    request: editCustomFood.inputSchema,
    response: editCustomFood.outputSchema,
  },
  { method: "DELETE", path: OWN_FOOD, response: deleteCustomFood.outputSchema },
  { method: "GET", path: /^\/api\/saved-meals$/, response: listSavedMeals.outputSchema },
  { method: "GET", path: SAVED_MEAL, response: getSavedMeal.outputSchema },
  write("/api/saved-meals", createSavedMeal),
  { method: "PATCH", path: SAVED_MEAL, request: editSavedMeal.inputSchema, response: mcpSchemas.savedMeal },
  {
    method: "DELETE",
    path: SAVED_MEAL,
    request: deleteSavedMeal.inputSchema,
    response: deleteSavedMeal.outputSchema,
  },
  { method: "GET", path: /^\/api\/goals$/, response: goals },
  { method: "GET", path: /^\/api\/goals\/impact$/, response: impact },
  { method: "POST", path: /^\/api\/goals$/, request: setGoal, response: goals },
  { method: "GET", path: /^\/api\/reports$/, response: report },
];

const routeFor = (method: string, path: string) =>
  DIARY_ROUTES.find((candidate) => candidate.method === method && candidate.path.test(path));

// Problems with a request body, as text for the test failure. Routes outside the diary API pass.
export function requestProblems(method: string, path: string, body: unknown) {
  const route = routeFor(method, path);
  if (!route?.request) return [];
  const parsed = route.request.safeParse(body);
  return parsed.success ? [] : [`${method} ${path} request: ${z.prettifyError(parsed.error)}`];
}

// Problems with a JSON response body. Errors are checked against the error shape.
export function responseProblems(method: string, path: string, status: number, body: unknown) {
  const route = routeFor(method, path);
  if (!route) return [];
  const parsed = (status >= 400 ? errorBody : route.response).safeParse(body);
  return parsed.success ? [] : [`${method} ${path} response ${status}: ${z.prettifyError(parsed.error)}`];
}
