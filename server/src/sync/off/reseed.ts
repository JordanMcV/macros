import { parseArgs } from "node:util";
import { sync } from "@macros/shared";
import { log } from "../../log.ts";
import type { Executor } from "../../repository/index.ts";
import { tryTransactionLock } from "../connection.ts";
import { syncStoreFor } from "../store.ts";
import { isSeedUnit, OFF_DELTA_INDEX_URL, seedUnitId } from "./delta.ts";
import { OFF_SEED_DATASET, OFF_SEED_FILE, seedParquetUrl } from "./seed.ts";

export const HF_API = "https://huggingface.co/api/datasets/";
const DEADLINE_MS = 30_000;
const REVISION = /^[0-9a-f]{40}$/;

export interface ReseedIo {
  db: Executor;
  fetch: typeof fetch;
  userAgent: string;
  out: (line: string) => void;
  err: (line: string) => void;
  hfApi?: string;
  indexUrl?: string;
}

const USAGE = "usage: macros reseed off [--revision <40-character commit id>]";

// `macros reseed off`: pins one revision of the Hugging Face export (the one given, or the newest)
// and queues it as a seed unit, which the worker reads on its next tick (SDD 11.3). The snapshot
// time is the time of the commit that last changed food.parquet; deltas resume 48 hours before it. A snapshot older than the
// oldest delta in the index leaves time no delta covers, so it is refused. A non-terminal seed must be
// retried or skipped first. Returns the exit code.
export async function reseedCommand(args: readonly string[], io: ReseedIo): Promise<number> {
  let parsed: ReturnType<typeof parseReseedArgs>;
  try {
    parsed = parseReseedArgs(args);
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.err(USAGE);
    return 64;
  }
  const [source, ...rest] = parsed.positionals;
  const wanted = parsed.values.revision ?? "main";
  if (source !== "off" || rest.length > 0 || (wanted !== "main" && !REVISION.test(wanted))) {
    io.err(USAGE);
    return 64;
  }

  const headers = { "User-Agent": io.userAgent, Accept: "application/json" };
  const get = async (url: string) => {
    const response = await io.fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${url} answered HTTP ${response.status}`);
    }
    return response;
  };
  let revision: string;
  let snapshotAt: Date;
  let index: string;
  try {
    const info = (await (
      await get(`${io.hfApi ?? HF_API}${OFF_SEED_DATASET}/revision/${wanted}`)
    ).json()) as { sha?: unknown };
    if (typeof info.sha !== "string" || !REVISION.test(info.sha)) {
      io.err(`Hugging Face did not describe a revision of ${OFF_SEED_DATASET}.`);
      return 1;
    }
    // The snapshot time is the last commit of food.parquet itself: a later commit may change only the
    // other exports.
    const tree = (await (
      await get(`${io.hfApi ?? HF_API}${OFF_SEED_DATASET}/tree/${info.sha}?expand=true`)
    ).json()) as Array<{ path?: unknown; lastCommit?: { date?: unknown } }>;
    const file = Array.isArray(tree) ? tree.find((entry) => entry.path === OFF_SEED_FILE) : undefined;
    snapshotAt = new Date(typeof file?.lastCommit?.date === "string" ? file.lastCommit.date : Number.NaN);
    if (Number.isNaN(snapshotAt.getTime())) {
      io.err(`Revision ${info.sha} of ${OFF_SEED_DATASET} has no ${OFF_SEED_FILE}.`);
      return 1;
    }
    revision = info.sha;
    index = await (await get(io.indexUrl ?? OFF_DELTA_INDEX_URL)).text();
  } catch (error) {
    io.err(
      `Could not reach Hugging Face or Open Food Facts: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }

  const starts = sync.parseDeltaIndex(index).units.map((unit) => unit.from);
  const oldest = starts.length === 0 ? null : new Date(Math.min(...starts) * 1000);
  const start = sync.seedDeltaStart(snapshotAt, oldest);
  if (!start.ok) {
    io.err(start.error.message);
    return 1;
  }
  // Deltas resume 48 hours before the snapshot, but never before the oldest delta: the snapshot covers
  // that time, so it is no gap.
  const resumeAt = Math.floor(Math.max(start.value.getTime(), oldest?.getTime() ?? 0) / 1000);

  const unitId = seedUnitId(revision);
  return io.db.transaction(async (tx) => {
    if (!(await tryTransactionLock(tx, "off"))) {
      io.err("The worker is running off now. Try again in a minute.");
      return 1;
    }
    const store = syncStoreFor(tx);
    await store.ensureSource("off");
    const units = await store.units("off");
    const waiting = units.find(
      (unit) => isSeedUnit(unit.unitId) && !["applied", "skipped"].includes(unit.status),
    );
    if (waiting) {
      io.err(
        `Seed ${waiting.unitId} is ${waiting.status}. Retry it with macros sync retry off ${waiting.unitId}, or skip it with macros sync skip.`,
      );
      return 1;
    }
    if (units.some((unit) => unit.unitId === unitId)) {
      io.err(`off was already seeded from revision ${revision}.`);
      return 1;
    }
    // Every unit already in the manifest runs before the seed, so the time they cover stays covered:
    // the seed never sets the cursor back behind them. Deltas newer than the snapshot win the merge.
    const established = Math.max(0, ...units.map((unit) => Number(unit.cursor)).filter(Number.isSafeInteger));
    const cursorAt = Math.max(resumeAt, established);
    await store.plan("off", [
      {
        unit_id: unitId,
        cursor: String(cursorAt),
        url: seedParquetUrl(revision),
        range_to: snapshotAt,
      },
    ]);
    log.info("[Sync] Seed queued", { unit_id: unitId, snapshot_at: snapshotAt.toISOString() });
    io.out(
      `Queued ${unitId}, a snapshot of ${snapshotAt.toISOString()}. The worker reads it on its next tick; deltas resume from ${new Date(cursorAt * 1000).toISOString()}.`,
    );
    return 0;
  });
}

function parseReseedArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { revision: { type: "string" } },
  });
}
