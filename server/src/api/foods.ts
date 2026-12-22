import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import type { BarcodeLookup } from "../foods/barcode-lookup.ts";
import { foodService, LIST_LIMIT_MAX, SEARCH_DEFAULT_LIMIT } from "../foods/service.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { intQuery, invalidQuery, serviceError, webDeps } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
  barcodeLookup?: BarcodeLookup;
}

// The food routes of web/src/api/diary-contract.ts on m4/web. Search and create take the
// search_foods and create_food tool shapes, so the web and the MCP connector run the same code.
const LIST_DEFAULT = 30;

export function foodRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  app.use("/api/foods", requireUser(deps));
  app.use("/api/foods/*", requireUser(deps));
  const foods = (user: Parameters<typeof webDeps>[1]) =>
    foodService({ ...webDeps(deps.db, user), barcodeLookup: deps.barcodeLookup });

  // ?q=<text> or ?barcode=<digits>, and limit 1..20. The tool schema checks exactly one of them.
  app.get("/api/foods/search", async (c) => {
    const limit = intQuery(c.req.query("limit"), SEARCH_DEFAULT_LIMIT);
    const query = c.req.query("q");
    const barcode = c.req.query("barcode");
    const result = await foods(c.get("user")).search({
      ...(query !== undefined ? { query } : {}),
      ...(barcode !== undefined ? { barcode } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  for (const list of ["recent", "frequent"] as const) {
    app.get(`/api/foods/${list}`, async (c) => {
      const limit = intQuery(c.req.query("limit"), LIST_DEFAULT) ?? LIST_DEFAULT;
      if (!Number.isInteger(limit))
        return invalidQuery(c, `limit must be an integer from 1 to ${LIST_LIMIT_MAX}.`);
      const result = await foods(c.get("user"))[list](limit);
      return result.ok ? c.json(result.value) : serviceError(c, result.error);
    });
  }

  // ?food_id=<uuid>&date=YYYY-MM-DD&meal=<meal>: date and meal are where the food is going, whose
  // foods are left out.
  app.get("/api/foods/pairings", async (c) => {
    const result = await foods(c.get("user")).pairings({
      food_id: c.req.query("food_id"),
      date: c.req.query("date"),
      meal: c.req.query("meal"),
    });
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  app.get("/api/foods/mine", async (c) => {
    const result = await foods(c.get("user")).mine();
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // One of the user's own foods, for its editor.
  app.get("/api/foods/:id", async (c) => {
    const result = await foods(c.get("user")).getCustom(c.req.param("id"));
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // Body: { name?, brand?, barcode?, servings?, nutrients? }.
  app.patch("/api/foods/:id", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const result = await foods(c.get("user")).editCustom(c.req.param("id"), body);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // Body: {}. The edge requires JSON for every /api write.
  app.delete("/api/foods/:id", async (c) => {
    const result = await foods(c.get("user")).deleteCustom(c.req.param("id"));
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  // Body: the create_food input. The edge requires JSON for every /api write.
  app.post("/api/foods", async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    const result = await foods(c.get("user")).createFood(body as never);
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  return app;
}
