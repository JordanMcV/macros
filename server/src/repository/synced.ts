import type { normalisers } from "@macros/shared";
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { foodServings, foods } from "../db/schema.ts";
import type { Executor } from "./scope.ts";

export type MergeOutcome = "inserted" | "updated" | "unchanged";

// Keyed merge of one normalised synced food (SDD 11.4): insert, or update only when the incoming
// source_revision is newer, or the same revision comes from a newer normaliser. It never deletes, so
// food ids stay stable. A serving whose weight changed is retired and replaced, so entries that name
// the old serving keep converting as they did. This writes the shared catalogue, not user data, so it
// takes no user scope.
export async function mergeSyncedFood(
  executor: Executor,
  food: normalisers.NormalisedFood,
): Promise<{ id: string; outcome: MergeOutcome }> {
  return executor.transaction(async (tx) => {
    const values = {
      kind: "synced" as const,
      source: food.source,
      sourceId: food.source_id,
      sourceRevision: food.source_revision,
      normaliserVersion: food.normaliser_version,
      barcode: food.barcode,
      name: food.name,
      brand: food.brand,
      basis: food.basis,
      energyKcal: food.nutrients.energy_kcal,
      energyKj: food.nutrients.energy_kj,
      fatG: food.nutrients.fat_g,
      saturatesG: food.nutrients.saturates_g,
      carbohydrateG: food.nutrients.carbohydrate_g,
      sugarsG: food.nutrients.sugars_g,
      fibreG: food.nutrients.fibre_g,
      proteinG: food.nutrients.protein_g,
      saltG: food.nutrients.salt_g,
      nutrientMeta: food.nutrient_meta,
      preparation: food.preparation,
      inScope: food.in_scope,
      visibility: "public" as const,
      searchText: food.search_text,
    };
    const { kind: _kind, source: _source, sourceId: _sourceId, visibility: _visibility, ...changes } = values;
    const [written] = await tx
      .insert(foods)
      .values(values)
      .onConflictDoUpdate({
        target: [foods.source, foods.sourceId],
        targetWhere: sql`${foods.kind} = 'synced'`,
        set: { ...changes, updatedAt: new Date() },
        setWhere: sql`${foods.sourceRevision} < excluded.source_revision or (${foods.sourceRevision} = excluded.source_revision and ${foods.normaliserVersion} < excluded.normaliser_version)`,
      })
      .returning({ id: foods.id, created: sql<boolean>`${foods.createdAt} = ${foods.updatedAt}` });

    if (!written) {
      const [existing] = await tx
        .select({ id: foods.id })
        .from(foods)
        .where(
          and(eq(foods.source, food.source), eq(foods.sourceId, food.source_id), eq(foods.kind, "synced")),
        );
      if (!existing) {
        throw new Error("Synced food merge found no row");
      }
      return { id: existing.id, outcome: "unchanged" };
    }

    for (const serving of food.servings) {
      const [live] = await tx
        .select()
        .from(foodServings)
        .where(
          and(
            eq(foodServings.foodId, written.id),
            eq(foodServings.sourceKey, serving.key),
            isNull(foodServings.retiredAt),
          ),
        );
      if (live && live.grams === serving.grams && live.ml === serving.ml && live.label === serving.label) {
        continue;
      }
      if (live) {
        await tx.update(foodServings).set({ retiredAt: new Date() }).where(eq(foodServings.id, live.id));
      }
      await tx.insert(foodServings).values({
        foodId: written.id,
        sourceKey: serving.key,
        label: serving.label,
        amount: serving.amount,
        unit: serving.unit,
        grams: serving.grams,
        ml: serving.ml,
        revision: (live?.revision ?? 0) + 1,
      });
    }
    // A serving the source no longer lists is retired.
    const keys = food.servings.map((serving) => serving.key);
    await tx
      .update(foodServings)
      .set({ retiredAt: new Date() })
      .where(
        and(
          eq(foodServings.foodId, written.id),
          isNull(foodServings.retiredAt),
          keys.length > 0 ? notInArray(foodServings.sourceKey, keys) : undefined,
        ),
      );
    return { id: written.id, outcome: written.created ? "inserted" : "updated" };
  });
}
