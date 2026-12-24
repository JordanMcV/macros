import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { accountRoutes } from "./accounts/account.ts";
import { consentRoutes } from "./accounts/consent.ts";
import { registrationRoutes } from "./accounts/registration.ts";
import { stepUpRoutes } from "./accounts/step-up.ts";
import { appRoutes } from "./api/app.ts";
import { assistantRoutes } from "./api/assistant.ts";
import { diaryRoutes } from "./api/diary.ts";
import { foodRoutes } from "./api/foods.ts";
import { goalRoutes } from "./api/goals.ts";
import { healthClaimRoutes, healthRoutes } from "./api/health.ts";
import { healthDayRoutes } from "./api/health-days.ts";
import { reportRoutes } from "./api/reports.ts";
import { savedMealRoutes } from "./api/saved-meals.ts";
import { supplementRoutes } from "./api/supplements.ts";
import { settleExchange } from "./auth/grants.ts";
import { withAuthRequest } from "./auth/request-context.ts";
import {
  CLIENT_IP_HEADER,
  clientIp,
  concurrencyLimit,
  type EdgeEnv,
  fetchMetadataGuard,
  PER_IP_RULES,
  rateLimit,
  requireJson,
  routeAllowlist,
} from "./http/edge.ts";
import { logClientIp, onError, requestLog } from "./http/observability.ts";
import { FixedWindowCounter } from "./http/rate.ts";
import { htmlSecurityHeaders, mountSpa } from "./http/spa.ts";
import type { GateDeps } from "./mcp/gate.ts";
import { mcpRoute } from "./mcp/route.ts";

export interface AppDeps extends GateDeps {
  edge: Edge;
}

// SDD 8.3. Everything else is absent, whatever a later route mounts.
export const PUBLIC_ROUTES = [
  "/healthz",
  "/.well-known/",
  "/jwks",
  "/mcp",
  "/error",
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/token",
  "/oauth2/revoke",
  "/passkey/generate-authenticate-options",
  "/passkey/verify-authentication",
  "/get-session",
  "/sign-out",
  // The web shell (plan step 1.11): its pages and static files.
  "/",
  "/sign-in",
  "/consent",
  "/link",
  "/account",
  "/diary",
  "/diary/",
  "/foods",
  "/foods/new",
  "/goals",
  "/reports",
  "/app/link",
  "/assets/",
  "/favicon.svg",
  // The consent page's data (plan step 1.11).
  "/api/consent",
  // Invite, device link, and recovery redemption.
  "/api/links/",
  // The signed-in user's own settings, behind step-up where SDD 9.1 asks for it.
  "/api/account",
  "/api/account/",
  // The diary (plan M2), the web's view of the same operations the MCP tools run, and the foods,
  // goals, and reports around it (web/src/api/diary-contract.ts).
  "/api/diary/",
  "/api/foods",
  "/api/foods/",
  "/api/saved-meals",
  "/api/saved-meals/",
  "/api/goals",
  "/api/goals/impact",
  "/api/reports",
  // The in-app assistant: one chat turn, reading a label photo, and confirming a food it proposed.
  "/api/assistant/turns",
  "/api/assistant/labels",
  "/api/assistant/supplement-labels",
  "/api/assistant/proposals/",
  // The Apple Health shortcut, with a Health export token only (SDD 12.3).
  "/api/health-export/claim",
  // The iPhone app: its sign-in link and code exchange, and the Health values it uploads.
  "/api/app/",
  "/api/health/days/",
  "/api/supplements/",
];

const MAX_BODY_BYTES = 256 * 1024;
// The routes that take a photo in their JSON.
const PHOTO_ROUTES = new Set([
  "/api/assistant/turns",
  "/api/assistant/labels",
  "/api/assistant/supplement-labels",
]);
const MAX_PHOTO_BODY_BYTES = 3 * 1024 * 1024;
const MAX_IN_FLIGHT = 64;

// Middleware instances created once per process, so the caps count the whole process.
export function createEdge(maxInFlight = MAX_IN_FLIGHT) {
  return {
    concurrency: concurrencyLimit(maxInFlight),
    perIp: rateLimit(PER_IP_RULES),
    healthClaims: new FixedWindowCounter(),
  };
}
export type Edge = ReturnType<typeof createEdge>;

// Better Auth reads the client IP from this header for its sessions and limiter. The edge
// overwrites whatever the caller sent.
function withClientIp(request: Request, ip: string | undefined): Request {
  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IP_HEADER);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  return new Request(request, { headers });
}

export function createPublicApp(deps: AppDeps) {
  const app = new Hono<EdgeEnv>();
  app.onError(onError);
  app.use(requestLog);
  app.use(htmlSecurityHeaders);
  app.use(deps.edge.concurrency);
  app.use(clientIp(deps.config.TRUSTED_PROXY_IP));
  app.use(logClientIp);
  app.use(routeAllowlist(PUBLIC_ROUTES));
  app.use(fetchMetadataGuard([deps.config.PUBLIC_ORIGIN]));
  app.use(deps.edge.perIp);
  // After the cheap refusals, so an unwanted request never gets its body buffered.
  const limitBody = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => c.json({ error: "payload_too_large" }, 413) });
  const bodyLimits = { photo: limitBody(MAX_PHOTO_BODY_BYTES), other: limitBody(MAX_BODY_BYTES) };
  app.use((c, next) => bodyLimits[PHOTO_ROUTES.has(c.req.path) ? "photo" : "other"](c, next));
  // The app's own write routes take JSON only. OAuth token and revoke are form-encoded and are not under /api.
  app.on(["POST", "PUT", "PATCH", "DELETE"], "/api/*", requireJson);
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.route("/", registrationRoutes(deps));
  app.route("/", consentRoutes(deps));
  app.route("/", accountRoutes(deps));
  app.route("/", stepUpRoutes(deps));
  app.route("/", diaryRoutes(deps));
  app.route("/", foodRoutes(deps));
  app.route("/", savedMealRoutes(deps));
  app.route("/", goalRoutes(deps));
  app.route("/", reportRoutes(deps));
  app.route("/", assistantRoutes(deps));
  app.route("/", healthRoutes(deps));
  app.route("/", healthClaimRoutes(deps));
  app.route("/", appRoutes(deps));
  app.route("/", healthDayRoutes(deps));
  app.route("/", supplementRoutes(deps));
  mountSpa(app, deps.config.WEB_DIST_DIR);
  const mcp = mcpRoute(deps);
  app.all("/mcp", (c) => mcp(c.req.raw));
  app.on(["GET", "POST"], "*", (c) =>
    withAuthRequest(() =>
      settleExchange(deps.db, c.req.raw.signal, () =>
        deps.auth.handler(withClientIp(c.req.raw, c.get("clientIp"))),
      ),
    ),
  );
  return app;
}
