import { createHash } from "node:crypto";
import { createFood, mcpSchemas } from "@macros/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { type AssistantProposal, assistantProposals } from "../db/schema.ts";
import { type McpCaller, toolServices } from "../mcp/tools.ts";

export const confirmBody = z.strictObject({
  meal: mcpSchemas.meal,
  // Left out, the day is the one the user named when the food was proposed, else today.
  date: mcpSchemas.dateInput.optional(),
  // A label food as the user corrected it. The server sets its own idempotency key.
  food: createFood.inputSchema.optional(),
});
type CreateFood = z.infer<typeof createFood.inputSchema>;

export interface ConfirmResult {
  // The custom food created from the proposal; null when the source gave no serving weight and the
  // values went in as a quick add.
  food_id: string | null;
  write: { tool: "log_foods" | "quick_add"; output: unknown };
}

export type ConfirmError = { code: "not_found" } | { code: "failed"; error: unknown };

// Saves a proposed food as its card showed it, or a label food as the user corrected it, and logs the
// amount on the card. A repeated confirm
// returns the first result: the food and the entry use keys made from the proposal id.
export async function confirmProposal(
  db: Db,
  caller: Pick<McpCaller, "scope" | "timeZone">,
  id: string,
  body: z.infer<typeof confirmBody>,
): Promise<{ ok: true; value: ConfirmResult } | { ok: false; error: ConfirmError }> {
  const [row] = await db
    .select()
    .from(assistantProposals)
    .where(and(eq(assistantProposals.id, id), eq(assistantProposals.userId, caller.scope.userId)));
  if (!row) return { ok: false, error: { code: "not_found" } };
  if (row.result) return { ok: true, value: row.result as ConfirmResult };

  const p = row.proposal;
  const date = body.date ?? p.date ?? "today";
  const { foods, diary } = toolServices(db, caller);
  const finish = async (result: ConfirmResult) => {
    await db
      .update(assistantProposals)
      .set({ confirmedAt: new Date(), result })
      .where(eq(assistantProposals.id, id));
    return { ok: true as const, value: result };
  };

  if (p.label) {
    const food = labelFood(p, body.food);
    // A correction after a failed save is a new request, so it gets its own key.
    const digest = createHash("sha256").update(JSON.stringify(food)).digest("hex").slice(0, 16);
    const created = await foods.createFood({ ...food, idempotency_key: `proposal-${id}-food-${digest}` });
    if (!created.ok) return { ok: false, error: { code: "failed", error: created.error } };
    const { food_id, basis, servings } = created.value.food;
    const [serving] = servings;
    const { amount, serving_count } = p.label;
    const quantity =
      serving_count !== null && serving
        ? { serving_id: serving.serving_id, count: serving_count }
        : basis === "volume"
          ? { millilitres: amount }
          : { grams: amount };
    const logged = await diary.logFoods({
      idempotency_key: `proposal-${id}-log`,
      date,
      meal: body.meal,
      items: [{ food_id, ...quantity }],
    });
    if (!logged.ok) return { ok: false, error: { code: "failed", error: logged.error } };
    return finish({ food_id, write: { tool: "log_foods", output: logged.value } });
  }
  if (p.kcal === null || p.source_url === null)
    return { ok: false, error: { code: "failed", error: "incomplete_proposal" } };

  const macros = {
    ...(p.protein_g !== null ? { protein_g: p.protein_g } : {}),
    ...(p.carbs_g !== null ? { carbohydrate_g: p.carbs_g } : {}),
    ...(p.fat_g !== null ? { fat_g: p.fat_g } : {}),
  };
  let result: ConfirmResult;
  if (p.serving_grams !== null) {
    const created = await foods.createFood(
      {
        idempotency_key: `proposal-${id}-food`,
        name: p.name,
        ...(p.brand ? { brand: p.brand } : {}),
        values_per: "serving",
        serving: { label: p.serving_name, grams: p.serving_grams },
        nutrients: { energy_kcal: p.kcal, ...macros },
      },
      { sourceUrl: p.source_url },
    );
    if (!created.ok) return { ok: false, error: { code: "failed", error: created.error } };
    const serving = created.value.food.servings[0];
    if (!serving) return { ok: false, error: { code: "failed", error: "no_serving" } };
    const logged = await diary.logFoods({
      idempotency_key: `proposal-${id}-log`,
      date,
      meal: body.meal,
      items: [{ food_id: created.value.food.food_id, serving_id: serving.serving_id, count: 1 }],
    });
    if (!logged.ok) return { ok: false, error: { code: "failed", error: logged.error } };
    result = { food_id: created.value.food.food_id, write: { tool: "log_foods", output: logged.value } };
  } else {
    const added = await diary.quickAdd({
      idempotency_key: `proposal-${id}-log`,
      date,
      meal: body.meal,
      label: [p.brand, p.name, p.serving_name].filter(Boolean).join(" ").slice(0, 80),
      energy_kcal: p.kcal,
      ...macros,
    });
    if (!added.ok) return { ok: false, error: { code: "failed", error: added.error } };
    result = { food_id: null, write: { tool: "quick_add", output: added.value } };
  }
  return finish(result);
}

// The create_food input of a label food: the corrected one, or the label's own values.
function labelFood(
  p: AssistantProposal & { label?: NonNullable<AssistantProposal["label"]> },
  corrected: CreateFood | undefined,
): Omit<CreateFood, "idempotency_key"> {
  if (corrected) {
    const { idempotency_key: _, ...food } = corrected;
    return food;
  }
  const reading = p.label?.reading;
  if (!reading) throw new Error("Not a label proposal");
  const serving = reading.serving && {
    label: reading.serving.label,
    ...(reading.serving.unit === "ml" ? { ml: reading.serving.size } : { grams: reading.serving.size }),
  };
  return {
    name: p.name,
    ...(p.brand ? { brand: p.brand } : {}),
    values_per: reading.values_per,
    nutrients: Object.fromEntries(Object.entries(reading.nutrients).filter(([, value]) => value !== null)),
    ...(serving ? (reading.values_per === "serving" ? { serving } : { servings: [serving] }) : {}),
  };
}
