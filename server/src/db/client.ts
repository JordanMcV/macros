import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import { describeError, log } from "../log.ts";
import * as schema from "./schema.ts";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

// Every database call has a deadline, so a stalled server cannot hold a request slot, a readiness
// probe, or shutdown forever.
export const POOL_DEADLINES = {
  connectionTimeoutMillis: 5_000,
  statement_timeout: 10_000,
  query_timeout: 10_000,
  idle_in_transaction_session_timeout: 10_000,
};

export function createDb(databaseUrl: string, deadlines: Partial<typeof POOL_DEADLINES> = {}) {
  const pool = new pg.Pool({ connectionString: databaseUrl, ...POOL_DEADLINES, ...deadlines });
  // An idle client that loses its connection (a Postgres restart) emits here. Without a listener
  // the process crashes. The pool drops the client and opens a new one on demand.
  pool.on("error", (error) => log.error("[Db] Idle client error", describeError(error)));
  return { pool, db: drizzle({ client: pool, schema }) };
}
