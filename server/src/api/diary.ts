import {
  copyMeal,
  deleteEntries,
  getDay,
  logFoods,
  logSavedMeal,
  quickAdd,
  type Result,
  setDay,
  undo,
  updateEntry,
} from "@macros/shared";
import { Hono } from "hono";
import type { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { changedDates } from "../diary/changes.ts";
import { type DiaryError, type DiaryService, diaryService } from "../diary/service.ts";
import { readCalendar, readWebDay } from "../http/diary-read.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { webScope } from "../repository/index.ts";
import { invalidQuery, invalidRequest, serviceError, webDeps } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
}

type Tool = { inputSchema: z.ZodType; outputSchema: z.ZodType };

// Each write takes the MCP tool's input as its body and answers with the tool's output, so the web
// and the MCP connector run the same operation (SDD 13.1).
const WRITES: [string, Tool, (diary: DiaryService, input: never) => Promise<Result<unknown, DiaryError>>][] =
  [
    ["log-foods", logFoods, (diary, input) => diary.logFoods(input)],
    ["log-saved-meal", logSavedMeal, (diary, input) => diary.logSavedMeal(input)],
    ["quick-add", quickAdd, (diary, input) => diary.quickAdd(input)],
    ["update-entry", updateEntry, (diary, input) => diary.updateEntry(input)],
    ["delete-entries", deleteEntries, (diary, input) => diary.deleteEntries(input)],
    ["copy-meal", copyMeal, (diary, input) => diary.copyMeal(input)],
    ["set-day", setDay, (diary, input) => diary.setDay(input)],
    ["undo", undo, (diary, input) => diary.undo(input)],
  ];

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function diaryRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  app.use("/api/diary/*", requireUser(deps));

  for (const [path, tool, run] of WRITES) {
    app.post(`/api/diary/${path}`, async (c) => {
      const body: unknown = await c.req.json().catch(() => undefined);
      const parsed = tool.inputSchema.safeParse(body);
      if (!parsed.success) return invalidRequest(c, parsed.error);
      const result = await run(diaryService(webDeps(deps.db, c.get("user"))), parsed.data as never);
      return result.ok ? c.json(result.value as object) : serviceError(c, result.error);
    });
  }

  app.get("/api/diary/days/:date", async (c) => {
    const parsed = getDay.inputSchema.safeParse({ date: c.req.param("date") });
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const result = await readWebDay(webDeps(deps.db, c.get("user")), parsed.data);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // ?since=<ISO 8601 time from the last answer's now>, or nothing for every date with data.
  app.get("/api/diary/changes", async (c) => {
    const raw = c.req.query("since");
    const since = raw === undefined ? undefined : new Date(raw);
    if (raw !== undefined && (!ISO_TIME.test(raw) || Number.isNaN(since?.getTime()))) {
      return invalidQuery(c, "since must be an ISO 8601 time with a zone, as the last answer's now.");
    }
    return c.json(await changedDates(deps.db, webScope(c.get("user")), since));
  });

  app.get("/api/diary/calendar", async (c) => {
    const result = await readCalendar(webDeps(deps.db, c.get("user")), c.req.query("month") ?? "");
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  return app;
}
