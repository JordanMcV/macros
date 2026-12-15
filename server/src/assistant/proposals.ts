import { mcpSchemas } from "@macros/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { assistantProposals } from "../db/schema.ts";
import { type McpCaller, toolServices } from "../mcp/tools.ts";

export const confirmBody = z.strictObject({
  meal: mcpSchemas.meal,
  date: mcpSchemas.dateInput.default("today"),
});

export interface ConfirmResult {
  // The custom food created from the proposal; null when the source gave no serving weight and the
  // values went in as a quick add.
  food_id: string | null;
  write: { tool: "log_foods" | "quick_add"; output: unknown };
}

export type ConfirmError = { code: "not_found" } | { code: "failed"; error: unknown };

// Saves a looked-up food exactly as its card showed it, and logs one serving. A repeated confirm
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
  const { foods, diary } = toolServices(db, caller);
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
      date: body.date,
      meal: body.meal,
      items: [{ food_id: created.value.food.food_id, serving_id: serving.serving_id, count: 1 }],
    });
    if (!logged.ok) return { ok: false, error: { code: "failed", error: logged.error } };
    result = { food_id: created.value.food.food_id, write: { tool: "log_foods", output: logged.value } };
  } else {
    const added = await diary.quickAdd({
      idempotency_key: `proposal-${id}-log`,
      date: body.date,
      meal: body.meal,
      label: [p.brand, p.name, p.serving_name].filter(Boolean).join(" ").slice(0, 80),
      energy_kcal: p.kcal,
      ...macros,
    });
    if (!added.ok) return { ok: false, error: { code: "failed", error: added.error } };
    result = { food_id: null, write: { tool: "quick_add", output: added.value } };
  }
  await db
    .update(assistantProposals)
    .set({ confirmedAt: new Date(), result })
    .where(eq(assistantProposals.id, id));
  return { ok: true, value: result };
}
