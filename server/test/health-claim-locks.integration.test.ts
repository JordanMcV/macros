import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockProfile } from "../src/auth/epoch.ts";
import { dayRecords, healthTokens, user, userProfiles } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import { claimHealthDay } from "../src/health/claim.ts";
import { healthTokenDigest, newHealthToken, revokeHealthToken } from "../src/health/tokens.ts";
import { dataFor, type UserScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedFoods } from "./diary-fixtures.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const NOW = () => new Date("2026-10-20T09:00:00Z");

// Real contention needs several connections, which PGlite does not have, so this runs on Postgres
// only. Each test holds a lock in one transaction while a claim starts on another connection.
describe.skipIf(testDatabaseKind !== "postgres")("Health export claims under contention (postgres)", () => {
  let database: TestDatabase;
  let food: Awaited<ReturnType<typeof seedFoods>>;

  beforeAll(async () => {
    database = await startTestDatabase();
    food = await seedFoods(database.db);
  }, 180_000);
  afterAll(() => database?.close());

  const scopeOf = (userId: string): UserScope => ({
    userId,
    client: "web",
    clientLabel: "web",
    grantId: null,
  });
  const diary = (userId: string) =>
    diaryService({ db: database.db, scope: scopeOf(userId), timeZone: "Europe/London", now: NOW });

  async function member() {
    const userId = randomUUID();
    await database.db
      .insert(user)
      .values({ id: userId, name: "Sam", email: `${userId}@users.macros.invalid` });
    await database.db.insert(userProfiles).values({ userId, displayName: "Sam", timeZone: "Europe/London" });
    return userId;
  }
  async function issueToken(userId: string) {
    const [row] = await database.db
      .insert(healthTokens)
      .values({
        userId,
        tokenDigest: healthTokenDigest(newHealthToken()),
        label: "iPhone",
        startDate: "2026-01-01",
        authEpoch: 0,
      })
      .returning();
    if (!row) throw new Error("token insert returned no row");
    return row;
  }
  // The diary no longer sets completion, but days completed before still exist and the claim reads them.
  async function complete(userId: string, date: string) {
    await database.db
      .insert(dayRecords)
      .values({ userId, localDate: date, completedAt: NOW() })
      .onConflictDoUpdate({ target: [dayRecords.userId, dayRecords.localDate], set: { completedAt: NOW() } });
  }
  const claim = async (row: Awaited<ReturnType<typeof issueToken>>) =>
    claimHealthDay(database.db, row, { test: false, now: NOW });

  // Runs `hold` in a transaction that keeps its locks until release() is called.
  const holding = (
    hold: (tx: Parameters<Parameters<TestDatabase["db"]["transaction"]>[0]>[0]) => Promise<void>,
  ) => {
    let release = () => {};
    let ready = (_xid: string) => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Resolves with the holder's transaction id once it holds its locks.
    const holdingLocks = new Promise<string>((resolve) => {
      ready = resolve;
    });
    const done = database.db.transaction(async (tx) => {
      await hold(tx);
      const result = await tx.execute(sql`select pg_current_xact_id()::text as xid`);
      ready(String((result as unknown as { rows: Array<{ xid: string }> }).rows[0]?.xid));
      await released;
    });
    return { holdingLocks, release, done };
  };

  // Waits until another session waits for the transaction `xid` to end.
  const waitingOn = async (xid: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await database.db.execute(
        sql`select count(*)::int as waiting from pg_locks where locktype = 'transactionid' and not granted and transactionid::text = ${xid}`,
      );
      if (((result as unknown as { rows: Array<{ waiting: number }> }).rows[0]?.waiting ?? 0) > 0) return;
      await pause(25);
    }
    throw new Error(`Nothing waited on transaction ${xid}`);
  };

  // Waits until another session is blocked on a lock, so the release is never early.
  const competitorWaiting = async () => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await database.db.execute(
        sql`select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
      );
      if (((result as unknown as { rows: Array<{ waiting: number }> }).rows[0]?.waiting ?? 0) > 0) return;
      await pause(25);
    }
    throw new Error("The claim never waited on the lock");
  };

  it("never hands one day to two concurrent claims, with one token or two", async () => {
    const userId = await member();
    const dates = ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05"];
    for (const date of dates) await complete(userId, date);
    const tokens = [await issueToken(userId), await issueToken(userId)];
    const outcomes = await Promise.all(Array.from({ length: 8 }, (_, index) => claim(tokens[index % 2]!)));
    const claimed = outcomes.flatMap((outcome) =>
      outcome.status === "ok" && outcome.day ? [outcome.day.date] : [],
    );
    expect(claimed.sort()).toEqual(dates);
    expect(outcomes.filter((outcome) => outcome.status === "ok" && outcome.day === null)).toHaveLength(3);
  });

  it("refuses a claim that waited on a revocation of its token", async () => {
    const userId = await member();
    await complete(userId, "2026-10-01");
    const token = await issueToken(userId);
    const revoke = holding(async (tx) => {
      expect(await revokeHealthToken(tx, userId, token.id)).toBe(true);
    });
    await revoke.holdingLocks;
    const claiming = claim(token);
    await competitorWaiting();
    revoke.release();
    await revoke.done;
    expect(await claiming).toEqual({ status: "unauthorized" });
    const [record] = await database.db
      .select()
      .from(dayRecords)
      .where(and(eq(dayRecords.userId, userId), eq(dayRecords.localDate, "2026-10-01")));
    expect(record?.healthClaimedAt).toBeNull();
    const [row] = await database.db.select().from(healthTokens).where(eq(healthTokens.id, token.id));
    expect(row?.lastUsedAt).toBeNull();
  });

  it("makes a revocation wait for a claim that holds the profile lock", async () => {
    const userId = await member();
    const token = await issueToken(userId);
    // The first step of a claim: the profile lock, held until the claim commits.
    const claiming = holding(async (tx) => {
      await lockProfile(tx, userId);
    });
    await claiming.holdingLocks;
    let revoked = false;
    const revoking = revokeHealthToken(database.db, userId, token.id).then((result) => {
      revoked = result;
      return result;
    });
    await competitorWaiting();
    expect(revoked).toBe(false);
    claiming.release();
    await claiming.done;
    expect(await revoking).toBe(true);
  });

  it("waits for a diary write on the day, then hands out the totals with that write", async () => {
    const userId = await member();
    await complete(userId, "2026-10-01");
    const token = await issueToken(userId);
    const entry = holding(async (tx) => {
      const data = dataFor(tx, scopeOf(userId));
      await data.days.lock(["2026-10-01"]);
      const inserted = await data.entries.insert([
        {
          localDate: "2026-10-01",
          meal: "lunch",
          foodLabel: "Biscuit",
          energyKcal: 80,
          operationId: randomUUID(),
          resolvedTimeZone: "Europe/London",
        },
      ]);
      expect(inserted.ok).toBe(true);
    });
    await entry.holdingLocks;
    const claiming = claim(token);
    await competitorWaiting();
    entry.release();
    await entry.done;
    expect(await claiming).toMatchObject({ status: "ok", day: { date: "2026-10-01", energy_kcal: 80 } });
  });

  it("lets a claim and a food log on the same day finish in either order without a deadlock", async () => {
    const userId = await member();
    const dates = ["2026-10-01", "2026-10-02", "2026-10-03"];
    for (const date of dates) await complete(userId, date);
    const token = await issueToken(userId);
    const logs = dates.map((date) =>
      diary(userId).logFoods({
        idempotency_key: idempotencyKey(),
        date,
        meal: "lunch",
        items: [{ food_id: food.bread, grams: 100 }],
      }),
    );
    const claims = dates.map(() => claim(token));
    const results = await Promise.all([...logs, ...claims]);
    expect(results.every((result) => ("ok" in result ? result.ok : result.status === "ok"))).toBe(true);
  });

  it("rechecks the day under its lock, and passes over a day that stopped being ready", async () => {
    const userId = await member();
    // The 19th is yesterday on NOW: only its completion makes it ready.
    await complete(userId, "2026-10-19");
    const token = await issueToken(userId);
    const reopen = holding(async (tx) => {
      const data = dataFor(tx, scopeOf(userId));
      await data.days.lock(["2026-10-19"]);
      await data.days.upsert("2026-10-19", { completedAt: null, editedAfterCompletion: false });
    });
    await reopen.holdingLocks;
    const claiming = claim(token);
    await competitorWaiting();
    reopen.release();
    await reopen.done;
    expect(await claiming).toMatchObject({ status: "ok", day: null });
    const claimed = await database.db
      .select()
      .from(dayRecords)
      .where(and(eq(dayRecords.userId, userId), isNotNull(dayRecords.healthClaimedAt)));
    expect(claimed).toEqual([]);
  });

  it("releases a day it passed over before it waits for another, so it never holds two day locks", async () => {
    const userId = await member();
    // The 10th has a record but is not ready; the 12th is completed, so the claim picks it first.
    const water = await diary(userId).setDay({
      idempotency_key: idempotencyKey(),
      date: "2026-10-10",
      water_ml: 250,
    });
    expect(water.ok).toBe(true);
    await complete(userId, "2026-10-12");
    const token = await issueToken(userId);

    // Another write holds the 10th, as an entry move or an undo would.
    const earlier = holding(async (tx) => {
      await dataFor(tx, scopeOf(userId)).days.lock(["2026-10-10"]);
    });
    const earlierXid = await earlier.holdingLocks;
    // A reopen of the 12th that also logs an entry on the 10th, which makes the 10th ready.
    const reopen = holding(async (tx) => {
      const data = dataFor(tx, scopeOf(userId));
      await data.days.lock(["2026-10-12"]);
      await data.days.upsert("2026-10-12", { completedAt: null, editedAfterCompletion: false });
      const inserted = await data.entries.insert([
        {
          localDate: "2026-10-10",
          meal: "lunch",
          foodLabel: "Biscuit",
          energyKcal: 80,
          operationId: randomUUID(),
          resolvedTimeZone: "Europe/London",
        },
      ]);
      expect(inserted.ok).toBe(true);
    });
    const reopenXid = await reopen.holdingLocks;

    const claiming = claim(token);
    await waitingOn(reopenXid);
    reopen.release();
    await reopen.done;
    // The claim found the 12th no longer ready and now waits for the 10th.
    await waitingOn(earlierXid);
    const twelfth = await database.db.transaction(async (tx) =>
      tx.execute(
        sql`select local_date from day_records where user_id = ${userId} and local_date = '2026-10-12' for update nowait`,
      ),
    );
    expect((twelfth as unknown as { rows: unknown[] }).rows).toHaveLength(1);
    earlier.release();
    await earlier.done;
    expect(await claiming).toMatchObject({ status: "ok", day: { date: "2026-10-10", energy_kcal: 80 } });
  });
});
