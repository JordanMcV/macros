import { normalisers, type Result } from "@macros/shared";
import { and, eq } from "drizzle-orm";
import { foods } from "../db/schema.ts";
import { log } from "../log.ts";
import type { Executor } from "../repository/index.ts";
import { type MergeOutcome, mergeSyncedFood } from "../repository/synced.ts";

export interface CofidImportCounts {
  read: number;
  inserted: number;
  updated: number;
  unchanged: number;
}

export interface RefusedRow {
  // The sheet row, 1-based, as a spreadsheet shows it.
  row: number;
  code: string | null;
  reason: string;
  detail: string;
}

export type CofidImportError =
  | normalisers.CofidHeaderError
  | { code: "no_rows"; message: string }
  | { code: "rejected_rows"; total: number; rows: RefusedRow[]; message: string };

const HEADER_ROWS = 3;
const MAX_LISTED = 20;

type Merge = (executor: Executor, food: normalisers.NormalisedFood) => Promise<{ outcome: MergeOutcome }>;

// Plan step 2.9: a one-off import of the labelling dataset through the synced-food merge, so a rerun
// changes nothing and a newer edition replaces an older one. `rows` is the "Labelling dataset" sheet,
// header rows included. Every row must be valid before anything is written, and the writes run in one
// transaction, so the import stores the whole file or nothing.
export async function importCofid(
  db: Executor,
  rows: readonly (readonly normalisers.CofidCell[])[],
  edition: string,
  merge: Merge = mergeSyncedFood,
): Promise<Result<CofidImportCounts, CofidImportError>> {
  const header = normalisers.cofidHeader(rows.slice(0, HEADER_ROWS));
  if (!header.ok) return header;
  const normaliser = normalisers.createCofidNormaliser(header.value, edition);
  if (!normaliser.ok) return normaliser;

  const refused: RefusedRow[] = [];
  const seen = new Set<string>();
  const valid: normalisers.NormalisedFood[] = [];
  for (const [index, cells] of rows.slice(HEADER_ROWS).entries()) {
    if (cells.every((cell) => cell === null || cell === undefined || String(cell).trim() === "")) continue;
    const row = index + HEADER_ROWS + 1;
    const result = normaliser.value(
      Object.fromEntries(header.value.map((column, at) => [column, cells[at]])),
    );
    if (result.kind === "rejection") {
      refused.push({ row, code: result.source_id, reason: result.reason, detail: result.detail });
    } else if (seen.has(result.source_id)) {
      refused.push({
        row,
        code: result.source_id,
        reason: "duplicate_food_code",
        detail: "Food Code repeats an earlier row",
      });
    } else {
      seen.add(result.source_id);
      valid.push(result);
    }
  }
  if (refused.length > 0) {
    return {
      ok: false,
      error: {
        code: "rejected_rows",
        total: refused.length,
        rows: refused.slice(0, MAX_LISTED),
        message: `${refused.length} rows are not valid, so nothing was imported.`,
      },
    };
  }
  if (valid.length === 0) {
    return {
      ok: false,
      error: { code: "no_rows", message: "The sheet has no data rows, so nothing was imported." },
    };
  }

  // Only new or newer foods go to the merge. Its upsert locks every row it meets, even one it leaves
  // alone, until the transaction ends, and diary writes lock foods FOR SHARE; so a rerun writes and
  // locks nothing. The merge applies the same rule again, so a concurrent change stays safe.
  const stored = new Map(
    (
      await db
        .select({
          sourceId: foods.sourceId,
          revision: foods.sourceRevision,
          version: foods.normaliserVersion,
        })
        .from(foods)
        .where(and(eq(foods.source, "cofid"), eq(foods.kind, "synced")))
    ).map((row) => [row.sourceId, row]),
  );
  const changed = valid.filter((food) => {
    const current = stored.get(food.source_id);
    return (
      !current?.revision ||
      current.revision < food.source_revision ||
      (current.revision === food.source_revision && (current.version ?? 0) < food.normaliser_version)
    );
  });

  const counts: CofidImportCounts = {
    read: valid.length,
    inserted: 0,
    updated: 0,
    unchanged: valid.length - changed.length,
  };
  if (changed.length > 0) {
    const outcomes = await db.transaction(async (tx) => {
      const merged: MergeOutcome[] = [];
      for (const food of changed) merged.push((await merge(tx, food)).outcome);
      return merged;
    });
    for (const outcome of outcomes) counts[outcome] += 1;
  }
  log.info("[Import] CoFID import finished", { edition, ...counts });
  return { ok: true, value: counts };
}
