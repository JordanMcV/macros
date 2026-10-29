import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { diaryEntries, foods, operations, user } from "../src/db/schema.ts";
import {
  beforeImagesUsable,
  type MutationContext,
  type MutationOutcome,
  runOperation,
  UNDO_WINDOW_MS,
} from "../src/ledger/run.ts";
import type { UserScope } from "../src/repository/index.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

describe.skipIf(!testDatabaseKind)(`operation ledger (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const scope: UserScope = { userId: randomUUID(), client: "claude-client", grantId: null };
  let foodId = "";

  const logEntry = async ({ data, operationId, resolved }: MutationContext) => {
    const inserted = await data.entries.insert([
      {
        localDate: resolved?.date ?? "2026-10-26",
        meal: "lunch",
        foodId,
        quantity: 50,
        quantityUnit: "g",
        amount: 50,
        energyKcal: 119,
        basisSnapshot: { basis: "mass", per_100: perHundred(), grams_per_ml: null },
        conversion: { via: "direct", grams_per_ml: null },
        foodLabel: "Wholemeal bread",
        operationId,
        resolvedTimeZone: resolved?.time_zone ?? "UTC",
      },
    ]);
    if (!inserted.ok) {
      throw new Error("insert failed");
    }
    const ids = inserted.value.map((entry) => entry.id);
    return { status: "applied" as const, result: { entry_ids: ids, date: resolved?.date }, affected: ids };
  };

  const spec = (
    key: string,
    mutate: (context: MutationContext) => Promise<MutationOutcome<unknown>> = vi.fn(logEntry),
    request: Record<string, unknown> = { meal: "lunch" },
  ) => ({
    kind: "log_foods" as const,
    idempotencyKey: key,
    request: { idempotency_key: key, date: "today", ...request },
    date: { input: "today", timeZone: "Europe/Dublin" },
    now: new Date("2026-10-26T12:00:00Z"),
    mutate,
  });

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
        name: "Wholemeal bread",
        basis: "mass",
        visibility: "public",
        searchText: "wholemeal bread",
      })
      .returning();
    foodId = food?.id ?? "";
  }, 120_000);
  afterAll(() => database?.close());

  const entriesOf = (operationId: string) =>
    database.db.select().from(diaryEntries).where(eq(diaryEntries.operationId, operationId));

  it("applies once, stores the result and resolved date, and replays the same request", async () => {
    const mutate = vi.fn(logEntry);
    const first = await runOperation(database.db, scope, spec("replay-key-0001", mutate));
    expect(first).toMatchObject({
      ok: true,
      value: {
        status: "applied",
        replayed: false,
        resolved_date: "2026-10-26",
        resolved_time_zone: "Europe/Dublin",
      },
    });
    const again = await runOperation(database.db, scope, spec("replay-key-0001", mutate, { meal: "lunch" }));
    expect(again).toEqual({ ok: true, value: { ...(first.ok ? first.value : {}), replayed: true } });
    expect(mutate).toHaveBeenCalledTimes(1);
    const operationId = first.ok ? first.value.operation_id : "";
    expect(await entriesOf(operationId)).toHaveLength(1);
    const [row] = await database.db.select().from(operations).where(eq(operations.id, operationId));
    expect(row).toMatchObject({ status: "applied", userId: scope.userId, client: "claude-client" });
    expect(row?.affected).toHaveLength(1);
  });

  it("refuses the same key with a different request", async () => {
    const mutate = vi.fn(logEntry);
    const first = await runOperation(database.db, scope, spec("conflict-key-01", mutate));
    const reused = await runOperation(
      database.db,
      scope,
      spec("conflict-key-01", mutate, { meal: "dinner" }),
    );
    expect(reused).toMatchObject({
      ok: false,
      error: { code: "idempotency_conflict", operation_id: first.ok ? first.value.operation_id : "" },
    });
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("treats the same key from another client as a new request", async () => {
    const mutate = vi.fn(logEntry);
    await runOperation(database.db, scope, spec("client-key-0001", mutate));
    const other = await runOperation(
      database.db,
      { ...scope, client: "chatgpt-client" },
      spec("client-key-0001", mutate),
    );
    expect(other).toMatchObject({ ok: true, value: { replayed: false } });
    expect(mutate).toHaveBeenCalledTimes(2);
  });

  // PGlite has one connection and runs transactions one at a time, so here the later claims meet a
  // committed row. On Postgres they also wait on the unique index while the first claim is open.
  it("runs one mutation for concurrent claims of one key", async () => {
    const mutate = vi.fn(logEntry);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => runOperation(database.db, scope, spec("concurrent-key-1", mutate))),
    );
    expect(mutate).toHaveBeenCalledTimes(1);
    const ids = new Set(results.map((result) => (result.ok ? result.value.operation_id : "failed")));
    expect(ids.size).toBe(1);
    expect(results.filter((result) => result.ok && !result.value.replayed)).toHaveLength(1);
    expect(await entriesOf([...ids][0] ?? "")).toHaveLength(1);
  });

  it("returns the stored date to a retry after midnight", async () => {
    const mutate = vi.fn(logEntry);
    const beforeMidnight = await runOperation(database.db, scope, {
      ...spec("midnight-key-001", mutate),
      now: new Date("2026-10-26T23:59:00Z"),
    });
    const afterMidnight = await runOperation(database.db, scope, {
      ...spec("midnight-key-001", mutate),
      now: new Date("2026-10-27T00:01:00Z"),
    });
    expect(afterMidnight).toMatchObject({
      ok: true,
      value: { replayed: true, resolved_date: "2026-10-26", result: { date: "2026-10-26" } },
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    const entries = await entriesOf(beforeMidnight.ok ? beforeMidnight.value.operation_id : "");
    expect(entries.map((entry) => entry.localDate)).toEqual(["2026-10-26"]);
  });

  it("releases the key when the mutation fails, so a retry can claim it", async () => {
    const failing = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(runOperation(database.db, scope, spec("failure-key-001", failing))).rejects.toThrow("boom");
    expect(
      await database.db.select().from(operations).where(eq(operations.idempotencyKey, "failure-key-001")),
    ).toEqual([]);
    expect(await runOperation(database.db, scope, spec("failure-key-001"))).toMatchObject({
      ok: true,
      value: { replayed: false },
    });
  });

  it("stores a rejection and replays it without running the mutation again", async () => {
    const rejecting = vi.fn(async () => ({
      status: "rejected" as const,
      result: { error: "food_not_found" },
    }));
    const first = await runOperation(database.db, scope, spec("rejected-key-01", rejecting));
    const again = await runOperation(database.db, scope, spec("rejected-key-01", rejecting));
    expect(first).toMatchObject({
      ok: true,
      value: { status: "rejected", result: { error: "food_not_found" } },
    });
    expect(again).toMatchObject({ ok: true, value: { status: "rejected", replayed: true } });
    expect(rejecting).toHaveBeenCalledTimes(1);
  });

  it("stores before-images for an entry operation", async () => {
    const logged = await runOperation(database.db, scope, spec("images-key-0001"));
    const [entry] = await entriesOf(logged.ok ? logged.value.operation_id : "");
    const updated = await runOperation(database.db, scope, {
      kind: "update_entry",
      idempotencyKey: "images-key-0002",
      request: { entry_id: entry?.id, version: 1, meal: "dinner" },
      now: new Date("2026-10-26T12:00:00Z"),
      mutate: async ({ data, operationId }) => {
        const before = await data.entries.get(entry?.id ?? "");
        const result = await data.entries.update(entry?.id ?? "", 1, { meal: "dinner", operationId });
        return {
          status: "applied",
          result: { ok: result.ok },
          affected: [entry?.id ?? ""],
          beforeImages: [before],
        };
      },
    });
    const [row] = await database.db
      .select()
      .from(operations)
      .where(eq(operations.id, updated.ok ? updated.value.operation_id : ""));
    expect(row?.beforeImages).toMatchObject([{ id: entry?.id, meal: "lunch", version: 1 }]);
    expect(row?.resolvedDate).toBeNull();
  });

  it("refuses an invalid date or zone without claiming the key", async () => {
    expect(
      await runOperation(database.db, scope, {
        ...spec("bad-date-key-01"),
        date: { input: "2026-02-30", timeZone: "UTC" },
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_date" } });
    expect(
      await runOperation(database.db, scope, {
        ...spec("bad-date-key-01"),
        date: { input: "today", timeZone: "+01:00" },
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_time_zone" } });
    expect(
      await database.db.select().from(operations).where(eq(operations.idempotencyKey, "bad-date-key-01")),
    ).toEqual([]);
  });
});

describe("beforeImagesUsable", () => {
  const createdAt = new Date("2026-10-20T12:00:00Z");

  it("allows undo up to 7 days after the operation, inclusive", () => {
    expect(beforeImagesUsable({ createdAt }, new Date(createdAt.getTime() + UNDO_WINDOW_MS))).toBe(true);
    expect(beforeImagesUsable({ createdAt }, new Date(createdAt.getTime() + UNDO_WINDOW_MS + 1))).toBe(false);
    expect(beforeImagesUsable({ createdAt }, createdAt)).toBe(true);
  });
});

function perHundred() {
  return {
    energy_kcal: 238,
    energy_kj: 1003,
    fat_g: 3.2,
    saturates_g: 0.6,
    carbohydrate_g: 38.1,
    sugars_g: 2.7,
    fibre_g: 7.5,
    protein_g: 11.4,
    salt_g: 0.9,
  };
}
