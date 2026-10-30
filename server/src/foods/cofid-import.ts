import { normalisers, type Result } from "@macros/shared";
import { log } from "../log.ts";
import type { Executor } from "../repository/index.ts";
import { type MergeOutcome, mergeSyncedFood } from "../repository/synced.ts";

export interface CofidImportCounts {
  read: number;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: number;
  rejections: Record<string, number>;
}

export type CofidImportError = normalisers.CofidHeaderError | { code: "invalid_edition"; message: string };

const HEADER_ROWS = 3;
const BATCH_SIZE = 250;

// Plan step 2.9: a one-off import of the labelling dataset through the synced-food merge, so a rerun
// changes nothing and a newer edition replaces an older one. `rows` is the "Labelling dataset" sheet,
// header rows included. The header is checked before anything is written.
export async function importCofid(
  db: Executor,
  rows: readonly (readonly normalisers.CofidCell[])[],
  edition: string,
  batchSize = BATCH_SIZE,
): Promise<Result<CofidImportCounts, CofidImportError>> {
  if (!/^\d{4}$/.test(edition)) {
    return {
      ok: false,
      error: { code: "invalid_edition", message: `The edition must be a year, not "${edition}".` },
    };
  }
  const header = normalisers.cofidHeader(rows.slice(0, HEADER_ROWS));
  if (!header.ok) return header;
  const normaliser = normalisers.createCofidNormaliser(header.value, edition);
  if (!normaliser.ok) return normaliser;

  const counts: CofidImportCounts = {
    read: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    rejections: {},
  };
  const reject = (reason: string) => {
    counts.rejected += 1;
    counts.rejections[reason] = (counts.rejections[reason] ?? 0) + 1;
  };
  const seen = new Set<string>();
  const foods: normalisers.NormalisedFood[] = [];
  for (const cells of rows.slice(HEADER_ROWS)) {
    if (cells.every((cell) => cell === null || cell === undefined || String(cell).trim() === "")) continue;
    counts.read += 1;
    const row = Object.fromEntries(header.value.map((column, index) => [column, cells[index]]));
    const result = normaliser.value(row);
    if (result.kind === "rejection") {
      reject(result.reason);
    } else if (seen.has(result.source_id)) {
      reject("duplicate_food_code");
    } else {
      seen.add(result.source_id);
      foods.push(result);
    }
  }

  for (let start = 0; start < foods.length; start += batchSize) {
    const batch = foods.slice(start, start + batchSize);
    const outcomes = await db.transaction(async (tx) => {
      const merged: MergeOutcome[] = [];
      for (const food of batch) merged.push((await mergeSyncedFood(tx, food)).outcome);
      return merged;
    });
    for (const outcome of outcomes) counts[outcome] += 1;
  }
  log.info("[Import] CoFID import finished", { edition, ...counts });
  return { ok: true, value: counts };
}

// The edition year from the "Dataset notes" sheet, for example "UK Composition of Foods Labelling
// dataset 2021, H Pinchen, ...".
export function cofidEdition(notes: readonly (readonly normalisers.CofidCell[])[]): string | undefined {
  for (const cells of notes) {
    for (const cell of cells) {
      const match = typeof cell === "string" ? /Labelling dataset (\d{4})\b/i.exec(cell) : null;
      if (match) return match[1];
    }
  }
  return undefined;
}
