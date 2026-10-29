import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CommandIo, reseedCommand, syncCommand } from "../src/sync/commands.ts";
import { syncStoreFor, type UnitSpec } from "../src/sync/store.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

const day = (n: number) => new Date(Date.UTC(2026, 9, n));
const spec = (n: number, ranged = true): UnitSpec => ({
  unit_id: `u${n}`,
  cursor: `c${n}`,
  ...(ranged ? { range_from: day(n), range_to: day(n + 1) } : {}),
});

describe.skipIf(!testDatabaseKind)(`sync admin commands (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  const now = new Date("2026-10-29T12:00:00Z");

  // Runs one command and captures what it prints.
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CommandIo = {
      db: database.db,
      now: () => now,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    };
    const code = await syncCommand(args, io);
    return { code, out, err };
  };
  const store = () => syncStoreFor(database.db);
  const unit = async (source: string, unitId: string) => (await store().unit(source, unitId)) ?? required();

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());

  it("reports that there are no sources yet", async () => {
    expect(await run("status")).toEqual({
      code: 0,
      out: ["No sync sources yet. The worker adds each source on its first run."],
      err: [],
    });
  });

  it("prints each source's cursor, freshness, breaker, units, and the units that need attention", async () => {
    await store().ensureSource("off");
    await store().plan("off", [spec(1), spec(2), spec(3)]);
    await store().finish(await unit("off", "u1"), "applied");
    await store().finish(await unit("off", "u2"), "quarantined", { attempts: 8, lastError: "HTTP 404" });
    await store().setStatus(await unit("off", "u3"), "pending", {
      attempts: 2,
      nextAllowedAt: day(30),
      lastError: "Timed out",
    });
    await store().setBreaker("off", {
      consecutiveFailures: 3,
      nextAllowedAt: new Date("2026-10-29T18:00:00Z"),
    });
    await store().setFreshness("off", { newestUpstreamAt: day(25), staleSince: day(28) });

    const { code, out } = await run("status");
    expect(code).toBe(0);
    expect(out).toEqual([
      "off",
      "  cursor: c1 (seq 1)",
      expect.stringMatching(/^ {2}last success: 2026-/),
      "  newest upstream: 2026-10-25T00:00:00.000Z (STALE since 2026-10-28T00:00:00.000Z)",
      "  breaker: open until 2026-10-29T18:00:00.000Z",
      "  units: 1 pending, 0 running, 1 applied, 0 skipped, 1 quarantined",
      "  quarantined u2 (seq 2, 8 attempts): HTTP 404",
      "  pending u3 (seq 3, 2 attempts, next attempt 2026-10-30T00:00:00.000Z): Timed out",
    ]);
  });

  it("retries a quarantined unit with fresh attempts and closes the breaker", async () => {
    expect(await run("retry", "off", "u2")).toEqual({
      code: 0,
      out: ["off u2 will run on the next tick."],
      err: [],
    });
    expect(await unit("off", "u2")).toMatchObject({
      status: "pending",
      attempts: 0,
      nextAllowedAt: null,
      lastError: null,
    });
    expect(await store().source("off")).toMatchObject({ consecutiveFailures: 0, nextAllowedAt: null });
  });

  it("refuses to retry a unit that is applied, running, or unknown", async () => {
    expect(await run("retry", "off", "u1")).toEqual({
      code: 1,
      out: [],
      err: ["u1 is applied; only a quarantined or pending unit can be retried."],
    });
    await store().setStatus(await unit("off", "u3"), "running");
    expect((await run("retry", "off", "u3")).code).toBe(1);
    expect(await run("retry", "off", "u9")).toMatchObject({ code: 1, err: ["off has no unit u9."] });
    expect(await run("retry", "cofid", "u1")).toMatchObject({ code: 1, err: ["cofid has no unit u1."] });
    await store().setStatus(await unit("off", "u3"), "pending");
  });

  it("skips a unit only with a reason, records the open gap, and moves the cursor", async () => {
    expect((await run("skip", "off", "u2")).code).toBe(64);
    expect((await run("skip", "off", "u2", "--reason", "   ")).code).toBe(64);
    expect((await run("skip", "off", "u2", "--reason", "x".repeat(501))).code).toBe(64);
    expect((await unit("off", "u2")).status).toBe("pending");

    const skipped = await run("skip", "off", "u2", "--reason", "Corrupt upstream file");
    expect(skipped).toEqual({
      code: 0,
      out: [
        "off u2 skipped. Open gap 2026-10-02T00:00:00.000Z to 2026-10-03T00:00:00.000Z recorded; a re-seed closes it. Cursor: c2.",
      ],
      err: [],
    });
    expect(await unit("off", "u2")).toMatchObject({
      status: "skipped",
      lastError: "Skipped: Corrupt upstream file",
    });
    expect(await store().source("off")).toMatchObject({
      cursor: "c2",
      openGaps: [
        {
          from: day(2).toISOString(),
          to: day(3).toISOString(),
          unit_id: "u2",
          reason: "Skipped: Corrupt upstream file",
        },
      ],
    });
    expect((await run("status")).out).toContain(
      "  open gap 2026-10-02T00:00:00.000Z to 2026-10-03T00:00:00.000Z (u2: Skipped: Corrupt upstream file)",
    );
    expect(await run("skip", "off", "u2", "--reason", "again")).toMatchObject({
      code: 1,
      err: ["u2 is skipped; only a quarantined or pending unit can be skipped."],
    });
  });

  it("records a gap with no range for a skipped unit without a time range", async () => {
    await store().plan("off", [spec(4, false)]);
    const { out } = await run("skip", "off", "u4", "--reason", "Bad index entry");
    expect(out).toEqual([
      "off u4 skipped. Open gap with no time range recorded; a re-seed closes it. Cursor: c2.",
    ]);
    expect((await store().source("off"))?.openGaps.at(-1)).toEqual({
      from: null,
      to: null,
      unit_id: "u4",
      reason: "Skipped: Bad index entry",
    });
    expect((await run("status")).out).toContain(
      "  open gap with no time range (u4: Skipped: Bad index entry)",
    );
  });

  it("shows a never-seeded source as not seeded, and a late unit's gap with its reason", async () => {
    await store().ensureSource("cofid");
    await store().plan("off", [spec(5), spec(4, false), spec(6)]);
    const { out } = await run("status");
    expect(out.slice(0, 4)).toEqual([
      "cofid",
      "  cursor: none (seq 0)",
      "  last success: never",
      "  newest upstream: never (not seeded)",
    ]);
    expect(out).toContain(
      "  open gap 2026-10-05T00:00:00.000Z to 2026-10-06T00:00:00.000Z (u5: Discovered after a later unit; not applied)",
    );
  });

  it("refuses a source that is not registered", async () => {
    expect(await run("retry", "nope", "u1")).toEqual({
      code: 1,
      out: [],
      err: ["nope is not a sync source. Sources: off, cofid."],
    });
  });

  it("prints usage for anything it does not understand", async () => {
    for (const args of [
      [],
      ["status", "off"],
      ["retry", "off"],
      ["retry", "off", "u3", "--reason", "x"],
      ["skip", "off", "u3", "--force"],
      ["retry", "off", "u3", "extra"],
    ]) {
      const result = await run(...args);
      expect(result.code).toBe(64);
      expect(result.err).toContain("usage: macros sync status");
    }
  });
});

describe("macros reseed", () => {
  it("explains that the OFF re-seed needs the seed adapter", () => {
    const err: string[] = [];
    expect(reseedCommand(["off"], { err: (line) => err.push(line) })).toBe(69);
    expect(err[0]).toContain("plan step 3.7");
    expect(reseedCommand([], { err: () => {} })).toBe(64);
    expect(reseedCommand(["cofid"], { err: () => {} })).toBe(64);
  });
});

function required(): never {
  throw new Error("Missing test row");
}
