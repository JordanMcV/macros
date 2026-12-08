import { isIsoDate } from "@macros/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { log } from "../log.ts";
import { dataFor, webScope } from "../repository/index.ts";
import { invalidRequest } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
}

// Each value is what Apple Health holds for the day, or null when it holds none. The upper bounds
// only refuse values that no day can have.
const value = (max: number) => z.number().nonnegative().max(max).nullable();
const healthDay = z.strictObject({
  active_kcal: value(20_000),
  basal_kcal: value(20_000),
  steps: value(500_000),
  weight_kg: value(1_000),
});

// PUT /api/health/days/:date: the iPhone app uploads the day's activity totals from Apple Health.
// Active energy fills the day's exercise when the user has set no manual value.
export function healthDayRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();

  app.put("/api/health/days/:date", requireUser(deps), async (c) => {
    const date = c.req.param("date");
    if (!isIsoDate(date) || date < "0001-01-01") {
      return c.json({ error: "invalid_date", message: "Use YYYY-MM-DD." }, 400);
    }
    const parsed = healthDay.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const user = c.get("user");
    await dataFor(deps.db, webScope(user)).healthMetrics.put(date, {
      activeKcal: parsed.data.active_kcal,
      basalKcal: parsed.data.basal_kcal,
      steps: parsed.data.steps,
      weightKg: parsed.data.weight_kg,
    });
    log.info("[Health] Day metrics saved", { date });
    return c.body(null, 204);
  });

  return app;
}
