import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { goalService } from "../goals/service.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { invalidQuery, serviceError, webDeps } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
}

// The goal routes of web/src/api/diary-contract.ts on m4/web. "Today" is the profile time zone's.
export function goalRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  app.use("/api/goals", requireUser(deps));
  app.use("/api/goals/*", requireUser(deps));
  const goals = (user: Parameters<typeof webDeps>[1]) => goalService(webDeps(deps.db, user));

  app.get("/api/goals", async (c) => c.json(await goals(c.get("user")).get()));

  // The logged days a goal from effective_from restates, for the warning before a backdated save.
  app.get("/api/goals/impact", async (c) => {
    const effectiveFrom = c.req.query("effective_from");
    if (effectiveFrom === undefined) return invalidQuery(c, "effective_from is required.");
    const result = await goals(c.get("user")).impact(effectiveFrom);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // Body: { idempotency_key, effective_from, energy_kcal, protein_g, carbohydrate_g, fat_g }.
  app.post("/api/goals", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const result = await goals(c.get("user")).set(body as never);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  return app;
}
