import type { Result } from "@macros/shared";

export const FRESHNESS_LIMIT_MS = 72 * 60 * 60 * 1000;
export const SEED_OVERLAP_MS = 48 * 60 * 60 * 1000;

// Alerts when the newest upstream publication is older than 72 hours. No known publication also
// alerts, because nothing shows the source is current.
export function isStale(newestUpstreamAt: Date | null, now: Date): boolean {
  return newestUpstreamAt === null || now.getTime() - newestUpstreamAt.getTime() > FRESHNESS_LIMIT_MS;
}

export type SeedError =
  | { code: "no_deltas"; message: string }
  | { code: "snapshot_too_old"; message: string };

// After a seed, the delta cursor starts 48 hours before the snapshot export, and the overlap is safe
// because a merge keeps only a newer revision (SDD 11.3). A snapshot older than the oldest delta
// leaves a gap that no delta can close, so the seed fails.
export function seedDeltaStart(
  snapshotExportedAt: Date,
  oldestDeltaFrom: Date | null,
): Result<Date, SeedError> {
  if (oldestDeltaFrom === null) {
    return {
      ok: false,
      error: {
        code: "no_deltas",
        message: "The delta index lists no files, so the seed cannot be joined to deltas.",
      },
    };
  }
  if (snapshotExportedAt.getTime() < oldestDeltaFrom.getTime()) {
    return {
      ok: false,
      error: {
        code: "snapshot_too_old",
        message: `The snapshot (${snapshotExportedAt.toISOString()}) is older than the oldest delta (${oldestDeltaFrom.toISOString()}). Use a newer snapshot.`,
      },
    };
  }
  return { ok: true, value: new Date(snapshotExportedAt.getTime() - SEED_OVERLAP_MS) };
}
