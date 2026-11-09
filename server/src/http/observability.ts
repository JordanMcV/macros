import { randomUUID } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { addLogContext, currentRequestId, describeError, log, withLogContext } from "../log.ts";
import type { EdgeEnv } from "./edge.ts";

// Gives every request an id, carries it (and later the user and client) on every log line, and
// writes one access line per request. The path is logged without its query string.
export const requestLog: MiddlewareHandler<EdgeEnv> = (c, next) => {
  const requestId = randomUUID();
  return withLogContext({ request_id: requestId }, async () => {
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

export const logClientIp: MiddlewareHandler<EdgeEnv> = async (c, next) => {
  addLogContext({ client_ip: c.get("clientIp") });
  await next();
};

export function onError(error: Error, c: Context) {
  if (error instanceof HTTPException) return error.getResponse();
  log.error("[Http] Unhandled error", { method: c.req.method, path: c.req.path, ...describeError(error) });
  return c.json({ error: "internal_error", request_id: currentRequestId() }, 500);
}
