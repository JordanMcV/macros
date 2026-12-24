import type { MiddlewareHandler } from "hono";
import { findLiveAppToken, touchAppToken } from "../app-tokens/tokens.ts";
import type { Auth } from "../auth/auth.ts";
import { sessionIsCurrent } from "../auth/epoch.ts";
import type { Db } from "../db/client.ts";
import { addLogContext, log } from "../log.ts";
import { normalizePath } from "./edge.ts";
import { FixedWindowCounter } from "./rate.ts";

export interface SessionUser {
  id: string;
  // A Better Auth session id, or "app:<token id>" for an app token, which no session id can equal.
  sessionId: string;
  displayName: string;
  timeZone: string;
  role: "admin" | "member";
  authEpoch: number;
  // Set when the request carries an iPhone app token instead of a session cookie.
  appTokenId: string | null;
}

export type SessionEnv = { Variables: { clientIp: string | undefined; user: SessionUser } };

const DATE = "\\d{4}-\\d{2}-\\d{2}";
const UUID = "[0-9a-fA-F-]{36}";

// The routes an app token may call, by method and exact path. Every other route behind
// requireUser answers 403 forbidden_for_app_token: account, step-up, export, token management,
// consent, Health export resend, and anything added later.
const APP_TOKEN_ROUTES: [string, RegExp][] = [
  ["GET", new RegExp(`^/api/diary/days/${DATE}$`)],
  ["GET", /^\/api\/diary\/calendar$/],
  ["GET", /^\/api\/diary\/changes$/],
  [
    "POST",
    /^\/api\/diary\/(log-foods|log-saved-meal|quick-add|update-entry|delete-entries|copy-meal|set-day|undo)$/,
  ],
  ["GET", /^\/api\/foods\/(search|recent|frequent|mine|pairings)$/],
  ["POST", /^\/api\/foods$/],
  ["GET", new RegExp(`^/api/foods/${UUID}$`)],
  ["PATCH", new RegExp(`^/api/foods/${UUID}$`)],
  ["DELETE", new RegExp(`^/api/foods/${UUID}$`)],
  ["GET", /^\/api\/saved-meals$/],
  ["POST", /^\/api\/saved-meals$/],
  ["GET", new RegExp(`^/api/saved-meals/${UUID}$`)],
  ["PATCH", new RegExp(`^/api/saved-meals/${UUID}$`)],
  ["DELETE", new RegExp(`^/api/saved-meals/${UUID}$`)],
  ["GET", /^\/api\/goals$/],
  ["GET", /^\/api\/goals\/impact$/],
  ["POST", /^\/api\/goals$/],
  ["GET", /^\/api\/reports$/],
  ["POST", /^\/api\/assistant\/(turns|labels|supplement-labels)$/],
  ["POST", new RegExp(`^/api/assistant/proposals/${UUID}/confirm$`)],
  ["GET", /^\/api\/app\/me$/],
  ["POST", /^\/api\/app\/token\/revoke$/],
  ["PUT", new RegExp(`^/api/health/days/${DATE}$`)],
  ["GET", new RegExp(`^/api/supplements/days/${DATE}$`)],
  ["POST", new RegExp(`^/api/supplements/days/${DATE}/(take|untake)$`)],
  ["GET", /^\/api\/supplements\/doses$/],
  ["PUT", new RegExp(`^/api/supplements/${UUID}$`)],
  ["DELETE", new RegExp(`^/api/supplements/${UUID}$`)],
];

export const appTokenAllowed = (method: string, path: string) => {
  const normalized = normalizePath(path);
  return APP_TOKEN_ROUTES.some(([allowed, pattern]) => allowed === method && pattern.test(normalized));
};

// Per IP for bearer requests without a live token, per token for accepted ones (as for the Health
// export, SDD 12.3). A first sync reads every past day with entries, one request per day.
export const APP_TOKEN_LIMITS = {
  unauthenticated: { limit: 30, windowMs: 60_000 },
  token: { limit: 300, windowMs: 60_000 },
};
const counter = new FixedWindowCounter();

const BEARER = /^Bearer ([^\s]+)$/i;

// A Better Auth session whose user has a profile and is not suspended, or a live app token on one of
// APP_TOKEN_ROUTES. A request that carries both a cookie and an Authorization header is refused, so
// a cookie never authenticates a request that also names a token.
export function requireUser(deps: { auth: Auth; db: Db }): MiddlewareHandler<SessionEnv> {
  return async (c, next) => {
    // Several routers guard overlapping paths; the first check is enough.
    if (c.get("user")) return next();
    const authorization = c.req.header("authorization");
    if (authorization !== undefined) {
      if (c.req.raw.headers.has("cookie")) return c.json({ error: "cookie_and_bearer" }, 400);
      const token = BEARER.exec(authorization)?.[1];
      const found = token ? await findLiveAppToken(deps.db, token) : undefined;
      if (!found) {
        const hit = counter.hit(
          `ip:${c.get("clientIp") ?? "unknown"}`,
          APP_TOKEN_LIMITS.unauthenticated.limit,
          APP_TOKEN_LIMITS.unauthenticated.windowMs,
        );
        if (!hit.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(hit.retryAfter) });
        log.warn("[App] Request without a live app token");
        return c.json({ error: "unauthenticated" }, 401, {
          "www-authenticate": 'Bearer error="invalid_token"',
        });
      }
      addLogContext({ user_id: found.profile.userId, client: "ios" });
      if (!appTokenAllowed(c.req.method, c.req.path)) {
        log.warn("[App] Route refused for an app token", { app_id: found.token.id });
        return c.json({ error: "forbidden_for_app_token" }, 403);
      }
      const hit = counter.hit(
        `token:${found.token.id}`,
        APP_TOKEN_LIMITS.token.limit,
        APP_TOKEN_LIMITS.token.windowMs,
      );
      if (!hit.ok) {
        log.warn("[App] Rate limit reached", { app_id: found.token.id });
        return c.json({ error: "rate_limited" }, 429, { "retry-after": String(hit.retryAfter) });
      }
      await touchAppToken(deps.db, found.token.id);
      c.set("user", {
        id: found.profile.userId,
        sessionId: `app:${found.token.id}`,
        displayName: found.profile.displayName,
        timeZone: found.profile.timeZone,
        role: found.profile.role,
        authEpoch: found.profile.authEpoch,
        appTokenId: found.token.id,
      });
      return next();
    }

    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "unauthenticated" }, 401);
    // Suspended, missing, or created under an older auth epoch (epoch.ts): treat as signed out.
    const profile = await sessionIsCurrent(deps.db, session as Parameters<typeof sessionIsCurrent>[1]);
    if (!profile) return c.json({ error: "unauthenticated" }, 401);
    c.set("user", {
      id: profile.userId,
      sessionId: session.session.id,
      displayName: profile.displayName,
      timeZone: profile.timeZone,
      role: profile.role,
      authEpoch: profile.authEpoch,
      appTokenId: null,
    });
    addLogContext({ user_id: profile.userId });
    await next();
  };
}

// The caller of a request that requireUser accepted is still signed in as `user`: the same lookups,
// run again for work that outlives the request's first check, such as an assistant turn's writes.
export async function stillSignedIn(
  deps: { auth: Auth; db: Db },
  headers: Headers,
  user: SessionUser,
): Promise<boolean> {
  if (user.appTokenId) {
    const token = BEARER.exec(headers.get("authorization") ?? "")?.[1];
    const found = token ? await findLiveAppToken(deps.db, token) : undefined;
    return found?.token.id === user.appTokenId;
  }
  const session = await deps.auth.api.getSession({ headers });
  if (!session || session.session.id !== user.sessionId) return false;
  const profile = await sessionIsCurrent(deps.db, session as Parameters<typeof sessionIsCurrent>[1]);
  return profile !== undefined;
}
