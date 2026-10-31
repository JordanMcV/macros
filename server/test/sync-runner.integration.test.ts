import { normalisers, sync } from "@macros/shared";
import { and, eq, like, sql } from "drizzle-orm";
import { migrate as migrateNode } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.ts";
import { foods, syncRejects, syncSources, syncUnits } from "../src/db/schema.ts";
import type { Alert } from "../src/sync/alerts.ts";
import { advisoryLocks, pinnedConnection, type SyncConnection } from "../src/sync/connection.ts";
import { SyncFailure } from "../src/sync/failures.ts";
import { type SourceAdapter, sourceRunner } from "../src/sync/runner.ts";
import {
  LATE_UNIT_REASON,
  type SyncUnit,
  syncStoreFor,
  UNCOVERED_REASON,
  type UnitSpec,
} from "../src/sync/store.ts";
import { runTick } from "../src/sync/tick.ts";
import { migrationsFolder, startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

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

// A deterministic source. Hooks inject failures in planning, or at a record index: throw, or destroy
// the connection.
function fakeAdapter(
  id: string,
  units: FakeUnit[],
  hooks: {
    freshness?: () => Date | null;
    onPlan?: () => void;
    onRecord?: (unit: SyncUnit, index: number) => void | Promise<void>;
    snapshotAt?: (unit: SyncUnit) => Date | null;
  } = {},
) {
  const reads: string[] = [];
  const adapter: SourceAdapter<Raw> = {
    id,
    normaliserVersion: normalisers.OFF_NORMALISER_VERSION,
    async plan(cursor) {
      hooks.onPlan?.();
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
    // Recent enough for every test's clock, unless a test reports its own time.
    upstreamFreshness: async () => (hooks.freshness ? hooks.freshness() : new Date("2026-10-29T12:00:00Z")),
    ...(hooks.snapshotAt ? { snapshotAt: hooks.snapshotAt } : {}),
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
  // The alerter is a recording stub; no test sends a real alert.
  const alerts: Alert[] = [];
  const deps = {
    now: () => now,
    random: () => 0.5,
    alerter: {
      async send(alert: Alert) {
        alerts.push(alert);
      },
    },
  };
  const alertsFor = (id: string) => alerts.filter((alert) => alert.source === id);

  // A pinned-connection double over the test database. destroy() aborts its signal, as a lost
  // Postgres session would; the runner must then write nothing more on it.
  const connections: SyncConnection[] = [];
  // Each test uses its own source, so the doubles give every name a key of its own.
  const lockKeys = new Map<string, number>();
  const testLockKey = (name: string) => {
    if (!lockKeys.has(name)) {
      lockKeys.set(name, 9_000_000 + lockKeys.size);
    }
    return lockKeys.get(name);
  };
  const connect = async (): Promise<SyncConnection> => {
    const controller = new AbortController();
    const connection: SyncConnection = {
      db: database.db,
      signal: controller.signal,
      ...advisoryLocks(database.db, testLockKey),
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
    // A lost connection is not a failed attempt.
    expect(await source("restart")).toMatchObject({ consecutiveFailures: 0, nextAllowedAt: null });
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
    expect(alertsFor("quarantine")).toEqual([
      { kind: "unit_quarantined", source: "quarantine", unit_id: "u2", detail: "The file is not valid gzip" },
    ]);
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
    const broken = (n: number) => product(`59-${n}`, 1, 1);
    const { adapter } = fakeAdapter("rejects", [
      {
        spec: spec(1),
        records: [...Array.from({ length: 98 }, (_, n) => good(n)), broken(1), broken(2)],
      },
      {
        spec: spec(2),
        records: [
          ...Array.from({ length: 90 }, (_, n) => good(n + 100)),
          ...Array.from({ length: 10 }, (_, n) => broken(n + 10)),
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
    expect(alertsFor("rejects")).toEqual([
      {
        kind: "unit_quarantined",
        source: "rejects",
        unit_id: "u2",
        detail: "10 of 100 records were rejected",
      },
    ]);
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
    expect(await source("stopping")).toMatchObject({ consecutiveFailures: 0 });
  });

  it("opens the source breaker after three failed attempts in a row, with one alert", async () => {
    const hour = 60 * 60 * 1000;
    let failing = true;
    const { adapter, reads } = fakeAdapter("breaker", [{ spec: spec(1), records: [product("8001", 1, 1)] }], {
      onRecord: () => {
        if (failing) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
          });
        }
      },
    });
    for (const expected of [1, 2]) {
      await tick(adapter);
      expect(await source("breaker")).toMatchObject({ consecutiveFailures: expected, nextAllowedAt: null });
      now = new Date(now.getTime() + hour);
    }
    await tick(adapter);
    const opened = now.getTime() + 6 * hour;
    expect(await source("breaker")).toMatchObject({
      consecutiveFailures: 3,
      nextAllowedAt: new Date(opened),
    });
    expect(alertsFor("breaker")).toEqual([
      {
        kind: "breaker_open",
        source: "breaker",
        until: new Date(opened).toISOString(),
        detail: "Network error",
      },
    ]);

    // While the breaker is open the source is not touched, even though the unit's own backoff ended.
    now = new Date(now.getTime() + hour);
    await tick(adapter);
    expect(reads).toHaveLength(3);

    // The probe fails: the breaker stays open for another 6 hours, without a second alert.
    now = new Date(opened);
    await tick(adapter);
    expect(reads).toHaveLength(4);
    expect(await source("breaker")).toMatchObject({
      consecutiveFailures: 4,
      nextAllowedAt: new Date(opened + 6 * hour),
    });
    expect(alertsFor("breaker")).toHaveLength(1);

    // A successful probe closes it.
    failing = false;
    now = new Date(opened + 6 * hour);
    await tick(adapter);
    expect((await units("breaker"))[0]).toMatchObject({ status: "applied", attempts: 4 });
    expect(await source("breaker")).toMatchObject({ consecutiveFailures: 0, nextAllowedAt: null });
    expect(alertsFor("breaker")).toHaveLength(1);
  });

  it("counts a failed plan as a failed attempt", async () => {
    let planFails = true;
    const { adapter, reads } = fakeAdapter(
      "plan-fails",
      [{ spec: spec(1), records: [product("8101", 1, 1)] }],
      {
        onPlan: () => {
          if (planFails) {
            throw new SyncFailure({ kind: "http", status: 503, retry_after: null });
          }
        },
      },
    );
    await tick(adapter);
    await tick(adapter);
    await tick(adapter);
    expect(await source("plan-fails")).toMatchObject({ consecutiveFailures: 3 });
    expect(alertsFor("plan-fails")).toMatchObject([{ kind: "breaker_open", detail: "Planning: http" }]);
    expect(await units("plan-fails")).toEqual([]);

    planFails = false;
    now = new Date(now.getTime() + 7 * 60 * 60 * 1000);
    await tick(adapter);
    expect(reads).toEqual(["u1"]);
    expect(await source("plan-fails")).toMatchObject({ consecutiveFailures: 0, nextAllowedAt: null });
  });

  it("stores the newest upstream time and alerts once per stale period", async () => {
    const hour = 60 * 60 * 1000;
    let reported: Date | null = new Date(now.getTime() - 10 * hour);
    let throws = false;
    const { adapter } = fakeAdapter("freshness", [{ spec: spec(1), records: [] }], {
      freshness: () => {
        if (throws) {
          throw new Error("index unavailable");
        }
        return reported;
      },
    });
    const first = reported;
    await tick(adapter);
    expect(await source("freshness")).toMatchObject({ newestUpstreamAt: first, staleSince: null });

    // An older or missing report does not move it back.
    reported = new Date(now.getTime() - 20 * hour);
    await tick(adapter);
    reported = null;
    await tick(adapter);
    expect(await source("freshness")).toMatchObject({ newestUpstreamAt: first });

    // The check starts failing before the threshold. The stored time still makes the source stale 72
    // hours after the newest publication: one alert for the whole period.
    throws = true;
    now = new Date((first?.getTime() ?? 0) + 50 * hour);
    await tick(adapter);
    expect(alertsFor("freshness")).toEqual([]);
    now = new Date((first?.getTime() ?? 0) + 73 * hour);
    const staleAt = now;
    await tick(adapter);
    now = new Date(now.getTime() + hour);
    await tick(adapter);
    expect(await source("freshness")).toMatchObject({ staleSince: staleAt, consecutiveFailures: 0 });
    expect(alertsFor("freshness")).toEqual([
      { kind: "source_stale", source: "freshness", newest_upstream_at: first?.toISOString() },
    ]);

    // A new publication ends the period; going stale again sends a new alert.
    throws = false;
    reported = new Date(now.getTime() - hour);
    await tick(adapter);
    expect(await source("freshness")).toMatchObject({ newestUpstreamAt: reported, staleSince: null });
    now = new Date(now.getTime() + 80 * hour);
    await tick(adapter);
    expect(alertsFor("freshness")).toHaveLength(2);
  });

  it("takes a seed's snapshot time as the first upstream time", async () => {
    const hour = 60 * 60 * 1000;
    // Like OFF: an unseeded source reports no time, because planning reads no index.
    let reported: Date | null = null;
    let planFails = false;
    const snapshot = new Date(now.getTime() - 20 * hour);
    const { adapter } = fakeAdapter("seeded", [{ spec: spec(1), records: [] }], {
      freshness: () => reported,
      snapshotAt: (unit) => (unit.unitId === "u1" ? snapshot : null),
      onPlan: () => {
        if (planFails) {
          throw new SyncFailure({ kind: "http", status: 503, retry_after: null });
        }
      },
    });
    await tick(adapter);
    expect(await source("seeded")).toMatchObject({
      cursor: "c1",
      newestUpstreamAt: snapshot,
      staleSince: null,
    });

    // No false alert on the next tick, and an older report does not move the time back.
    reported = new Date(snapshot.getTime() - hour);
    await tick(adapter);
    expect(await source("seeded")).toMatchObject({ newestUpstreamAt: snapshot, staleSince: null });
    expect(alertsFor("seeded")).toEqual([]);

    // If planning never works again, the source goes stale 72 hours after the snapshot.
    planFails = true;
    now = new Date(snapshot.getTime() + 73 * hour);
    await tick(adapter);
    expect(await source("seeded")).toMatchObject({ staleSince: now });
    expect(alertsFor("seeded")).toContainEqual({
      kind: "source_stale",
      source: "seeded",
      newest_upstream_at: snapshot.toISOString(),
    });
  });

  it("checks freshness before alerting from an old stored time", async () => {
    const hour = 60 * 60 * 1000;
    let reported: Date | null = null;
    // A seed that waited in quarantine: its snapshot is past the 72-hour limit when it applies.
    const snapshot = new Date(now.getTime() - 96 * hour);
    const { adapter } = fakeAdapter("late-seed", [{ spec: spec(1), records: [] }], {
      freshness: () => reported,
      snapshotAt: (unit) => (unit.unitId === "u1" ? snapshot : null),
    });
    await tick(adapter);
    expect(await source("late-seed")).toMatchObject({ newestUpstreamAt: snapshot, staleSince: null });

    reported = new Date(now.getTime() - hour);
    await tick(adapter);
    expect(await source("late-seed")).toMatchObject({ newestUpstreamAt: reported, staleSince: null });
    expect(alertsFor("late-seed")).toEqual([]);
  });

  it("goes stale from the stored time while planning fails and the breaker is open", async () => {
    const hour = 60 * 60 * 1000;
    let planFails = false;
    let planCalls = 0;
    const published = new Date(now.getTime() - hour);
    const { adapter } = fakeAdapter("stale-offline", [{ spec: spec(1), records: [] }], {
      freshness: () => published,
      onPlan: () => {
        planCalls += 1;
        if (planFails) {
          throw new SyncFailure({ kind: "http", status: 503, retry_after: null });
        }
      },
    });
    await tick(adapter);
    expect(await source("stale-offline")).toMatchObject({ cursor: "c1", newestUpstreamAt: published });

    planFails = true;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await tick(adapter);
    }
    expect((await source("stale-offline"))?.nextAllowedAt).not.toBeNull();
    // 73 hours on, the breaker is open again after another failed probe.
    now = new Date(published.getTime() + 73 * hour);
    await syncStoreFor(database.db).setBreaker("stale-offline", {
      consecutiveFailures: 4,
      nextAllowedAt: new Date(now.getTime() + 6 * hour),
    });
    const plansBefore = planCalls;
    await tick(adapter);
    expect(planCalls).toBe(plansBefore);
    expect(await source("stale-offline")).toMatchObject({ staleSince: now });
    expect(alertsFor("stale-offline").map((alert) => alert.kind)).toEqual(["breaker_open", "source_stale"]);
  });

  it("closes the breaker when a probe plans successfully and finds nothing to do", async () => {
    const { adapter } = fakeAdapter("quiet-probe", [{ spec: spec(1), records: [] }]);
    await tick(adapter);
    await syncStoreFor(database.db).setBreaker("quiet-probe", {
      consecutiveFailures: 3,
      nextAllowedAt: new Date(now.getTime() - 1),
    });
    await tick(adapter);
    expect(await source("quiet-probe")).toMatchObject({ consecutiveFailures: 0, nextAllowedAt: null });
  });

  it("commits a unit's outcome and its breaker count together", async () => {
    let fail = true;
    const { adapter } = fakeAdapter("atomic", [{ spec: spec(1), records: [product("8301", 1, 1)] }], {
      onRecord: () => {
        if (fail) {
          throw new SyncFailure({ kind: "timeout" });
        }
      },
    });
    // The breaker write fails, as a crash between the two writes would leave it.
    await database.db.execute(
      sql.raw(`create function test_fail_breaker() returns trigger language plpgsql as $$
        begin
          if new.source = 'atomic' and new.consecutive_failures <> old.consecutive_failures then
            raise exception 'breaker write failed';
          end if;
          return new;
        end $$`),
    );
    await database.db.execute(
      sql.raw(
        "create trigger test_fail_breaker before update on sync_sources for each row execute function test_fail_breaker()",
      ),
    );
    try {
      await tick(adapter);
    } finally {
      await database.db.execute(sql.raw("drop trigger test_fail_breaker on sync_sources"));
      await database.db.execute(sql.raw("drop function test_fail_breaker()"));
    }
    // Neither write landed: the unit is still running from its attempt start, with no failure counted.
    expect((await units("atomic"))[0]).toMatchObject({ status: "running", attempts: 0, lastError: null });
    expect(await source("atomic")).toMatchObject({ consecutiveFailures: 0 });

    fail = false;
    await tick(adapter);
    expect((await units("atomic"))[0]).toMatchObject({ status: "applied" });
  });

  it("treats an adapter error that looks like a driver message as a unit failure", async () => {
    let fail = true;
    const { adapter } = fakeAdapter(
      "adapter-message",
      [{ spec: spec(1), records: [product("8401", 1, 1)] }],
      {
        onRecord: () => {
          if (fail) {
            fail = false;
            throw new Error("Connection terminated");
          }
        },
      },
    );
    await tick(adapter);
    expect((await units("adapter-message"))[0]).toMatchObject({ status: "pending", attempts: 1 });
    expect(await source("adapter-message")).toMatchObject({ consecutiveFailures: 1 });
  });

  it("does not call a source that was never seeded stale, but alerts once it is seeded", async () => {
    const unseeded = fakeAdapter("never-published", [], { freshness: () => null });
    await tick(unseeded.adapter);
    await tick(unseeded.adapter);
    expect(await source("never-published")).toMatchObject({ cursor: null, staleSince: null });
    expect(alertsFor("never-published")).toEqual([]);

    const seeded = fakeAdapter("never-published", [{ spec: spec(1), records: [] }], {
      freshness: () => null,
    });
    await tick(seeded.adapter);
    expect(await source("never-published")).toMatchObject({ cursor: "c1" });
    await tick(seeded.adapter);
    await tick(seeded.adapter);
    expect(alertsFor("never-published")).toEqual([
      { kind: "source_stale", source: "never-published", newest_upstream_at: null },
    ]);
  });

  it("replays a unit's rejects without duplicating them, and sums the nameless ones over its batches", async () => {
    // 20 % without a name, spread over both batches: within their limit only if both batches count.
    const records = Array.from({ length: 1500 }, (_, index) =>
      product(`22${String(index).padStart(5, "0")}`, 1, 1, index % 5 === 0 ? "" : undefined),
    );
    let destroyed = false;
    const { adapter } = fakeAdapter("replay-rejects", [{ spec: spec(1), records }], {
      onRecord: async (_unit, index) => {
        if (index === 1200 && !destroyed) {
          destroyed = true;
          await connections.at(-1)?.destroy();
        }
      },
    });
    const rejects = () =>
      database.db.select().from(syncRejects).where(eq(syncRejects.source, "replay-rejects"));
    await tick(adapter);
    expect((await units("replay-rejects"))[0]).toMatchObject({ status: "running", rejectedCount: 200 });
    expect(await rejects()).toHaveLength(200);
    await tick(adapter);
    expect((await units("replay-rejects"))[0]).toMatchObject({
      status: "applied",
      readCount: 1500,
      rejectedCount: 300,
    });
    expect(await rejects()).toHaveLength(300);
  });

  it("records a unit discovered after a later one as an open gap, with one alert", async () => {
    const listed: FakeUnit[] = [
      { spec: spec(1), records: [product("8201", 1, 1)] },
      { spec: spec(3), records: [product("8203", 1, 1)] },
    ];
    let failU3 = true;
    const { adapter, reads } = fakeAdapter("late", listed, {
      onRecord: (unit) => {
        if (unit.unitId === "u3" && failU3) {
          failU3 = false;
          throw new SyncFailure({ kind: "timeout" });
        }
      },
    });
    await tick(adapter);
    expect(await source("late")).toMatchObject({ cursor: "c1" });

    // u2 appears upstream between u1 and u3 while u3 waits for its retry.
    listed.splice(1, 0, { spec: spec(2), records: [product("8202", 1, 1)] });
    await tick(adapter);
    await tick(adapter);
    now = new Date(now.getTime() + 60 * 60 * 1000);
    await tick(adapter);
    await tick(adapter);

    expect((await units("late")).map((unit) => [unit.unitId, unit.seq, unit.status])).toEqual([
      ["u1", 1, "applied"],
      ["u3", 2, "applied"],
    ]);
    expect(reads).not.toContain("u2");
    expect(await source("late")).toMatchObject({
      cursor: "c3",
      openGaps: [
        { from: day(2).toISOString(), to: day(3).toISOString(), unit_id: "u2", reason: LATE_UNIT_REASON },
      ],
    });
    // The shared test clock is past the default freshness by now, so only gap alerts are compared.
    expect(alertsFor("late").filter((alert) => alert.kind === "open_gap")).toEqual([
      {
        kind: "open_gap",
        source: "late",
        unit_id: "u2",
        from: day(2).toISOString(),
        to: day(3).toISOString(),
        detail: LATE_UNIT_REASON,
      },
    ]);
  });

  it("records time no unit covers as an open gap, once, with an alert", async () => {
    const { adapter } = fakeAdapter("uncovered", [{ spec: spec(5), records: [] }]);
    const plan = adapter.plan.bind(adapter);
    adapter.plan = async (cursor, signal) => ({
      units: (await plan(cursor, signal)) as UnitSpec[],
      gaps: [{ from: day(3), to: day(5) }],
    });
    await tick(adapter);
    await tick(adapter);
    const gap = {
      from: day(3).toISOString(),
      to: day(5).toISOString(),
      unit_id: `gap-${day(3).toISOString()}-${day(5).toISOString()}`,
      reason: UNCOVERED_REASON,
    };
    expect(await source("uncovered")).toMatchObject({ cursor: "c5", openGaps: [gap] });
    expect(alertsFor("uncovered").filter((alert) => alert.kind === "open_gap")).toEqual([
      {
        kind: "open_gap",
        source: "uncovered",
        unit_id: gap.unit_id,
        from: gap.from,
        to: gap.to,
        detail: UNCOVERED_REASON,
      },
    ]);
  });

  it("only updates foods already stored for records out of scope, and records nothing else for them", async () => {
    const foreign = (code: string, rev: number, kcal: number, name?: string): Raw => ({
      ...product(code, rev, kcal, name),
      countries_tags: ["en:france"],
    });
    const { adapter } = fakeAdapter("scoped", [
      { spec: spec(1), records: [product("8501", 1, 100)] },
      {
        spec: spec(2),
        records: [
          // Stored, and now sold only in France: updated and taken out of scope.
          foreign("8501", 2, 120),
          // Never stored: not inserted.
          foreign("8502", 1, 50),
          // Never stored and broken: not recorded as a reject.
          foreign("8503", 1, 50, ""),
        ],
      },
    ]);
    adapter.scope = (raw) => ({
      source: "off",
      sourceId: typeof raw.code === "string" ? raw.code : null,
      inScope: (raw.countries_tags ?? []).includes("en:ireland"),
    });
    await tick(adapter);
    const rows = await offFoods("850");
    expect(rows.map((row) => [row.sourceId, row.energyKcal, row.inScope])).toEqual([["8501", 120, false]]);
    expect((await units("scoped"))[1]).toMatchObject({
      status: "applied",
      readCount: 3,
      updatedCount: 1,
      insertedCount: 0,
      rejectedCount: 0,
    });
    expect(await database.db.select().from(syncRejects).where(eq(syncRejects.source, "scoped"))).toEqual([]);
  });

  it("holds products without a name to their own 25 % limit", async () => {
    const good = (n: number) => product(`51${String(n).padStart(4, "0")}`, 1, 1);
    const nameless = (n: number) => product(`58${String(n).padStart(4, "0")}`, 1, 1, "");
    const broken = (n: number) => product(`58-${n}`, 1, 1);
    const { adapter } = fakeAdapter("nameless", [
      {
        // 20 % without a name and 5 % other rejects: within both limits.
        spec: spec(1),
        records: [
          ...Array.from({ length: 75 }, (_, n) => good(n)),
          ...Array.from({ length: 20 }, (_, n) => nameless(n)),
          ...Array.from({ length: 5 }, (_, n) => broken(n)),
        ],
      },
      {
        spec: spec(2),
        records: [
          ...Array.from({ length: 74 }, (_, n) => good(n + 100)),
          ...Array.from({ length: 26 }, (_, n) => nameless(n + 100)),
        ],
      },
    ]);
    await tick(adapter);
    expect((await units("nameless")).map((unit) => [unit.status, unit.rejectedCount])).toEqual([
      ["applied", 25],
      ["quarantined", 26],
    ]);
    const reasons = await database.db
      .select({ reason: syncRejects.reason })
      .from(syncRejects)
      .where(eq(syncRejects.source, "nameless"));
    expect(reasons.filter((row) => row.reason === "no_name")).toHaveLength(46);
    expect(alertsFor("nameless")).toEqual([
      expect.objectContaining({
        unit_id: "u2",
        detail:
          "26 of 100 records were rejected (26 without a name, limit 25 %; 0 for other reasons, limit 5 %)",
      }),
    ]);
  });

  it("judges the reject rate over the records in scope, not every record read", async () => {
    const irishBroken = (n: number): Raw => product(`86${String(n).padStart(4, "0")}`, 1, 1, "");
    const french = (n: number): Raw => ({
      ...product(`87${String(n).padStart(4, "0")}`, 1, 1),
      countries_tags: ["en:france"],
    });
    const { adapter } = fakeAdapter("rate-in-scope", [
      {
        spec: spec(1),
        records: [
          ...Array.from({ length: 40 }, (_, n) => irishBroken(n)),
          ...Array.from({ length: 960 }, (_, n) => french(n)),
        ],
      },
    ]);
    adapter.scope = (raw) => ({
      source: "off",
      sourceId: typeof raw.code === "string" ? raw.code : null,
      inScope: (raw.countries_tags ?? []).includes("en:ireland"),
    });
    await tick(adapter);
    expect((await units("rate-in-scope"))[0]).toMatchObject({
      status: "quarantined",
      readCount: 1000,
      rejectedCount: 40,
      lastError:
        "40 of 40 records were rejected (40 without a name, limit 25 %; 0 for other reasons, limit 5 %)",
    });
  });

  it("sees a product inserted earlier in the same batch when a later record leaves scope", async () => {
    const { adapter } = fakeAdapter("same-batch", [
      {
        spec: spec(1),
        records: [product("8801", 1, 100), { ...product("8801", 2, 120), countries_tags: ["en:france"] }],
      },
    ]);
    adapter.scope = (raw) => ({
      source: "off",
      sourceId: typeof raw.code === "string" ? raw.code : null,
      inScope: (raw.countries_tags ?? []).includes("en:ireland"),
    });
    await tick(adapter);
    expect((await offFoods("8801")).map((row) => [row.energyKcal, row.inScope])).toEqual([[120, false]]);
  });

  it("never lets a cursor planned later fall behind one planned earlier", async () => {
    const delta = (from: number, to: number) => `openfoodfacts_products_${from}_${to}.json.gz`;
    let index = [delta(100, 400), delta(200, 300)].join("\n");
    const { adapter } = fakeAdapter("multi-plan", []);
    adapter.plan = async (cursor, _signal, known) => {
      const planned = sync.planDeltas(
        index,
        cursor ?? "50",
        "https://static.example/",
        known?.lastCursor ?? null,
      );
      if (!planned.ok) {
        throw new Error(planned.error.message);
      }
      return planned.value.units.map((unit) => ({ unit_id: unit.unit_id, cursor: unit.cursor }));
    };
    // Every read fails, so the planned units stay pending between the two plans.
    adapter.read = async function* () {
      yield* [];
      throw new SyncFailure({ kind: "timeout" });
    };
    await tick(adapter);
    // The head failed and waits; the index now lists a range inside the first one.
    index = [delta(200, 300), delta(250, 350)].join("\n");
    await tick(adapter);
    expect((await units("multi-plan")).map((unit) => [unit.unitId, unit.cursor])).toEqual([
      [delta(100, 400), "400"],
      [delta(200, 300), "400"],
      [delta(250, 350), "400"],
    ]);
  });

  it("does not reopen a late-unit gap that an applied snapshot repaired", async () => {
    const listed: FakeUnit[] = [{ spec: spec(10), records: [] }];
    const { adapter } = fakeAdapter("repaired", listed);
    adapter.plan = async () => listed.map((unit) => unit.spec);
    adapter.snapshotAt = (unit) => (unit.unitId === "seed" ? unit.rangeTo : null);
    await tick(adapter);
    // A unit turns up before the applied one; then a snapshot at day 30 repairs that time.
    listed.unshift({
      spec: { unit_id: "late5", cursor: "c5", range_from: day(5), range_to: day(12) },
      records: [],
    });
    listed.push({ spec: { unit_id: "seed", cursor: "s30", range_to: day(30) }, records: [] });
    await tick(adapter);
    expect((await source("repaired"))?.openGaps).toEqual([]);
    await tick(adapter);
    await tick(adapter);
    expect((await source("repaired"))?.openGaps).toEqual([]);
    expect(alertsFor("repaired").filter((alert) => alert.kind === "open_gap")).toHaveLength(1);
  });

  it("flushes a batch early when its raw records pass the byte budget", async () => {
    const committed: number[] = [];
    const records = Array.from({ length: 20 }, (_, n) => product(`89${String(n).padStart(3, "0")}`, 1, 1));
    const { adapter } = fakeAdapter("byte-budget", [{ spec: spec(1), records }], {
      onRecord: async (unit, index) => {
        if (index === 8) {
          committed.push((await syncStoreFor(database.db).unit("byte-budget", unit.unitId))?.readCount ?? -1);
        }
      },
    });
    // Each record claims 10 MiB, so 7 of them pass the 64 MiB budget.
    adapter.rawBytes = () => 10 * 1024 * 1024;
    await tick(adapter);
    expect(committed).toEqual([7]);
    expect((await units("byte-budget"))[0]).toMatchObject({ status: "applied", readCount: 20 });
  });

  it("closes the open gaps a snapshot covers when it is applied", async () => {
    const store = syncStoreFor(database.db);
    await store.ensureSource("snapshot");
    await store.plan(
      "snapshot",
      [],
      [
        { from: day(1), to: day(2) },
        { from: day(10), to: day(12) },
      ],
    );
    const { adapter } = fakeAdapter("snapshot", [
      { spec: { unit_id: "seed", cursor: "s1", range_to: day(5) }, records: [] },
    ]);
    adapter.snapshotAt = (unit) => unit.rangeTo;
    await tick(adapter);
    expect((await source("snapshot"))?.openGaps.map((gap) => gap.from)).toEqual([day(10).toISOString()]);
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

// A real backend termination needs two real sessions, so this runs on Postgres only. A trigger holds
// the worker inside its second batch's transaction until this test ends that session from another
// one.
describe.skipIf(testDatabaseKind !== "postgres")("sync runner on a terminated session (postgres)", () => {
  it("rolls back the open batch, frees the lock, and replays the unit through a new session", async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const container = await new PostgreSqlContainer("postgres:17").start();
    const uri = container.getConnectionUri();
    const { pool, db } = createDb(uri);
    const query = async <Row>(statement: ReturnType<typeof sql>) =>
      ((await db.execute(statement)) as unknown as { rows: Row[] }).rows;
    const waitFor = async <T>(probe: () => Promise<T | undefined>): Promise<T> => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const found = await probe();
        if (found !== undefined) {
          return found;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Timed out waiting for the database");
    };
    try {
      await migrateNode(db, { migrationsFolder });
      await db.execute(
        sql.raw(`create function test_pause_on_marker() returns trigger language plpgsql as $$
          begin
            if new.source_id = '2301200' then perform pg_sleep(20); end if;
            return new;
          end $$`),
      );
      await db.execute(
        sql.raw(
          "create trigger test_pause before insert on foods for each row execute function test_pause_on_marker()",
        ),
      );
      const records = Array.from({ length: 1500 }, (_, index) =>
        product(`23${String(index).padStart(5, "0")}`, 1, 100),
      );
      const { adapter, reads } = fakeAdapter("off", [{ spec: spec(1), records }]);
      const deps = {
        now: () => new Date("2026-10-29T12:00:00Z"),
        random: () => 0.5,
        alerter: { send: async () => {} },
      };
      const tickOnce = () =>
        runTick({
          connect: pinnedConnection(uri),
          runners: [sourceRunner(adapter, deps)],
          stopping: new AbortController().signal,
        });
      const offFoodCount = async () =>
        (
          await query<{ n: number }>(
            sql`select count(*)::int as n from foods where source = 'off' and source_id like '23%'`,
          )
        )[0]?.n;
      const advisoryLockCount = async () =>
        (
          await query<{ n: number }>(sql`select count(*)::int as n from pg_locks where locktype = 'advisory'`)
        )[0]?.n;

      const first = tickOnce();
      const pid = await waitFor(async () => {
        const [row] = await query<{ pid: number }>(
          sql`select pid from pg_stat_activity where wait_event = 'PgSleep' and pid <> pg_backend_pid()`,
        );
        return row?.pid;
      });
      expect(await advisoryLockCount()).toBe(1);
      await db.execute(sql`select pg_terminate_backend(${pid})`);
      await first;

      // The first batch committed; the open second batch rolled back with the session.
      expect(await offFoodCount()).toBe(1000);
      const [stopped] = await db.select().from(syncUnits).where(eq(syncUnits.source, "off"));
      expect(stopped).toMatchObject({ status: "running", readCount: 1000, attempts: 0 });
      await waitFor(async () => ((await advisoryLockCount()) === 0 ? true : undefined));

      await db.execute(sql.raw("drop trigger test_pause on foods"));
      await tickOnce();
      expect(reads).toEqual(["u1", "u1"]);
      const [replayed] = await db.select().from(syncUnits).where(eq(syncUnits.source, "off"));
      expect(replayed).toMatchObject({
        status: "applied",
        readCount: 1500,
        insertedCount: 500,
        unchangedCount: 1000,
        attempts: 0,
      });
      expect(await offFoodCount()).toBe(1500);
      expect(await advisoryLockCount()).toBe(0);
      const [breaker] = await db.select().from(syncSources).where(eq(syncSources.source, "off"));
      expect(breaker).toMatchObject({ consecutiveFailures: 0, cursor: "c1" });
    } finally {
      await pool.end();
      await container.stop();
    }
  }, 180_000);
});

function required(): never {
  throw new Error("Missing test row");
}
