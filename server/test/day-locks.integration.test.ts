import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dayRecords, foods, user } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import { dataFor, type UserScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

let keyCounter = 0;
const key = () => `lock-key-${String(++keyCounter).padStart(6, "0")}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Real contention needs two connections, which PGlite does not have, so this runs on Postgres only.
// A transaction holds a day lock while a diary write starts on another connection; the write must
// wait, then act on what the first transaction committed.
describe.skipIf(testDatabaseKind !== "postgres")("day locks under contention (postgres)", () => {
  let database: TestDatabase;
  const scope: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  let foodId = "";
  const diary = () =>
    diaryService({ db: database.db, scope, timeZone: "Europe/Dublin", now: () => new Date() });

  // Runs `hold` in a transaction that keeps its locks until release() is called.
  const holding = (hold: (data: ReturnType<typeof dataFor>) => Promise<void>) => {
    let release = () => {};
    let ready = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holdingLocks = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const done = database.db.transaction(async (tx) => {
      await hold(dataFor(tx, scope));
      ready();
      await released;
    });
    return { holdingLocks, release, done };
  };

  // Waits until another session is blocked on a lock in this database, so the release is never early.
  const competitorWaiting = async () => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await database.db.execute(
        sql`select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
      );
      if (((result as unknown as { rows: Array<{ waiting: number }> }).rows[0]?.waiting ?? 0) > 0) {
        return;
      }
      await pause(25);
    }
    throw new Error("The competing write never waited on the day lock");
  };

  beforeAll(async () => {
    database = await startTestDatabase();
    await database.db
      .insert(user)
      .values({ id: scope.userId, name: "Sam", email: `${scope.userId}@users.macros.invalid` });
    const [food] = await database.db
      .insert(foods)
      .values({
        kind: "synced",
        source: "off",
        sourceId: randomUUID(),
        sourceRevision: "1",
        normaliserVersion: 1,
        name: "Bread",
        basis: "mass",
        energyKcal: 100,
        visibility: "public",
        searchText: "bread",
      })
      .returning();
    foodId = food?.id ?? "";
  }, 180_000);
  afterAll(() => database?.close());

  const log = async (date: string) => {
    const result = await diary().logFoods({
      idempotency_key: key(),
      date,
      meal: "lunch",
      items: [{ food_id: foodId, grams: 100 }],
    });
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };

  it("a delete waits for a move, then deletes the entry on its new day", async () => {
    const logged = await log("2026-07-01");
    const id = logged.items[0]?.entry_id ?? "";
    const move = holding(async (data) => {
      await data.days.lock(["2026-07-01", "2026-07-02"]);
      const moved = await data.entries.update(id, 1, { localDate: "2026-07-02" });
      expect(moved.ok).toBe(true);
    });
    await move.holdingLocks;
    const deleting = diary().deleteEntries({ idempotency_key: key(), entry_ids: [id] });
    await competitorWaiting();
    move.release();
    await move.done;
    const deleted = await deleting;
    expect(deleted).toMatchObject({ ok: true, value: { date: "2026-07-02", items: [{ version: 3 }] } });
    expect(deleted.ok && deleted.value.days.map((day) => [day.date, day.totals.entries])).toEqual([
      ["2026-07-02", 0],
    ]);
  });

  it("a write waits for a reopen, then does not flag the day as edited after completion", async () => {
    const date = "2026-07-03";
    const completed = await diary().setDay({ idempotency_key: key(), date, completed: true });
    expect(completed.ok).toBe(true);
    const reopen = holding(async (data) => {
      await data.days.lock([date]);
      await data.days.upsert(date, { completedAt: null, editedAfterCompletion: false });
    });
    await reopen.holdingLocks;
    const editing = diary().setDay({ idempotency_key: key(), date, water_ml: 500 });
    await competitorWaiting();
    reopen.release();
    await reopen.done;
    expect(await editing).toMatchObject({
      ok: true,
      value: { completed: false, edited_after_completion: false },
    });
    const [record] = await database.db.select().from(dayRecords).where(eq(dayRecords.localDate, date));
    expect(record).toMatchObject({ waterMl: 500, completedAt: null, editedAfterCompletion: false });
  });

  it("two logs to one day with different keys each see the other in their totals, in order", async () => {
    const date = "2026-07-04";
    const [first, second] = await Promise.all([log(date), log(date)]);
    const counts = [first.days[0]?.totals.entries, second.days[0]?.totals.entries].sort();
    expect(counts).toEqual([1, 2]);
  });
});
