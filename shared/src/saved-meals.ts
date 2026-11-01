import { z } from "zod";
import {
  id,
  MAX_SAVED_MEAL_ITEMS,
  nutrients,
  savedMeal,
  savedMealItem,
  savedMealItemInput,
  savedMealName,
  servingResult,
} from "./mcp/common.ts";

// The web-only saved meal writes (SDD 10.7, 13.2: editing and deleting is in the web app only). The
// saved meal id is in the path. Each sends the version the user saw.
const version = z.number().int().positive();

// An item the saved meal already has names its item_id; a new item has none.
const existing = { item_id: id.optional() };
const [byGrams, byMillilitres, byServing] = savedMealItemInput.options;
const editItem = z.union([
  byGrams.extend(existing),
  byMillilitres.extend(existing),
  byServing.extend(existing),
]);

// Renames, or replaces the whole item list, or both. Items take the order sent.
export const editSavedMeal = {
  inputSchema: z
    .strictObject({
      version,
      name: savedMealName.optional(),
      items: z
        .array(editItem)
        .min(1)
        .max(MAX_SAVED_MEAL_ITEMS)
        .refine(
          (items) => {
            const ids = items.flatMap((item) => (item.item_id ? [item.item_id] : []));
            return new Set(ids).size === ids.length;
          },
          { message: "Each item_id may appear once" },
        )
        .optional(),
    })
    .refine((input) => input.name !== undefined || input.items !== undefined, {
      message: "Change at least one of name or items",
    }),
  outputSchema: savedMeal,
};

// GET /api/saved-meals/:id. Each item also lists its food's live servings, basis, and unrounded
// nutrients per 100, so the editor can offer another serving and preview any quantity at full
// precision, as a log converts it. The servings are empty and the basis and per_100 null when the food
// can no longer be logged. Lists and the MCP tool leave these fields out, to stay bounded.
export const getSavedMeal = {
  outputSchema: savedMeal.extend({
    items: z
      .array(
        savedMealItem.extend({
          servings: z.array(servingResult),
          basis: z.enum(["mass", "volume"]).nullable(),
          per_100: nutrients.nullable(),
        }),
      )
      .min(1)
      .max(MAX_SAVED_MEAL_ITEMS),
  }),
};

export const deleteSavedMeal = {
  inputSchema: z.strictObject({ version }),
  outputSchema: z.object({ saved_meal_id: id, version, deleted: z.literal(true) }),
};
