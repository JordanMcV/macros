import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import { normalisers } from "@macros/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { foods, syncUnits } from "../src/db/schema.ts";
import { log } from "../src/log.ts";
import { mergeSyncedFood } from "../src/repository/synced.ts";
import { advisoryLocks, type SyncConnection } from "../src/sync/connection.ts";
import { failureFromError } from "../src/sync/failures.ts";
import { offAdapter } from "../src/sync/off/delta.ts";
import { reseedCommand } from "../src/sync/off/reseed.ts";
import { duckdbSeedReader, OFF_SEED_CHECKS, type SeedChecks } from "../src/sync/off/seed.ts";
import { sourceRunner } from "../src/sync/runner.ts";
import { syncStoreFor } from "../src/sync/store.ts";
import { runTick } from "../src/sync/tick.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { type SnapshotRow, writeSnapshot } from "./off-snapshot.ts";

const REVISION = "a89f4cc11373b70ffdf62888ff8862bbc70aff53";
const SNAPSHOT_AT = new Date("2026-10-30T10:11:25Z");
const snapshotSeconds = SNAPSHOT_AT.getTime() / 1000;
const HOUR = 3600;

const sample: SnapshotRow[] = [
  {
    code: "5060088709269",
    name: "Protein Flapjacks Smooth Lemon",
    countries: ["en:united-kingdom"],
    kcal: 460,
    fat: 3.2,
    modified: snapshotSeconds - HOUR,
  },
  {
    code: "5010511478545",
    name: "Wham Softies",
    countries: ["en:united-kingdom"],
    kcal: 337,
    modified: snapshotSeconds - 2 * HOUR,
  },
  {
    code: "0096619313952",
    name: "Granola Bar",
    countries: ["en:united-kingdom", "en:united-states"],
    kcal: 416.67,
    modified: snapshotSeconds - 3 * HOUR,
  },
];
const filler = (count: number, countries: string[], prefix: string): SnapshotRow[] =>
  Array.from({ length: count }, (_, index) => ({
    code: `${prefix}${String(index).padStart(6, "0")}`,
    name: `Product ${index}`,
    countries,
    kcal: index % 4 === 0 ? null : 100 + index,
    modified: snapshotSeconds - 10 * HOUR,
  }));

const checks: SeedChecks = { ...OFF_SEED_CHECKS, minRows: 20, maxRows: 100 };
const userAgent = "macros/test (ops@example.test)";

// Hugging Face answers with a redirect to its CDN, which serves the file.
const serve = (path: string) =>
  vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    if (!String(input).startsWith("https://cdn.hf.co/")) {
      return new Response(null, { status: 302, headers: { location: "https://cdn.hf.co/xet/food" } });
    }
    const body = await readFile(path).catch(() => null);
    return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
  });
const unit = (url: string) =>
  ({
    id: "00000000-0000-0000-0000-000000000001",
    source: "off",
    unitId: `off-seed-${REVISION}`,
    url,
    rangeTo: SNAPSHOT_AT,
  }) as never;

describe("duckdbSeedReader", () => {
  let dir: string;
  let snapshot: string;
  let tempDir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "macros-seed-"));
    snapshot = join(dir, "food.parquet");
    tempDir = join(dir, "sync");
    await writeSnapshot(snapshot, [
      ...sample,
      ...filler(30, ["en:ireland"], "500"),
      ...filler(10, ["en:france"], "300"),
    ]);
  }, 60_000);

  const read = async (
    reader = duckdbSeedReader({
      tempDir,
      checks,
      minFreeBytes: 0,
      storedCodes: async () => [],
      fetch: serve(snapshot),
      userAgent,
    }),
    signal?: AbortSignal,
  ) => {
    const rows: normalisers.OffProduct[] = [];
    for await (const row of reader.read(
      unit("https://huggingface.example/food.parquet"),
      signal ?? new AbortController().signal,
      {} as never,
    )) {
      rows.push(row);
    }
    return rows;
  };

  it("streams only UK and Irish products, with exact values, and removes its files", async () => {
    const rows = await read();
    expect(rows).toHaveLength(33);
    expect(rows.map((row) => row.code)).not.toContain("300000000");
    const flapjack = rows.find((row) => row.code === "5060088709269");
    // FLOAT in the export, but 3.2 here, not 3.200000047683716.
    expect(flapjack?.nutriments).toEqual([
      { name: "energy-kcal", "100g": 460, unit: "kcal", prepared_100g: null, prepared_unit: null },
      { name: "fat", "100g": 3.2, unit: "g", prepared_100g: null, prepared_unit: null },
    ]);
    expect(flapjack).toMatchObject({
      product_name: [{ lang: "main", text: "Protein Flapjacks Smooth Lemon" }],
      countries_tags: ["en:united-kingdom"],
      rev: 1,
    });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("refuses a snapshot that fails its checks before yielding anything", async () => {
    const strict = duckdbSeedReader({
      tempDir,
      minFreeBytes: 0,
      storedCodes: async () => [],
      checks: {
        ...checks,
        minRows: 50,
        minEnergyShare: 0.9,
        sample: [...checks.sample, { code: "1", name: "x", kcal: 1 }],
      },
      fetch: serve(snapshot),
      userAgent,
    });
    const error = await read(strict).catch((caught: unknown) => caught);
    expect(failureFromError(error)).toEqual({
      kind: "seed_check",
      problems: ["33 rows, outside 50 to 100", "energy on 25 of 33 rows, under 90 %"],
    });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("stops with the attempt's reason when the attempt aborts", async () => {
    const attempt = new AbortController();
    const stop = new Error("stopping");
    attempt.abort(stop);
    await expect(read(undefined, attempt.signal)).rejects.toBe(stop);
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("stops a download in progress with the attempt's reason, and removes the partial file", async () => {
    const attempt = new AbortController();
    const stop = new Error("stopping");
    // The first chunk arrives; asking for the next one aborts the attempt, and the body then stalls.
    const fetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(4096));
            },
            pull() {
              attempt.abort(stop);
              return new Promise<void>(() => {});
            },
          }),
        ),
    );
    const info = vi.spyOn(log, "info");
    try {
      const reader = duckdbSeedReader({
        tempDir,
        checks,
        minFreeBytes: 0,
        storedCodes: async () => [],
        fetch,
        userAgent,
      });
      await expect(read(reader, attempt.signal)).rejects.toBe(stop);
      expect(info).not.toHaveBeenCalledWith("[Sync] Seed downloaded", expect.anything());
    } finally {
      info.mockRestore();
    }
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("fails for good when the export no longer has the columns it reads", async () => {
    const moved = join(dir, "moved.parquet");
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await connection.run(
      `COPY (SELECT '5060088709269' AS code, ['en:united-kingdom'] AS countries_tags, {'aggregated_set': {'per': '100g'}} AS nutrition) TO '${moved}' (FORMAT parquet)`,
    );
    connection.closeSync();
    instance.closeSync();
    const reader = duckdbSeedReader({
      tempDir,
      checks,
      minFreeBytes: 0,
      storedCodes: async () => [],
      fetch: serve(moved),
      userAgent,
    });
    expect(failureFromError(await read(reader).catch((error: unknown) => error))).toEqual({
      kind: "parse_failure",
    });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("refuses to stage the seed without enough free disk, and bounds DuckDB's spill and extensions", async () => {
    const short = duckdbSeedReader({
      tempDir,
      checks,
      fetch: serve(snapshot),
      userAgent,
      storedCodes: async () => [],
      freeBytes: async () => 2 * 1024 ** 3,
    });
    // A file left by an attempt whose removal failed is removed before the free disk is measured.
    await mkdir(tempDir, { recursive: true });
    await writeFile(join(tempDir, "off-seed-old.parquet.1111.part"), "stale");
    expect(failureFromError(await read(short).catch((error: unknown) => error))).toEqual({
      kind: "disk_space",
      free_bytes: 2 * 1024 ** 3,
      needed_bytes: 26 * 1024 ** 3,
    });
    expect(await readdir(tempDir)).toEqual([]);

    const info = vi.spyOn(log, "info");
    try {
      await read(
        duckdbSeedReader({
          tempDir,
          checks,
          fetch: serve(snapshot),
          userAgent,
          freeBytes: async () => 50 * 1024 ** 3,
          storedCodes: async () => [],
        }),
      );
      expect(info).toHaveBeenCalledWith(
        "[Sync] Seed staging",
        expect.objectContaining({ max_temp_directory_size: "4.0 GiB", autoload_known_extensions: false }),
      );
    } finally {
      info.mockRestore();
    }
  });

  it("fails for good when the pinned revision's file is missing", async () => {
    const missing = duckdbSeedReader({
      tempDir,
      checks,
      minFreeBytes: 0,
      storedCodes: async () => [],
      fetch: serve(join(dir, "missing.parquet")),
      userAgent,
    });
    expect(failureFromError(await read(missing).catch((error: unknown) => error))).toEqual({
      kind: "http",
      status: 404,
      retry_after: null,
    });
    expect(await readdir(tempDir)).toEqual([]);
  });
});

describe.skipIf(!testDatabaseKind)(`OFF seed through the worker (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let dir: string;
  let snapshot: string;
  let index = "";
  const deltaFile = (from: number, to: number) => `openfoodfacts_products_${from}_${to}.json.gz`;
  const files = new Map<string, Buffer>();

  // Hugging Face metadata and OFF's static host, from memory.
  const fetch = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    if (
      url === `https://hf.example/api/datasets/openfoodfacts/product-database/revision/main` ||
      url === `https://hf.example/api/datasets/openfoodfacts/product-database/revision/${REVISION}`
    ) {
      return Response.json({ sha: REVISION, lastModified: new Date(SNAPSHOT_AT.getTime() + 3_600_000) });
    }
    if (
      url === `https://hf.example/api/datasets/openfoodfacts/product-database/tree/${REVISION}?expand=true`
    ) {
      // A later commit changed only the other exports.
      return Response.json([
        { path: "README.md", lastCommit: { date: "2025-10-10T13:20:32.000Z" } },
        { path: "food.parquet", lastCommit: { date: SNAPSHOT_AT.toISOString() } },
        {
          path: "beauty.parquet",
          lastCommit: { date: new Date(SNAPSHOT_AT.getTime() + 3_600_000).toISOString() },
        },
      ]);
    }
    if (url.includes(`/revision/${"c".repeat(40)}`)) {
      return Response.json({ sha: "c".repeat(40) });
    }
    if (url.includes(`/tree/${"c".repeat(40)}`)) {
      return Response.json([
        {
          path: "food.parquet",
          lastCommit: { date: new Date(SNAPSHOT_AT.getTime() + 2 * 3_600_000).toISOString() },
        },
      ]);
    }
    if (url.includes(`/revision/${"b".repeat(40)}`)) {
      return Response.json({ sha: "b".repeat(40) });
    }
    if (url.includes(`/tree/${"b".repeat(40)}`)) {
      return Response.json([{ path: "beauty.parquet", lastCommit: { date: SNAPSHOT_AT.toISOString() } }]);
    }
    if (url.startsWith("https://huggingface.co/datasets/openfoodfacts/product-database/resolve/")) {
      return new Response(null, { status: 302, headers: { location: "https://cdn.hf.co/xet/food" } });
    }
    if (url === "https://cdn.hf.co/xet/food") {
      return new Response(new Uint8Array(await readFile(snapshot)));
    }
    if (url === "https://static.example/delta/index.txt") {
      return new Response(index);
    }
    const body = files.get(url.replace("https://static.example/delta/", ""));
    return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
  });
  const lines: string[] = [];
  const reseed = (...args: string[]) =>
    reseedCommand(args, {
      db: database.db,
      fetch,
      userAgent: "macros/test (ops@example.test)",
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      hfApi: "https://hf.example/api/datasets/",
      indexUrl: "https://static.example/delta/index.txt",
    });
  const connect = async (): Promise<SyncConnection> => ({
    db: database.db,
    signal: new AbortController().signal,
    ...advisoryLocks(database.db),
    destroy: async () => {},
  });
  let now = new Date(SNAPSHOT_AT.getTime() + 2 * 3_600_000);
  const tick = async () => {
    const tempDir = join(dir, "sync");
    const adapter = offAdapter({
      fetch,
      userAgent: "macros/test (ops@example.test)",
      tempDir,
      now: () => now,
      seed: duckdbSeedReader({ tempDir, checks, minFreeBytes: 0, fetch, userAgent }),
      indexUrl: "https://static.example/delta/index.txt",
      baseUrl: "https://static.example/delta/",
    });
    await runTick({
      connect,
      runners: [
        sourceRunner(adapter, { now: () => now, random: () => 0.5, alerter: { send: async () => {} } }),
      ],
      stopping: new AbortController().signal,
    });
  };
  const offFood = async (code: string) =>
    (
      await database.db
        .select()
        .from(foods)
        .where(and(eq(foods.source, "off"), eq(foods.sourceId, code)))
    )[0];

  beforeAll(async () => {
    database = await startTestDatabase();
    dir = await mkdtemp(join(tmpdir(), "macros-seed-e2e-"));
    snapshot = join(dir, "food.parquet");
    await writeSnapshot(snapshot, [
      ...sample,
      ...filler(30, ["en:ireland"], "500"),
      // Stored from an earlier delta as Irish; by this snapshot it is sold only in France.
      {
        code: "5000000000777",
        name: "Moved Away Biscuits",
        countries: ["en:france"],
        kcal: 480,
        modified: snapshotSeconds - 5 * HOUR,
        rev: 5,
      },
      // Never stored, and not in scope: the seed leaves it out.
      {
        code: "3000000000999",
        name: "Pâté",
        countries: ["en:france"],
        kcal: 300,
        modified: snapshotSeconds - 5 * HOUR,
      },
    ]);
  }, 120_000);
  afterAll(() => database?.close());

  it("refuses bad arguments and a snapshot the deltas cannot reach", async () => {
    expect(await reseed()).toBe(64);
    expect(await reseed("cofid")).toBe(64);
    expect(await reseed("off", "--revision", "main2")).toBe(64);
    expect(await reseed("off", "--force")).toBe(64);
    lines.length = 0;
    expect(await reseed("off", "--revision", "b".repeat(40))).toBe(1);
    expect(lines).toEqual([
      `Revision ${"b".repeat(40)} of openfoodfacts/product-database has no food.parquet.`,
    ]);
    // The oldest delta starts after the snapshot: the time between could never be filled.
    index = deltaFile(snapshotSeconds + HOUR, snapshotSeconds + 25 * HOUR);
    lines.length = 0;
    expect(await reseed("off")).toBe(1);
    expect(lines[0]).toMatch(/is older than the oldest delta/);
    expect(await database.db.select().from(syncUnits)).toEqual([]);
  });

  it("queues the newest revision once, seeds it, and resumes deltas 48 hours before the snapshot", async () => {
    const before = snapshotSeconds - 72 * HOUR;
    index = [
      deltaFile(before, snapshotSeconds - 24 * HOUR),
      deltaFile(snapshotSeconds - 24 * HOUR, snapshotSeconds + HOUR),
    ].join("\n");
    files.set(
      deltaFile(snapshotSeconds - 24 * HOUR, snapshotSeconds + HOUR),
      gzipSync(
        JSON.stringify({
          code: "5010511478545",
          product_name: "Wham Softies",
          countries_tags: ["en:united-kingdom"],
          last_modified_t: snapshotSeconds + 30 * 60,
          rev: 9,
          nutriments: { "energy-kcal_100g": 340 },
        }),
      ),
    );
    files.set(deltaFile(before, snapshotSeconds - 24 * HOUR), gzipSync(""));
    // An earlier skip left a gap that this snapshot covers, and one after it that it does not.
    const store = syncStoreFor(database.db);
    await store.ensureSource("off");
    await store.plan(
      "off",
      [],
      [
        { from: new Date((before - 48 * HOUR) * 1000), to: new Date((before - 24 * HOUR) * 1000) },
        {
          from: new Date((snapshotSeconds + 48 * HOUR) * 1000),
          to: new Date((snapshotSeconds + 50 * HOUR) * 1000),
        },
      ],
    );

    const stored = (code: string, name: string) => {
      const result = normalisers.normaliseOff({
        code,
        product_name: name,
        countries_tags: ["en:ireland"],
        last_modified_t: snapshotSeconds - 100 * HOUR,
        rev: 1,
        nutriments: { "energy-kcal_100g": 470 },
      });
      if (result.kind !== "food") {
        throw new Error(result.detail);
      }
      return mergeSyncedFood(database.db, result);
    };
    await stored("5000000000777", "Moved Away Biscuits");
    // Deleted upstream: absent from the snapshot. Release 1 retires nothing, so it stays as it is.
    await stored("5000000000888", "Discontinued Crackers");

    lines.length = 0;
    expect(await reseed("off")).toBe(0);
    expect(lines[0]).toContain(`off-seed-${REVISION}`);
    expect(await reseed("off", "--revision", REVISION)).toBe(1);

    await tick();
    const seeded = await store.unit("off", `off-seed-${REVISION}`);
    expect(seeded).toMatchObject({
      status: "applied",
      readCount: 34,
      insertedCount: 33,
      updatedCount: 1,
      rejectedCount: 0,
    });
    expect(await offFood("5000000000777")).toMatchObject({ inScope: false, energyKcal: 480 });
    expect(await offFood("5000000000888")).toMatchObject({ inScope: true, energyKcal: 470 });
    expect(await offFood("3000000000999")).toBeUndefined();
    const source = await store.source("off");
    expect(source?.cursor).toBe(String(snapshotSeconds - 48 * HOUR));
    expect(source?.openGaps.map((gap) => gap.from)).toEqual([
      new Date((snapshotSeconds + 48 * HOUR) * 1000).toISOString(),
    ]);
    expect(await offFood("5060088709269")).toMatchObject({ energyKcal: 460, fatG: 3.2, inScope: true });

    // The next tick plans the deltas from the cursor; the newer edit in a delta wins.
    await tick();
    expect(await offFood("5010511478545")).toMatchObject({ energyKcal: 340 });
    expect((await store.source("off"))?.cursor).toBe(String(snapshotSeconds + HOUR));
    expect(await reseed("off", "--revision", REVISION)).toBe(1);
    expect(lines.at(-1)).toBe(`off was already seeded from revision ${REVISION}.`);
  });

  it("keeps the coverage the deltas already established when a later reseed is older", async () => {
    const store = syncStoreFor(database.db);
    const established = String(snapshotSeconds + HOUR);
    expect((await store.source("off"))?.cursor).toBe(established);
    // A second snapshot two hours later: 48 hours before it is behind the deltas already applied.
    lines.length = 0;
    expect(await reseed("off", "--revision", "c".repeat(40))).toBe(0);
    expect((await store.unit("off", `off-seed-${"c".repeat(40)}`))?.cursor).toBe(established);
    now = new Date(now.getTime() + 2 * 3_600_000);
    await tick();
    expect(await store.unit("off", `off-seed-${"c".repeat(40)}`)).toMatchObject({ status: "applied" });

    // The index has rotated: only the newest file is left. Nothing behind the cursor becomes a gap.
    index = deltaFile(snapshotSeconds - 24 * HOUR, snapshotSeconds + HOUR);
    now = new Date(now.getTime() + 2 * 3_600_000);
    await tick();
    const source = await store.source("off");
    expect(source?.cursor).toBe(established);
    expect(source?.openGaps.map((gap) => gap.from)).toEqual([
      new Date((snapshotSeconds + 48 * HOUR) * 1000).toISOString(),
    ]);
  });
});
