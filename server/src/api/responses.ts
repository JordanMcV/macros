import type { Context } from "hono";
import { z } from "zod";
import type { SessionUser } from "../http/session.ts";
import { webScope } from "../repository/index.ts";

// Service errors to the HTTP statuses of web/src/api/diary-contract.ts, for every /api route of the
// diary, foods, saved meals, goals, and reports. Any code not listed (invalid_request, the date, zone, and
// quantity codes, not_rescalable, not_quick_add) answers 400.
const STATUS: Record<string, 404 | 409> = {
  not_found: 404,
  food_not_found: 404,
  item_not_found: 404,
  version_conflict: 409,
  serving_not_found: 409,
  serving_in_use: 409,
  undo_conflict: 409,
  undo_expired: 409,
  not_undoable: 409,
  already_undone: 409,
  idempotency_conflict: 409,
  name_taken: 409,
  saved_meal_limit: 409,
  saved_meal_item_unavailable: 409,
};

// The service's detail fields (current_version, food_ids, operation_id, ...) pass through.
export function serviceError(c: Context, error: { code: string } & Record<string, unknown>) {
  const { code, ...detail } = error;
  return c.json(
    { error: code === "invalid_input" ? "invalid_request" : code, ...detail },
    STATUS[code] ?? 400,
  );
}

// A body or parameter that fails its zod schema, with the issues for the form.
export function invalidRequest(c: Context, error: z.ZodError) {
  return c.json(
    {
      error: "invalid_request",
      message: z.prettifyError(error),
      issues: error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
    },
    400,
  );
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
