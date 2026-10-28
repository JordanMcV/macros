import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, MiddlewareHandler } from "hono";
import { log } from "../log.ts";
import { normalizeIp } from "../net/ip.ts";

export type Listener = "public" | "admin";
export type EdgeEnv = { Variables: { clientIp: string | undefined } };

// Header that carries the derived client IP to Better Auth. The edge always overwrites it.
export const CLIENT_IP_HEADER = "x-macros-client-ip";

export const normalizePath = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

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
export function routeAllowlist(entries: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    const path = normalizePath(c.req.path);
    const allowed = entries.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
    if (!allowed) return c.json({ error: "not_found" }, 404);
    await next();
  };
}

// Server-to-server endpoints, authenticated by client credentials, PKCE, or a bearer token.
const CROSS_SITE_ALLOWED = new Set(["/oauth2/token", "/oauth2/revoke", "/mcp"]);
// GETs that write state: this one stores a challenge row and replaces the challenge cookie.
const STATE_CHANGING_GETS = new Set(["/passkey/generate-authenticate-options"]);

// SDD 9.2: browser requests that change state must come from one of our own pages.
export function fetchMetadataGuard(allowedOrigins: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    const path = normalizePath(c.req.path);
    const method = c.req.method;
    const safeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
    const guarded = safeMethod ? STATE_CHANGING_GETS.has(path) : !CROSS_SITE_ALLOWED.has(path);
    if (!guarded) return next();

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

// Fixed-window counters per (rule, client IP), in memory. One server process serves both
// listeners, so this needs no shared store.
export function rateLimit(
  rules: readonly RateRule[],
  now: () => number = Date.now,
): MiddlewareHandler<EdgeEnv> {
  const windows = new Map<string, { start: number; count: number }>();
  let lastSweep = now();
  return async (c, next) => {
    const path = normalizePath(c.req.path);
    const rule = rules.find((candidate) => candidate.matches(c.req.method, path));
    if (!rule) return next();
    const time = now();
    if (time - lastSweep > 60_000) {
      for (const [key, window] of windows) if (time - window.start > 3_600_000) windows.delete(key);
      lastSweep = time;
    }
    const key = `${rule.name}:${c.get("clientIp") ?? "unknown"}`;
    const window = windows.get(key);
    if (!window || time - window.start >= rule.windowMs) {
      windows.set(key, { start: time, count: 1 });
      return next();
    }
    if (window.count >= rule.limit) {
      const retryAfter = Math.ceil((window.start + rule.windowMs - time) / 1000);
      log.warn("[Edge] Rate limit reached", { rule: rule.name, clientIp: c.get("clientIp"), path });
      return c.json({ error: "rate_limited" }, 429, { "retry-after": String(retryAfter) });
    }
    window.count++;
    return next();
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
  {
    name: "link-redemption",
    limit: 10,
    windowMs: 60_000,
    matches: (method, path) => method === "POST" && path.startsWith("/api/links/"),
  },
];
