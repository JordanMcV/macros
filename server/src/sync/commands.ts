import { parseArgs } from "node:util";
import { sync } from "@macros/shared";
import { log } from "../log.ts";
import type { Executor } from "../repository/index.ts";
import { registeredLockKey, SYNC_LOCK_KEYS, tryTransactionLock } from "./connection.ts";
import { type SyncSource, type SyncUnit, syncStoreFor, type UnitStatus } from "./store.ts";

export const MAX_SKIP_REASON_LENGTH = 500;

export interface CommandIo {
  db: Executor;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface SourceStatus {
  source: SyncSource;
  counts: Record<UnitStatus, number>;
  // Units an admin may need to act on: quarantined, running, or pending after a failure.
  attention: SyncUnit[];
  gaps: Array<{ from: string | null; to: string | null; unit_id: string; reason: string | null }>;
  // A source with no cursor has never been seeded, so it cannot be stale yet.
  freshness: "not seeded" | "stale" | "fresh";
}

export type CommandResult = { ok: true; message: string } | { ok: false; message: string };

export async function syncStatus(db: Executor, now: Date): Promise<SourceStatus[]> {
  const store = syncStoreFor(db);
  const statuses: SourceStatus[] = [];
  for (const source of await store.sources()) {
    const units = await store.units(source.source);
    const counts: Record<UnitStatus, number> = {
      pending: 0,
      running: 0,
      applied: 0,
      skipped: 0,
      quarantined: 0,
    };
    for (const unit of units) {
      counts[unit.status] += 1;
    }
    statuses.push({
      source,
      counts,
      attention: units.filter(
        (unit) =>
          unit.status === "quarantined" ||
          unit.status === "running" ||
          (unit.status === "pending" && unit.attempts > 0),
      ),
      gaps: source.openGaps.map((gap) => ({
        ...gap,
        reason: gap.reason ?? units.find((unit) => unit.unitId === gap.unit_id)?.lastError ?? null,
      })),
      freshness:
        source.cursor === null
          ? "not seeded"
          : sync.isStale(source.newestUpstreamAt, now)
            ? "stale"
            : "fresh",
    });
  }
  return statuses;
}

const iso = (date: Date | null) => date?.toISOString() ?? "never";

export function formatStatus(statuses: readonly SourceStatus[], now: Date): string[] {
  if (statuses.length === 0) {
    return ["No sync sources yet. The worker adds each source on its first run."];
  }
  const lines: string[] = [];
  for (const { source, counts, attention, gaps, freshness } of statuses) {
    const breaker =
      source.nextAllowedAt && source.nextAllowedAt > now
        ? `open until ${iso(source.nextAllowedAt)}`
        : source.consecutiveFailures > 0
          ? `closed, ${source.consecutiveFailures} failed attempts in a row`
          : "closed";
    lines.push(
      `${source.source}${source.enabled ? "" : " (disabled)"}`,
      `  cursor: ${source.cursor ?? "none"} (seq ${source.cursorSeq})`,
      `  last success: ${iso(source.lastSuccessAt)}`,
      `  newest upstream: ${iso(source.newestUpstreamAt)}${
        freshness === "not seeded"
          ? " (not seeded)"
          : freshness === "stale"
            ? ` (STALE${source.staleSince ? ` since ${iso(source.staleSince)}` : ""})`
            : ""
      }`,
      `  breaker: ${breaker}`,
      `  units: ${(Object.keys(counts) as UnitStatus[]).map((status) => `${counts[status]} ${status}`).join(", ")}`,
    );
    for (const unit of attention) {
      const next = unit.status === "pending" ? `, next attempt ${iso(unit.nextAllowedAt)}` : "";
      lines.push(
        `  ${unit.status} ${unit.unitId} (seq ${unit.seq}, ${unit.attempts} attempts${next}): ${unit.lastError ?? "no error recorded"}`,
      );
    }
    for (const gap of gaps) {
      lines.push(
        `  open gap ${gap.from && gap.to ? `${gap.from} to ${gap.to}` : "with no time range"} (${gap.unit_id}${gap.reason ? `: ${gap.reason}` : ""})`,
      );
    }
  }
  return lines;
}

// Changes one unit under the source's lock, so it cannot race the worker.
async function withUnit(
  db: Executor,
  source: string,
  unitId: string,
  change: (store: ReturnType<typeof syncStoreFor>, unit: SyncUnit) => Promise<CommandResult>,
): Promise<CommandResult> {
  if (registeredLockKey(source) === undefined) {
    return {
      ok: false,
      message: `${source} is not a sync source. Sources: ${Object.keys(SYNC_LOCK_KEYS).join(", ")}.`,
    };
  }
  return db.transaction(async (tx) => {
    if (!(await tryTransactionLock(tx, source))) {
      return { ok: false, message: `The worker is running ${source} now. Try again in a minute.` };
    }
    const store = syncStoreFor(tx);
    const unit = await store.unit(source, unitId);
    if (!unit) {
      return { ok: false, message: `${source} has no unit ${unitId}.` };
    }
    return change(store, unit);
  });
}

// Gives a quarantined or backed-off unit a fresh set of attempts on the next tick. An open source
// breaker closes too, since the admin asked for an attempt now.
export async function retryUnit(db: Executor, source: string, unitId: string): Promise<CommandResult> {
  return withUnit(db, source, unitId, async (store, unit) => {
    if (unit.status !== "quarantined" && unit.status !== "pending") {
      return {
        ok: false,
        message: `${unitId} is ${unit.status}; only a quarantined or pending unit can be retried.`,
      };
    }
    await store.setStatus(unit, "pending", { attempts: 0, nextAllowedAt: null, lastError: null });
    await store.setBreaker(source, { consecutiveFailures: 0, nextAllowedAt: null });
    log.info("[Sync] Admin retried a unit", { source, unit_id: unitId, previous_status: unit.status });
    return { ok: true, message: `${source} ${unitId} will run on the next tick.` };
  });
}

// Lets the cursor pass a unit that cannot be applied. It becomes an open gap, with its time range when
// it has one and the reason, that only a re-seed closes (SDD 11.4).
export async function skipUnit(
  db: Executor,
  source: string,
  unitId: string,
  reason: string,
): Promise<CommandResult> {
  return withUnit(db, source, unitId, async (store, unit) => {
    if (unit.status !== "quarantined" && unit.status !== "pending") {
      return {
        ok: false,
        message: `${unitId} is ${unit.status}; only a quarantined or pending unit can be skipped.`,
      };
    }
    const updated = await store.finish(unit, "skipped", { lastError: `Skipped: ${reason}` });
    log.info("[Sync] Admin skipped a unit", { source, unit_id: unitId, reason, cursor: updated.cursor });
    const gap =
      unit.rangeFrom && unit.rangeTo
        ? `Open gap ${unit.rangeFrom.toISOString()} to ${unit.rangeTo.toISOString()} recorded; a re-seed closes it.`
        : "Open gap with no time range recorded; a re-seed closes it.";
    return { ok: true, message: `${source} ${unitId} skipped. ${gap} Cursor: ${updated.cursor ?? "none"}.` };
  });
}

const SYNC_USAGE = [
  "usage: macros sync status",
  "       macros sync retry <source> <unit>",
  '       macros sync skip <source> <unit> --reason "<why>"',
];

// `macros sync ...`. Returns the exit code: 0 done, 1 refused, 64 usage.
export async function syncCommand(args: readonly string[], io: CommandIo): Promise<number> {
  let parsed: ReturnType<typeof parseSyncArgs>;
  try {
    parsed = parseSyncArgs(args);
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return usage(io);
  }
  const [command, source, unitId, ...rest] = parsed.positionals;
  if (command === "status" && !source) {
    const now = io.now();
    for (const line of formatStatus(await syncStatus(io.db, now), now)) {
      io.out(line);
    }
    return 0;
  }
  if ((command !== "retry" && command !== "skip") || !source || !unitId || rest.length > 0) {
    return usage(io);
  }
  if (command === "retry") {
    if (parsed.values.reason !== undefined) {
      return usage(io);
    }
    return report(io, await retryUnit(io.db, source, unitId));
  }
  const reason = parsed.values.reason?.trim();
  if (!reason || reason.length > MAX_SKIP_REASON_LENGTH) {
    io.err(`skip needs --reason, up to ${MAX_SKIP_REASON_LENGTH} characters.`);
    return usage(io);
  }
  return report(io, await skipUnit(io.db, source, unitId, reason));
}

function parseSyncArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { reason: { type: "string" } },
  });
}

function usage(io: CommandIo): number {
  for (const line of SYNC_USAGE) {
    io.err(line);
  }
  return 64;
}

function report(io: CommandIo, result: CommandResult): number {
  if (result.ok) {
    io.out(result.message);
    return 0;
  }
  io.err(result.message);
  return 1;
}

// `macros reseed off`. The seed needs the OFF seed adapter (plan step 3.7), so for now it only says
// so. Exit code 69 is EX_UNAVAILABLE.
export function reseedCommand(args: readonly string[], io: Pick<CommandIo, "err">): number {
  if (args.length !== 1 || args[0] !== "off") {
    io.err("usage: macros reseed off");
    return 64;
  }
  io.err(
    "macros reseed off is not available yet: it needs the Open Food Facts seed adapter (plan step 3.7). Open gaps stay open until then.",
  );
  return 69;
}
