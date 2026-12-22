import { z } from "zod";
import { BRAND_MAX, boundedText, id, nutrients } from "./mcp/common.ts";
import { createFood, foodNutrientsInput, foodResult, foodServingInput } from "./mcp/tools.ts";

// The app-only writes of the user's own foods. The food id is in the path. They have no MCP tool.

export const MAX_CUSTOM_FOOD_SERVINGS = 20;

// Whether the user typed the energy per 100 or per serving. The editor opens on 100, or on the first
// serving: createCustom puts the serving the values were given for first.
const valuesPer = z.enum(["100", "serving"]);

// New values per 100 g or per 100 ml, by the food's basis. A null clears a value. kJ is not here: it
// follows a change of kcal.
const nutrientChange = foodNutrientsInput.shape.fat_g.unwrap().nullable().optional();
const nutrientChanges = z
  .strictObject({
    energy_kcal: foodNutrientsInput.shape.energy_kcal,
    fat_g: nutrientChange,
    saturates_g: nutrientChange,
    carbohydrate_g: nutrientChange,
    sugars_g: nutrientChange,
    fibre_g: nutrientChange,
    protein_g: nutrientChange,
    salt_g: nutrientChange,
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    message: "Change at least one nutrient",
  });

// GET /api/foods/:id. The food with its unrounded values per 100, so the editor can show a value per
// serving as the user typed it, and the number of live saved meals that use the food.
const customFoodDetail = z.object({
  food: foodResult,
  per_100: nutrients,
  saved_meals: z.number().int().nonnegative(),
  values_per: valuesPer,
});

export const getCustomFood = { outputSchema: customFoodDetail };

// Changes the fields sent and keeps the others. A null brand or barcode clears it. `servings` replaces
// the whole list: a serving the food already has names its serving_id. `nutrients` changes only the
// values sent, and `values_per` records what the user typed them per. The basis cannot change.
export const editCustomFood = {
  inputSchema: z
    .strictObject({
      name: createFood.inputSchema.shape.name.optional(),
      brand: boundedText(BRAND_MAX).min(1).nullable().optional(),
      barcode: createFood.inputSchema.shape.barcode.unwrap().nullable().optional(),
      servings: z
        .array(foodServingInput.safeExtend({ serving_id: id.optional() }))
        .max(MAX_CUSTOM_FOOD_SERVINGS)
        .refine(
          (servings) => {
            const ids = servings.flatMap((serving) => (serving.serving_id ? [serving.serving_id] : []));
            return new Set(ids).size === ids.length;
          },
          { message: "Each serving_id may appear once" },
        )
        .optional(),
      nutrients: nutrientChanges.optional(),
      values_per: valuesPer.optional(),
    })
    .refine((input) => input.values_per === undefined || input.nutrients !== undefined, {
      message: "values_per needs nutrients",
      path: ["values_per"],
    })
    .refine((input) => Object.values(input).some((value) => value !== undefined), {
      message: "Change at least one field",
    }),
  outputSchema: customFoodDetail,
};

export const deleteCustomFood = {
  outputSchema: z.object({ food_id: id, deleted: z.literal(true) }),
};
