import { normaliseSearchText } from "@macros/shared";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { foodServings, foods } from "../db/schema.ts";
import { type Executor, foodAccessible, foodSearchable, foodVisible, type UserScope } from "./scope.ts";

export type Food = typeof foods.$inferSelect;
export type FoodServing = typeof foodServings.$inferSelect;

export type CustomFoodInput = Omit<
  typeof foods.$inferInsert,
  | "id"
  | "kind"
  | "source"
  | "sourceId"
  | "sourceRevision"
  | "normaliserVersion"
  | "ownerUserId"
  | "visibility"
  | "searchText"
  | "inScope"
  | "retiredAt"
  | "createdAt"
  | "updatedAt"
>;

export type ServingInput = Pick<
  typeof foodServings.$inferInsert,
  "label" | "amount" | "unit" | "grams" | "ml"
>;

export const SEARCH_LIMIT_MAX = 100;
// Longer queries are refused; the search service answers invalid_request before calling search().
export const SEARCH_QUERY_MAX = 200;

export function foodsFor(executor: Executor, scope: UserScope) {
  return {
    // Direct lookups use foodVisible: out-of-scope foods are found by id and exact barcode.
    async find(id: string): Promise<Food | null> {
      const [row] = await executor
        .select()
        .from(foods)
        .where(and(eq(foods.id, id), foodVisible(scope)));
      return row ?? null;
    },

    async findByBarcode(barcode: string): Promise<Food[]> {
      return executor
        .select()
        .from(foods)
        .where(and(eq(foods.barcode, barcode), foodVisible(scope)))
        .orderBy(asc(foods.kind), asc(foods.id));
    },

    // Trigram candidates for re-ranking (SDD 11.6 step 2). The query is normalised like search_text.
    // The limit is truncated and clamped to 1..100; a non-finite limit or an over-long query throws.
    async search(query: string, limit: number): Promise<Array<Food & { similarity: number }>> {
      if (!Number.isFinite(limit)) {
        throw new RangeError(`Search limit must be a finite number, got ${limit}`);
      }
      const normalised = normaliseSearchText(query);
      if (normalised.length > SEARCH_QUERY_MAX) {
        throw new RangeError(
          `Search query is longer than ${SEARCH_QUERY_MAX} characters after normalisation`,
        );
      }
      if (normalised === "") {
        return [];
      }
      const similarity = sql<number>`similarity(${foods.searchText}, ${normalised})`;
      const rows = await executor
        .select({ food: foods, similarity })
        .from(foods)
        .where(and(sql`${foods.searchText} % ${normalised}`, foodSearchable(scope)))
        .orderBy(desc(similarity), asc(foods.id))
        .limit(Math.min(Math.max(1, Math.trunc(limit)), SEARCH_LIMIT_MAX));
      return rows.map((row) => ({ ...row.food, similarity: Number(row.similarity) }));
    },

    // Live servings of a searchable food.
    async servings(foodId: string): Promise<FoodServing[]> {
      return executor
        .select({ serving: foodServings })
        .from(foodServings)
        .innerJoin(foods, eq(foods.id, foodServings.foodId))
        .where(and(eq(foodServings.foodId, foodId), isNull(foodServings.retiredAt), foodVisible(scope)))
        .orderBy(asc(foodServings.createdAt), asc(foodServings.id))
        .then((rows) => rows.map((row) => row.serving));
    },

    // Live servings of the searchable foods among `ids`, grouped by food.
    async liveServings(ids: readonly string[]): Promise<Map<string, FoodServing[]>> {
      const byFood = new Map<string, FoodServing[]>();
      if (ids.length === 0) {
        return byFood;
      }
      const rows = await executor
        .select({ serving: foodServings })
        .from(foodServings)
        .innerJoin(foods, eq(foods.id, foodServings.foodId))
        .where(
          and(inArray(foodServings.foodId, [...ids]), isNull(foodServings.retiredAt), foodVisible(scope)),
        )
        .orderBy(asc(foodServings.createdAt), asc(foodServings.id));
      for (const { serving } of rows) {
        byFood.set(serving.foodId, [...(byFood.get(serving.foodId) ?? []), serving]);
      }
      return byFood;
    },

    // The user's own searchable custom foods, by name.
    async mine(): Promise<Food[]> {
      return executor
        .select()
        .from(foods)
        .where(and(eq(foods.ownerUserId, scope.userId), foodVisible(scope)))
        .orderBy(asc(foods.name), asc(foods.id));
    },

    async findMany(ids: readonly string[]): Promise<Food[]> {
      if (ids.length === 0) {
        return [];
      }
      return executor
        .select()
        .from(foods)
        .where(and(inArray(foods.id, [...ids]), foodVisible(scope)));
    },

    // Every serving, live or retired, of a food the user may reference. An entry edit converts with
    // the serving the entry already names, even after it is retired.
    async referenceServings(foodId: string): Promise<FoodServing[]> {
      return executor
        .select({ serving: foodServings })
        .from(foodServings)
        .innerJoin(foods, eq(foods.id, foodServings.foodId))
        .where(and(eq(foodServings.foodId, foodId), foodAccessible(scope)))
        .orderBy(asc(foodServings.createdAt), asc(foodServings.id))
        .then((rows) => rows.map((row) => row.serving));
    },

    // The foods among `ids` the user may reference, retired or not, with every serving, live or
    // retired. A saved meal shows an item that can no longer be logged by the name it was saved with.
    async referenced(ids: readonly string[]): Promise<{ foods: Food[]; servings: FoodServing[] }> {
      if (ids.length === 0) {
        return { foods: [], servings: [] };
      }
      const rows = await executor
        .select()
        .from(foods)
        .where(and(inArray(foods.id, [...ids]), foodAccessible(scope)));
      const servings =
        rows.length === 0
          ? []
          : await executor
              .select()
              .from(foodServings)
              .where(
                inArray(
                  foodServings.foodId,
                  rows.map((row) => row.id),
                ),
              );
      return { foods: rows, servings };
    },

    // The ids among `ids` the user may reference, locked against change for the rest of the
    // transaction. Entry writes check this in the same transaction (SDD 10.1).
    async lockAccessible(ids: readonly string[]): Promise<Set<string>> {
      if (ids.length === 0) {
        return new Set();
      }
      const rows = await executor
        .select({ id: foods.id })
        .from(foods)
        .where(and(inArray(foods.id, [...ids]), foodAccessible(scope)))
        .for("share");
      return new Set(rows.map((row) => row.id));
    },

    // A custom food is private to its creator in release 1.
    async createCustom(input: CustomFoodInput, servings: readonly ServingInput[] = []) {
      return executor.transaction(async (tx) => {
        const [food] = await tx
          .insert(foods)
          .values({
            ...input,
            kind: "custom",
            source: "custom",
            ownerUserId: scope.userId,
            visibility: "private",
            searchText: normaliseSearchText([input.name, input.brand ?? ""].join(" ")),
          })
          .returning();
        if (!food) {
          throw new Error("Custom food insert returned no row");
        }
        const rows =
          servings.length === 0
            ? []
            : await tx
                .insert(foodServings)
                .values(servings.map((serving) => ({ ...serving, foodId: food.id })))
                .returning();
        return { food, servings: rows };
      });
    },
  };
}
