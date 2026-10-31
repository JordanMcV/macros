import { type normalisers, sync } from "@macros/shared";
import { and, eq, inArray } from "drizzle-orm";
import { foods } from "../db/schema.ts";
import { describeError, log } from "../log.ts";
import type { Executor } from "../repository/index.ts";
import { mergeSyncedFood } from "../repository/synced.ts";
import type { Alerter } from "./alerts.ts";
import type { SyncConnection } from "./connection.ts";
import { failureFromError, isConnectionLoss, SyncFailure } from "./failures.ts";
import {
  type GapSpec,
  PlanConflict,
  type PlanResult,
  type SyncSource,
  type SyncStore,
  type SyncUnit,
  syncStoreFor,
  type UnitCounts,
  type UnitSpec,
} from "./store.ts";
import type { SourceRunner } from "./tick.ts";

export const BATCH_SIZE = 1_000;
// A batch also ends when its raw records reach this size, so a run of very large records cannot hold
// close to BATCH_SIZE times the record cap in memory (the worker has 768 MB).
export const BATCH_BYTES = 64 * 1024 * 1024;

// The adapter contract (SDD 11.2). plan must be deterministic and return units in source order; read
// streams one unit's raw records and restarts from the unit's start; normalise is pure.
// upstreamFreshness runs after every successful plan, so it should answer from what plan already
// fetched rather than make another request.
export interface SourceAdapter<Raw> {
  id: string;
  normaliserVersion: number;
  // New units after the cursor, and time after the cursor that no unit covers (an open gap).
  // `known.lastCursor` is the cursor of the last unit already in the manifest, applied or not.
  plan(
    cursor: string | null,
    signal: AbortSignal,
    known?: { lastCursor: string | null },
  ): Promise<UnitSpec[] | { units: UnitSpec[]; gaps: GapSpec[] }>;
  // `db` is the run's pinned connection, for an adapter that must read what is stored.
  read(unit: SyncUnit, signal: AbortSignal, db: Executor): AsyncIterable<Raw>;
  normalise(raw: Raw): normalisers.NormaliseResult;
  upstreamFreshness(signal: AbortSignal): Promise<Date | null>;
  // Names a record and says whether it is in the source's scope. A record out of scope only updates a
  // food already stored: it is never inserted, and its rejection is not recorded. Without this hook
  // every record is in scope.
  scope?(raw: Raw): { source: normalisers.SourceId; sourceId: string | null; inScope: boolean };
  // The snapshot time of a unit that is a full snapshot. Applying it closes the open gaps that end
  // before that time.
  snapshotAt?(unit: SyncUnit): Date | null;
  // The size of a raw record as read, for the batch byte budget. Without it only BATCH_SIZE applies.
  rawBytes?(raw: Raw): number;
}

// The connection went away mid-unit. Nothing more is written on it; the unit stays running and the
// next tick resets it to pending and runs it from the start (SDD 11.4).
export class ConnectionLost extends Error {}

export interface RunnerDeps {
  now: () => Date;
  random: () => number;
  alerter: Alerter;
}

// How one unit attempt ended. A stop is not an attempt, so it does not count for the breaker.
type UnitOutcome = { kind: "applied" } | { kind: "failed"; lastError: string } | { kind: "stopped" };

// One source's turn in a tick: plan, then apply head units in order until the manifest is done, the
// head must wait, a unit fails, or the worker is stopping. While the source breaker is open the
// source is left alone; the first run after it is the probe (SDD 11.5).
export function sourceRunner<Raw>(adapter: SourceAdapter<Raw>, deps: RunnerDeps): SourceRunner {
  return {
    source: adapter.id,
    async run(connection, stopping) {
      const store = syncStoreFor(connection.db);
      const logContext = { source: adapter.id };
      let source = await store.ensureSource(adapter.id);
      if (!source.enabled) {
        return;
      }
      // Staleness is judged on every tick: from the stored time while the breaker is open or planning
      // fails, otherwise after the freshness check, so a stale stored time never alerts while the
      // source reports a newer one.
      if (source.nextAllowedAt && source.nextAllowedAt > deps.now()) {
        await settleStaleness(connection, deps, source);
        log.info("[Sync] Source breaker is open", {
          ...logContext,
          next_allowed_at: source.nextAllowedAt.toISOString(),
        });
        return;
      }

      const planFailed = async (detail: string, error: unknown) => {
        log.warn("[Sync] Planning failed", { ...logContext, detail, ...describeError(error) });
        await settleStaleness(connection, deps, source);
        const counted = await store.countAttempt(adapter.id, false, deps.now());
        await alertIfOpened(deps, counted, `Planning: ${detail}`);
      };
      let specs: UnitSpec[];
      let uncovered: GapSpec[];
      try {
        const listed = await adapter.plan(source.cursor, connection.signal, {
          lastCursor: (await store.lastUnit(adapter.id))?.cursor ?? null,
        });
        specs = Array.isArray(listed) ? listed : listed.units;
        uncovered = Array.isArray(listed) ? [] : listed.gaps;
      } catch (error) {
        if (connection.signal.aborted) {
          throw new ConnectionLost("The pinned connection was lost while planning", { cause: error });
        }
        await planFailed(failureFromError(error).kind, error);
        return;
      }
      let planned: PlanResult;
      try {
        planned = await store.plan(adapter.id, specs, uncovered, await repairedUntil(store, adapter));
      } catch (error) {
        if (!(error instanceof PlanConflict)) {
          throw databaseError(connection, error);
        }
        await planFailed("conflicting unit specs", error);
        return;
      }
      if (planned.added > 0) {
        log.info("[Sync] Planned new units", { ...logContext, units: planned.added });
      }
      for (const gap of [...planned.late, ...planned.gaps]) {
        log.error("[Sync] Recorded an open gap", {
          ...logContext,
          unit_id: gap.unit_id,
          from: gap.from,
          to: gap.to,
        });
        await deps.alerter.send({
          kind: "open_gap",
          source: adapter.id,
          unit_id: gap.unit_id,
          from: gap.from,
          to: gap.to,
          detail: gap.reason ?? "not applied",
        });
      }
      source = await updateFreshness(connection, adapter, deps, source);

      while (!stopping.aborted) {
        const head = await store.head(adapter.id);
        const decision = sync.selectHead(
          head ? [{ seq: head.seq, status: head.status, next_allowed_at: head.nextAllowedAt }] : [],
          deps.now(),
        );
        if (decision.action === "idle" || !head) {
          // A successful plan with nothing left to do is a successful attempt, so a probe that finds no
          // new units closes the breaker.
          await store.countAttempt(adapter.id, true, deps.now());
          return;
        }
        if (decision.action === "wait") {
          log.info("[Sync] Head unit is waiting", {
            ...logContext,
            unit_id: head.unitId,
            reason: decision.reason,
          });
          return;
        }
        if (decision.reset_from_running) {
          log.warn("[Sync] Resetting an abandoned running unit", { ...logContext, unit_id: head.unitId });
          await store.setStatus(head, "pending");
        }
        const outcome = await runUnit(connection, adapter, head, deps, stopping);
        if (outcome.kind !== "applied") {
          return;
        }
      }
    },
  };
}

// The latest snapshot time among the applied units, for a source with snapshots.
async function repairedUntil<Raw>(store: SyncStore, adapter: SourceAdapter<Raw>): Promise<Date | null> {
  if (!adapter.snapshotAt) {
    return null;
  }
  let latest: Date | null = null;
  for (const unit of await store.units(adapter.id)) {
    const at = unit.status === "applied" ? adapter.snapshotAt(unit) : null;
    if (at && (!latest || at > latest)) {
      latest = at;
    }
  }
  return latest;
}

// A database error on the pinned connection: a lost session becomes ConnectionLost, anything else is
// passed on as it is.
function databaseError(connection: SyncConnection, error: unknown): unknown {
  if (error instanceof SyncFailure) {
    return error;
  }
  if (connection.signal.aborted || isConnectionLoss(error)) {
    return new ConnectionLost("The pinned connection was lost", { cause: error });
  }
  return error;
}

// Starts or ends a stale period from the stored newest_upstream_at, with one alert per period. A source
// that was never seeded (no cursor) is not stale yet: nothing has been applied to fall behind.
async function settleStaleness(
  connection: SyncConnection,
  deps: RunnerDeps,
  source: SyncSource,
): Promise<SyncSource> {
  const now = deps.now();
  const stale = source.cursor !== null && sync.isStale(source.newestUpstreamAt, now);
  if (stale === (source.staleSince !== null)) {
    return source;
  }
  const staleSince = stale ? now : null;
  await syncStoreFor(connection.db).setFreshness(source.source, {
    newestUpstreamAt: source.newestUpstreamAt,
    staleSince,
  });
  const logContext = {
    source: source.source,
    newest_upstream_at: source.newestUpstreamAt?.toISOString() ?? null,
  };
  if (stale) {
    log.error("[Sync] Source is stale", logContext);
    await deps.alerter.send({
      kind: "source_stale",
      source: source.source,
      newest_upstream_at: source.newestUpstreamAt?.toISOString() ?? null,
    });
  } else {
    log.info("[Sync] Source is fresh again", logContext);
  }
  return { ...source, staleSince };
}

// Stores the newest publication time the source reports, which never moves back, then settles the
// stale period (SDD 11.5). A failed check keeps the stored time, so a source that stops answering it
// still goes stale.
async function updateFreshness<Raw>(
  connection: SyncConnection,
  adapter: SourceAdapter<Raw>,
  deps: RunnerDeps,
  source: SyncSource,
): Promise<SyncSource> {
  let reported: Date | null = null;
  try {
    reported = await adapter.upstreamFreshness(connection.signal);
  } catch (error) {
    if (connection.signal.aborted) {
      throw new ConnectionLost("The pinned connection was lost while checking freshness", { cause: error });
    }
    log.warn("[Sync] Freshness check failed", { source: adapter.id, ...describeError(error) });
  }
  let current = source;
  if (reported && (!source.newestUpstreamAt || reported > source.newestUpstreamAt)) {
    await syncStoreFor(connection.db).setFreshness(adapter.id, {
      newestUpstreamAt: reported,
      staleSince: source.staleSince,
    });
    current = { ...source, newestUpstreamAt: reported };
  }
  return settleStaleness(connection, deps, current);
}

// Three failed attempts in a row open the breaker for 6 hours with one alert. The alert goes out after
// the state is committed.
async function alertIfOpened(
  deps: RunnerDeps,
  counted: { source: SyncSource; opened: boolean },
  detail: string,
): Promise<void> {
  if (!counted.opened || !counted.source.nextAllowedAt) {
    return;
  }
  const until = counted.source.nextAllowedAt.toISOString();
  log.error("[Sync] Source breaker opened", {
    source: counted.source.source,
    next_allowed_at: until,
    error: detail,
  });
  await deps.alerter.send({ kind: "breaker_open", source: counted.source.source, until, detail });
}

// Applies one unit. Its outcome (applied, backed off, or quarantined) and the breaker count commit in
// one transaction; alerts go out after it.
async function runUnit<Raw>(
  connection: SyncConnection,
  adapter: SourceAdapter<Raw>,
  unit: SyncUnit,
  deps: RunnerDeps,
  stopping: AbortSignal,
): Promise<UnitOutcome> {
  const store = syncStoreFor(connection.db);
  const logContext = { source: adapter.id, unit_id: unit.unitId, seq: unit.seq };
  await store.startAttempt(unit);

  const settle = async (
    outcome: Exclude<UnitOutcome, { kind: "stopped" }>,
    write: (store: SyncStore) => Promise<void>,
  ) => {
    const counted = await connection.db.transaction(async (tx) => {
      const txStore = syncStoreFor(tx);
      await write(txStore);
      return txStore.countAttempt(adapter.id, outcome.kind === "applied", deps.now());
    });
    if (outcome.kind === "failed") {
      await alertIfOpened(deps, counted, outcome.lastError);
    }
    return outcome;
  };
  const quarantine = async (attempts: number, lastError: string): Promise<UnitOutcome> => {
    const outcome = await settle({ kind: "failed", lastError }, async (txStore) => {
      await txStore.finish(unit, "quarantined", { attempts, lastError });
    });
    await deps.alerter.send({
      kind: "unit_quarantined",
      source: adapter.id,
      unit_id: unit.unitId,
      detail: lastError,
    });
    return outcome;
  };

  let counts: AttemptCounts;
  try {
    counts = await applyRecords(connection, adapter, unit, stopping);
  } catch (error) {
    if (connection.signal.aborted || error instanceof ConnectionLost) {
      throw new ConnectionLost("The pinned connection was lost during a unit", { cause: error });
    }
    if (error instanceof Stopping) {
      await store.setStatus(unit, "pending");
      log.info("[Sync] Stopped in the middle of a unit; it will run again", logContext);
      return { kind: "stopped" };
    }
    const failure = failureFromError(error);
    const next = sync.unitAfterFailure({
      attempts: unit.attempts,
      failure,
      now: deps.now(),
      random: deps.random(),
    });
    if (next.status === "quarantined") {
      log.error("[Sync] Unit quarantined", {
        ...logContext,
        error: next.last_error,
        attempts: next.attempts,
        ...describeError(error),
      });
      return quarantine(next.attempts, next.last_error);
    }
    log.warn("[Sync] Unit failed; it will be retried", {
      ...logContext,
      attempts: next.attempts,
      next_allowed_at: next.next_allowed_at.toISOString(),
      ...describeError(error),
    });
    return settle({ kind: "failed", lastError: next.last_error }, async (txStore) => {
      await txStore.setStatus(unit, "pending", {
        attempts: next.attempts,
        nextAllowedAt: next.next_allowed_at,
        lastError: next.last_error,
      });
    });
  }

  // Over the records that were processed: out-of-scope records that were skipped count only in read.
  const processed = counts.inserted + counts.updated + counts.unchanged + counts.rejected;
  if (sync.rejectRateExceeded(processed, counts.rejected, counts.nameless)) {
    const reason = sync.classifyFailure({
      kind: "reject_rate",
      read: processed,
      rejected: counts.rejected,
      nameless: counts.nameless,
    });
    log.error("[Sync] Unit quarantined for its reject rate", { ...logContext, ...counts });
    return quarantine(unit.attempts + 1, reason.class === "permanent" ? reason.reason : "reject rate");
  }
  let cursor: string | null = null;
  const outcome = await settle({ kind: "applied" }, async (txStore) => {
    const finished = await txStore.finish(unit, "applied");
    cursor = finished.cursor;
    const snapshotAt = adapter.snapshotAt?.(unit);
    if (snapshotAt) {
      // A snapshot is an upstream publication too. After a first seed it is the only stored time until
      // the first freshness check, so staleness has a baseline.
      if (!finished.newestUpstreamAt || snapshotAt > finished.newestUpstreamAt) {
        await txStore.setFreshness(adapter.id, {
          newestUpstreamAt: snapshotAt,
          staleSince: finished.staleSince,
        });
      }
      const closed = await txStore.closeGaps(adapter.id, snapshotAt);
      if (closed.length > 0) {
        log.info("[Sync] A snapshot closed open gaps", {
          ...logContext,
          gaps: closed.map((gap) => gap.unit_id),
        });
      }
    }
  });
  log.info("[Sync] Unit applied", { ...logContext, ...counts, cursor });
  return outcome;
}

class Stopping extends Error {}

// The attempt's counts, with the rejects for having no name, which have their own limit.
type AttemptCounts = UnitCounts & { nameless: number };

// Reads the unit and upserts batches of BATCH_SIZE, each in one transaction with its rejects and
// counts. Batches already committed stay applied if a later one fails (SDD N3); a replay is safe
// because a merge keeps only a newer revision.
async function applyRecords<Raw>(
  connection: SyncConnection,
  adapter: SourceAdapter<Raw>,
  unit: SyncUnit,
  stopping: AbortSignal,
): Promise<AttemptCounts> {
  const total: AttemptCounts = { read: 0, inserted: 0, updated: 0, unchanged: 0, rejected: 0, nameless: 0 };
  let batchBytes = 0;
  let batch: Raw[] = [];
  const flush = async () => {
    if (connection.signal.aborted) {
      throw new ConnectionLost("The pinned connection was lost before a batch");
    }
    let counts: AttemptCounts;
    try {
      counts = await applyBatch(connection.db, adapter, unit, batch);
    } catch (error) {
      throw databaseError(connection, error);
    }
    for (const key of Object.keys(total) as Array<keyof AttemptCounts>) {
      total[key] += counts[key];
    }
    batch = [];
    batchBytes = 0;
    if (stopping.aborted) {
      throw new Stopping();
    }
  };
  for await (const raw of adapter.read(unit, connection.signal, connection.db)) {
    batch.push(raw);
    batchBytes += adapter.rawBytes?.(raw) ?? 0;
    if (batch.length >= BATCH_SIZE || batchBytes >= BATCH_BYTES) {
      await flush();
    }
  }
  if (batch.length > 0) {
    await flush();
  }
  return total;
}

async function applyBatch<Raw>(
  db: Executor,
  adapter: SourceAdapter<Raw>,
  unit: SyncUnit,
  batch: readonly Raw[],
): Promise<AttemptCounts> {
  return db.transaction(async (tx) => {
    const counts: AttemptCounts = {
      read: batch.length,
      inserted: 0,
      updated: 0,
      unchanged: 0,
      rejected: 0,
      nameless: 0,
    };
    const rejects = [];
    const scopes = adapter.scope ? batch.map((raw) => adapter.scope?.(raw)) : [];
    const stored = new Set<string>();
    for (const source of new Set(scopes.flatMap((scope) => (scope ? [scope.source] : [])))) {
      const outside = scopes.flatMap((scope) =>
        scope?.source === source && !scope.inScope && scope.sourceId ? [scope.sourceId] : [],
      );
      if (outside.length === 0) {
        continue;
      }
      const rows = await tx
        .select({ sourceId: foods.sourceId })
        .from(foods)
        .where(and(eq(foods.kind, "synced"), eq(foods.source, source), inArray(foods.sourceId, outside)));
      for (const row of rows) {
        stored.add(`${source}:${row.sourceId}`);
      }
    }
    for (const [index, raw] of batch.entries()) {
      const scope = scopes[index];
      // Out of scope and not stored: nothing to update, and its problems are not ours to record.
      if (scope && !scope.inScope && !stored.has(`${scope.source}:${scope.sourceId}`)) {
        continue;
      }
      let result: normalisers.NormaliseResult;
      try {
        result = adapter.normalise(raw);
      } catch (error) {
        // A normaliser is pure, so a crash repeats on every replay. It is the adapter's error, never
        // the connection's.
        log.error("[Sync] Normaliser crashed", {
          source: unit.source,
          unit_id: unit.unitId,
          ...describeError(error),
        });
        throw new SyncFailure({ kind: "parse_failure" });
      }
      if (result.kind === "rejection") {
        counts.rejected += 1;
        if (result.reason === sync.NAMELESS_REASON) {
          counts.nameless += 1;
        }
        rejects.push({
          source_id: result.source_id,
          reason: result.reason,
          detail: result.detail,
          payload: raw,
        });
        continue;
      }
      const merged = await mergeSyncedFood(tx, result);
      counts[merged.outcome] += 1;
      // Stored now, so a later record of the same product in this batch is applied even out of scope.
      stored.add(`${result.source}:${result.source_id}`);
    }
    const store = syncStoreFor(tx);
    await store.reject(unit.source, unit.unitId, rejects);
    await store.addCounts(unit, counts);
    return counts;
  });
}
