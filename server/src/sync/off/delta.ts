import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { normalisers, sync } from "@macros/shared";
import { describeError, log } from "../../log.ts";
import { DELTA_DOWNLOAD_LIMITS, type DownloadLimits, downloadToTemp } from "../download.ts";
import { httpFailure, SyncFailure } from "../failures.ts";
import type { SourceAdapter } from "../runner.ts";
import type { GapSpec, SyncUnit, UnitSpec } from "../store.ts";

export const OFF_DELTA_INDEX_URL = `${sync.OFF_DELTA_BASE_URL}index.txt`;
// Deltas appear once a day, so one index read an hour is plenty.
export const INDEX_TTL_MS = 60 * 60 * 1000;
const INDEX_DEADLINE_MS = 30_000;
const INDEX_MAX_BYTES = 1_000_000;
const UNPARSED_SAMPLE = 500;
const SEED_UNIT_PREFIX = "off-seed-";
const IN_SCOPE_COUNTRIES = ["en:united-kingdom", "en:ireland"];

// A line of a delta file that is not JSON. It becomes a reject, so a broken file trips the 5 % rule.
export interface UnparsedLine {
  unparsed: string;
}

export type OffRecord = normalisers.OffProduct | UnparsedLine;

// Reads one seed unit's records (plan step 3.7).
export interface SeedReader {
  read(unit: SyncUnit, signal: AbortSignal): AsyncIterable<normalisers.OffProduct>;
}

export interface OffAdapterDeps {
  fetch: typeof fetch;
  userAgent: string;
  tempDir: string;
  now: () => Date;
  seed: SeedReader;
  indexUrl?: string;
  baseUrl?: string;
  limits?: DownloadLimits;
}

export const isSeedUnit = (unitId: string) => unitId.startsWith(SEED_UNIT_PREFIX);
export const seedUnitId = (revision: string) => `${SEED_UNIT_PREFIX}${revision}`;

// The Open Food Facts source (SDD 11.2): the seed, then the daily deltas. Ordering: deltas by the
// time range in their file names. Revision: last_modified_t plus rev. Deletions: deltas carry none,
// so release 1 retires nothing. Retention: the index keeps about 14 days of files; time it no longer
// covers becomes an open gap that only a re-seed closes. The source is seeded by
// `macros reseed off`; until then planning finds nothing.
export function offAdapter(deps: OffAdapterDeps): SourceAdapter<OffRecord> {
  const indexUrl = deps.indexUrl ?? OFF_DELTA_INDEX_URL;
  const baseUrl = deps.baseUrl ?? sync.OFF_DELTA_BASE_URL;
  let index: { text: string; at: number; newest: Date | null } | null = null;

  const readIndex = async (signal: AbortSignal) => {
    if (index && deps.now().getTime() - index.at < INDEX_TTL_MS) {
      return index;
    }
    const response = await deps.fetch(indexUrl, {
      headers: { "User-Agent": deps.userAgent },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(INDEX_DEADLINE_MS)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw httpFailure(response);
    }
    const text = await response.text();
    if (text.length > INDEX_MAX_BYTES) {
      throw new SyncFailure({ kind: "size_mismatch" });
    }
    index = { text, at: deps.now().getTime(), newest: null };
    return index;
  };

  return {
    id: "off",
    normaliserVersion: normalisers.OFF_NORMALISER_VERSION,

    async plan(cursor, signal) {
      if (cursor === null) {
        return [];
      }
      const current = await readIndex(signal);
      const planned = sync.planDeltas(current.text, cursor, baseUrl);
      if (!planned.ok) {
        throw new Error(planned.error.message);
      }
      if (planned.value.ignored.length > 0) {
        log.warn("[Sync] Ignored lines in the OFF delta index", { lines: planned.value.ignored.slice(0, 5) });
      }
      current.newest = planned.value.newest_at === null ? null : new Date(planned.value.newest_at * 1000);
      const units: UnitSpec[] = planned.value.units.map((unit) => ({
        unit_id: unit.unit_id,
        cursor: unit.cursor,
        url: unit.url,
        range_from: new Date(unit.from * 1000),
        range_to: new Date(unit.to * 1000),
      }));
      const gaps: GapSpec[] = planned.value.gaps.map((gap) => ({
        from: new Date(gap.from * 1000),
        to: new Date(gap.to * 1000),
      }));
      return { units, gaps };
    },

    read(unit, signal) {
      return isSeedUnit(unit.unitId) ? deps.seed.read(unit, signal) : readDelta(deps, unit, signal);
    },

    normalise(raw) {
      if ("unparsed" in raw) {
        return normalisers.reject("off", null, "unparseable_record", "The line is not a JSON object");
      }
      return normalisers.normaliseOff(raw);
    },

    async upstreamFreshness() {
      return index?.newest ?? null;
    },

    scope(raw) {
      if ("unparsed" in raw) {
        return { source: "off", sourceId: null, inScope: true };
      }
      const code = typeof raw.code === "string" ? raw.code.trim() : null;
      const tags = Array.isArray(raw.countries_tags) ? raw.countries_tags : [];
      return {
        source: "off",
        sourceId: code,
        inScope: tags.some((tag) => IN_SCOPE_COUNTRIES.includes(tag)),
      };
    },

    snapshotAt(unit) {
      return isSeedUnit(unit.unitId) ? unit.rangeTo : null;
    },
  };
}

// One JSON product per line. The file is downloaded and verified first, so a reader never sees a
// partial file; it is removed when the reader finishes or stops.
async function* readDelta(
  deps: OffAdapterDeps,
  unit: SyncUnit,
  signal: AbortSignal,
): AsyncIterable<OffRecord> {
  if (!unit.url) {
    throw new SyncFailure({ kind: "parse_failure" });
  }
  const file = await downloadToTemp(
    { fetch: deps.fetch, tempDir: deps.tempDir, userAgent: deps.userAgent },
    {
      url: unit.url,
      name: unit.unitId,
      signal,
      limits: deps.limits ?? DELTA_DOWNLOAD_LIMITS,
      expectedSize: unit.size,
      gzip: true,
    },
  );
  try {
    const lines = createInterface({
      input: createReadStream(file.path, { signal }).pipe(createGunzip()),
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    for await (const line of lines) {
      if (line.trim() === "") {
        continue;
      }
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        record = null;
      }
      yield record && typeof record === "object" && !Array.isArray(record)
        ? (record as normalisers.OffProduct)
        : { unparsed: line.slice(0, UNPARSED_SAMPLE) };
    }
  } finally {
    await file
      .remove()
      .catch((error: unknown) =>
        log.warn("[Sync] Could not remove a delta file", { unit_id: unit.unitId, ...describeError(error) }),
      );
  }
}
