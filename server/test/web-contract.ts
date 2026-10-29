import { createFood, getSummary, mcpSchemas, searchFoods } from "@macros/shared";
import { expect } from "vitest";
import { z } from "zod";

// The response schemas of web/src/test/contract.ts on m4/web, for the routes this branch serves.
// The web tests check their fixtures with the same schemas, so a route and the SPA cannot drift.
// When m4/web merges, import that file instead of this copy.

const { isoDate, quantity } = mcpSchemas;
const food = searchFoods.outputSchema.shape.foods.element;
const recentRow = z.object({ food, last_quantity: quantity, last_logged_at: z.string() });

const goalValues = z.object({
  energy_kcal: z.number().nullable(),
  protein_g: z.number().nullable(),
  carbohydrate_g: z.number().nullable(),
  fat_g: z.number().nullable(),
});
const goalRow = goalValues.extend({ effective_from: isoDate });

export const contract = {
  search: searchFoods.outputSchema,
  recent: z.object({ foods: z.array(recentRow) }),
  frequent: z.object({ foods: z.array(recentRow.extend({ times_logged: z.number().int().positive() })) }),
  mine: z.object({ foods: z.array(food) }),
  createFood: createFood.outputSchema,
  goals: z.object({ today: isoDate, current: goalRow.nullable(), history: z.array(goalRow) }),
  impact: z.object({ effective_from: isoDate, logged_days: z.number().int().nonnegative() }),
  report: getSummary.outputSchema.extend({
    days: z.array(
      getSummary.outputSchema.shape.days.element.extend({
        logged: z.boolean(),
        goal: goalValues.nullable(),
        adherence: z.enum(["within", "over", "indeterminate", "no_goal", "not_logged"]),
      }),
    ),
    goal: goalRow.nullable(),
  }),
  error: z.object({ error: z.string(), message: z.string().optional(), issues: z.unknown().optional() }),
};

// Asserts the response matches its contract schema, and returns it typed.
export function matches<S extends z.ZodType>(schema: S, response: { status: number; body: unknown }) {
  const parsed = schema.safeParse(response.body);
  expect(parsed.success, parsed.success ? "" : z.prettifyError(parsed.error)).toBe(true);
  return response.body as z.infer<S>;
}
