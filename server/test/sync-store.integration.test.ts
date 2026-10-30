import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncRejects, syncUnits } from "../src/db/schema.ts";
import {
  LATE_UNIT_REASON,
  PlanConflict,
  syncStoreFor,
  UNCOVERED_REASON,
  type UnitSpec,
} from "../src/sync/store.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

const unit = (n: number, extra: Partial<UnitSpec> = {}): UnitSpec => ({
  unit_id: `delta-${n}`,
  cursor: `c${n}`,
  range_from: new Date(Date.UTC(2026, 9, n)),
  range_to: new Date(Date.UTC(2026, 9, n + 1)),
  ...extra,
});

// The error chain names the constraint, so each case proves which rule rejected the row.
async function violates(query: PromiseLike<unknown>, constraint: string) {
  const error: unknown = await Promise.resolve(query).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error, `expected ${constraint} to reject the row`).not.toBeNull();
  const messages: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    messages.push(current.message);
  }
  expect(messages.join(" | ")).toContain(constraint);
}

describe.skipIf(!testDatabaseKind)(`sync manifest store (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const store = () => syncStoreFor(database.db);

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());

  it("creates a source once with an empty cursor", async () => {
    expect(await store().ensureSource("off")).toMatchObject({
      source: "off",
      enabled: true,
      cursor: null,
      cursorSeq: 0,
      consecutiveFailures: 0,
      openGaps: [],
    });
    await store().ensureSource("off");
  });

  it("plans units in order and ignores units it already has", async () => {
    expect(await store().plan("off", [unit(1), unit(2), unit(3)])).toEqual({ added: 3, late: [], gaps: [] });
    expect(await store().plan("off", [unit(2), unit(3), unit(4)])).toEqual({ added: 1, late: [], gaps: [] });
    const rows = await database.db.select().from(syncUnits).orderBy(syncUnits.seq);
    expect(rows.map((row) => [row.unitId, row.seq, row.status])).toEqual([
      ["delta-1", 1, "pending"],
      ["delta-2", 2, "pending"],
      ["delta-3", 3, "pending"],
      ["delta-4", 4, "pending"],
    ]);
  });

  it("finds the lowest unit that is not terminal", async () => {
    expect((await store().head("off"))?.unitId).toBe("delta-1");
  });

  it("moves the cursor only across contiguous terminal units, and records a skipped unit as a gap", async () => {
    const two = await store().unit("off", "delta-2");
    expect(await store().finish(two ?? required(), "applied")).toMatchObject({ cursor: null, cursorSeq: 0 });
    const one = await store().unit("off", "delta-1");
    expect(await store().finish(one ?? required(), "skipped")).toMatchObject({
      cursor: "c2",
      cursorSeq: 2,
      openGaps: [{ from: "2026-10-01T00:00:00.000Z", to: "2026-10-02T00:00:00.000Z", unit_id: "delta-1" }],
    });
    const three = await store().unit("off", "delta-3");
    expect(await store().finish(three ?? required(), "quarantined", { lastError: "bad gzip" })).toMatchObject(
      {
        cursor: "c2",
        cursorSeq: 2,
      },
    );
    expect(await store().head("off")).toMatchObject({ unitId: "delta-3", status: "quarantined" });
  });

  it("keeps counts and rejects per unit", async () => {
    const four = (await store().unit("off", "delta-4")) ?? required();
    await store().addCounts(four, { read: 10, inserted: 6, updated: 2, unchanged: 1, rejected: 1 });
    await store().addCounts(four, { read: 5, inserted: 5, updated: 0, unchanged: 0, rejected: 0 });
    await store().reject("off", "delta-4", [
      { source_id: "123", reason: "no_name", detail: "x", payload: { a: 1 } },
    ]);
    expect(await store().unit("off", "delta-4")).toMatchObject({
      readCount: 15,
      insertedCount: 11,
      updatedCount: 2,
      unchangedCount: 1,
      rejectedCount: 1,
    });
    expect(await database.db.select().from(syncRejects)).toMatchObject([
      { source: "off", unitId: "delta-4", sourceId: "123", reason: "no_name", payload: { a: 1 } },
    ]);
    // A new attempt starts with no counts and no rejects, so a replay cannot double either.
    await store().startAttempt(four);
    expect(await store().unit("off", "delta-4")).toMatchObject({
      status: "running",
      readCount: 0,
      rejectedCount: 0,
    });
    expect(await database.db.select().from(syncRejects)).toEqual([]);
  });

  it("stores a reject whose payload holds NUL, without the NUL", async () => {
    const nul = String.fromCharCode(0);
    await store().ensureSource("nul");
    await store().plan("nul", [unit(1)]);
    await store().reject("nul", "delta-1", [
      {
        source_id: `12${nul}3`,
        reason: "control_characters",
        detail: `name${nul} contains a control character`,
        payload: { code: `12${nul}3`, product_name: `Bread${nul}`, [`odd${nul}key`]: [`a${nul}b`] },
      },
    ]);
    const [row] = await database.db.select().from(syncRejects).where(sql`${syncRejects.source} = 'nul'`);
    expect(row).toMatchObject({
      sourceId: "123",
      detail: "name contains a control character",
      payload: { code: "123", product_name: "Bread", oddkey: ["ab"] },
    });
  });

  it("stores a reject whose payload holds a lone surrogate, with U+FFFD in its place", async () => {
    await store().ensureSource("surrogate");
    await store().plan("surrogate", [unit(1)]);
    await store().reject("surrogate", "delta-1", [
      {
        source_id: "1",
        reason: "no_name",
        detail: "x\ud800",
        payload: { product_name: "Bread\ud800", [`k\udc00`]: 1 },
      },
    ]);
    const [row] = await database.db
      .select()
      .from(syncRejects)
      .where(sql`${syncRejects.source} = 'surrogate'`);
    expect(row).toMatchObject({ detail: "x\ufffd", payload: { product_name: "Bread\ufffd", "k\ufffd": 1 } });
  });

  it("records a unit discovered after a later one as an open gap, and keeps every sequence", async () => {
    await store().ensureSource("late");
    expect(await store().plan("late", [unit(1), unit(3)])).toEqual({ added: 2, late: [], gaps: [] });
    const gap = {
      from: "2026-10-02T00:00:00.000Z",
      to: "2026-10-03T00:00:00.000Z",
      unit_id: "delta-2",
      reason: LATE_UNIT_REASON,
    };
    expect(await store().plan("late", [unit(1), unit(2), unit(3), unit(4)])).toEqual({
      added: 1,
      late: [gap],
      gaps: [],
    });
    // A replan finds the same late unit, but records and reports it once.
    expect(await store().plan("late", [unit(2), unit(3), unit(4)])).toEqual({ added: 0, late: [], gaps: [] });
    const rows = await database.db
      .select()
      .from(syncUnits)
      .where(sql`${syncUnits.source} = 'late'`)
      .orderBy(syncUnits.seq);
    expect(rows.map((row) => [row.unitId, row.seq])).toEqual([
      ["delta-1", 1],
      ["delta-3", 2],
      ["delta-4", 3],
    ]);
    expect((await store().source("late"))?.openGaps).toEqual([gap]);

    for (const row of rows) {
      await store().finish(row, "applied");
    }
    expect(await store().source("late")).toMatchObject({ cursor: "c4", cursorSeq: 3 });
  });

  it("judges a late unit against the stored order when it is listed alone", async () => {
    await store().ensureSource("late-alone");
    await store().plan("late-alone", [unit(1), unit(3)]);
    // u2 starts before the latest stored range, even though nothing else is listed with it.
    expect(await store().plan("late-alone", [unit(2)])).toEqual({
      added: 0,
      late: [
        {
          from: "2026-10-02T00:00:00.000Z",
          to: "2026-10-03T00:00:00.000Z",
          unit_id: "delta-2",
          reason: LATE_UNIT_REASON,
        },
      ],
      gaps: [],
    });
    // A later range listed before an earlier one: the earlier one is late.
    expect(await store().plan("late-alone", [unit(5), unit(4)])).toMatchObject({
      added: 1,
      late: [{ unit_id: "delta-4" }],
    });
    const rows = await database.db
      .select()
      .from(syncUnits)
      .where(sql`${syncUnits.source} = 'late-alone'`)
      .orderBy(syncUnits.seq);
    expect(rows.map((row) => row.unitId)).toEqual(["delta-1", "delta-3", "delta-5"]);
  });

  it("never inserts a unit already recorded as a gap", async () => {
    await store().ensureSource("gapped");
    const bare = (n: number): UnitSpec => ({ unit_id: `snap-${n}`, cursor: `s${n}` });
    await store().plan("gapped", [bare(1), bare(3)]);
    expect((await store().plan("gapped", [bare(1), bare(2), bare(3)])).late).toMatchObject([
      { unit_id: "snap-2", from: null, to: null },
    ]);
    // Listed alone and with no range, only the recorded gap shows it is late.
    expect(await store().plan("gapped", [bare(2)])).toEqual({ added: 0, late: [], gaps: [] });
    expect(await store().unit("gapped", "snap-2")).toBeNull();
  });

  it("records uncovered time once as an open gap, and a snapshot closes the gaps before it", async () => {
    await store().ensureSource("uncovered");
    const day = (n: number) => new Date(Date.UTC(2026, 9, n));
    const first = await store().plan(
      "uncovered",
      [],
      [
        { from: day(1), to: day(2) },
        { from: day(1), to: day(2) },
        { from: day(8), to: day(9) },
      ],
    );
    expect(first.gaps.map((gap) => [gap.from, gap.to, gap.reason])).toEqual([
      [day(1).toISOString(), day(2).toISOString(), UNCOVERED_REASON],
      [day(8).toISOString(), day(9).toISOString(), UNCOVERED_REASON],
    ]);
    expect((await store().plan("uncovered", [], [{ from: day(1), to: day(2) }])).gaps).toEqual([]);
    // A gap ending exactly at the snapshot stays open; only a later snapshot covers it.
    expect((await store().closeGaps("uncovered", day(2))).map((gap) => gap.from)).toEqual([]);
    expect((await store().closeGaps("uncovered", day(5))).map((gap) => gap.from)).toEqual([
      day(1).toISOString(),
    ]);
    expect((await store().source("uncovered"))?.openGaps.map((gap) => gap.from)).toEqual([
      day(8).toISOString(),
    ]);
  });

  it("records only time no open gap already holds, whatever recorded it", async () => {
    await store().ensureSource("coalesce");
    const day = (n: number) => new Date(Date.UTC(2026, 9, n));
    // Retention moves the oldest file on: the second plan reports a longer gap from the same cursor.
    expect((await store().plan("coalesce", [], [{ from: day(1), to: day(3) }])).gaps).toHaveLength(1);
    const longer = await store().plan("coalesce", [], [{ from: day(1), to: day(5) }]);
    expect(longer.gaps.map((gap) => [gap.from, gap.to])).toEqual([
      [day(3).toISOString(), day(5).toISOString()],
    ]);
    // A unit skipped over time that is already a gap adds nothing.
    await store().plan("coalesce", [unit(2), unit(9)]);
    await store().finish((await store().unit("coalesce", "delta-2")) ?? required(), "skipped", {
      lastError: "Skipped: bad file",
    });
    // One that reaches past the gaps adds only the uncovered part.
    await store().finish((await store().unit("coalesce", "delta-9")) ?? required(), "skipped");
    const gaps = (await store().source("coalesce"))?.openGaps.map((gap) => [gap.from, gap.to]);
    expect(gaps).toEqual([
      [day(1).toISOString(), day(3).toISOString()],
      [day(3).toISOString(), day(5).toISOString()],
      [day(9).toISOString(), day(10).toISOString()],
    ]);
  });

  it("gives a unit listed twice one sequence, and refuses conflicting repeats", async () => {
    await store().ensureSource("dupes");
    expect(await store().plan("dupes", [unit(1), unit(1), unit(2)])).toEqual({
      added: 2,
      late: [],
      gaps: [],
    });
    const rows = await database.db
      .select()
      .from(syncUnits)
      .where(sql`${syncUnits.source} = 'dupes'`)
      .orderBy(syncUnits.seq);
    expect(rows.map((row) => [row.unitId, row.seq])).toEqual([
      ["delta-1", 1],
      ["delta-2", 2],
    ]);
    await expect(store().plan("dupes", [unit(3), unit(3, { cursor: "other" })])).rejects.toBeInstanceOf(
      PlanConflict,
    );
    expect(await store().unit("dupes", "delta-3")).toBeNull();
  });

  it.each([
    [
      "an unknown status",
      sql`insert into sync_units (source, unit_id, seq, status, cursor) values ('off', 'x1', 90, 'done', 'c')`,
      "sync_units_status_check",
    ],
    [
      "a duplicate seq",
      sql`insert into sync_units (source, unit_id, seq, cursor) values ('off', 'x2', 1, 'c')`,
      "sync_units_source_seq_unique",
    ],
    [
      "a duplicate unit",
      sql`insert into sync_units (source, unit_id, seq, cursor) values ('off', 'delta-1', 91, 'c')`,
      "sync_units_source_unit_id_unique",
    ],
    [
      "a zero seq",
      sql`insert into sync_units (source, unit_id, seq, cursor) values ('off', 'x3', 0, 'c')`,
      "sync_units_seq_check",
    ],
    [
      "negative counts",
      sql`insert into sync_units (source, unit_id, seq, cursor, read_count) values ('off', 'x4', 92, 'c', -1)`,
      "sync_units_counts_check",
    ],
    [
      "applied without applied_at",
      sql`insert into sync_units (source, unit_id, seq, status, cursor) values ('off', 'x5', 93, 'applied', 'c')`,
      "sync_units_applied_check",
    ],
    [
      "an unknown source",
      sql`insert into sync_units (source, unit_id, seq, cursor) values ('nope', 'x6', 1, 'c')`,
      "sync_units_source_sync_sources_source_fk",
    ],
    [
      "a reject for an unknown unit",
      sql`insert into sync_rejects (source, unit_id, reason) values ('off', 'missing', 'x')`,
      "sync_rejects_unit_fk",
    ],
    [
      "a bad source name",
      sql`insert into sync_sources (source) values ('Bad Name')`,
      "sync_sources_source_check",
    ],
  ])("rejects %s", async (_label, query, constraint) => {
    await violates(database.db.execute(query), constraint);
  });
});

function required(): never {
  throw new Error("Missing test row");
}
