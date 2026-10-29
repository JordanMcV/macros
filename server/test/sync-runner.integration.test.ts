import { normalisers } from "@macros/shared";
import { and, eq, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { foods, syncRejects, syncUnits } from "../src/db/schema.ts";
import { advisoryLocks, type SyncConnection } from "../src/sync/connection.ts";
import { type SourceAdapter, SyncFailure, sourceRunner } from "../src/sync/runner.ts";
import { type SyncUnit, syncStoreFor, type UnitSpec } from "../src/sync/store.ts";
import { runTick } from "../src/sync/tick.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

type Raw = normalisers.OffProduct;

// A product record as the OFF normaliser reads it.
const product = (code: string, rev: number, kcal: number, name = `Product ${code}`): Raw => ({
  code,
  product_name: name,
  countries_tags: ["en:ireland"],
  last_modified_t: 1_792_000_000 + rev,
  rev,
  nutriments: { "energy-kcal_100g": kcal },
});

interface FakeUnit {
  spec: UnitSpec;
  records: Raw[];
}

// A deterministic source. Hooks inject failures at a record index: throw, or destroy the connection.
function fakeAdapter(
  id: string,
  units: FakeUnit[],
  hooks: { onRecord?: (unit: SyncUnit, index: number) => void | Promise<void> } = {},
) {
  const reads: string[] = [];
  const adapter: SourceAdapter<Raw> = {
    id,
    normaliserVersion: normalisers.OFF_NORMALISER_VERSION,
    async plan(cursor) {
      const after = cursor === null ? 0 : units.findIndex((unit) => unit.spec.cursor === cursor) + 1;
      return units.slice(after).map((unit) => unit.spec);
    },
    async *read(unit) {
      reads.push(unit.unitId);
      const source = units.find((candidate) => candidate.spec.unit_id === unit.unitId);
      for (const [index, record] of (source?.records ?? []).entries()) {
        await hooks.onRecord?.(unit, index);
        yield record;
      }
    },
    normalise: normalisers.normaliseOff,
  };
  return { adapter, reads };
}

const day = (n: number) => new Date(Date.UTC(2026, 9, n));
const spec = (n: number): UnitSpec => ({
  unit_id: `u${n}`,
  cursor: `c${n}`,
  range_from: day(n),
  range_to: day(n + 1),
});

describe.skipIf(!testDatabaseKind)(`sync unit runner (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let now = new Date("2026-10-29T12:00:00Z");
  const deps = { now: () => now, random: () => 0.5 };

  // A pinned-connection double over the test database. destroy() aborts its signal, as a lost
  // Postgres session would; the runner must then write nothing more on it.
  const connections: SyncConnection[] = [];
  const connect = async (): Promise<SyncConnection> => {
    const controller = new AbortController();
    const connection: SyncConnection = {
      db: database.db,
      signal: controller.signal,
      ...advisoryLocks(database.db),
      destroy: async () => controller.abort(new Error("destroyed")),
    };
    connections.push(connection);
    return connection;
  };
  const tick = (adapter: SourceAdapter<Raw>, stopping = new AbortController().signal) =>
    runTick({ connect, runners: [sourceRunner(adapter, deps)], stopping });

  const units = (source: string) =>
    database.db.select().from(syncUnits).where(eq(syncUnits.source, source)).orderBy(syncUnits.seq);
  const offFoods = (prefix: string) =>
    database.db
      .select()
      .from(foods)
      .where(and(eq(foods.source, "off"), like(foods.sourceId, `${prefix}%`)));
  const source = (id: string) => syncStoreFor(database.db).source(id);

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());

  it("applies units in order, keeping only newer revisions, and moves the cursor", async () => {
    const { adapter, reads } = fakeAdapter("ordered", [
      { spec: spec(1), records: [product("1001", 1, 100), product("1002", 1, 50)] },
      { spec: spec(2), records: [product("1001", 2, 200)] },
      { spec: spec(3), records: [product("1001", 3, 300), product("1002", 0, 1)] },
    ]);
    await tick(adapter);
    expect(reads).toEqual(["u1", "u2", "u3"]);
    expect((await units("ordered")).map((unit) => [unit.unitId, unit.status])).toEqual([
      ["u1", "applied"],
      ["u2", "applied"],
      ["u3", "applied"],
    ]);
    const rows = await offFoods("100");
    expect(rows.find((row) => row.sourceId === "1001")?.energyKcal).toBe(300);
    // An older revision in a later unit does not win.
    expect(rows.find((row) => row.sourceId === "1002")?.energyKcal).toBe(50);
    expect(await source("ordered")).toMatchObject({ cursor: "c3", cursorSeq: 3 });
    expect((await units("ordered"))[2]).toMatchObject({ readCount: 2, updatedCount: 1, unchangedCount: 1 });
  });

  it("does nothing more on a second tick, and plans only units after the cursor", async () => {
    const { adapter, reads } = fakeAdapter("ordered", [
      { spec: spec(1), records: [] },
      { spec: spec(2), records: [] },
      { spec: spec(3), records: [] },
      { spec: spec(4), records: [product("1003", 1, 10)] },
    ]);
    await tick(adapter);
    expect(reads).toEqual(["u4"]);
    expect(await source("ordered")).toMatchObject({ cursor: "c4", cursorSeq: 4 });
  });

  it("recovers from a lost connection in the middle of a unit, replaying it safely", async () => {
    const records = Array.from({ length: 1500 }, (_, index) =>
      product(`20${String(index).padStart(5, "0")}`, 1, 100),
    );
    let destroyed = false;
    const { adapter, reads } = fakeAdapter("restart", [{ spec: spec(1), records }], {
      onRecord: async (_unit, index) => {
        if (index === 1200 && !destroyed) {
          destroyed = true;
          await connections.at(-1)?.destroy();
        }
      },
    });
    await tick(adapter);
    // The first batch committed; the second never did; the unit was left running.
    expect((await units("restart"))[0]).toMatchObject({ status: "running", readCount: 1000 });
    expect(await offFoods("20")).toHaveLength(1000);

    await tick(adapter);
    expect(reads).toEqual(["u1", "u1"]);
    expect((await units("restart"))[0]).toMatchObject({
      status: "applied",
      readCount: 1500,
      insertedCount: 500,
      unchangedCount: 1000,
      attempts: 0,
    });
    expect(await offFoods("20")).toHaveLength(1500);
  });

  it("backs a transient failure off, and retries the unit when the time comes", async () => {
    let failures = 1;
    const { adapter } = fakeAdapter("transient", [{ spec: spec(1), records: [product("3001", 1, 1)] }], {
      onRecord: () => {
        if (failures > 0) {
          failures -= 1;
          throw new SyncFailure({ kind: "timeout" });
        }
      },
    });
    await tick(adapter);
    const [failed] = await units("transient");
    expect(failed).toMatchObject({ status: "pending", attempts: 1, lastError: "Timed out" });
    expect(failed?.nextAllowedAt?.getTime()).toBe(now.getTime() + 30_000);
    await tick(adapter);
    expect((await units("transient"))[0]?.status).toBe("pending");
    now = new Date(now.getTime() + 60_000);
    await tick(adapter);
    expect((await units("transient"))[0]).toMatchObject({ status: "applied", attempts: 1 });
  });

  it("quarantines a permanent failure and holds every later unit behind it", async () => {
    const { adapter, reads } = fakeAdapter(
      "quarantine",
      [
        { spec: spec(1), records: [product("4001", 1, 1)] },
        { spec: spec(2), records: [product("4002", 1, 1)] },
        { spec: spec(3), records: [product("4003", 1, 1)] },
      ],
      {
        onRecord: (unit) => {
          if (unit.unitId === "u2") {
            throw new SyncFailure({ kind: "bad_gzip" });
          }
        },
      },
    );
    await tick(adapter);
    await tick(adapter);
    expect((await units("quarantine")).map((unit) => unit.status)).toEqual([
      "applied",
      "quarantined",
      "pending",
    ]);
    expect(reads).toEqual(["u1", "u2"]);
    expect(await source("quarantine")).toMatchObject({ cursor: "c1", cursorSeq: 1 });
  });

  it("passes a unit an admin skipped, and records its range as an open gap", async () => {
    const store = syncStoreFor(database.db);
    const quarantined = await store.unit("quarantine", "u2");
    await store.finish(quarantined ?? required(), "skipped");
    const { adapter, reads } = fakeAdapter("quarantine", [
      { spec: spec(1), records: [] },
      { spec: spec(2), records: [] },
      { spec: spec(3), records: [product("4003", 1, 1)] },
    ]);
    await tick(adapter);
    expect(reads).toEqual(["u3"]);
    expect(await source("quarantine")).toMatchObject({
      cursor: "c3",
      cursorSeq: 3,
      openGaps: [{ from: day(2).toISOString(), to: day(3).toISOString(), unit_id: "u2" }],
    });
  });

  it("writes rejects and continues, but quarantines a unit with more than 5 % rejects", async () => {
    const good = (n: number) => product(`50${String(n).padStart(4, "0")}`, 1, 1);
    const nameless = (n: number) => product(`59${String(n).padStart(4, "0")}`, 1, 1, "");
    const { adapter } = fakeAdapter("rejects", [
      {
        spec: spec(1),
        records: [...Array.from({ length: 98 }, (_, n) => good(n)), nameless(1), nameless(2)],
      },
      {
        spec: spec(2),
        records: [
          ...Array.from({ length: 90 }, (_, n) => good(n + 100)),
          ...Array.from({ length: 10 }, (_, n) => nameless(n + 10)),
        ],
      },
    ]);
    await tick(adapter);
    expect((await units("rejects")).map((unit) => [unit.status, unit.rejectedCount])).toEqual([
      ["applied", 2],
      ["quarantined", 10],
    ]);
    expect(
      await database.db.select().from(syncRejects).where(eq(syncRejects.source, "rejects")),
    ).toHaveLength(12);
    // Batches already applied stay applied.
    expect(await offFoods("50")).toHaveLength(188);
  });

  it("stops after the current batch when the worker is stopping, and resumes next time", async () => {
    const stop = new AbortController();
    const records = Array.from({ length: 2500 }, (_, index) =>
      product(`60${String(index).padStart(5, "0")}`, 1, 1),
    );
    const { adapter, reads } = fakeAdapter("stopping", [{ spec: spec(1), records }], {
      onRecord: (_unit, index) => {
        if (index === 10) {
          stop.abort();
        }
      },
    });
    await tick(adapter, stop.signal);
    expect((await units("stopping"))[0]).toMatchObject({ status: "pending", attempts: 0, readCount: 1000 });
    await tick(adapter);
    expect(reads).toEqual(["u1", "u1"]);
    expect((await units("stopping"))[0]).toMatchObject({ status: "applied", readCount: 2500 });
    expect(await offFoods("60")).toHaveLength(2500);
  });

  it("leaves a disabled source alone", async () => {
    await syncStoreFor(database.db).ensureSource("disabled");
    await database.db.execute(sql`update sync_sources set enabled = false where source = 'disabled'`);
    const { adapter, reads } = fakeAdapter("disabled", [{ spec: spec(1), records: [product("7001", 1, 1)] }]);
    await tick(adapter);
    expect(reads).toEqual([]);
    expect(await units("disabled")).toEqual([]);
  });
});

function required(): never {
  throw new Error("Missing test row");
}
