import {
  addDays,
  HEALTH_TEST_VALUES,
  type HealthDay,
  type HealthTotals,
  healthTotalsOf,
  localDate,
  noonAt,
  sameHealthTotals,
} from "@macros/shared";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { audit } from "../audit.ts";
import { lockProfile } from "../auth/epoch.ts";
import type { Db } from "../db/client.ts";
import { retryOnConflict } from "../db/retry.ts";
import { dayRecords, healthTokens } from "../db/schema.ts";
import { nutrientsOf } from "../diary/present.ts";
import type { Entry } from "../repository/diary.ts";
import { dataFor, type Executor, type UserScope } from "../repository/index.ts";
import { type HealthToken, healthTokenDigest } from "./tokens.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// A day is ready this many days after it, even when the user never completed it (SDD 12.3).
const READY_AFTER_DAYS = 2;
// A day that changes between its selection and its lock is passed over; this bounds the passes.
const CLAIM_ATTEMPTS = 5;

// The claim acts for the token's owner through the data access layer; it writes no entries.
const healthScope = (userId: string): UserScope => ({
  userId,
  client: "health",
  clientLabel: "Apple Health",
  grantId: null,
});

export const healthTotalsOfEntries = (entries: readonly Entry[]) => healthTotalsOf(entries.map(nutrientsOf));

// The oldest ready day from `from`, or only `date` when given. Ready: on or after the start date,
// before today, not claimed, and completed or at least 2 days old with a live entry. A day with no
// entries and no completion is not logged (SDD 14), so it is never ready.
async function oldestReadyDay(
  executor: Executor,
  userId: string,
  window: { from: string; today: string; date?: string },
): Promise<string | undefined> {
  const settled = addDays(window.today, -READY_AFTER_DAYS);
  const result = await executor.execute(sql`
    select candidates.local_date::text as date from (
      select local_date from day_records
      where user_id = ${userId} and completed_at is not null
      union
      select local_date from diary_entries
      where user_id = ${userId} and deleted_at is null and local_date <= ${settled}
    ) candidates
    where candidates.local_date >= ${window.from} and candidates.local_date < ${window.today}
      ${window.date ? sql`and candidates.local_date = ${window.date}` : sql``}
      and not exists (
        select 1 from day_records claimed
        where claimed.user_id = ${userId} and claimed.local_date = candidates.local_date
          and claimed.health_claimed_at is not null
      )
    order by candidates.local_date
    limit 1`);
  const rows = (result as unknown as { rows: Array<{ date: string }> }).rows;
  return rows[0] ? String(rows[0].date) : undefined;
}

export type ClaimOutcome =
  | { status: "unauthorized" }
  | { status: "ok"; tokenId: string; userId: string; day: HealthDay | null };

// Finds a token by its digest without locks: cheap enough to refuse unknown tokens before any
// transaction. The claim checks it again under the profile lock.
export async function findHealthToken(
  db: Pick<Db, "select">,
  token: string,
): Promise<HealthToken | undefined> {
  const [row] = await db
    .select()
    .from(healthTokens)
    .where(eq(healthTokens.tokenDigest, healthTokenDigest(token)));
  return row;
}

// SDD 12.3. One transaction: the profile lock first (a revocation takes it too, so a revoked token
// cannot finish a claim), then the token check, then the day lock, a recheck under it, and the
// claim. A test request checks the token and returns fixed values without any change.
export function claimHealthDay(
  db: Db,
  found: HealthToken,
  options: { test: boolean; now: () => Date },
): Promise<ClaimOutcome> {
  return retryOnConflict(() =>
    db.transaction(async (tx): Promise<ClaimOutcome> => {
      const profile = await lockProfile(tx, found.userId);
      const [token] = await tx.select().from(healthTokens).where(eq(healthTokens.id, found.id));
      if (
        !profile ||
        !token ||
        token.revokedAt ||
        profile.disabledAt ||
        token.authEpoch !== profile.authEpoch
      ) {
        return { status: "unauthorized" };
      }
      const ok = (day: HealthDay | null): ClaimOutcome => ({
        status: "ok",
        tokenId: token.id,
        userId: token.userId,
        day,
      });
      const today = localDate(options.now(), profile.timeZone);
      if (options.test) {
        return ok({ date: today, at: noonAt(today, profile.timeZone), ...HEALTH_TEST_VALUES });
      }
      await tx.update(healthTokens).set({ lastUsedAt: sql`now()` }).where(eq(healthTokens.id, token.id));
      const day = await claimOldestDay(tx, token, { today, timeZone: profile.timeZone });
      return ok(day);
    }),
  );
}

async function claimOldestDay(
  tx: Tx,
  token: HealthToken,
  context: { today: string; timeZone: string },
): Promise<HealthDay | null> {
  const data = dataFor(tx, healthScope(token.userId));
  const window = { from: token.startDate, today: context.today };
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    const date = await oldestReadyDay(tx, token.userId, window);
    if (!date) return null;
    // The diary's day lock, so a write to this day finishes before the totals are read, or waits.
    await data.days.lock([date]);
    if ((await oldestReadyDay(tx, token.userId, { ...window, date })) !== date) continue;
    const totals = healthTotalsOfEntries(await data.entries.listForDates(date, date));
    const at = noonAt(date, context.timeZone);
    await tx
      .update(dayRecords)
      .set({ healthClaimedAt: sql`now()`, healthTotals: totals, healthAt: new Date(at) })
      .where(and(eq(dayRecords.userId, token.userId), eq(dayRecords.localDate, date)));
    return { date, at, ...totals };
  }
  return null;
}

export interface HealthStatus {
  // When a claim handed the day to the shortcut. The server cannot know whether Health stored it.
  claimed_at: string | null;
  // Whether the day's current values differ from the values handed out.
  changed_since_claim: boolean;
  // Whether the user has a live Health token, so "Complete diary" can warn.
  has_live_token: boolean;
}

export function healthStatus(
  record: { healthClaimedAt: Date | null; healthTotals: HealthTotals | null } | null,
  entries: readonly Entry[],
  hasLiveToken: boolean,
): HealthStatus {
  const claimed = record?.healthClaimedAt && record.healthTotals ? record : null;
  return {
    claimed_at: claimed?.healthClaimedAt?.toISOString() ?? null,
    changed_since_claim:
      !!claimed?.healthTotals && !sameHealthTotals(claimed.healthTotals, healthTotalsOfEntries(entries)),
    has_live_token: hasLiveToken,
  };
}

// "Send to Apple Health again": clears the claim of one day, under its day lock, so the next claim
// hands it out again. The user deletes the day's samples in Health first (SDD 12.3).
export async function clearHealthClaim(db: Db, userId: string, date: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [record] = await tx
      .select({ localDate: dayRecords.localDate })
      .from(dayRecords)
      .where(
        and(
          eq(dayRecords.userId, userId),
          eq(dayRecords.localDate, date),
          isNotNull(dayRecords.healthClaimedAt),
        ),
      )
      .for("update");
    if (!record) return false;
    await tx
      .update(dayRecords)
      .set({ healthClaimedAt: null, healthTotals: null, healthAt: null })
      .where(and(eq(dayRecords.userId, userId), eq(dayRecords.localDate, date)));
    await audit(tx, { kind: "health.claim_cleared", userId, actorId: userId, meta: { date } });
    return true;
  });
}
