import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { reportService } from "../reports/service.ts";
import { serviceError, webDeps } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
}

// The report route of web/src/api/diary-contract.ts on m4/web: the get_summary output with each
// day's goal and adherence, and the goal in force on `to`.
export function reportRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  app.use("/api/reports", requireUser(deps));

  // ?from=YYYY-MM-DD&to=YYYY-MM-DD, at most 366 days. The get_summary input schema checks them.
  app.get("/api/reports", async (c) => {
    const from = c.req.query("from");
    const to = c.req.query("to");
    const result = await reportService(webDeps(deps.db, c.get("user"))).summary({
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    } as { from: string; to: string });
    return result.ok ? c.json(result.value) : serviceError(c, result.error);
  });

  return app;
}
