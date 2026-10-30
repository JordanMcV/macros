import { randomUUID } from "node:crypto";
import { mkdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { normalisers } from "@macros/shared";
import { and, eq, isNotNull } from "drizzle-orm";
import { foods } from "../../db/schema.ts";
import { describeError, log } from "../../log.ts";
import type { Executor } from "../../repository/index.ts";
import { SyncFailure } from "../failures.ts";
import type { SyncUnit } from "../store.ts";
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
  // Where httpfs was installed when the image was built. Nothing is installed at run time.
  extensionDirectory?: string;
  memoryLimit?: string;
  threads?: number;
  totalMs?: number;
  checks?: SeedChecks;
  // The Parquet file to read; the unit's URL unless a test gives a local file.
  location?: (unit: SyncUnit) => string;
  // Free bytes on the staging path; statfs unless a test says otherwise.
  freeBytes?: (path: string) => Promise<number>;
  // The OFF codes already stored; read from the run's connection unless a test says otherwise.
  storedCodes?: (db: Executor) => Promise<string[]>;
  minFreeBytes?: number;
  maxSpill?: string;
}

// The local database holds the filtered rows (well under 1 GB for about 250,000 products), and DuckDB
// may spill up to SEED_MAX_SPILL while sorting. The reserve keeps the rest of the host's disk usable.
export const SEED_MIN_FREE_BYTES = 10 * 1024 ** 3;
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

// Reads one pinned revision of the Hugging Face Parquet export with DuckDB (SDD 11.3). DuckDB reads
// only the columns it needs, with range requests, filters to UK and Irish products into an
// attempt-specific local database, runs the pre-merge checks there, and only then streams the rows.
// A retry starts again from the same revision, which the unit names.
export function duckdbSeedReader(deps: DuckSeedDeps): SeedReader {
  return {
    async *read(unit, signal, db) {
      if (!unit.url || !unit.rangeTo) {
        throw new SyncFailure({ kind: "parse_failure" });
      }
      const location = deps.location?.(unit) ?? unit.url;
      const base = join(deps.tempDir, `${unit.unitId}.${randomUUID()}`);
      await mkdir(deps.tempDir, { recursive: true });
      const minFree = deps.minFreeBytes ?? SEED_MIN_FREE_BYTES;
      const free = await (deps.freeBytes ?? statfsFree)(deps.tempDir);
      if (free < minFree) {
        throw new SyncFailure({
          kind: "seed_check",
          problems: [
            `${(free / 1024 ** 3).toFixed(1)} GiB free in ${deps.tempDir}, under the ${Math.round(minFree / 1024 ** 3)} GiB the seed needs`,
          ],
        });
      }
      const limit = AbortSignal.any([signal, AbortSignal.timeout(deps.totalMs ?? SEED_TOTAL_MS)]);
      let instance: DuckDBInstance | null = null;
      let connection: DuckDBConnection | null = null;
      const interrupt = () => connection?.interrupt();
      limit.addEventListener("abort", interrupt, { once: true });
      const logContext = { unit_id: unit.unitId };
      try {
        instance = await DuckDBInstance.create(`${base}.duckdb.part`, {
          memory_limit: deps.memoryLimit ?? "256MB",
          threads: String(deps.threads ?? 1),
          temp_directory: `${base}.tmp.part`,
          preserve_insertion_order: "false",
          autoinstall_known_extensions: "false",
          // Only the httpfs the image installed loads, and only when this code asks for it.
          autoload_known_extensions: "false",
          max_temp_directory_size: deps.maxSpill ?? SEED_MAX_SPILL,
          ...(deps.extensionDirectory ? { extension_directory: deps.extensionDirectory } : {}),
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
        if (/^https?:/.test(location)) {
          await connection.run("LOAD httpfs");
        }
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
          FROM read_parquet(${quote(location)})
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
        log.info("[Sync] Seed checks", { ...logContext, ...seedStats, problems });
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

// httpfs reports an HTTP failure only in its message. A client error other than 429 will not change
// on a retry (for example a revision Hugging Face no longer keeps), so it becomes a permanent failure.
// So does a binder error: the export no longer has a column the query reads, for example if it moves
// from `nutriments` to the `nutrition` sets the deltas use since schema 1004.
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
  const status = /HTTP Error[^\n]*?\b([45]\d\d)\b/.exec(error.message)?.[1];
  return status ? new SyncFailure({ kind: "http", status: Number(status), retry_after: null }) : error;
}
