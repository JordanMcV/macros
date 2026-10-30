import { createReadStream } from "node:fs";
import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import { normalisers, sync } from "@macros/shared";
import { describeError, log } from "../../log.ts";
import type { Executor } from "../../repository/index.ts";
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
// Real product lines were up to about 1 MB in the October 2026 sample; files decompress about 7 to 1.
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;
export const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024 * 1024;
const SEED_UNIT_PREFIX = "off-seed-";
const IN_SCOPE_COUNTRIES = ["en:united-kingdom", "en:ireland"];

// A line of a delta file that is not JSON. It becomes a reject, so a broken file trips the 5 % rule.
export interface UnparsedLine {
  unparsed: string;
  // The line was longer than the record cap; `unparsed` holds only its start.
  oversized?: boolean;
}

export type OffRecord = normalisers.OffProduct | UnparsedLine;

// The size of each record's line, for the runner's batch byte budget.
const LINE_BYTES = new WeakMap<OffRecord, number>();

// Reads one seed unit's records (plan step 3.7).
export interface SeedReader {
  read(unit: SyncUnit, signal: AbortSignal, db: Executor): AsyncIterable<normalisers.OffProduct>;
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
  maxRecordBytes?: number;
  maxDecompressedBytes?: number;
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
    const text = await readCapped(response, INDEX_MAX_BYTES);
    index = { text, at: deps.now().getTime(), newest: null };
    return index;
  };

  return {
    id: "off",
    normaliserVersion: normalisers.OFF_NORMALISER_VERSION,

    async plan(cursor, signal, known) {
      if (cursor === null) {
        return [];
      }
      const current = await readIndex(signal);
      const planned = sync.planDeltas(current.text, cursor, baseUrl, known?.lastCursor ?? null);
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

    read(unit, signal, db) {
      return isSeedUnit(unit.unitId) ? deps.seed.read(unit, signal, db) : readDelta(deps, unit, signal);
    },

    normalise(raw) {
      if ("unparsed" in raw) {
        const detail = raw.oversized
          ? `The line is longer than ${deps.maxRecordBytes ?? MAX_RECORD_BYTES} bytes`
          : "The line is not a JSON object";
        return normalisers.reject("off", null, "unparseable_record", detail);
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

    rawBytes(raw) {
      return LINE_BYTES.get(raw) ?? 0;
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
      maxDecompressedBytes: deps.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES,
    },
  );
  const maxRecord = deps.maxRecordBytes ?? MAX_RECORD_BYTES;
  const maxDecompressed = deps.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
  const source = createReadStream(file.path, { signal });
  const gunzip = createGunzip();
  // pipeline forwards an error or an abort of either stream to the other, so the loop below sees it.
  pipeline(source, gunzip, () => {});
  try {
    let parts: Buffer[] = [];
    let length = 0;
    let oversized: string | null = null;
    let decompressed = 0;
    const finishLine = (): OffRecord | null => {
      if (oversized !== null) {
        const record = { unparsed: oversized, oversized: true };
        oversized = null;
        return record;
      }
      const bytes = length;
      const line = Buffer.concat(parts, length).toString("utf8");
      parts = [];
      length = 0;
      if (line.trim() === "") {
        return null;
      }
      const record = parseLine(line);
      LINE_BYTES.set(record, bytes);
      return record;
    };
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      decompressed += chunk.length;
      if (decompressed > maxDecompressed) {
        log.error("[Sync] A delta file decompresses past its cap", {
          unit_id: unit.unitId,
          cap: maxDecompressed,
        });
        throw new SyncFailure({ kind: "parse_failure" });
      }
      for (let start = 0; start < chunk.length; ) {
        const newline = chunk.indexOf(0x0a, start);
        const piece = chunk.subarray(start, newline === -1 ? chunk.length : newline);
        if (oversized === null && length + piece.length > maxRecord) {
          oversized = normalisers.sliceWhole(
            Buffer.concat([...parts, piece])
              .subarray(0, UNPARSED_SAMPLE * 4)
              .toString("utf8"),
            UNPARSED_SAMPLE,
          );
          parts = [];
          length = 0;
        } else if (oversized === null) {
          parts.push(piece);
          length += piece.length;
        }
        if (newline === -1) {
          break;
        }
        const record = finishLine();
        if (record) {
          signal.throwIfAborted();
          yield record;
        }
        start = newline + 1;
      }
    }
    const last = finishLine();
    if (last) {
      yield last;
    }
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    source.destroy();
    gunzip.destroy();
    await file
      .remove()
      .catch((error: unknown) =>
        log.warn("[Sync] Could not remove a delta file", { unit_id: unit.unitId, ...describeError(error) }),
      );
  }
}

function parseLine(line: string): OffRecord {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    record = null;
  }
  return record && typeof record === "object" && !Array.isArray(record)
    ? (record as normalisers.OffProduct)
    : { unparsed: normalisers.sliceWhole(line, UNPARSED_SAMPLE) };
}

// Reads a body up to `cap` bytes, and stops reading as soon as it passes the cap.
async function readCapped(response: Response, cap: number): Promise<string> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
    total += next.value.length;
    if (total > cap) {
      await reader?.cancel();
      throw new SyncFailure({ kind: "size_mismatch" });
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
