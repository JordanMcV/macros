import { describeError, log } from "../log.ts";
import type { ConnectSync, SyncConnection } from "./connection.ts";

// One source's work for a tick, on the connection it is given.
export interface SourceRunner {
  source: string;
  run(connection: SyncConnection, stopping: AbortSignal): Promise<void>;
}

// One tick: each source in turn, each on its own pinned connection, under its advisory lock (SDD 11.4).
// The lock is taken once per run and released in `finally`; if the release fails, or anything else
// fails, the connection is destroyed, which also frees the lock. A stop request ends the tick before
// the next source starts.
export async function runTick(deps: {
  connect: ConnectSync;
  runners: readonly SourceRunner[];
  stopping: AbortSignal;
}): Promise<void> {
  for (const runner of deps.runners) {
    if (deps.stopping.aborted) {
      return;
    }
    await runSource(deps.connect, runner, deps.stopping);
  }
}

async function runSource(connect: ConnectSync, runner: SourceRunner, stopping: AbortSignal): Promise<void> {
  const logContext = { source: runner.source };
  let connection: SyncConnection;
  try {
    connection = await connect();
  } catch (error) {
    log.warn("[Sync] Could not open the pinned connection", { ...logContext, ...describeError(error) });
    return;
  }
  try {
    if (!(await connection.tryLock(runner.source))) {
      log.info("[Sync] Source is locked by another worker", logContext);
      return;
    }
    try {
      await runner.run(connection, stopping);
    } finally {
      await connection.unlock(runner.source);
    }
  } catch (error) {
    log.warn("[Sync] Source run stopped", {
      ...logContext,
      connection_lost: connection.signal.aborted,
      ...describeError(error),
    });
  } finally {
    await connection.destroy();
  }
}
