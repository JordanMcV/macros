import { and, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { foods } from "../db/schema.ts";
import type { SessionUser } from "../http/session.ts";

// The user a request acts for, taken from the verified session or access token. The data access layer
// is built from it once per request; no method takes a user id, so every user-owned query is scoped.
export interface UserScope {
  userId: string;
  // "web", or the OAuth client id of an MCP connection.
  client: string;
  grantId: string | null;
}

// A database or an open transaction. Methods that must be atomic open a transaction, which becomes a
// savepoint when the executor is already one.
export type Executor = Pick<Db, "select" | "insert" | "update" | "execute" | "transaction">;

export function webScope(user: SessionUser): UserScope {
  return { userId: user.id, client: "web", grantId: null };
}

export function mcpScope(extra: { userId: string; grantId: string }, clientId: string): UserScope {
  return { userId: extra.userId, client: clientId, grantId: extra.grantId };
}

// The database clock. Inside a transaction it is the transaction's start, so every check in it agrees.
export async function databaseNow(executor: Executor): Promise<Date> {
  const result = await executor.execute(sql`select now() as now`);
  const rows = (result as unknown as { rows: Array<{ now: Date | string }> }).rows;
  const value = rows[0]?.now;
  if (value === undefined) {
    throw new Error("now() returned no row");
  }
  return new Date(value);
}

// A food the user may reference: every synced food, and the user's own custom foods (SDD 10.6).
export function foodAccessible(scope: UserScope): SQL {
  return or(sql`${foods.kind} = 'synced'`, sql`${foods.ownerUserId} = ${scope.userId}`) as SQL;
}

// A food a direct lookup may return: an exact barcode, a food id, its servings, and the user's own
// lists. Accessible and not retired. Out-of-scope foods (no UK or IE tag) are included: a user who
// scans a barcode is holding the product (decision of 2026-10-29, an exception to SDD 10.6).
export function foodVisible(scope: UserScope): SQL {
  return and(foodAccessible(scope), isNull(foods.retiredAt)) as SQL;
}

// A food that text search may return: visible and in scope (SDD 11.6 step 1).
export function foodSearchable(scope: UserScope): SQL {
  return and(foodVisible(scope), sql`${foods.inScope}`) as SQL;
}
