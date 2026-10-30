import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { normalisers } from "@macros/shared";
import { and, eq, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { foods, syncRejects, syncUnits } from "../src/db/schema.ts";
import type { Alert } from "../src/sync/alerts.ts";
import { advisoryLocks, type SyncConnection } from "../src/sync/connection.ts";
import { INDEX_TTL_MS, offAdapter, type SeedReader } from "../src/sync/off/delta.ts";
import { sourceRunner } from "../src/sync/runner.ts";
import { syncStoreFor, UNCOVERED_REASON } from "../src/sync/store.ts";
import { runTick } from "../src/sync/tick.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

const BASE = "https://static.example/data/delta/";
const file = (from: number, to: number) => `openfoodfacts_products_${from}_${to}.json.gz`;
const jsonl = (lines: Array<normalisers.OffProduct | string>) =>
  gzipSync(lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));

const deltaBread: normalisers.OffProduct = {
  code: "5099349001102",
  product_name: "Brennans Wholemeal Bread",
  brands: "Brennans",
  countries_tags: ["en:ireland", "en:united-kingdom"],
  product_quantity: "800",
  product_quantity_unit: "g",
  last_modified_t: 1792800000,
  rev: 27,
  nutriments: { "energy-kcal_100g": 238, fat_100g: 3.2, carbohydrates_100g: 38.1, proteins_100g: 11.4 },
};

const deltaFrance: normalisers.OffProduct = {
  code: "3017620422003",
  product_name: "Pâte à tartiner",
  countries_tags: ["en:france"],
  last_modified_t: 1792500000,
  rev: 300,
  nutriments: { "energy-kcal_100g": 539 },
};

// Product schema 1004: values in `nutrition`, `nutriments` empty.
const deltaOatsSchema1004: normalisers.OffProduct = {
  code: "5000000000101",
  product_name: "Porridge Oats",
  countries_tags: ["en:united-kingdom"],
  last_modified_t: 1793341000,
  rev: 12,
  nutriments: {},
  nutrition: {
    input_sets: [
      {
        source: "packaging",
        preparation: "as_sold",
        per: "100g",
        nutrients: { "energy-kcal": { value: 374 } },
      },
    ],
    aggregated_set: {
      per: "100g",
      preparation: "as_sold",
      nutrients: { "energy-kcal": { unit: "kcal", value: 374, source: "packaging", source_index: 0 } },
    },
  },
};

// A product sold in Ireland that later moves to France only.
const movedAway = (rev: number, countries: string[]): normalisers.OffProduct => ({
  ...deltaBread,
  code: "5000000000909",
  product_name: "Moved Away Biscuits",
  product_name_en: null,
  countries_tags: countries,
  rev,
});

describe.skipIf(!testDatabaseKind)(`OFF delta adapter (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let tempDir: string;
  let now = new Date("2026-10-30T12:00:00Z");
  const alerts: Alert[] = [];
  const files = new Map<string, Buffer>();
  let index = "";

  // OFF's static host, from memory. Every request is recorded; nothing reaches the network.
  const fetch = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    if (url === `${BASE}index.txt`) {
      return new Response(index);
    }
    const body = files.get(url.slice(BASE.length));
    return body
      ? new Response(new Uint8Array(body), { headers: { "content-length": String(body.length) } })
      : new Response("missing", { status: 404 });
  });
  const seed: SeedReader = {
    read: () => {
      throw new Error("No seed in these tests");
    },
  };
  const adapter = () =>
    offAdapter({
      fetch,
      userAgent: "macros/test (ops@example.test)",
      tempDir,
      now: () => now,
      seed,
      indexUrl: `${BASE}index.txt`,
      baseUrl: BASE,
    });

  const connect = async (): Promise<SyncConnection> => ({
    db: database.db,
    signal: new AbortController().signal,
    ...advisoryLocks(database.db),
    destroy: async () => {},
  });
  const tick = (runner: ReturnType<typeof sourceRunner>) =>
    runTick({ connect, runners: [runner], stopping: new AbortController().signal });
  const runner = (source = adapter()) =>
    sourceRunner(source, {
      now: () => now,
      random: () => 0.5,
      alerter: {
        async send(alert) {
          alerts.push(alert);
        },
      },
    });
  const units = () =>
    database.db.select().from(syncUnits).where(eq(syncUnits.source, "off")).orderBy(syncUnits.seq);
  const offFood = async (code: string) =>
    (
      await database.db
        .select()
        .from(foods)
        .where(and(eq(foods.source, "off"), eq(foods.sourceId, code)))
    )[0];

  beforeAll(async () => {
    database = await startTestDatabase();
    tempDir = await mkdtemp(join(tmpdir(), "macros-off-delta-"));
  }, 120_000);
  afterAll(() => database?.close());

  it("plans nothing and fetches nothing before the seed", async () => {
    await tick(runner());
    expect(fetch).not.toHaveBeenCalled();
    expect(await units()).toEqual([]);
  });

  it("applies the deltas after the cursor in order, and records the time the index no longer covers", async () => {
    // As if the seed had set the cursor to 1,000.
    await syncStoreFor(database.db).ensureSource("off");
    await database.db.execute(sql`update sync_sources set cursor = '1000' where source = 'off'`);
    index = [file(3000, 4000), file(2000, 3000), file(500, 900), "README.txt"].join("\n");
    files.set(file(2000, 3000), jsonl([deltaBread, deltaFrance, movedAway(1, ["en:ireland"])]));
    files.set(
      file(3000, 4000),
      jsonl([{ ...deltaBread, rev: 28 }, deltaOatsSchema1004, movedAway(2, ["en:france"])]),
    );
    await tick(runner());

    expect((await units()).map((unit) => [unit.unitId, unit.status, unit.cursor])).toEqual([
      [file(2000, 3000), "applied", "3000"],
      [file(3000, 4000), "applied", "4000"],
    ]);
    const source = await syncStoreFor(database.db).source("off");
    expect(source).toMatchObject({
      cursor: "4000",
      newestUpstreamAt: new Date(4000 * 1000),
      openGaps: [
        {
          from: new Date(1000 * 1000).toISOString(),
          to: new Date(2000 * 1000).toISOString(),
          unit_id: `gap-${new Date(1000 * 1000).toISOString()}-${new Date(2000 * 1000).toISOString()}`,
          reason: UNCOVERED_REASON,
        },
      ],
    });
    expect(alerts.filter((alert) => alert.kind === "open_gap")).toHaveLength(1);

    // UK and Irish products are stored, with the newer revision and the schema 1004 values.
    expect(await offFood(deltaBread.code ?? "")).toMatchObject({ sourceRevision: "001792800000.0000000028" });
    expect(await offFood(deltaOatsSchema1004.code ?? "")).toMatchObject({ energyKcal: 374, inScope: true });
    // A product only sold in France is never stored; a stored one that moved away is kept, out of scope.
    expect(await offFood(deltaFrance.code ?? "")).toBeUndefined();
    expect(await offFood("5000000000909")).toMatchObject({ inScope: false });
    expect((await units())[0]).toMatchObject({ readCount: 3, insertedCount: 2, rejectedCount: 0 });

    // Each file was downloaded once, verified, and removed.
    expect(await readdir(tempDir)).toEqual([]);
    const [, init] = fetch.mock.calls.at(-1) ?? [];
    expect(init?.headers).toMatchObject({ "User-Agent": "macros/test (ops@example.test)" });
  });

  it("reads the index at most once an hour", async () => {
    const shared = adapter();
    const before = fetch.mock.calls.length;
    await tick(runner(shared));
    await tick(runner(shared));
    now = new Date(now.getTime() + 30 * 60 * 1000);
    await tick(runner(shared));
    expect(fetch.mock.calls.length - before).toBe(1);
    now = new Date(now.getTime() + INDEX_TTL_MS);
    await tick(runner(shared));
    expect(fetch.mock.calls.length - before).toBe(2);
  });

  it("rejects a line that is not JSON, and quarantines a file of them", async () => {
    index = [file(4000, 5000), file(5000, 6000)].join("\n");
    files.set(file(4000, 5000), jsonl([...Array.from({ length: 30 }, () => deltaBread), "{not json"]));
    files.set(file(5000, 6000), jsonl(["<html>", "oops", deltaBread]));
    now = new Date(now.getTime() + 2 * INDEX_TTL_MS);
    await tick(runner());
    const [first, second] = (await units()).slice(-2);
    expect(first).toMatchObject({ status: "applied", rejectedCount: 1 });
    expect(second).toMatchObject({ status: "quarantined", rejectedCount: 2 });
    expect(
      await database.db
        .select({ reason: syncRejects.reason, payload: syncRejects.payload })
        .from(syncRejects)
        .where(and(eq(syncRejects.source, "off"), like(syncRejects.unitId, "%4000_5000%"))),
    ).toEqual([{ reason: "unparseable_record", payload: { unparsed: "{not json" } }]);
  });

  it("quarantines a truncated download and leaves no file behind", async () => {
    const store = syncStoreFor(database.db);
    await store.finish((await store.unit("off", file(5000, 6000))) ?? required(), "skipped");
    index = [file(5000, 6000), file(6000, 7000)].join("\n");
    const whole = jsonl([deltaBread]);
    files.set(file(6000, 7000), whole.subarray(0, whole.length - 8));
    now = new Date(now.getTime() + 2 * INDEX_TTL_MS);
    await tick(runner());
    expect(await store.unit("off", file(6000, 7000))).toMatchObject({
      status: "quarantined",
      lastError: "The file is not valid gzip",
    });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("keeps stored values when a delta's nutrition cannot be read, and follows a real removal", async () => {
    const store = syncStoreFor(database.db);
    await store.finish((await store.unit("off", file(6000, 7000))) ?? required(), "skipped");
    const code = deltaOatsSchema1004.code ?? "";
    expect(await offFood(code)).toMatchObject({ energyKcal: 374 });

    // A newer revision whose label values sit where this normaliser cannot read them.
    const unreadable: normalisers.OffProduct = {
      ...deltaOatsSchema1004,
      rev: 13,
      nutrition: { ...deltaOatsSchema1004.nutrition, aggregated_set: null },
    };
    // A newer revision where the label nutrition is gone upstream: only OFF's estimate is left.
    const removed: normalisers.OffProduct = {
      ...deltaOatsSchema1004,
      rev: 14,
      nutrition: {
        input_sets: [
          { source: "estimate", per: "100g", preparation: "as_sold", nutrients: { sugars: { value: 1 } } },
        ],
        aggregated_set: { per: "100g", preparation: "as_sold", nutrients: {} },
      },
    };
    index = file(7000, 8000);
    files.set(file(7000, 8000), jsonl([unreadable, ...Array.from({ length: 30 }, () => deltaBread)]));
    now = new Date(now.getTime() + 2 * INDEX_TTL_MS);
    await tick(runner());
    expect((await units()).at(-1)).toMatchObject({ status: "applied", rejectedCount: 1 });
    expect(await offFood(code)).toMatchObject({ sourceRevision: "001793341000.0000000012", energyKcal: 374 });

    index = [file(7000, 8000), file(8000, 9000)].join("\n");
    files.set(file(8000, 9000), jsonl([removed]));
    now = new Date(now.getTime() + 2 * INDEX_TTL_MS);
    await tick(runner());
    expect((await units()).at(-1)).toMatchObject({ status: "applied", updatedCount: 1 });
    expect(await offFood(code)).toMatchObject({
      sourceRevision: "001793341000.0000000014",
      energyKcal: null,
      nutrientMeta: {},
    });
  });
});

function required(): never {
  throw new Error("Missing test row");
}
