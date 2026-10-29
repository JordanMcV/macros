import { type normalisers, sync } from "@macros/shared";
import { describeError, log } from "../log.ts";
import type { Executor } from "../repository/index.ts";
import { mergeSyncedFood } from "../repository/synced.ts";
import type { Alerter } from "./alerts.ts";
import type { SyncConnection } from "./connection.ts";
import { failureFromError, isConnectionLoss } from "./failures.ts";
import {
  PlanConflict,
  type PlanResult,
  type SyncSource,
  type SyncUnit,
  syncStoreFor,
  type UnitCounts,
  type UnitSpec,
} from "./store.ts";
import type { SourceRunner } from "./tick.ts";

export const BATCH_SIZE = 1_000;

// The adapter contract (SDD 11.2). plan must be deterministic and return units in source order; read
// streams one unit's raw records and restarts from the unit's start; normalise is pure.
// upstreamFreshness runs after every successful plan, so it should answer from what plan already
// fetched rather than make another request.
export interface SourceAdapter<Raw> {
  id: string;
  normaliserVersion: number;
  plan(cursor: string | null, signal: AbortSignal): Promise<UnitSpec[]>;
  read(unit: SyncUnit, signal: AbortSignal): AsyncIterable<Raw>;
  normalise(raw: Raw): normalisers.NormaliseResult;
  upstreamFreshness(signal: AbortSignal): Promise<Date | null>;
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
      if (source.nextAllowedAt && source.nextAllowedAt > deps.now()) {
        log.info("[Sync] Source breaker is open", {
          ...logContext,
          next_allowed_at: source.nextAllowedAt.toISOString(),
        });
        return;
      }

      let planned: PlanResult;
      try {
        planned = await store.plan(adapter.id, await adapter.plan(source.cursor, connection.signal));
      } catch (error) {
        if (connection.signal.aborted || isConnectionLoss(error)) {
          throw new ConnectionLost("The pinned connection was lost while planning", { cause: error });
        }
        const detail =
          error instanceof PlanConflict ? "conflicting unit specs" : failureFromError(error).kind;
        log.warn("[Sync] Planning failed", { ...logContext, detail, ...describeError(error) });
        await recordAttempt(connection, deps, source, { kind: "failed", lastError: `Planning: ${detail}` });
        return;
      }
      if (planned.added > 0) {
        log.info("[Sync] Planned new units", { ...logContext, units: planned.added });
      }
      for (const gap of planned.late) {
        log.error("[Sync] Unit discovered after a later unit; recorded as an open gap", {
          ...logContext,
          unit_id: gap.unit_id,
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
      await checkFreshness(connection, adapter, deps, source);

      while (!stopping.aborted) {
        const head = await store.head(adapter.id);
        const decision = sync.selectHead(
          head ? [{ seq: head.seq, status: head.status, next_allowed_at: head.nextAllowedAt }] : [],
          deps.now(),
        );
        if (decision.action === "idle" || !head) {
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
        if (outcome.kind === "stopped") {
          return;
        }
        source = await recordAttempt(connection, deps, source, outcome);
        if (outcome.kind === "failed") {
          return;
        }
      }
    },
  };
}

// Stores the newest publication time the source reports, which never moves back, and alerts once
// when the source goes stale (SDD 11.5). The stale period ends when the source is fresh again. A
// failed check keeps the stored time, so a source that stops answering it still goes stale. A source
// that was never seeded (no cursor) is not stale yet: nothing has been applied to fall behind.
async function checkFreshness<Raw>(
  connection: SyncConnection,
  adapter: SourceAdapter<Raw>,
  deps: RunnerDeps,
  source: SyncSource,
): Promise<void> {
  const logContext = { source: adapter.id };
  let reported: Date | null = null;
  try {
    reported = await adapter.upstreamFreshness(connection.signal);
  } catch (error) {
    if (connection.signal.aborted) {
      throw new ConnectionLost("The pinned connection was lost while checking freshness", { cause: error });
    }
    log.warn("[Sync] Freshness check failed", { ...logContext, ...describeError(error) });
  }
  const newestUpstreamAt =
    reported && (!source.newestUpstreamAt || reported > source.newestUpstreamAt)
      ? reported
      : source.newestUpstreamAt;
  const now = deps.now();
  const stale = source.cursor !== null && sync.isStale(newestUpstreamAt, now);
  const staleSince = stale ? (source.staleSince ?? now) : null;
  if (newestUpstreamAt === source.newestUpstreamAt && staleSince === source.staleSince) {
    return;
  }
  await syncStoreFor(connection.db).setFreshness(adapter.id, { newestUpstreamAt, staleSince });
  if (stale && !source.staleSince) {
    log.error("[Sync] Source is stale", {
      ...logContext,
      newest_upstream_at: newestUpstreamAt?.toISOString() ?? null,
    });
    await deps.alerter.send({
      kind: "source_stale",
      source: adapter.id,
      newest_upstream_at: newestUpstreamAt?.toISOString() ?? null,
    });
  } else if (!stale && source.staleSince) {
    log.info("[Sync] Source is fresh again", {
      ...logContext,
      newest_upstream_at: newestUpstreamAt?.toISOString() ?? null,
    });
  }
}

// Counts the attempt for the source breaker. Three failures in a row open it for 6 hours with one
// alert; a success closes it. The alert goes out after the state is stored.
async function recordAttempt(
  connection: SyncConnection,
  deps: RunnerDeps,
  source: SyncSource,
  outcome: Exclude<UnitOutcome, { kind: "stopped" }>,
): Promise<SyncSource> {
  const next = sync.sourceAfterAttempt({
    breaker: { consecutive_failures: source.consecutiveFailures, next_allowed_at: source.nextAllowedAt },
    succeeded: outcome.kind === "applied",
    now: deps.now(),
  });
  const breaker = { consecutiveFailures: next.consecutive_failures, nextAllowedAt: next.next_allowed_at };
  if (
    breaker.consecutiveFailures === source.consecutiveFailures &&
    breaker.nextAllowedAt?.getTime() === source.nextAllowedAt?.getTime()
  ) {
    return source;
  }
  await syncStoreFor(connection.db).setBreaker(source.source, breaker);
  if (next.alert && next.next_allowed_at && outcome.kind === "failed") {
    log.error("[Sync] Source breaker opened", {
      source: source.source,
      next_allowed_at: next.next_allowed_at.toISOString(),
      error: outcome.lastError,
    });
    await deps.alerter.send({
      kind: "breaker_open",
      source: source.source,
      until: next.next_allowed_at.toISOString(),
      detail: outcome.lastError,
    });
  }
  return { ...source, ...breaker };
}

// Applies one unit and stores its terminal state, backoff, or quarantine.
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

  const quarantine = async (attempts: number, lastError: string): Promise<UnitOutcome> => {
    await store.finish(unit, "quarantined", { attempts, lastError });
    await deps.alerter.send({
      kind: "unit_quarantined",
      source: adapter.id,
      unit_id: unit.unitId,
      detail: lastError,
    });
    return { kind: "failed", lastError };
  };

  let counts: UnitCounts;
  try {
    counts = await applyRecords(connection, adapter, unit, stopping);
  } catch (error) {
    if (connection.signal.aborted || error instanceof ConnectionLost || isConnectionLoss(error)) {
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
    await store.setStatus(unit, "pending", {
      attempts: next.attempts,
      nextAllowedAt: next.next_allowed_at,
      lastError: next.last_error,
    });
    log.warn("[Sync] Unit failed; it will be retried", {
      ...logContext,
      attempts: next.attempts,
      next_allowed_at: next.next_allowed_at.toISOString(),
      ...describeError(error),
    });
    return { kind: "failed", lastError: next.last_error };
  }

  if (sync.rejectRateExceeded(counts.read, counts.rejected)) {
    const reason = sync.classifyFailure({
      kind: "reject_rate",
      read: counts.read,
      rejected: counts.rejected,
    });
    log.error("[Sync] Unit quarantined for its reject rate", { ...logContext, ...counts });
    return quarantine(unit.attempts + 1, reason.class === "permanent" ? reason.reason : "reject rate");
  }
  const source = await store.finish(unit, "applied");
  log.info("[Sync] Unit applied", { ...logContext, ...counts, cursor: source.cursor });
  return { kind: "applied" };
}

class Stopping extends Error {}

// Reads the unit and upserts batches of BATCH_SIZE, each in one transaction with its rejects and
// counts. Batches already committed stay applied if a later one fails (SDD N3); a replay is safe
// because a merge keeps only a newer revision.
async function applyRecords<Raw>(
  connection: SyncConnection,
  adapter: SourceAdapter<Raw>,
  unit: SyncUnit,
  stopping: AbortSignal,
): Promise<UnitCounts> {
  const total: UnitCounts = { read: 0, inserted: 0, updated: 0, unchanged: 0, rejected: 0 };
  let batch: Raw[] = [];
  const flush = async () => {
    if (connection.signal.aborted) {
      throw new ConnectionLost("The pinned connection was lost before a batch");
    }
    const counts = await applyBatch(connection.db, adapter, unit, batch);
    for (const key of Object.keys(total) as Array<keyof UnitCounts>) {
      total[key] += counts[key];
    }
    batch = [];
    if (stopping.aborted) {
      throw new Stopping();
    }
  };
  for await (const raw of adapter.read(unit, connection.signal)) {
    batch.push(raw);
    if (batch.length >= BATCH_SIZE) {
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
): Promise<UnitCounts> {
  return db.transaction(async (tx) => {
    const counts: UnitCounts = { read: batch.length, inserted: 0, updated: 0, unchanged: 0, rejected: 0 };
    const rejects = [];
    for (const raw of batch) {
      const result = adapter.normalise(raw);
      if (result.kind === "rejection") {
        counts.rejected += 1;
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
    }
    const store = syncStoreFor(tx);
    await store.reject(unit.source, unit.unitId, rejects);
    await store.addCounts(unit, counts);
    return counts;
  });
}
