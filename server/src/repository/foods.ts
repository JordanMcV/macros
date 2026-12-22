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
// pg_trgm's default word_similarity_threshold.
const COFID_WORD_SIMILARITY_MIN = 0.6;

function searchInput(query: string, limit: number): string {
  if (!Number.isFinite(limit)) {
    throw new RangeError(`Search limit must be a finite number, got ${limit}`);
  }
  const normalised = normaliseSearchText(query);
  if (normalised.length > SEARCH_QUERY_MAX) {
    throw new RangeError(`Search query is longer than ${SEARCH_QUERY_MAX} characters after normalisation`);
  }
  return normalised;
}

function clampLimit(limit: number): number {
  return Math.min(Math.max(1, Math.trunc(limit)), SEARCH_LIMIT_MAX);
}

function customSearchText(food: { name: string; brand?: string | null }): string {
  return normaliseSearchText([food.name, food.brand ?? ""].join(" "));
}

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
      const normalised = searchInput(query, limit);
      if (normalised === "") {
        return [];
      }
      const similarity = sql<number>`similarity(${foods.searchText}, ${normalised})`;
      const rows = await executor
        .select({ food: foods, similarity })
        .from(foods)
        .where(and(sql`${foods.searchText} % ${normalised}`, foodSearchable(scope)))
        .orderBy(desc(similarity), asc(foods.id))
        .limit(clampLimit(limit));
      return rows.map((row) => ({ ...row.food, similarity: Number(row.similarity) }));
    },

    // CoFID candidates, fetched apart from search() so that many close OFF names cannot push a generic
    // food out of the candidates. Word similarity finds "onion" in "onions raw" and "yogurt" in a long
    // CoFID name, where whole-text similarity falls below the threshold. `similarity` is the same
    // whole-text score search() returns, so the re-ranker treats both sets alike. Ordering by it keeps
    // short names led by the query ("Onions, raw") ahead of longer ones that only contain it ("Onion
    // bhajis, retail", "Soup, onion"), which all have full word similarity. The function form,
    // not the `<%` operator, keeps the planner on the partial source index (a few thousand CoFID rows)
    // instead of the trigram index, which would first match every close OFF name.
    async searchCofid(query: string, limit: number): Promise<Array<Food & { similarity: number }>> {
      const normalised = searchInput(query, limit);
      if (normalised === "") {
        return [];
      }
      const similarity = sql<number>`similarity(${foods.searchText}, ${normalised})`;
      const wordSimilarity = sql<number>`word_similarity(${normalised}, ${foods.searchText})`;
      const rows = await executor
        .select({ food: foods, similarity })
        .from(foods)
        .where(
          and(
            eq(foods.kind, "synced"),
            eq(foods.source, "cofid"),
            sql`${wordSimilarity} >= ${COFID_WORD_SIMILARITY_MIN}`,
            foodSearchable(scope),
          ),
        )
        .orderBy(desc(similarity), desc(wordSimilarity), asc(foods.id))
        .limit(clampLimit(limit));
      return rows.map((row) => ({ ...row.food, similarity: Number(row.similarity) }));
    },

    // Live servings of a searchable food. Servings written in one transaction share created_at, so
    // the smallest comes first ("1 medium egg" before "1 large egg").
    async servings(foodId: string): Promise<FoodServing[]> {
      return executor
        .select({ serving: foodServings })
        .from(foodServings)
        .innerJoin(foods, eq(foods.id, foodServings.foodId))
        .where(and(eq(foodServings.foodId, foodId), isNull(foodServings.retiredAt), foodVisible(scope)))
        .orderBy(asc(foodServings.createdAt), asc(foodServings.grams), asc(foodServings.id))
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
        .orderBy(asc(foodServings.createdAt), asc(foodServings.grams), asc(foodServings.id));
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
        .orderBy(asc(foodServings.createdAt), asc(foodServings.grams), asc(foodServings.id))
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
        .orderBy(asc(foods.id))
        .for("share");
      return new Set(rows.map((row) => row.id));
    },

    // The user's own live custom food.
    async findCustom(id: string, options: { lock?: boolean } = {}): Promise<Food | null> {
      const query = executor
        .select()
        .from(foods)
        .where(and(eq(foods.id, id), eq(foods.ownerUserId, scope.userId), foodVisible(scope)));
      const [row] = await (options.lock ? query.for("update") : query);
      return row ?? null;
    },

    // Takes a food that findCustom locked. A deleted food is retired, so that diary entries and saved
    // meals can still name it.
    async updateCustom(food: Food, change: Partial<CustomFoodInput> & { retiredAt?: Date }): Promise<Food> {
      const [updated] = await executor
        .update(foods)
        .set({ ...change, searchText: customSearchText({ ...food, ...change }) })
        .where(eq(foods.id, food.id))
        .returning();
      if (!updated) {
        throw new Error("Custom food update returned no row");
      }
      return updated;
    },

    // The serving methods take a food that findCustom locked.
    async renameServing(id: string, label: string): Promise<void> {
      await executor.update(foodServings).set({ label }).where(eq(foodServings.id, id));
    },

    async retireServing(id: string): Promise<void> {
      await executor.update(foodServings).set({ retiredAt: sql`now()` }).where(eq(foodServings.id, id));
    },

    // A resized serving passes the old one's createdAt, which keeps its place in the list.
    async addServing(foodId: string, input: ServingInput & { createdAt?: Date }): Promise<FoodServing> {
      const [row] = await executor
        .insert(foodServings)
        .values({ ...input, foodId })
        .returning();
      if (!row) {
        throw new Error("Serving insert returned no row");
      }
      return row;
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
            searchText: customSearchText(input),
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
                .values(
                  // Apart in time, so they stay in the order given: the label's serving first.
                  servings.map((serving, index) => ({
                    ...serving,
                    foodId: food.id,
                    createdAt: sql`now() + ${index} * interval '1 millisecond'`,
                  })),
                )
                .returning();
        return { food, servings: rows };
      });
    },
  };
}
