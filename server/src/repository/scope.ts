import { and, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { foods } from "../db/schema.ts";
import type { SessionUser } from "../http/session.ts";

// The user a request acts for, taken from the verified session or access token. The data access layer
// is built from it once per request; no method takes a user id, so every user-owned query is scoped.
export interface UserScope {
  userId: string;
  // The stable client key that scopes idempotency keys and operations: "web" for the browser, or the
  // verified OAuth client_id of an MCP connection. Never a display name, which two clients can share.
  client: string;
  // What entries show as their source, for example "Claude". Display only.
  clientLabel: string;
  grantId: string | null;
}

// A database or an open transaction. Methods that must be atomic open a transaction, which becomes a
// savepoint when the executor is already one.
export type Executor = Pick<Db, "select" | "insert" | "update" | "delete" | "execute" | "transaction">;

export const WEB_CLIENT = "web";
export const IOS_CLIENT = "ios";

// The web app's routes serve the browser and the iPhone app. Entries the app writes show "ios".
export function webScope(user: SessionUser): UserScope {
  const client = user.appTokenId ? IOS_CLIENT : WEB_CLIENT;
  return { userId: user.id, client, clientLabel: client, grantId: null };
}

// The transport passes the verified client_id (from the token's azp) and the client's display name.
// CIMD client ids are https URLs, so none can equal the browser's key; the check keeps it that way.
export function mcpScope(
  extra: { userId: string; grantId: string },
  clientId: string,
  clientLabel: string,
): UserScope {
  if (clientId === WEB_CLIENT || clientId === IOS_CLIENT || clientId.trim() === "") {
    throw new Error(`Invalid MCP client id: ${JSON.stringify(clientId)}`);
  }
  return {
    userId: extra.userId,
    client: clientId,
    clientLabel: clientLabel.slice(0, 100) || clientId.slice(0, 100),
    grantId: extra.grantId,
  };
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

// A food that text search may return: visible and in scope (SDD 11.6 step 1). A synced food without
// an energy value is left out: OFF holds many label-less products, such as loose fruit and vegetables,
// that would otherwise crowd out usable ones. Its exact barcode still finds it.
export function foodSearchable(scope: UserScope): SQL {
  return and(
    foodVisible(scope),
    sql`${foods.inScope}`,
    or(sql`${foods.kind} = 'custom'`, sql`${foods.energyKcal} is not null`),
  ) as SQL;
}
