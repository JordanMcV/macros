import type { Result } from "../result.ts";

// The delta index is https://static.openfoodfacts.org/data/delta/index.txt: one file name per line,
// newest first, named openfoodfacts_products_<from>_<to>.json.gz with Unix seconds. Each file starts
// where the previous one ended. Checked on 2026-10-28.
export const OFF_DELTA_BASE_URL = "https://static.openfoodfacts.org/data/delta/";

const FILE_NAME = /^openfoodfacts_products_(\d{1,12})_(\d{1,12})\.json\.gz$/;

export interface DeltaUnit {
  unit_id: string;
  url: string;
  from: number;
  to: number;
  // The cursor after this unit is applied.
  cursor: string;
}

export interface DeltaGap {
  from: number;
  to: number;
}

export interface DeltaPlan {
  units: DeltaUnit[];
  gaps: DeltaGap[];
  newest_at: number | null;
  ignored: string[];
}

export type DeltaPlanError = { code: "no_cursor" | "invalid_cursor"; message: string };

// Units in order of their time range, without duplicates. Lines that are not delta file names are
// returned in `ignored`, so the caller can log them.
export function parseDeltaIndex(
  text: string,
  baseUrl = OFF_DELTA_BASE_URL,
): { units: DeltaUnit[]; ignored: string[] } {
  const byName = new Map<string, DeltaUnit>();
  const ignored: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const name = line.trim();
    if (name === "") {
      continue;
    }
    const match = FILE_NAME.exec(name);
    const from = Number(match?.[1]);
    const to = Number(match?.[2]);
    if (!match || !(from < to)) {
      ignored.push(name);
      continue;
    }
    byName.set(name, { unit_id: name, url: new URL(name, baseUrl).href, from, to, cursor: String(to) });
  }
  const units = [...byName.values()].sort(
    (a, b) => a.from - b.from || a.to - b.to || a.unit_id.localeCompare(b.unit_id),
  );
  return { units, ignored };
}

// The cursor is the Unix second up to which deltas are applied: the seed boundary at first, then the
// end of the last applied unit. A unit that overlaps the cursor is planned again, which is safe
// because a merge keeps only a newer revision. A gap is time after the cursor that no unit covers;
// it needs a re-seed (SDD 11.5).
// `planned` is the furthest cursor of the units already in the manifest, applied or not. A new unit's
// cursor never falls behind it, so the cursor never moves back as units apply in order.
export function planDeltas(
  index: string,
  cursor: string | null,
  baseUrl = OFF_DELTA_BASE_URL,
  planned: string | null = null,
): Result<DeltaPlan, DeltaPlanError> {
  if (cursor === null) {
    return {
      ok: false,
      error: { code: "no_cursor", message: "Seed Open Food Facts before planning deltas." },
    };
  }
  if (!/^\d{1,12}$/.test(cursor)) {
    return {
      ok: false,
      error: { code: "invalid_cursor", message: `Cursor ${JSON.stringify(cursor)} is not Unix seconds.` },
    };
  }

  const { units: all, ignored } = parseDeltaIndex(index, baseUrl);
  const units: DeltaUnit[] = [];
  const gaps: DeltaGap[] = [];
  let covered = Number(cursor);
  let reached = Math.max(covered, planned !== null && /^\d{1,12}$/.test(planned) ? Number(planned) : 0);
  for (const unit of all.filter((candidate) => candidate.to > Number(cursor))) {
    if (unit.from > covered) {
      gaps.push({ from: covered, to: unit.from });
    }
    covered = Math.max(covered, unit.to);
    // The cursor after a unit is the end of all time covered so far, by this plan or by units already
    // planned, so a range nested in an earlier one never moves it back.
    reached = Math.max(reached, unit.to);
    units.push({ ...unit, cursor: String(reached) });
  }
  const newest_at = all.length === 0 ? null : Math.max(...all.map((unit) => unit.to));
  return { ok: true, value: { units, gaps, newest_at, ignored } };
}
