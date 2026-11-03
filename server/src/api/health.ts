import { healthClaimRequest, isIsoDate, localDate, mcpSchemas } from "@macros/shared";
import { Hono } from "hono";
import { z } from "zod";
import { StepUpError, stepUpScope, withStepUp } from "../accounts/step-up.ts";
import type { Edge } from "../app.ts";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { claimHealthDay, clearHealthClaim, findLiveHealthToken } from "../health/claim.ts";
import {
  createHealthToken,
  HEALTH_TOKEN_FORMAT,
  healthTokenLabel,
  healthTokenStart,
  listHealthTokens,
  revokeHealthToken,
} from "../health/tokens.ts";
import type { EdgeEnv } from "../http/edge.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { addLogContext, log } from "../log.ts";
import { invalidRequest } from "./responses.ts";

interface Deps {
  config: Config;
  db: Db;
  auth: Auth;
  edge: Edge;
}

// SDD 8.4, 12.3: per IP for requests without a valid token, per token for accepted ones. A
// shortcut run claims up to 14 days, and a household can share one address.
export const HEALTH_CLAIM_LIMITS = {
  unauthenticated: { limit: 10, windowMs: 60_000 },
  token: { limit: 60, windowMs: 60 * 60_000 },
};

const NO_STORE = { "cache-control": "no-store" };

const createRequest = z.object({
  label: healthTokenLabel,
  start_date: healthTokenStart.optional(),
});

// The Health export tokens on the Account page, and "Send to Apple Health again" in the day view.
export function healthRoutes(deps: Deps) {
  const { db } = deps;
  const app = new Hono<SessionEnv>();
  // accountRoutes and diaryRoutes already guard these prefixes; this keeps the routes safe alone.
  const signedIn = requireUser(deps);

  app.get("/api/account/health-tokens", signedIn, async (c) => {
    return c.json({ health_tokens: await listHealthTokens(db, c.get("user").id) });
  });

  // POST /api/account/health-tokens { label, start_date?, step_up } -> 201, the token once.
  app.post("/api/account/health-tokens", signedIn, async (c) => {
    const user = c.get("user");
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    const parsed = createRequest.safeParse(body);
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const today = localDate(new Date(), user.timeZone);
    const startDate = parsed.data.start_date ?? today;
    if (startDate > today) {
      return c.json({ error: "invalid_request", message: "The start date cannot be after today." }, 400);
    }
    try {
      const created = await withStepUp(
        deps,
        user,
        stepUpScope("health_token.create"),
        body.step_up,
        async (tx, profile) => {
          const result = await createHealthToken(tx, profile, { label: parsed.data.label, startDate });
          if (result === "limit") throw new StepUpError(409, "health_token_limit");
          return result;
        },
      );
      log.info("[Health] Export token created", { health_export_id: created.row.id });
      return c.json(
        {
          id: created.row.id,
          token: created.token,
          label: created.row.label,
          start_date: created.row.startDate,
          created_at: created.row.createdAt,
        },
        201,
        NO_STORE,
      );
    } catch (error) {
      if (error instanceof StepUpError) return c.json({ error: error.code }, error.status);
      throw error;
    }
  });

  app.post("/api/account/health-tokens/:id/revoke", signedIn, async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!mcpSchemas.id.safeParse(id).success) return c.json({ error: "not_found" }, 404);
    if (!(await revokeHealthToken(db, user.id, id))) return c.json({ error: "not_found" }, 404);
    log.info("[Health] Export token revoked", { health_export_id: id });
    return c.json({ revoked: true });
  });

  // "Send to Apple Health again": the web explains first that the user must delete the day's
  // samples in Health.
  app.post("/api/diary/days/:date/health-resend", signedIn, async (c) => {
    const date = c.req.param("date");
    if (!isIsoDate(date)) return c.json({ error: "invalid_date", message: "Use YYYY-MM-DD." }, 400);
    const outcome = await clearHealthClaim(db, c.get("user").id, date);
    if (outcome === "no_covering_token") {
      return c.json(
        {
          error: "no_covering_token",
          message:
            "No live Health export token starts on or before this day, so it would never be sent again.",
        },
        409,
      );
    }
    if (outcome === "not_claimed") return c.json({ error: "not_claimed" }, 409);
    log.info("[Health] Claim cleared", { date });
    return c.json({ date, cleared: true });
  });

  return app;
}

// Authorization: Bearer <token>, and nothing else. A cookie or an MCP access token never matches.
const bearer = (header: string | undefined) => {
  const match = /^Bearer ([^\s]+)$/i.exec(header ?? "");
  return match?.[1] && HEALTH_TOKEN_FORMAT.test(match[1]) ? match[1] : undefined;
};

// POST /api/health-export/claim (SDD 12.3). Exempt from the fetch-metadata check, on both listeners.
export function healthClaimRoutes(deps: Deps) {
  const { db, edge } = deps;
  const counter = edge.healthClaims;
  const app = new Hono<EdgeEnv>();

  app.post("/api/health-export/claim", async (c) => {
    const ipKey = `ip:${c.get("clientIp") ?? "unknown"}`;
    const { unauthenticated, token: perToken } = HEALTH_CLAIM_LIMITS;
    const limited = (retryAfter: number) =>
      c.json({ error: "rate_limited" }, 429, { "retry-after": String(retryAfter) });
    // Requests without a live token count per IP; once over the limit they get 429 instead of 401.
    const refuse = () => {
      const hit = counter.hit(ipKey, unauthenticated.limit, unauthenticated.windowMs);
      if (!hit.ok) return limited(hit.retryAfter);
      return c.json({ error: "invalid_token" }, 401, { "www-authenticate": 'Bearer error="invalid_token"' });
    };

    // A live token is governed by its own quota only, so failures from a shared address never lock
    // its owner out. A malformed header costs no database read.
    const token = bearer(c.req.header("authorization"));
    const found = token ? await findLiveHealthToken(db, token) : undefined;
    if (!found) {
      log.warn("[Health] Claim without a live token", { bearer_sent: !!c.req.header("authorization") });
      return refuse();
    }
    addLogContext({ user_id: found.userId });

    const parsed = healthClaimRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const hit = counter.hit(`token:${found.id}`, perToken.limit, perToken.windowMs);
    if (!hit.ok) {
      log.warn("[Health] Rate limit reached", { health_export_id: found.id });
      return limited(hit.retryAfter);
    }

    const outcome = await claimHealthDay(db, found, {
      test: parsed.data.test === true,
      now: () => new Date(),
    });
    if (outcome.status === "unauthorized") {
      log.warn("[Health] Claim with an inactive token", { health_export_id: found.id });
      return refuse();
    }
    log.info("[Health] Claim answered", {
      health_export_id: found.id,
      test: parsed.data.test === true,
      date: outcome.day?.date ?? null,
    });
    return c.json({ day: outcome.day }, 200, NO_STORE);
  });

  return app;
}
