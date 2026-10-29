import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dayRecords, diaryEntries, foods, user } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import type { UserScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

// PGlite runs one transaction at a time, so an entry cannot really move between the unlocked read
// and the row lock. This makes the unlocked read report a stale date once, as a concurrent move would.
const stale = vi.hoisted(() => ({ date: null as string | null }));
vi.mock("../src/repository/diary.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/repository/diary.ts")>();
  return {
    ...original,
    entriesFor: (...args: Parameters<typeof original.entriesFor>) => {
      const entries = original.entriesFor(...args);
      return {
        ...entries,
        async getMany(ids: readonly string[], options: { includeDeleted?: boolean; lock?: boolean } = {}) {
          const rows = await entries.getMany(ids, options);
          if (!options.lock && stale.date) {
            const date = stale.date;
            stale.date = null;
            return rows.map((row) => ({ ...row, localDate: date }));
          }
          return rows;
        },
      };
    },
  };
});

let keyCounter = 0;
const key = () => `retry-key-${String(++keyCounter).padStart(6, "0")}`;

describe.skipIf(!testDatabaseKind)(`day locks follow a moved entry (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const scope: UserScope = { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null };
  let foodId = "";
  const diary = () =>
    diaryService({ db: database.db, scope, timeZone: "Europe/Dublin", now: () => new Date() });

  const logOn = async (date: string) => {
    const logged = await diary().logFoods({
      idempotency_key: key(),
      date,
      meal: "lunch",
      items: [{ food_id: foodId, grams: 50 }],
    });
    if (!logged.ok) throw new Error(logged.error.message);
    return logged.value.items[0]?.entry_id ?? "";
  };
  const dayExists = async (date: string) =>
    (await database.db.select().from(dayRecords).where(eq(dayRecords.localDate, date))).length > 0;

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
        energyKcal: 238,
        visibility: "public",
        searchText: "bread",
      })
      .returning();
    foodId = food?.id ?? "";
  }, 120_000);
  afterAll(() => database?.close());

  it("delete retries with the entry's real day instead of deleting under the stale one", async () => {
    const id = await logOn("2026-08-10");
    stale.date = "2026-08-01";
    const result = await diary().deleteEntries({ idempotency_key: key(), entry_ids: [id] });
    expect(result).toMatchObject({ ok: true, value: { date: "2026-08-10" } });
    // The first attempt locked the stale day and rolled back, so that day record was never committed.
    expect(await dayExists("2026-08-01")).toBe(false);
    const [row] = await database.db.select().from(diaryEntries).where(eq(diaryEntries.id, id));
    expect(row?.deletedAt).not.toBeNull();
  });

  it("update retries the same way", async () => {
    const id = await logOn("2026-08-11");
    stale.date = "2026-08-02";
    const result = await diary().updateEntry({
      idempotency_key: key(),
      entry_id: id,
      version: 1,
      meal: "dinner",
    });
    expect(result).toMatchObject({ ok: true, value: { date: "2026-08-11" } });
    expect(await dayExists("2026-08-02")).toBe(false);
  });
});
