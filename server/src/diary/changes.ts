import { sql } from "drizzle-orm";
import { databaseNow, type Executor, type UserScope } from "../repository/index.ts";

// A write stamps updated_at before it commits, so a read can miss a write that commits a moment
// later with an earlier stamp. Each call looks back this far before `since`; the app's sync is
// idempotent, so a date it sees twice costs one more read.
export const CHANGES_OVERLAP_MS = 10 * 60_000;

// The dates whose diary day changed after `since`, for the iPhone app's Apple Health sync: entries
// (deleted ones included), the day record (water, notes, completion, exercise), the Health activity,
// the supplement doses (a removed dose leaves no trace: the app syncs its date itself),
// and the dates that moved entries left (from the operation ledger's before images). Without
// `since`: every date with a live entry, water, or a dose. `now` is the database clock, for the next call.
export async function changedDates(
  db: Executor,
  scope: UserScope,
  since: Date | undefined,
): Promise<{ dates: string[]; now: string }> {
  return db.transaction(
    async (tx) => {
      const now = await databaseNow(tx);
      const user = scope.userId;
      const query = since
        ? (() => {
            const after = new Date(since.getTime() - CHANGES_OVERLAP_MS);
            return sql`
              select local_date from diary_entries where user_id = ${user} and updated_at > ${after}
              union select local_date from day_records where user_id = ${user} and updated_at > ${after}
              union select local_date from health_day_metrics where user_id = ${user} and updated_at > ${after}
              union select local_date from supplement_doses where user_id = ${user} and created_at > ${after}
              union select (image ->> 'localDate')::date from operations
                cross join lateral jsonb_array_elements(before_images) as image
                where user_id = ${user} and created_at > ${after} and jsonb_typeof(image) = 'object'
                  and image ? 'localDate'`;
          })()
        : sql`
            select local_date from diary_entries where user_id = ${user} and deleted_at is null
            union select local_date from day_records where user_id = ${user} and water_ml is not null
            union select local_date from supplement_doses where user_id = ${user}`;
      const result = await tx.execute(
        sql`select distinct local_date::text as date from (${query}) dates order by 1`,
      );
      const rows = (result as unknown as { rows: Array<{ date: string }> }).rows;
      return { dates: rows.map((row) => String(row.date)), now: now.toISOString() };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
