import type { Context } from "hono";
import type { SessionUser } from "../http/session.ts";
import { webScope } from "../repository/index.ts";

// Service errors to the HTTP statuses of web/src/api/diary-contract.ts on m4/web. Any code not
// listed (invalid_request, the date, zone, and quantity codes) answers 400.
const STATUS: Record<string, 404 | 409> = {
  not_found: 404,
  food_not_found: 404,
  version_conflict: 409,
  undo_conflict: 409,
  undo_expired: 409,
  not_undoable: 409,
  already_undone: 409,
  idempotency_conflict: 409,
};

// The service's detail fields (food_ids, operation_id, ...) pass through.
export function serviceError(c: Context, error: { code: string } & Record<string, unknown>) {
  const { code, ...detail } = error;
  return c.json({ error: code, ...detail }, STATUS[code] ?? 400);
}

export function invalidQuery(c: Context, message: string) {
  return c.json({ error: "invalid_request", message }, 400);
}

// The scope and clock every web route gives its service: the session user, the "web" client.
export const webDeps = <D>(db: D, user: SessionUser) => ({
  db,
  scope: webScope(user),
  timeZone: user.timeZone,
  now: () => new Date(),
});

// An optional integer query parameter. Undefined when absent, NaN when it is not an integer.
export function intQuery(value: string | undefined, fallback?: number) {
  if (value === undefined || value === "") return fallback;
  return /^\d+$/.test(value) ? Number(value) : Number.NaN;
}
