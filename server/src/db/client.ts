import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import { describeError, log } from "../log.ts";
import * as schema from "./schema.ts";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export function createDb(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // An idle client that loses its connection (a Postgres restart) emits here. Without a listener
  // the process crashes. The pool drops the client and opens a new one on demand.
  pool.on("error", (error) => log.error("[Db] Idle client error", describeError(error)));
  return { pool, db: drizzle({ client: pool, schema }) };
}
