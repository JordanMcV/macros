import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { savedMealService } from "../saved-meals/service.ts";
import { intQuery, serviceError, webDeps } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
}

// The saved meal routes of the web and iPhone apps (SDD 10.7, 12.2). List and create take the
// list_saved_meals and create_saved_meal tool shapes. Edit and delete have no MCP tool. Logging is
// POST /api/diary/log-saved-meal, beside the other diary writes.
export function savedMealRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  app.use("/api/saved-meals", requireUser(deps));
  app.use("/api/saved-meals/*", requireUser(deps));
  const savedMeals = (user: Parameters<typeof webDeps>[1]) => savedMealService(webDeps(deps.db, user));

  // ?q=<part of the name>&offset=<n>: 20 saved meals per page, by name, and the number that match.
  // An empty q lists them all.
  app.get("/api/saved-meals", async (c) => {
    const query = c.req.query("q")?.trim();
    const offset = intQuery(c.req.query("offset"), 0) ?? 0;
    const result = await savedMeals(c.get("user")).list(query ? { name: query } : {}, offset);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  app.get("/api/saved-meals/:id", async (c) => {
    const result = await savedMeals(c.get("user")).get(c.req.param("id"));
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // Body: the create_saved_meal input.
  app.post("/api/saved-meals", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const result = await savedMeals(c.get("user")).create(body as never);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // Body: { version, name?, items? }.
  app.patch("/api/saved-meals/:id", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const result = await savedMeals(c.get("user")).edit(c.req.param("id"), body as never);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // Body: { version }.
  app.delete("/api/saved-meals/:id", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const result = await savedMeals(c.get("user")).delete(c.req.param("id"), body as never);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  return app;
}
