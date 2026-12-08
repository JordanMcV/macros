import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, MiddlewareHandler } from "hono";
import { log } from "../log.ts";
import { normalizeIp } from "../net/ip.ts";
import { FixedWindowCounter } from "./rate.ts";

export type EdgeEnv = { Variables: { clientIp: string | undefined } };

// Header that carries the derived client IP to Better Auth. The edge always overwrites it.
export const CLIENT_IP_HEADER = "x-macros-client-ip";

// Drops trailing slashes. A loop, not /\/+$/, which backtracks quadratically on a long run of slashes.
export function normalizePath(path: string) {
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47) end -= 1;
  return path.slice(0, end);
}

function peerAddress(c: Context): string | undefined {
  try {
    return normalizeIp(getConnInfo(c).remote.address);
  } catch {
    return undefined;
  }
}

// SDD 8.4: only the trusted proxy peer may set the client IP. The Tailscale proxy replaces any
// X-Forwarded-For value that the caller sent, so the last entry is the one it wrote.
export function resolveClientIp(
  peer: string | undefined,
  forwardedFor: string | undefined,
  trustedProxyIp: string,
) {
  if (peer !== trustedProxyIp) return peer;
  return normalizeIp(forwardedFor?.split(",").at(-1)) ?? peer;
}

export function clientIp(trustedProxyIp: string): MiddlewareHandler<EdgeEnv> {
  return async (c, next) => {
    c.set("clientIp", resolveClientIp(peerAddress(c), c.req.header("x-forwarded-for"), trustedProxyIp));
    await next();
  };
}

// The listener's route allowlist (SDD 8.3). Entries are exact paths, or prefixes ending in "/".
// "/" itself is exact: as a prefix it would allow everything. No route has an empty segment, and
// refusing "//" here keeps long slash runs away from Better Auth's own /\/+$/ path regex.
export function routeAllowlist(entries: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.path.includes("//")) return c.json({ error: "not_found" }, 404);
    const path = normalizePath(c.req.path);
    const allowed = entries.some((entry) =>
      entry.length > 1 && entry.endsWith("/") ? path.startsWith(entry) : path === entry,
    );
    if (!allowed) return c.json({ error: "not_found" }, 404);
    await next();
  };
}

// Server-to-server endpoints, authenticated by client credentials, PKCE, or a bearer token. The
// Health export claim comes from Apple Shortcuts, which sends no browser headers, and accepts no
// cookies (SDD 12.3).
// The iPhone app's code exchange is the same: no cookie, PKCE.
const CROSS_SITE_ALLOWED = new Set([
  "/oauth2/token",
  "/oauth2/revoke",
  "/mcp",
  "/api/health-export/claim",
  "/api/app/token",
]);
// GETs that write state: this one stores a challenge row and replaces the challenge cookie.
const STATE_CHANGING_GETS = new Set(["/passkey/generate-authenticate-options"]);

// The iPhone app sends an app token and no cookies. A browser on another site cannot add an
// Authorization header without a CORS preflight, which this server never grants, so such a request
// cannot carry a user's cookie or be forged by a page. requireUser checks the token.
function bearerWithoutCookie(c: Context, path: string) {
  return path.startsWith("/api/") && !!c.req.header("authorization") && !c.req.raw.headers.has("cookie");
}

// SDD 9.2: browser requests that change state must come from one of our own pages.
export function fetchMetadataGuard(allowedOrigins: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    const path = normalizePath(c.req.path);
    const method = c.req.method;
    const safeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
    const guarded = safeMethod ? STATE_CHANGING_GETS.has(path) : !CROSS_SITE_ALLOWED.has(path);
    if (!guarded || bearerWithoutCookie(c, path)) return next();

    const site = c.req.header("sec-fetch-site");
    const origin = c.req.header("origin");
    const allowed = site
      ? site === "same-origin" || site === "none"
      : !!origin && allowedOrigins.includes(origin);
    if (allowed) return next();
    log.warn("[Edge] Cross-site request refused", { method, path, secFetchSite: site, origin });
    return c.json({ error: "cross_site_request" }, 403);
  };
}

export const requireJson: MiddlewareHandler = async (c, next) => {
  const type = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return c.json({ error: "unsupported_media_type" }, 415);
  await next();
};

// Global cap on requests in flight, shared by both listeners (SDD 8.4, 16).
export function concurrencyLimit(max: number): MiddlewareHandler {
  let inFlight = 0;
  return async (c, next) => {
    if (inFlight >= max) {
      log.warn("[Edge] Concurrency cap reached", { max });
      return c.json({ error: "busy" }, 503, { "retry-after": "1" });
    }
    inFlight++;
    try {
      await next();
    } finally {
      inFlight--;
    }
  };
}

export interface RateRule {
  name: string;
  limit: number;
  windowMs: number;
  matches: (method: string, path: string) => boolean;
}

// Per (rule, client IP).
export function rateLimit(
  rules: readonly RateRule[],
  now: () => number = Date.now,
): MiddlewareHandler<EdgeEnv> {
  const counter = new FixedWindowCounter(now);
  return async (c, next) => {
    const path = normalizePath(c.req.path);
    const rule = rules.find((candidate) => candidate.matches(c.req.method, path));
    if (!rule) return next();
    const result = counter.hit(`${rule.name}:${c.get("clientIp") ?? "unknown"}`, rule.limit, rule.windowMs);
    if (result.ok) return next();
    log.warn("[Edge] Rate limit reached", { rule: rule.name, path });
    return c.json({ error: "rate_limited" }, 429, { "retry-after": String(result.retryAfter) });
  };
}

const post = (paths: string[]) => (method: string, path: string) => method === "POST" && paths.includes(path);

// SDD 8.4: per-IP limits on sign-in, consent, and link redemption.
export const PER_IP_RULES: RateRule[] = [
  {
    name: "sign-in",
    limit: 20,
    windowMs: 60_000,
    matches: (method, path) =>
      (method === "GET" && path === "/passkey/generate-authenticate-options") ||
      post(["/passkey/verify-authentication"])(method, path),
  },
  { name: "consent", limit: 20, windowMs: 60_000, matches: post(["/oauth2/consent"]) },
  // The iPhone app's link: issuing a code needs a session and step-up; the exchange needs the code.
  { name: "app-link", limit: 10, windowMs: 60_000, matches: post(["/api/app/link-codes", "/api/app/token"]) },
  {
    name: "link-redemption",
    limit: 10,
    windowMs: 60_000,
    matches: (method, path) => method === "POST" && path.startsWith("/api/links/"),
  },
];
