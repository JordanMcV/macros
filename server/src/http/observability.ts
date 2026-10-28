import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Db } from "../db/client.ts";
import { addLogContext, currentRequestId, describeError, log, withLogContext } from "../log.ts";
import type { EdgeEnv, Listener } from "./edge.ts";

// Gives every request an id, carries it (and later the user and client) on every log line, and
// writes one access line per request. The path is logged without its query string.
export function requestLog(listener: Listener): MiddlewareHandler<EdgeEnv> {
  return (c, next) => {
    const requestId = randomUUID();
    return withLogContext({ request_id: requestId, listener }, async () => {
      const started = performance.now();
      try {
        await next();
      } finally {
        c.header("x-request-id", requestId);
        log.info("[Http] Request", {
          method: c.req.method,
          path: c.req.path,
          status: c.res.status,
          duration_ms: Math.round(performance.now() - started),
        });
      }
    });
  };
}

export const logClientIp: MiddlewareHandler<EdgeEnv> = async (c, next) => {
  addLogContext({ client_ip: c.get("clientIp") });
  await next();
};

export function onError(error: Error, c: Context) {
  if (error instanceof HTTPException) return error.getResponse();
  log.error("[Http] Unhandled error", { method: c.req.method, path: c.req.path, ...describeError(error) });
  return c.json({ error: "internal_error", request_id: currentRequestId() }, 500);
}

const READY_TIMEOUT_MS = 2_000;

// SDD 15: readiness checks the database only. An upstream source outage never fails it.
export function readyz(db: Db): (c: Context) => Promise<Response> {
  return async (c) => {
    try {
      await Promise.race([
        db.execute(sql`select 1`),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), READY_TIMEOUT_MS)),
      ]);
      return c.json({ status: "ready" });
    } catch (error) {
      log.warn("[Http] Not ready", describeError(error));
      return c.json({ status: "unavailable" }, 503);
    }
  };
}
