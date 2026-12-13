import { normaliseSearchText, type Result } from "@macros/shared";
import { and, asc, between, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { dayRecords, diaryEntries, foods, goals } from "../db/schema.ts";
import { type Food, foodsFor } from "./foods.ts";
import { type Executor, foodSearchable, foodVisible, type UserScope } from "./scope.ts";

export type Entry = typeof diaryEntries.$inferSelect;
export type EntryInput = Omit<
  typeof diaryEntries.$inferInsert,
  "id" | "userId" | "client" | "version" | "deletedAt" | "recordedAt" | "createdAt" | "updatedAt"
>;
// The only entry columns an update may set. The user, food, client, creating operation, and
// timestamps are fixed; a different food is a new entry. The SET is built from this list, so extra
// properties on a runtime patch object are ignored.
export const ENTRY_MUTABLE = [
  "localDate",
  "meal",
  "servingId",
  "quantity",
  "quantityUnit",
  "amount",
  "energyKcal",
  "energyKj",
  "fatG",
  "saturatesG",
  "carbohydrateG",
  "sugarsG",
  "fibreG",
  "proteinG",
  "saltG",
  "basisSnapshot",
  "conversion",
  "foodLabel",
  "servingLabel",
  "sourceRevision",
  "normaliserVersion",
  "resolvedTimeZone",
  "deletedAt",
] as const satisfies ReadonlyArray<keyof typeof diaryEntries.$inferInsert>;
export type EntryPatch = Partial<Pick<typeof diaryEntries.$inferInsert, (typeof ENTRY_MUTABLE)[number]>>;

export type EntryWriteError =
  | { code: "food_not_found"; food_ids: string[] }
  | { code: "not_found" }
  | { code: "version_conflict"; current_version: number };

export type Goal = typeof goals.$inferSelect;
export type GoalInput = Omit<typeof goals.$inferInsert, "userId" | "createdAt" | "updatedAt">;
export type DayRecord = typeof dayRecords.$inferSelect;
export const DAY_MUTABLE = [
  "waterMl",
  "exerciseKcal",
  "notes",
  "completedAt",
  "editedAfterCompletion",
] as const satisfies ReadonlyArray<keyof typeof dayRecords.$inferInsert>;
export type DayPatch = Partial<Pick<typeof dayRecords.$inferInsert, (typeof DAY_MUTABLE)[number]>>;

// Copies only the listed fields that are present, whatever else the runtime object carries.
function allowlisted<T extends object, K extends keyof T>(
  patch: T,
  fields: readonly K[],
): Partial<Pick<T, K>> {
  return Object.fromEntries(
    fields.filter((field) => patch[field] !== undefined).map((field) => [field, patch[field]]),
  ) as Partial<Pick<T, K>>;
}

const owned = (scope: UserScope) => eq(diaryEntries.userId, scope.userId);
const live = isNull(diaryEntries.deletedAt);

export function entriesFor(executor: Executor, scope: UserScope) {
  return {
    async get(id: string, options: { includeDeleted?: boolean } = {}): Promise<Entry | null> {
      const [row] = await executor
        .select()
        .from(diaryEntries)
        .where(and(eq(diaryEntries.id, id), owned(scope), options.includeDeleted ? undefined : live));
      return row ?? null;
    },

    // `lock` holds the rows FOR UPDATE until the transaction ends, so checks made on them stay true.
    async getMany(
      ids: readonly string[],
      options: { includeDeleted?: boolean; lock?: boolean } = {},
    ): Promise<Entry[]> {
      if (ids.length === 0) {
        return [];
      }
      const query = executor
        .select()
        .from(diaryEntries)
        .where(
          and(inArray(diaryEntries.id, [...ids]), owned(scope), options.includeDeleted ? undefined : live),
        )
        .orderBy(asc(diaryEntries.id));
      return options.lock ? query.for("update") : query;
    },

    async listForDates(from: string, to: string): Promise<Entry[]> {
      return executor
        .select()
        .from(diaryEntries)
        .where(and(owned(scope), live, between(diaryEntries.localDate, from, to)))
        .orderBy(asc(diaryEntries.localDate), asc(diaryEntries.recordedAt), asc(diaryEntries.id));
    },

    // The user and client come from the scope. Every referenced food must be accessible to the user,
    // checked and locked in the same transaction as the insert (SDD 10.1).
    async insert(inputs: readonly EntryInput[]): Promise<Result<Entry[], EntryWriteError>> {
      return executor.transaction(async (tx) => {
        const foodIds = [...new Set(inputs.flatMap((input) => (input.foodId ? [input.foodId] : [])))];
        const accessible = await foodsFor(tx, scope).lockAccessible(foodIds);
        const missing = foodIds.filter((id) => !accessible.has(id));
        if (missing.length > 0) {
          return { ok: false, error: { code: "food_not_found", food_ids: missing } };
        }
        if (inputs.length === 0) {
          return { ok: true, value: [] };
        }
        const rows = await tx
          .insert(diaryEntries)
          .values(inputs.map((input) => ({ ...input, userId: scope.userId, client: scope.clientLabel })))
          .returning();
        return { ok: true, value: rows };
      });
    },

    // Applies the patch only if the entry is the user's, live, and still at `expectedVersion`, and
    // gives it the next version.
    // `includeDeleted` lets undo restore a deleted entry.
    async update(
      id: string,
      expectedVersion: number,
      patch: EntryPatch,
      options: { includeDeleted?: boolean } = {},
    ): Promise<Result<Entry, EntryWriteError>> {
      const [row] = await executor
        .update(diaryEntries)
        .set({
          ...allowlisted(patch as EntryPatch, ENTRY_MUTABLE),
          version: sql`${diaryEntries.version} + 1`,
        })
        .where(
          and(
            eq(diaryEntries.id, id),
            owned(scope),
            options.includeDeleted ? undefined : live,
            eq(diaryEntries.version, expectedVersion),
          ),
        )
        .returning();
      if (row) {
        return { ok: true, value: row };
      }
      const current = await this.get(id, options);
      return current
        ? { ok: false, error: { code: "version_conflict", current_version: current.version } }
        : { ok: false, error: { code: "not_found" } };
    },

    // Soft delete. Returns the entries this call deleted; ids that are not the user's live entries
    // are left alone.
    async softDelete(ids: readonly string[]): Promise<Entry[]> {
      if (ids.length === 0) {
        return [];
      }
      return executor
        .update(diaryEntries)
        .set({ deletedAt: new Date(), version: sql`${diaryEntries.version} + 1` })
        .where(and(inArray(diaryEntries.id, [...ids]), owned(scope), live))
        .returning();
    },
  };
}

export interface FoodHistory {
  food_id: string;
  // Live entries in the last HISTORY_DAYS by the database clock.
  times_logged: number;
  // The newest live entry at any time.
  last_logged_at: Date;
  last_entry_id: string;
}

export const HISTORY_DAYS = 90;
export const PAIRING_MIN_SLOTS = 2;

export interface FoodPairing {
  food_id: string;
  // Meals in the last HISTORY_DAYS with both foods.
  shared: number;
  last_entry_id: string;
}

export function historyFor(executor: Executor, scope: UserScope) {
  // Only foods the user can still see count, filtered before grouping and limiting, so a hidden food
  // never takes a place in recent or frequent.
  const base = and(owned(scope), live, isNotNull(diaryEntries.foodId), foodVisible(scope));
  const windowed = sql<number>`count(*) filter (where ${diaryEntries.recordedAt} >= now() - make_interval(days => ${HISTORY_DAYS}))`;
  const lastAt = sql<Date>`max(${diaryEntries.recordedAt})`;
  // The newest entry per food breaks ties by id, so the last quantity is deterministic.
  const lastId = sql<string>`(array_agg(${diaryEntries.id} order by ${diaryEntries.recordedAt} desc, ${diaryEntries.id} desc))[1]`;
  const select = {
    food_id: diaryEntries.foodId,
    times_logged: windowed,
    last_logged_at: lastAt,
    last_entry_id: lastId,
  };
  const rows = (
    query: Promise<
      Array<{
        food_id: string | null;
        times_logged: number;
        last_logged_at: Date | string;
        last_entry_id: string;
      }>
    >,
  ) =>
    query.then((result) =>
      result.map((row) => ({
        food_id: row.food_id ?? "",
        times_logged: Number(row.times_logged),
        last_logged_at: new Date(row.last_logged_at),
        last_entry_id: row.last_entry_id,
      })),
    );
  return {
    // History for the given foods only.
    async forFoods(foodIds: readonly string[]): Promise<Map<string, FoodHistory>> {
      if (foodIds.length === 0) {
        return new Map();
      }
      const result = await rows(
        executor
          .select(select)
          .from(diaryEntries)
          .innerJoin(foods, eq(foods.id, diaryEntries.foodId))
          .where(and(base, inArray(diaryEntries.foodId, [...foodIds])))
          .groupBy(diaryEntries.foodId),
      );
      return new Map(result.map((row) => [row.food_id, row]));
    },

    // One row per food the user logged, newest first.
    async recent(limit: number): Promise<FoodHistory[]> {
      return rows(
        executor
          .select(select)
          .from(diaryEntries)
          .innerJoin(foods, eq(foods.id, diaryEntries.foodId))
          .where(base)
          .groupBy(diaryEntries.foodId)
          .orderBy(desc(lastAt), asc(diaryEntries.foodId))
          .limit(limit),
      );
    },

    // Foods often logged in the same meal on the same day as `foodId` in the HISTORY_DAYS up to `date`:
    // at least PAIRING_MIN_SLOTS shared meals, most shared first, then most recent. Leaves out foods already in `meal` on `date`.
    // `slots` is how many meals had `foodId`; `last_entry_id` is the paired food's entry in the newest
    // shared meal, so its quantity is the usual one alongside.
    async pairedWith(
      foodId: string,
      date: string,
      meal: string,
      limit: number,
    ): Promise<{ slots: number; pairs: FoodPairing[] }> {
      // By meal date, up to the target date: a back-filled or planned meal counts by the day it is for.
      const window = sql`${diaryEntries.localDate} > ${date}::date - ${HISTORY_DAYS}::int
        and ${diaryEntries.localDate} <= ${date}::date`;
      const mine = sql`${diaryEntries.userId} = ${scope.userId} and ${diaryEntries.deletedAt} is null`;
      // One row even with no pairs, so `slots` needs no second query.
      const result = await executor.execute(sql`
        with anchor as (
          select distinct ${diaryEntries.localDate} as local_date, ${diaryEntries.meal} as meal
          from ${diaryEntries}
          where ${mine} and ${diaryEntries.foodId} = ${foodId} and ${window}
        ),
        pairs as (
          select ${diaryEntries.foodId}::text as food_id,
            count(distinct (anchor.local_date, anchor.meal))::int as shared,
            (array_agg(${diaryEntries.id}::text order by anchor.local_date desc, ${diaryEntries.recordedAt} desc,
              ${diaryEntries.id} desc))[1] as last_entry_id,
            row_number() over (order by count(distinct (anchor.local_date, anchor.meal)) desc,
              max(anchor.local_date) desc, max(${diaryEntries.recordedAt}) desc, ${diaryEntries.foodId}) as rank
          from ${diaryEntries}
          join anchor on anchor.local_date = ${diaryEntries.localDate} and anchor.meal = ${diaryEntries.meal}
          join ${foods} on ${foods.id} = ${diaryEntries.foodId}
          where ${mine} and ${diaryEntries.foodId} <> ${foodId} and ${foodVisible(scope)}
            and ${diaryEntries.foodId} not in (
              select ${diaryEntries.foodId} from ${diaryEntries}
              where ${mine} and ${diaryEntries.localDate} = ${date} and ${diaryEntries.meal} = ${meal}
                and ${diaryEntries.foodId} is not null)
          group by ${diaryEntries.foodId}
          having count(distinct (anchor.local_date, anchor.meal)) >= ${PAIRING_MIN_SLOTS}
        )
        select (select count(*) from anchor)::int as slots, pairs.food_id, pairs.shared, pairs.last_entry_id
        from (select 1) as one
        left join pairs on pairs.rank <= ${limit}
        order by pairs.rank`);
      const rows = (
        result as unknown as {
          rows: Array<{ slots: number; food_id: string | null; shared: number; last_entry_id: string }>;
        }
      ).rows;
      return {
        slots: Number(rows[0]?.slots ?? 0),
        pairs: rows.flatMap(({ food_id, shared, last_entry_id }) =>
          food_id === null ? [] : [{ food_id, shared: Number(shared), last_entry_id }],
        ),
      };
    },

    // Foods logged in the last HISTORY_DAYS, most often first.
    async frequent(limit: number): Promise<FoodHistory[]> {
      return rows(
        executor
          .select(select)
          .from(diaryEntries)
          .innerJoin(foods, eq(foods.id, diaryEntries.foodId))
          .where(and(base, sql`${diaryEntries.recordedAt} >= now() - make_interval(days => ${HISTORY_DAYS})`))
          .groupBy(diaryEntries.foodId)
          .orderBy(desc(windowed), desc(lastAt), asc(diaryEntries.foodId))
          .limit(limit),
      );
    },

    // Foods logged in the last HISTORY_DAYS that text search may show, most often and most recently
    // logged first, with the same whole-text similarity as foods.search(). Trigram search misses a
    // short query against a long name ("milk" against "semi skimmed milk avonmore"), so the food
    // service adds the ones the query names. The order is by use, not similarity, so many similar
    // foods logged once cannot push the usual food past the limit.
    async searchable(query: string, limit: number): Promise<Array<Food & { similarity: number }>> {
      const normalised = normaliseSearchText(query);
      if (normalised === "") {
        return [];
      }
      const similarity = sql<number>`similarity(${foods.searchText}, ${normalised})`;
      const result = await executor
        .select({ food: foods, similarity })
        .from(diaryEntries)
        .innerJoin(foods, eq(foods.id, diaryEntries.foodId))
        .where(
          and(
            owned(scope),
            live,
            sql`${diaryEntries.recordedAt} >= now() - make_interval(days => ${HISTORY_DAYS})`,
            foodSearchable(scope),
          ),
        )
        .groupBy(foods.id)
        .orderBy(desc(sql`count(*)`), desc(sql`max(${diaryEntries.recordedAt})`), asc(foods.id))
        .limit(limit);
      return result.map((row) => ({ ...row.food, similarity: Number(row.similarity) }));
    },
  };
}

export function goalsFor(executor: Executor, scope: UserScope) {
  return {
    async list(): Promise<Goal[]> {
      return executor
        .select()
        .from(goals)
        .where(eq(goals.userId, scope.userId))
        .orderBy(asc(goals.effectiveFrom));
    },

    // Replaces the goal for that date as a whole: a target left out becomes null (no target).
    async upsert(input: GoalInput): Promise<Goal> {
      const values = { ...input, userId: scope.userId };
      const [row] = await executor
        .insert(goals)
        .values(values)
        .onConflictDoUpdate({
          target: [goals.userId, goals.effectiveFrom],
          set: {
            energyKcal: values.energyKcal ?? null,
            proteinG: values.proteinG ?? null,
            carbohydrateG: values.carbohydrateG ?? null,
            fatG: values.fatG ?? null,
            updatedAt: new Date(),
          },
        })
        .returning();
      if (!row) {
        throw new Error("Goal upsert returned no row");
      }
      return row;
    },
  };
}

export function daysFor(executor: Executor, scope: UserScope) {
  const ownedDay = eq(dayRecords.userId, scope.userId);
  return {
    async get(localDate: string): Promise<DayRecord | null> {
      const [row] = await executor
        .select()
        .from(dayRecords)
        .where(and(ownedDay, eq(dayRecords.localDate, localDate)));
      return row ?? null;
    },

    // Serialises writes per (user, date). Creates any missing day record, then locks the rows FOR
    // UPDATE in date order. Diary writes take this first: before reading completion, entries, or
    // totals, and before entry locks (days, then entries by id, then foods), so lock order is the
    // same everywhere. Returns the locked dates, sorted and unique.
    async lock(dates: readonly string[]): Promise<string[]> {
      const sorted = [...new Set(dates)].sort();
      if (sorted.length === 0) {
        return [];
      }
      await executor
        .insert(dayRecords)
        .values(sorted.map((localDate) => ({ userId: scope.userId, localDate })))
        .onConflictDoNothing({ target: [dayRecords.userId, dayRecords.localDate] });
      await executor
        .select({ localDate: dayRecords.localDate })
        .from(dayRecords)
        .where(and(ownedDay, inArray(dayRecords.localDate, sorted)))
        .orderBy(asc(dayRecords.localDate))
        .for("update");
      return sorted;
    },

    // Dates from `from` to `to` with at least one live entry (SDD 14: logged days).
    async loggedDates(from: string, to: string): Promise<string[]> {
      const result = await executor.execute(sql`
        select distinct ${diaryEntries.localDate}::text as date from ${diaryEntries}
        where ${diaryEntries.userId} = ${scope.userId} and ${diaryEntries.deletedAt} is null
          and ${diaryEntries.localDate} between ${from} and ${to}
        order by date`);
      return (result as unknown as { rows: Array<{ date: string }> }).rows.map((row) => String(row.date));
    },

    async listForDates(from: string, to: string): Promise<DayRecord[]> {
      return executor
        .select()
        .from(dayRecords)
        .where(and(ownedDay, between(dayRecords.localDate, from, to)))
        .orderBy(asc(dayRecords.localDate));
    },

    async upsert(localDate: string, patch: DayPatch): Promise<DayRecord> {
      const values = allowlisted(patch as DayPatch, DAY_MUTABLE);
      const [row] = await executor
        .insert(dayRecords)
        .values({ ...values, userId: scope.userId, localDate })
        .onConflictDoUpdate({
          target: [dayRecords.userId, dayRecords.localDate],
          set: { ...values, updatedAt: new Date() },
        })
        .returning();
      if (!row) {
        throw new Error("Day record upsert returned no row");
      }
      return row;
    },
  };
}
