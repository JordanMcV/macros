import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "../db/schema.ts";
import { describeError, log } from "../log.ts";
import type { Executor } from "../repository/index.ts";

// Session limits for the worker's connection (SDD 11.4). Statement and lock timeouts keep a sync batch
// from blocking diary writes; the idle-in-transaction timeout lets Postgres drop a partitioned worker
// and free its advisory lock; TCP keepalive notices a dead peer.
export const SYNC_CONNECTION_LIMITS = {
  connectionTimeoutMillis: 5_000,
  statement_timeout: 30_000,
  lock_timeout: 5_000,
  idle_in_transaction_session_timeout: 60_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
};

// One physical connection, pinned for a source run. Every read and write of the run goes through it.
// When it fails, `signal` aborts so the download and parse stop; the run never continues on another
// connection (SDD 11.4).
export interface SyncConnection {
  db: Executor;
  signal: AbortSignal;
  tryLock(source: string): Promise<boolean>;
  unlock(source: string): Promise<void>;
  // Ends the session. Postgres releases the advisory lock with it.
  destroy(): Promise<void>;
}

export type ConnectSync = () => Promise<SyncConnection>;

// The lock key is derived from the source name, so each source has its own lock.
const lockKey = (source: string) => sql`hashtextextended(${`macros-sync:${source}`}, 0)`;

export function advisoryLocks(db: Executor) {
  return {
    async tryLock(source: string): Promise<boolean> {
      const result = await db.execute(sql`select pg_try_advisory_lock(${lockKey(source)}) as locked`);
      return (result as unknown as { rows: Array<{ locked: boolean }> }).rows[0]?.locked === true;
    },
    async unlock(source: string): Promise<void> {
      await db.execute(sql`select pg_advisory_unlock(${lockKey(source)})`);
    },
  };
}

// Takes the source's lock for the rest of the transaction, so an admin command cannot change the
// manifest while the worker runs that source. It conflicts with the worker's session lock.
export async function tryTransactionLock(tx: Executor, source: string): Promise<boolean> {
  const result = await tx.execute(sql`select pg_try_advisory_xact_lock(${lockKey(source)}) as locked`);
  return (result as unknown as { rows: Array<{ locked: boolean }> }).rows[0]?.locked === true;
}

// A dedicated client outside the request pool.
export function pinnedConnection(databaseUrl: string): ConnectSync {
  return async () => {
    const client = new pg.Client({ connectionString: databaseUrl, ...SYNC_CONNECTION_LIMITS });
    const controller = new AbortController();
    client.on("error", (error) => {
      log.warn("[Sync] Pinned connection failed", describeError(error));
      controller.abort(error);
    });
    client.on("end", () => controller.abort(new Error("Pinned connection ended")));
    await client.connect();
    const db = drizzle({ client, schema });
    let ended = false;
    return {
      db,
      signal: controller.signal,
      ...advisoryLocks(db),
      async destroy() {
        if (ended) {
          return;
        }
        ended = true;
        controller.abort(new Error("Pinned connection destroyed"));
        await client.end().catch(() => {});
      },
    };
  };
}
