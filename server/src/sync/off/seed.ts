import { randomUUID } from "node:crypto";
import { mkdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { normalisers } from "@macros/shared";
import { and, eq, isNotNull } from "drizzle-orm";
import { foods } from "../../db/schema.ts";
import { describeError, log } from "../../log.ts";
import type { Executor } from "../../repository/index.ts";
import { type DownloadLimits, downloadToTemp, removePartials } from "../download.ts";
import { SyncFailure } from "../failures.ts";
import type { SeedReader } from "./delta.ts";

export const OFF_SEED_DATASET = "openfoodfacts/product-database";
export const OFF_SEED_FILE = "food.parquet";
export const seedParquetUrl = (revision: string) =>
  `https://huggingface.co/datasets/${OFF_SEED_DATASET}/resolve/${revision}/${OFF_SEED_FILE}`;

const IN_SCOPE_COUNTRIES = ["en:united-kingdom", "en:ireland"];
// Only the nutriments the normaliser reads, which keeps the local table small.
const NUTRIMENTS = [
  "energy-kcal",
  "energy-kj",
  "energy",
  "fat",
  "saturated-fat",
  "carbohydrates",
  "sugars",
  "fiber",
  "proteins",
  "salt",
  "sodium",
];
const ENERGY = ["energy-kcal", "energy-kj", "energy"];

export interface SampleProduct {
  code: string;
  // A word the normalised name contains, in lower case.
  name: string;
  kcal: number;
}

// Provisional until the first real seed (plan step 3.11). UK and Ireland held about 198,000 and 80,000
// products in October 2026, with overlap. The sample is UK products seen in the 30 October 2026 delta;
// the user may replace it with household staples.
export const OFF_SEED_CHECKS = {
  minRows: 150_000,
  maxRows: 600_000,
  minEnergyShare: 0.4,
  maxDuplicateShare: 0.01,
  // How far the newest product edit may sit from the snapshot time the revision claims.
  maxNewestAfterMs: 24 * 60 * 60 * 1000,
  maxNewestBeforeMs: 3 * 24 * 60 * 60 * 1000,
  kcalTolerance: 0.15,
  minSampleMatches: 2,
  sample: [
    { code: "5060088709269", name: "flapjack", kcal: 460 },
    { code: "5010511478545", name: "softies", kcal: 337 },
    { code: "0096619313952", name: "granola", kcal: 416.7 },
  ] as SampleProduct[],
};

export type SeedChecks = typeof OFF_SEED_CHECKS;

export interface SeedStats {
  rows: number;
  codes: number;
  withEnergy: number;
  newestModified: Date | null;
}

// The pre-merge checks (SDD 11.5). Returns the problems; an empty list passes.
export function seedProblems(
  stats: SeedStats,
  sample: ReadonlyArray<{ code: string; result: normalisers.NormaliseResult | null }>,
  snapshotAt: Date,
  checks: SeedChecks = OFF_SEED_CHECKS,
): string[] {
  const problems: string[] = [];
  if (stats.rows < checks.minRows || stats.rows > checks.maxRows) {
    problems.push(`${stats.rows} rows, outside ${checks.minRows} to ${checks.maxRows}`);
  }
  if (stats.rows > 0 && stats.withEnergy / stats.rows < checks.minEnergyShare) {
    problems.push(
      `energy on ${stats.withEnergy} of ${stats.rows} rows, under ${checks.minEnergyShare * 100} %`,
    );
  }
  const duplicates = stats.rows - stats.codes;
  if (stats.rows > 0 && duplicates / stats.rows > checks.maxDuplicateShare) {
    problems.push(`${duplicates} duplicate codes, over ${checks.maxDuplicateShare * 100} %`);
  }
  const newest = stats.newestModified?.getTime() ?? null;
  if (
    newest === null ||
    newest > snapshotAt.getTime() + checks.maxNewestAfterMs ||
    newest < snapshotAt.getTime() - checks.maxNewestBeforeMs
  ) {
    problems.push(
      `newest edit ${stats.newestModified?.toISOString() ?? "none"} does not match the snapshot time ${snapshotAt.toISOString()}`,
    );
  }
  const matches = checks.sample.filter((expected) => {
    const found = sample.find((entry) => entry.code === expected.code)?.result;
    const kcal = found?.kind === "food" ? found.nutrients.energy_kcal : null;
    return (
      found?.kind === "food" &&
      found.name.toLowerCase().includes(expected.name) &&
      kcal !== null &&
      Math.abs(kcal - expected.kcal) <= expected.kcal * checks.kcalTolerance
    );
  });
  if (matches.length < Math.min(checks.minSampleMatches, checks.sample.length)) {
    problems.push(`${matches.length} of ${checks.sample.length} known products match`);
  }
  return problems;
}

export interface DuckSeedDeps {
  tempDir: string;
  fetch: typeof fetch;
  userAgent: string;
  memoryLimit?: string;
  threads?: number;
  totalMs?: number;
  checks?: SeedChecks;
  downloadLimits?: DownloadLimits;
  // Free bytes on the staging path; statfs unless a test says otherwise.
  freeBytes?: (path: string) => Promise<number>;
  // The OFF codes already stored; read from the run's connection unless a test says otherwise.
  storedCodes?: (db: Executor) => Promise<string[]>;
  minFreeBytes?: number;
  maxSpill?: string;
}

// food.parquet was 8.0 GB in October 2026. Hugging Face redirects the download to its CDN on hf.co.
export const SEED_DOWNLOAD_LIMITS: DownloadLimits = {
  connectMs: 30_000,
  idleMs: 60_000,
  totalMs: 2 * 60 * 60 * 1000,
  maxBytes: 16 * 1024 ** 3,
};
const SEED_REDIRECT_HOSTS = ["huggingface.co", "hf.co"];

// The largest download allowed, plus the local database (well under 1 GB for about 250,000 products)
// and up to SEED_MAX_SPILL while DuckDB sorts. The rest of the reserve keeps the host's disk usable.
export const SEED_MIN_FREE_BYTES = SEED_DOWNLOAD_LIMITS.maxBytes + 10 * 1024 ** 3;
export const SEED_MAX_SPILL = "4GiB";

async function storedOffCodes(db: Executor): Promise<string[]> {
  const rows = await db
    .select({ code: foods.sourceId })
    .from(foods)
    .where(and(eq(foods.kind, "synced"), eq(foods.source, "off"), isNotNull(foods.sourceId)));
  return rows.flatMap((row) => (row.code ? [row.code] : []));
}

async function statfsFree(path: string): Promise<number> {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize;
}

export const SEED_TOTAL_MS = 4 * 60 * 60 * 1000;

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
const list = (items: readonly string[]) => `[${items.map(quote).join(", ")}]`;

// Reads one pinned revision of the Hugging Face Parquet export (SDD 11.3). The whole file is downloaded
// first: DuckDB reading it remotely made thousands of small range requests and ran at about 70 KB/s on
// a Raspberry Pi 5, against 77 MB/s for one download. DuckDB then filters the local copy to UK and Irish products in
// an attempt-specific local database, runs the pre-merge checks there, and only then streams the rows.
// A retry starts again from the same revision, which the unit names.
export function duckdbSeedReader(deps: DuckSeedDeps): SeedReader {
  return {
    async *read(unit, signal, db) {
      if (!unit.url || !unit.rangeTo) {
        throw new SyncFailure({ kind: "parse_failure" });
      }
      const base = join(deps.tempDir, `${unit.unitId}.${randomUUID()}`);
      await mkdir(deps.tempDir, { recursive: true });
      // An earlier attempt whose files could not be removed would otherwise keep 8 GB each.
      await removePartials(deps.tempDir);
      const minFree = deps.minFreeBytes ?? SEED_MIN_FREE_BYTES;
      const free = await (deps.freeBytes ?? statfsFree)(deps.tempDir);
      if (free < minFree) {
        throw new SyncFailure({ kind: "disk_space", free_bytes: free, needed_bytes: minFree });
      }
      const limit = AbortSignal.any([signal, AbortSignal.timeout(deps.totalMs ?? SEED_TOTAL_MS)]);
      let instance: DuckDBInstance | null = null;
      let connection: DuckDBConnection | null = null;
      let snapshot: { path: string; remove(): Promise<void> } | null = null;
      const interrupt = () => connection?.interrupt();
      limit.addEventListener("abort", interrupt, { once: true });
      const logContext = { unit_id: unit.unitId };
      try {
        const downloadStarted = Date.now();
        const downloaded = await downloadToTemp(
          { fetch: deps.fetch, tempDir: deps.tempDir, userAgent: deps.userAgent },
          {
            url: unit.url,
            name: `${unit.unitId}.parquet`,
            signal: limit,
            limits: deps.downloadLimits ?? SEED_DOWNLOAD_LIMITS,
            redirectHosts: SEED_REDIRECT_HOSTS,
          },
        );
        snapshot = downloaded;
        log.info("[Sync] Seed downloaded", {
          ...logContext,
          bytes: downloaded.bytes,
          seconds: Math.round((Date.now() - downloadStarted) / 1000),
        });
        instance = await DuckDBInstance.create(`${base}.duckdb.part`, {
          memory_limit: deps.memoryLimit ?? "256MB",
          threads: String(deps.threads ?? 1),
          temp_directory: `${base}.tmp.part`,
          preserve_insertion_order: "false",
          // DuckDB reads only the local file, so it needs no extensions and never fetches one.
          autoinstall_known_extensions: "false",
          autoload_known_extensions: "false",
          max_temp_directory_size: deps.maxSpill ?? SEED_MAX_SPILL,
        });
        connection = await instance.connect();
        limit.throwIfAborted();
        const [settings] = await (
          await connection.runAndReadAll(
            "SELECT current_setting('max_temp_directory_size') AS spill, current_setting('autoload_known_extensions') AS autoload",
          )
        ).getRowObjectsJson();
        log.info("[Sync] Seed staging", {
          ...logContext,
          free_bytes: free,
          max_temp_directory_size: settings?.spill,
          autoload_known_extensions: settings?.autoload,
        });
        // Products already stored come along whatever their tags, so a product that left the UK and
        // Ireland since it was stored is updated out of scope. One missing from the snapshot (deleted
        // upstream) is left as it is: release 1 retires nothing.
        const stored = await (deps.storedCodes ?? storedOffCodes)(db);
        await connection.run("CREATE TABLE stored (code VARCHAR PRIMARY KEY)");
        const appender = await connection.createAppender("stored");
        for (const code of stored) {
          appender.appendVarchar(code);
          appender.endRow();
        }
        appender.closeSync();
        const started = Date.now();
        await connection.run(`
          CREATE TABLE seed AS
          SELECT
            list_has_any(countries_tags, ${list(IN_SCOPE_COUNTRIES)}) AS in_scope,
            code,
            product_name,
            brands,
            countries_tags,
            list_transform(
              list_filter(nutriments, n -> list_contains(${list(NUTRIMENTS)}, n.name)),
              n -> {
                'name': n.name,
                '100g': CAST(CAST(n."100g" AS VARCHAR) AS DOUBLE),
                'unit': n.unit,
                'prepared_100g': CAST(CAST(n.prepared_100g AS VARCHAR) AS DOUBLE),
                'prepared_unit': n.prepared_unit
              }
            ) AS nutriments,
            serving_size,
            serving_quantity,
            quantity,
            product_quantity,
            product_quantity_unit,
            nutrition_data_per,
            last_modified_t,
            rev
          FROM read_parquet(${quote(downloaded.path)})
          WHERE list_has_any(countries_tags, ${list(IN_SCOPE_COUNTRIES)})
            OR code IN (SELECT code FROM stored)
        `);
        log.info("[Sync] Seed snapshot filtered", {
          ...logContext,
          stored: stored.length,
          seconds: Math.round((Date.now() - started) / 1000),
        });

        const [stats] = await (
          await connection.runAndReadAll(`
            SELECT
              count(*) AS rows,
              count(DISTINCT code) AS codes,
              count(*) FILTER (
                WHERE len(list_filter(nutriments, n -> list_contains(${list(ENERGY)}, n.name)
                  AND (n."100g" IS NOT NULL OR n.prepared_100g IS NOT NULL))) > 0
              ) AS with_energy,
              max(last_modified_t) AS newest
            FROM seed
            WHERE in_scope
          `)
        ).getRowObjectsJson();
        const checks = deps.checks ?? OFF_SEED_CHECKS;
        const sampleRows = checks.sample.length
          ? await (
              await connection.runAndReadAll(
                `SELECT * EXCLUDE (in_scope) FROM seed WHERE in_scope AND list_contains(${list(checks.sample.map((entry) => entry.code))}, code)`,
              )
            ).getRowObjectsJson()
          : [];
        const seedStats: SeedStats = {
          rows: Number(stats?.rows ?? 0),
          codes: Number(stats?.codes ?? 0),
          withEnergy: Number(stats?.with_energy ?? 0),
          newestModified: stats?.newest == null ? null : new Date(Number(stats.newest) * 1000),
        };
        const problems = seedProblems(
          seedStats,
          sampleRows.map((row) => ({
            code: String(row.code),
            result: normalisers.normaliseOff(row as normalisers.OffProduct),
          })),
          unit.rangeTo,
          checks,
        );
        // `codes` would be redacted: the logger treats any key containing "code" as a secret.
        const { codes, ...shown } = seedStats;
        log.info("[Sync] Seed checks", { ...logContext, ...shown, distinct_products: codes, problems });
        if (problems.length > 0) {
          throw new SyncFailure({ kind: "seed_check", problems });
        }

        limit.throwIfAborted();
        const result = await connection.stream("SELECT * EXCLUDE (in_scope) FROM seed ORDER BY code");
        for await (const rows of result.yieldRowObjectJson()) {
          limit.throwIfAborted();
          for (const row of rows) {
            yield row as normalisers.OffProduct;
          }
        }
      } catch (error) {
        if (limit.aborted) {
          throw signal.aborted ? signal.reason : limit.reason;
        }
        throw seedError(error);
      } finally {
        limit.removeEventListener("abort", interrupt);
        connection?.closeSync();
        instance?.closeSync();
        await snapshot
          ?.remove()
          .catch((removeError: unknown) =>
            log.warn("[Sync] Could not remove a seed file", { ...logContext, ...describeError(removeError) }),
          );
        for (const path of [`${base}.duckdb.part`, `${base}.duckdb.part.wal`, `${base}.tmp.part`]) {
          await rm(path, { recursive: true, force: true }).catch((removeError: unknown) =>
            log.warn("[Sync] Could not remove a seed file", {
              ...logContext,
              path,
              ...describeError(removeError),
            }),
          );
        }
      }
    },
  };
}

// A binder error means the export no longer has a column the query reads, for example if it moves
// from `nutriments` to the `nutrition` sets the deltas use since schema 1004. A retry will not change
// that, so it becomes a permanent failure.
function seedError(error: unknown): unknown {
  if (error instanceof SyncFailure || !(error instanceof Error)) {
    return error;
  }
  if (error.message.startsWith("Binder Error")) {
    log.error("[Sync] The seed export does not have the expected columns", {
      message: error.message.slice(0, 300),
    });
    return new SyncFailure({ kind: "parse_failure" });
  }
  return error;
}
