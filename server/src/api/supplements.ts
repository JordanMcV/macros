import { isIsoDate, localDate } from "@macros/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { requireUser, type SessionEnv, type SessionUser } from "../http/session.ts";
import { log } from "../log.ts";
import { dataFor, webScope } from "../repository/index.ts";
import type { Supplement, SupplementDose } from "../repository/supplements.ts";
import { FORMS, identify, MAX_COUNT, MAX_NUTRIENTS, nutrientInput } from "../supplements/nutrients.ts";
import { invalidRequest } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
}

// The Health sync reads the doses of one batch of days in one request.
const MAX_DOSE_DATES = 31;

const count = z.int().min(1).max(MAX_COUNT);
const supplementBody = z.strictObject({
  name: z.string().trim().min(1).max(100),
  brand: z.string().trim().min(1).max(100).nullable().default(null),
  form: z.enum(FORMS),
  dose_count: count,
  every_day: z.boolean(),
  // The number of pieces the nutrient amounts are for, as the label prints them.
  label_count: count,
  nutrients: z.array(nutrientInput).max(MAX_NUTRIENTS),
});
const takeBody = z.strictObject({ supplement_ids: z.array(z.uuid()).min(1).max(100) });
const untakeBody = z.strictObject({ dose_ids: z.array(z.uuid()).min(1).max(100) });

const presentSupplement = (row: Supplement) => ({
  supplement_id: row.id,
  name: row.name,
  brand: row.brand,
  form: row.form,
  dose_count: row.doseCount,
  every_day: row.everyDay,
  label_count: row.labelCount,
  nutrients: row.nutrients,
});

const presentDose = (row: SupplementDose) => ({
  dose_id: row.id,
  supplement_id: row.supplementId,
  date: row.localDate,
  taken_at: row.takenAt?.toISOString() ?? null,
  name: row.name,
  form: row.form,
  dose_count: row.doseCount,
  nutrients: row.nutrients,
});

const validDate = (date: string) => isIsoDate(date) && date >= "0001-01-01";

// Supplements the user saved, and the doses they logged. They are separate from the food diary: no
// dose changes a day's food totals.
export function supplementRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  app.use("/api/supplements/*", requireUser(deps));
  const data = (user: SessionUser) => dataFor(deps.db, webScope(user)).supplements;
  const badDate = (c: Context) => c.json({ error: "invalid_date", message: "Use YYYY-MM-DD." }, 400);

  const day = async (user: SessionUser, date: string) => {
    const [saved, doses] = [await data(user).list(), await data(user).doses([date])];
    return {
      date,
      time_zone: user.timeZone,
      supplements: saved.map(presentSupplement),
      doses: doses.map(presentDose),
    };
  };

  app.get("/api/supplements/days/:date", async (c) => {
    const date = c.req.param("date");
    return validDate(date) ? c.json(await day(c.get("user"), date)) : badDate(c);
  });

  // GET /api/supplements/doses?dates=2026-12-01,2026-12-02
  app.get("/api/supplements/doses", async (c) => {
    const dates = (c.req.query("dates") ?? "").split(",");
    if (dates.length > MAX_DOSE_DATES || !dates.every(validDate)) return badDate(c);
    return c.json({ doses: (await data(c.get("user")).doses(dates)).map(presentDose) });
  });

  // Creates or replaces. The app makes the id, so a repeated request saves the same supplement.
  app.put("/api/supplements/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return c.json({ error: "not_found" }, 404);
    const parsed = supplementBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const { dose_count, every_day, label_count, nutrients, ...rest } = parsed.data;
    const row = await data(c.get("user")).put(id, {
      ...rest,
      doseCount: dose_count,
      everyDay: every_day,
      labelCount: label_count,
      nutrients: nutrients.map((nutrient) => ({ ...nutrient, ...identify(nutrient.name) })),
    });
    if (!row) return c.json({ error: "not_found" }, 404);
    log.info("[Supplements] Supplement saved", { supplement_id: id, nutrients: nutrients.length });
    return c.json({ supplement: presentSupplement(row) });
  });

  app.delete("/api/supplements/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return c.json({ error: "not_found" }, 404);
    await data(c.get("user")).remove(id);
    log.info("[Supplements] Supplement deleted", { supplement_id: id });
    return c.body(null, 204);
  });

  // Both answer the day, and both are safe to repeat.
  app.post("/api/supplements/days/:date/take", async (c) => {
    const date = c.req.param("date");
    if (!validDate(date)) return badDate(c);
    const parsed = takeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const user = c.get("user");
    const now = new Date();
    // A dose logged for another day has no known time.
    const takenAt = date === localDate(now, user.timeZone) ? now : null;
    const ids = parsed.data.supplement_ids;
    if (!(await data(user).take(ids, date, takenAt))) return c.json({ error: "supplement_not_found" }, 404);
    log.info("[Supplements] Doses logged", { date, doses: ids.length });
    return c.json(await day(user, date));
  });

  app.post("/api/supplements/days/:date/untake", async (c) => {
    const date = c.req.param("date");
    if (!validDate(date)) return badDate(c);
    const parsed = untakeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const user = c.get("user");
    await data(user).untake(parsed.data.dose_ids, date);
    log.info("[Supplements] Doses removed", { date, doses: parsed.data.dose_ids.length });
    return c.json(await day(user, date));
  });

  return app;
}
