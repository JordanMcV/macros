import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { diaryEntries } from "../src/db/schema.ts";
import { CHANGES_OVERLAP_MS } from "../src/diary/changes.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { idempotencyKey, seedFoods } from "./diary-fixtures.ts";
import { appRequest, fixtureMetadataFetch, linkApp, seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

describe.skipIf(!testDatabaseKind)(`diary changes feed (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let food: Awaited<ReturnType<typeof seedFoods>>;

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: fixtureMetadataFetch().fetch });
    food = await seedFoods(database.db);
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  async function linked() {
    const { userId, authenticator } = await seedUser(database.db);
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    const { token } = await linkApp(stack.publicApp, browser, authenticator);
    const app = (path: string, body?: unknown) => appRequest(stack.publicApp, token, path, { body });
    const put = (path: string, body: unknown) =>
      appRequest(stack.publicApp, token, path, { method: "PUT", body });
    const log = async (date: string) => {
      const res = await app("/api/diary/log-foods", {
        idempotency_key: idempotencyKey(),
        date,
        meal: "breakfast",
        items: [{ food_id: food.bread, grams: 40 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.items[0] as { entry_id: string; version: number };
    };
    const changes = async (since?: string) => {
      const res = await app(`/api/diary/changes${since ? `?since=${encodeURIComponent(since)}` : ""}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as { dates: string[]; now: string };
    };
    // Moves every stamp of the user's rows into the past, beyond the overlap, so the next call
    // sees only what the test changes after this.
    const age = async () => {
      for (const table of ["diary_entries", "day_records", "health_day_metrics"]) {
        await database.db.execute(
          sql`update ${sql.identifier(table)} set updated_at = now() - interval '1 hour' where user_id = ${userId}`,
        );
      }
      // The ledger is append-only (migration 0011); the test bypasses its trigger for this one update.
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update operations set created_at = now() - interval '1 hour' where user_id = ${userId}`,
        );
      });
    };
    return { userId, browser, app, put, log, changes, age };
  }

  it("lists every date with a live entry or water when the app has no since", async () => {
    const { app, log, changes } = await linked();
    await log("2026-01-03");
    const gone = await log("2026-01-04");
    await app("/api/diary/delete-entries", { idempotency_key: idempotencyKey(), entry_ids: [gone.entry_id] });
    await app("/api/diary/set-day", { idempotency_key: idempotencyKey(), date: "2026-01-05", water_ml: 500 });
    await app("/api/diary/set-day", { idempotency_key: idempotencyKey(), date: "2026-01-06", notes: "rest" });
    const result = await changes();
    expect(result.dates).toEqual(["2026-01-03", "2026-01-05"]);
    expect(new Date(result.now).toISOString()).toBe(result.now);
  });

  it("reports a new, a changed, and a deleted entry's date, and nothing older", async () => {
    const { app, log, changes, age } = await linked();
    const kept = await log("2026-02-01");
    const removed = await log("2026-02-02");
    await log("2026-02-03");
    await age();
    const { now } = await changes();
    await log("2026-02-10");
    const updated = await app("/api/diary/update-entry", {
      idempotency_key: idempotencyKey(),
      entry_id: kept.entry_id,
      version: kept.version,
      quantity: { grams: 60 },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    await app("/api/diary/delete-entries", {
      idempotency_key: idempotencyKey(),
      entry_ids: [removed.entry_id],
    });
    expect((await changes(now)).dates).toEqual(["2026-02-01", "2026-02-02", "2026-02-10"]);
  });

  it("reports both dates of a moved entry, and both again when the move is undone", async () => {
    const { app, log, changes, age } = await linked();
    const entry = await log("2026-03-01");
    await age();
    const moved = await app("/api/diary/update-entry", {
      idempotency_key: idempotencyKey(),
      entry_id: entry.entry_id,
      version: entry.version,
      date: "2026-03-09",
    });
    expect(moved.status).toBe(200);
    expect((await changes(new Date().toISOString())).dates).toEqual(["2026-03-01", "2026-03-09"]);
    await age();
    const undone = await app("/api/diary/undo", {
      idempotency_key: idempotencyKey(),
      operation_id: moved.body.operation_id,
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect((await changes(new Date().toISOString())).dates).toEqual(["2026-03-01", "2026-03-09"]);
  });

  it("reports day record and Health activity changes", async () => {
    const { app, put, changes, age } = await linked();
    await age();
    await app("/api/diary/set-day", { idempotency_key: idempotencyKey(), date: "2026-04-01", water_ml: 750 });
    const metrics = { active_kcal: 300, basal_kcal: null, steps: null, weight_kg: null };
    expect((await put("/api/health/days/2026-04-02", metrics)).status).toBe(204);
    expect((await changes(new Date().toISOString())).dates).toEqual(["2026-04-01", "2026-04-02"]);
  });

  it("looks back over the overlap before since, and no further", async () => {
    const { userId, log, changes, age } = await linked();
    const entry = await log("2026-05-01");
    await log("2026-05-02");
    await age();
    const since = new Date();
    await database.db
      .update(diaryEntries)
      .set({ updatedAt: new Date(since.getTime() - CHANGES_OVERLAP_MS / 2) })
      .where(eq(diaryEntries.id, entry.entry_id));
    await database.db
      .update(diaryEntries)
      .set({ updatedAt: new Date(since.getTime() - CHANGES_OVERLAP_MS * 2) })
      .where(and(eq(diaryEntries.userId, userId), eq(diaryEntries.localDate, "2026-05-02")));
    expect((await changes(since.toISOString())).dates).toEqual(["2026-05-01"]);
  });

  it("never reports another user's dates", async () => {
    const alice = await linked();
    const bob = await linked();
    const { now } = await bob.changes();
    await alice.log("2026-06-01");
    expect((await bob.changes(now)).dates).toEqual([]);
    expect((await bob.changes()).dates).toEqual([]);
  });

  it("refuses a since that is not an ISO time with a zone", async () => {
    const { app } = await linked();
    for (const since of ["yesterday", "2026-01-01", "2026-01-01T00:00:00", "2026-13-01T00:00:00Z"]) {
      const res = await app(`/api/diary/changes?since=${encodeURIComponent(since)}`);
      expect(res.status, since).toBe(400);
    }
  });
});
