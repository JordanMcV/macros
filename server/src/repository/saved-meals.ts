import { MAX_AMOUNT } from "@macros/shared";
import { and, asc, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { savedMealItems, savedMeals } from "../db/schema.ts";
import type { Executor, UserScope } from "./scope.ts";

export type SavedMeal = typeof savedMeals.$inferSelect;
export type SavedMealItem = typeof savedMealItems.$inferSelect;
// An item to store. A kept item passes its id, so the id stays stable across an edit.
export type SavedMealItemInput = Omit<SavedMealItem, "id" | "savedMealId" | "position"> & { id?: string };

// Saved meals are private to their owner (SDD 10.6). Items have no user_id, so every item query joins
// an owned parent.
export function savedMealsFor(executor: Executor, scope: UserScope) {
  const owned = eq(savedMeals.userId, scope.userId);
  const live = isNull(savedMeals.deletedAt);

  const usesFood = (foodId: string) =>
    inArray(
      savedMeals.id,
      executor
        .select({ id: savedMealItems.savedMealId })
        .from(savedMealItems)
        .where(eq(savedMealItems.foodId, foodId)),
    );

  async function insertItems(savedMealId: string, items: readonly SavedMealItemInput[]) {
    return executor
      .insert(savedMealItems)
      .values(items.map((item, position) => ({ ...item, savedMealId, position })))
      .returning();
  }

  return {
    // Holds the owned row FOR UPDATE, deleted or not, so the caller can check deleted_at and version.
    // Log, edit, and delete take this lock first (SDD 10.7).
    async lock(id: string): Promise<SavedMeal | null> {
      const [row] = await executor
        .select()
        .from(savedMeals)
        .where(and(eq(savedMeals.id, id), owned))
        .for("update");
      return row ?? null;
    },

    // Holds the live saved meals that use the food FOR UPDATE, in id order. An edit of the food takes
    // these locks before the food's own row, the order in which log and edit take them.
    async lockUsing(foodId: string): Promise<void> {
      await executor
        .select({ id: savedMeals.id })
        .from(savedMeals)
        .where(and(owned, live, usesFood(foodId)))
        .orderBy(asc(savedMeals.id))
        .for("update");
    },

    async countUsing(foodId: string): Promise<number> {
      const [row] = await executor
        .select({ total: count() })
        .from(savedMeals)
        .where(and(owned, live, usesFood(foodId)));
      return Number(row?.total ?? 0);
    },

    // Whether every item that uses the serving stays inside the item limit as an amount.
    async fitsAsAmount(servingId: string, amount: number): Promise<boolean> {
      const mine = executor.select({ id: savedMeals.id }).from(savedMeals).where(and(owned, live));
      const [row] = await executor
        .select({ total: count() })
        .from(savedMealItems)
        .where(
          and(
            eq(savedMealItems.servingId, servingId),
            inArray(savedMealItems.savedMealId, mine),
            sql`${savedMealItems.quantity} * ${amount}::double precision > ${MAX_AMOUNT}`,
          ),
        );
      return Number(row?.total ?? 0) === 0;
    },

    // Moves the items that use a serving to `to`: the serving that replaced it or, when the serving was
    // removed, the amount one of it stood for, which fitsAsAmount checked. The saved meals get their
    // next version, so an open editor reloads.
    async replaceServing(
      servingId: string,
      to: { servingId: string } | { amount: number; unit: "g" | "ml" },
    ): Promise<void> {
      const mine = executor.select({ id: savedMeals.id }).from(savedMeals).where(and(owned, live));
      const items = await executor
        .update(savedMealItems)
        .set(
          "servingId" in to
            ? { servingId: to.servingId }
            : {
                servingId: null,
                quantity: sql`${savedMealItems.quantity} * ${to.amount}::double precision`,
                quantityUnit: to.unit,
              },
        )
        .where(and(eq(savedMealItems.servingId, servingId), inArray(savedMealItems.savedMealId, mine)))
        .returning({ savedMealId: savedMealItems.savedMealId });
      if (items.length > 0) {
        await executor
          .update(savedMeals)
          .set({ version: sql`${savedMeals.version} + 1` })
          .where(inArray(savedMeals.id, [...new Set(items.map((item) => item.savedMealId))]));
      }
    },

    async get(id: string): Promise<SavedMeal | null> {
      const [row] = await executor
        .select()
        .from(savedMeals)
        .where(and(eq(savedMeals.id, id), owned, live));
      return row ?? null;
    },

    // Live saved meals by name, optionally those whose name contains `name` (any case) or those with
    // the given ids. Returns one page and the number that match.
    async list(
      filter: { name?: string; ids?: readonly string[] },
      page: { limit: number; offset: number },
    ): Promise<{ rows: SavedMeal[]; total: number }> {
      const where = and(
        owned,
        live,
        filter.name === undefined
          ? undefined
          : sql`strpos(lower(${savedMeals.name}), lower(${filter.name})) > 0`,
        filter.ids === undefined ? undefined : inArray(savedMeals.id, [...filter.ids]),
      );
      const [rows, [counted]] = await Promise.all([
        executor
          .select()
          .from(savedMeals)
          .where(where)
          .orderBy(asc(sql`lower(${savedMeals.name})`), asc(savedMeals.id))
          .limit(page.limit)
          .offset(page.offset),
        executor.select({ total: count() }).from(savedMeals).where(where),
      ]);
      return { rows, total: Number(counted?.total ?? 0) };
    },

    async countLive(): Promise<number> {
      const [row] = await executor.select({ total: count() }).from(savedMeals).where(and(owned, live));
      return Number(row?.total ?? 0);
    },

    // Whether another live saved meal of the user has this name, in any case.
    async nameTaken(name: string, exceptId?: string): Promise<boolean> {
      const [row] = await executor
        .select({ id: savedMeals.id })
        .from(savedMeals)
        .where(
          and(
            owned,
            live,
            sql`lower(${savedMeals.name}) = lower(${name})`,
            exceptId === undefined ? undefined : ne(savedMeals.id, exceptId),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    // The items of the owned saved meals among `ids`, in position order.
    async items(ids: readonly string[]): Promise<SavedMealItem[]> {
      if (ids.length === 0) {
        return [];
      }
      return executor
        .select({ item: savedMealItems })
        .from(savedMealItems)
        .innerJoin(savedMeals, eq(savedMeals.id, savedMealItems.savedMealId))
        .where(and(inArray(savedMealItems.savedMealId, [...ids]), owned))
        .orderBy(asc(savedMealItems.savedMealId), asc(savedMealItems.position))
        .then((rows) => rows.map((row) => row.item));
    },

    // Positions follow the order of `items`.
    async create(
      name: string,
      items: readonly SavedMealItemInput[],
    ): Promise<{ savedMeal: SavedMeal; items: SavedMealItem[] }> {
      const [row] = await executor.insert(savedMeals).values({ userId: scope.userId, name }).returning();
      if (!row) {
        throw new Error("Saved meal insert returned no row");
      }
      return { savedMeal: row, items: await insertItems(row.id, items) };
    },

    // Applies the change only to the owned, live row at `expectedVersion`, and gives it the next
    // version. New items replace the whole list. Returns null when the row did not match.
    async update(
      id: string,
      expectedVersion: number,
      change: { name?: string; items?: readonly SavedMealItemInput[]; deleted?: boolean },
    ): Promise<SavedMeal | null> {
      const [row] = await executor
        .update(savedMeals)
        .set({
          ...(change.name === undefined ? {} : { name: change.name }),
          ...(change.deleted ? { deletedAt: sql`now()` } : {}),
          version: sql`${savedMeals.version} + 1`,
        })
        .where(and(eq(savedMeals.id, id), owned, live, eq(savedMeals.version, expectedVersion)))
        .returning();
      if (!row) {
        return null;
      }
      if (change.items !== undefined) {
        await executor.delete(savedMealItems).where(eq(savedMealItems.savedMealId, row.id));
        await insertItems(row.id, change.items);
      }
      return row;
    },
  };
}
