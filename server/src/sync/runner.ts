import { type normalisers, sync } from "@macros/shared";
import { describeError, log } from "../log.ts";
import type { Executor } from "../repository/index.ts";
import { mergeSyncedFood } from "../repository/synced.ts";
import type { SyncConnection } from "./connection.ts";
import { type SyncUnit, syncStoreFor, type UnitCounts, type UnitSpec } from "./store.ts";
import type { SourceRunner } from "./tick.ts";

export const BATCH_SIZE = 1_000;

// The adapter contract (SDD 11.2). plan must be deterministic and return units in source order; read
// streams one unit's raw records and restarts from the unit's start; normalise is pure.
export interface SourceAdapter<Raw> {
  id: string;
  normaliserVersion: number;
  plan(cursor: string | null, signal: AbortSignal): Promise<UnitSpec[]>;
  read(unit: SyncUnit, signal: AbortSignal): AsyncIterable<Raw>;
  normalise(raw: Raw): normalisers.NormaliseResult;
}

// A failure the adapter can name, so the runner can classify it (SDD 11.5). Anything else thrown
// while applying a unit counts as a transient error.
export class SyncFailure extends Error {
  readonly failure: sync.Failure;
  constructor(failure: sync.Failure) {
    super(failure.kind);
    this.failure = failure;
  }
}

// The connection went away mid-unit. Nothing more is written on it; the unit stays running and the
// next tick resets it to pending and runs it from the start (SDD 11.4).
export class ConnectionLost extends Error {}

export interface RunnerDeps {
  now: () => Date;
  random: () => number;
}

// One source's turn in a tick: plan, then apply head units in order until the manifest is done, the
// head must wait, a unit fails, or the worker is stopping.
export function sourceRunner<Raw>(adapter: SourceAdapter<Raw>, deps: RunnerDeps): SourceRunner {
  return {
    source: adapter.id,
    async run(connection, stopping) {
      const store = syncStoreFor(connection.db);
      const logContext = { source: adapter.id };
      const source = await store.ensureSource(adapter.id);
      if (!source.enabled) {
        return;
      }
      const planned = await store.plan(adapter.id, await adapter.plan(source.cursor, connection.signal));
      if (planned > 0) {
        log.info("[Sync] Planned new units", { ...logContext, units: planned });
      }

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
        const done = await runUnit(connection, adapter, head, deps, stopping);
        if (!done) {
          return;
        }
      }
    },
  };
}

// Applies one unit. Returns true when it reached a terminal state and the next unit may run.
async function runUnit<Raw>(
  connection: SyncConnection,
  adapter: SourceAdapter<Raw>,
  unit: SyncUnit,
  deps: RunnerDeps,
  stopping: AbortSignal,
): Promise<boolean> {
  const store = syncStoreFor(connection.db);
  const logContext = { source: adapter.id, unit_id: unit.unitId, seq: unit.seq };
  await store.setStatus(unit, "running");
  await store.resetCounts(unit);

  let counts: UnitCounts;
  try {
    counts = await applyRecords(connection, adapter, unit, stopping);
  } catch (error) {
    if (connection.signal.aborted || error instanceof ConnectionLost) {
      throw new ConnectionLost("The pinned connection was lost during a unit", { cause: error });
    }
    if (error instanceof Stopping) {
      await store.setStatus(unit, "pending");
      log.info("[Sync] Stopped in the middle of a unit; it will run again", logContext);
      return false;
    }
    const failure = error instanceof SyncFailure ? error.failure : ({ kind: "network" } as const);
    const next = sync.unitAfterFailure({
      attempts: unit.attempts,
      failure,
      now: deps.now(),
      random: deps.random(),
    });
    if (next.status === "quarantined") {
      await store.finish(unit, "quarantined", { attempts: next.attempts, lastError: next.last_error });
      log.error("[Sync] Unit quarantined", {
        ...logContext,
        error: next.last_error,
        attempts: next.attempts,
      });
    } else {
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
    }
    return false;
  }

  if (sync.rejectRateExceeded(counts.read, counts.rejected)) {
    const reason = sync.classifyFailure({
      kind: "reject_rate",
      read: counts.read,
      rejected: counts.rejected,
    });
    await store.finish(unit, "quarantined", {
      attempts: unit.attempts + 1,
      lastError: reason.class === "permanent" ? reason.reason : "reject rate",
    });
    log.error("[Sync] Unit quarantined for its reject rate", { ...logContext, ...counts });
    return false;
  }
  const source = await store.finish(unit, "applied");
  log.info("[Sync] Unit applied", { ...logContext, ...counts, cursor: source.cursor });
  return true;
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
