import { z } from "zod";
import { id, MAX_SAVED_MEAL_ITEMS, savedMeal, savedMealItemInput, savedMealName } from "./mcp/common.ts";

// The web-only saved meal writes (SDD 10.7, 13.2: editing and deleting is in the web app only). The
// saved meal id is in the path. Each sends the version the user saw.
const version = z.number().int().positive();

// Renames, or replaces the whole item list, or both. There is no reorder: items keep the order sent.
export const editSavedMeal = {
  inputSchema: z
    .strictObject({
      version,
      name: savedMealName.optional(),
      items: z.array(savedMealItemInput).min(1).max(MAX_SAVED_MEAL_ITEMS).optional(),
    })
    .refine((input) => input.name !== undefined || input.items !== undefined, {
      message: "Change at least one of name or items",
    }),
  outputSchema: savedMeal,
};

export const deleteSavedMeal = {
  inputSchema: z.strictObject({ version }),
  outputSchema: z.object({ saved_meal_id: id, version, deleted: z.literal(true) }),
};
