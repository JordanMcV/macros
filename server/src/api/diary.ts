import {
  copyMeal,
  deleteEntries,
  getDay,
  logFoods,
  quickAdd,
  type Result,
  setDay,
  undo,
  updateEntry,
} from "@macros/shared";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { type DiaryError, type DiaryService, diaryService } from "../diary/service.ts";
import { requireUser, type SessionEnv, type SessionUser } from "../http/session.ts";
import { webScope } from "../repository/index.ts";
import { readCalendar, readDay } from "./diary-read.ts";

interface Deps {
  db: Db;
  auth: Auth;
}

type Tool = { inputSchema: z.ZodType; outputSchema: z.ZodType };

// Contract: web/src/api/diary-contract.ts on m4/web. Codes not listed answer 400 with the code itself
// (the QuantityError codes, invalid_date, invalid_time_zone, not_rescalable).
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

// The contract names one 404 code for anything the user cannot see.
const PUBLIC_CODE: Record<string, string> = { food_not_found: "not_found", invalid_input: "invalid_request" };

export function diaryErrorResponse(c: Context, error: DiaryError) {
  return c.json(
    { error: PUBLIC_CODE[error.code] ?? error.code, message: error.message },
    STATUS[error.code] ?? 400,
  );
}

export function invalidRequest(c: Context, error: z.ZodError) {
  return c.json(
    {
      error: "invalid_request",
      issues: error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
    },
    400,
  );
}

const serviceDeps = (deps: Deps, user: SessionUser) => ({
  db: deps.db,
  scope: webScope(user),
  timeZone: user.timeZone,
  now: () => new Date(),
});

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

// Each write takes the MCP tool's input as its body and answers with the tool's output, so the web
// and the MCP connector run the same operation (SDD 13.1).
const WRITES: [string, Tool, (diary: DiaryService, input: never) => Promise<Result<unknown, DiaryError>>][] =
  [
    ["log-foods", logFoods, (diary, input) => diary.logFoods(input)],
    ["quick-add", quickAdd, (diary, input) => diary.quickAdd(input)],
    ["update-entry", updateEntry, (diary, input) => diary.updateEntry(input)],
    ["delete-entries", deleteEntries, (diary, input) => diary.deleteEntries(input)],
    ["copy-meal", copyMeal, (diary, input) => diary.copyMeal(input)],
    ["set-day", setDay, (diary, input) => diary.setDay(input)],
    ["undo", undo, (diary, input) => diary.undo(input)],
  ];

export function diaryRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  app.use("/api/diary/*", requireUser(deps));

  for (const [path, tool, run] of WRITES) {
    app.post(`/api/diary/${path}`, async (c) => {
      const body: unknown = await c.req.json().catch(() => undefined);
      const parsed = tool.inputSchema.safeParse(body);
      if (!parsed.success) return invalidRequest(c, parsed.error);
      const result = await run(diaryService(serviceDeps(deps, c.get("user"))), parsed.data as never);
      return result.ok ? c.json(result.value as object) : diaryErrorResponse(c, result.error);
    });
  }

  app.get("/api/diary/days/:date", async (c) => {
    const parsed = getDay.inputSchema.safeParse({ date: c.req.param("date") });
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const result = await readDay(serviceDeps(deps, c.get("user")), parsed.data);
    return result.ok ? c.json(result.value) : diaryErrorResponse(c, result.error);
  });

  app.get("/api/diary/calendar", async (c) => {
    const month = c.req.query("month") ?? "";
    if (!MONTH.test(month)) return c.json({ error: "invalid_request", message: "Use month=YYYY-MM." }, 400);
    return c.json(await readCalendar(serviceDeps(deps, c.get("user")), month));
  });

  return app;
}
