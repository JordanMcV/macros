import { requireMcpAuth } from "@better-auth/mcp";
import type { Auth } from "../auth/auth.ts";
import { MCP_SCOPES, mcpResource } from "../auth/auth.ts";
import { isGrantActive } from "../auth/grants.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import type { BarcodeLookup } from "../foods/barcode-lookup.ts";
import { FixedWindowCounter } from "../http/rate.ts";
import { addLogContext, log } from "../log.ts";

export type McpClaims = Parameters<Parameters<typeof requireMcpAuth>[1]>[1];
type McpHandler = (request: Request, claims: McpClaims) => Promise<Response>;

// Write implies read, because every write returns the day totals (SDD 9.3).
export const isScopeSatisfied = (required: string, granted: ReadonlySet<string>) =>
  granted.has(required) || (required === "macros:read" && granted.has("macros:write"));

// JOSE checks exp only when a token has one. Every token we issue carries these.
const REQUIRED_CLAIMS = ["exp", "iat", "sub", "aud", "iss", "gid"] as const;

// Per user and per grant: all Claude users share Anthropic's egress range, so per-IP limits on /mcp
// would throttle everyone together (SDD 8.4).
const LIMITS = { user: { limit: 120, windowMs: 60_000 }, grant: { limit: 60, windowMs: 60_000 } };

export const resourceMetadataUrl = (config: Config) =>
  `${config.PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp`;

export interface GateDeps {
  config: Config;
  db: Db;
  auth: Auth;
  // Loopback URL of this server's /jwks, so token checks never hairpin through Funnel.
  jwksUrl: string;
  // The Open Food Facts lookup on a barcode miss, one per process so its rate limits hold.
  // Undefined while OFF_USER_AGENT_CONTACT is unset.
  barcodeLookup?: BarcodeLookup;
}

function invalidToken(config: Config, description: string): Response {
  return Response.json(
    { error: "invalid_token", error_description: description },
    {
      status: 401,
      headers: {
        "www-authenticate": `Bearer error="invalid_token", error_description="${description}", resource_metadata="${resourceMetadataUrl(config)}"`,
      },
    },
  );
}

// requireMcpAuth verifies signature, issuer, audience, expiry, azp, and scope. The gate then
// requires the claims JOSE leaves optional, checks the grant on every call (a JWT stays valid until
// exp), and applies the per-user and per-grant limits.
export function mcpGate(deps: GateDeps, handler: McpHandler, counter = new FixedWindowCounter()) {
  return requireMcpAuth(
    deps.auth,
    async (request, claims) => {
      const missing = REQUIRED_CLAIMS.filter((claim) => claims[claim] === undefined);
      if (missing.length) {
        log.warn("[MCP] Token without required claims", { missing });
        return invalidToken(deps.config, "The access token is missing required claims.");
      }
      addLogContext({ user_id: String(claims.sub), client: String(claims.azp) });
      if (!(await isGrantActive(deps.db, claims.gid, claims.sub, claims.azp))) {
        log.warn("[MCP] Inactive grant", { grant_id: claims.gid });
        return invalidToken(deps.config, "The connection was revoked.");
      }
      for (const [scope, key] of [
        ["user", `user:${claims.sub}`],
        ["grant", `grant:${claims.gid}`],
      ] as const) {
        const result = counter.hit(key, LIMITS[scope].limit, LIMITS[scope].windowMs);
        if (!result.ok) {
          log.warn("[MCP] Rate limit reached", { scope, grant_id: claims.gid });
          return Response.json(
            { error: "rate_limited" },
            { status: 429, headers: { "retry-after": String(result.retryAfter) } },
          );
        }
      }
      return handler(request, claims);
    },
    {
      resource: mcpResource(deps.config),
      issuer: deps.config.PUBLIC_ORIGIN,
      jwksUrl: deps.jwksUrl,
      requiredScopes: ["macros:read"],
      challengeScopes: [...MCP_SCOPES],
      isScopeSatisfied,
    },
  );
}
