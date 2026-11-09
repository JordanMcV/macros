import { APIError, type createAuthMiddleware } from "better-auth/api";
import { log } from "../log.ts";

export type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];
type Values = Record<string, unknown>;

export const CLAUDE_CODE_CLIENT_ID = "https://claude.ai/oauth/claude-code-client-metadata";
// Revoke too: without it an anonymous revoke with any client_id makes the CIMD plugin fetch, and
// spends the fetch budget the allowed clients need.
const GUARDED_PATHS = new Set(["/oauth2/authorize", "/oauth2/token", "/oauth2/revoke"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

function refuse(path: string, description: string, fields: Values = {}, error = "invalid_client"): never {
  log.warn("[OAuth] Refused request", { path, reason: description, ...fields });
  const status = path !== "/oauth2/authorize" && error === "invalid_client" ? "UNAUTHORIZED" : "BAD_REQUEST";
  throw new APIError(status, { error, error_description: description });
}

const asList = (value: unknown): unknown[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function assertionIdentities(assertion: unknown): unknown[] {
  if (assertion === undefined) return [];
  if (typeof assertion !== "string") return [assertion];
  try {
    const payload = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString());
    return [payload.iss, payload.sub];
  } catch {
    return [null];
  }
}

// The raw form body, when it can still be read. The token endpoint clones its request and re-reads
// the form; the authorize endpoint consumes it, and there the parsed body is all Better Auth sees.
export async function rawForm(ctx: HookContext): Promise<URLSearchParams | undefined> {
  const contentType = ctx.request?.headers.get("content-type")?.toLowerCase() ?? "";
  if (!ctx.request || ctx.request.bodyUsed || !contentType.includes("application/x-www-form-urlencoded"))
    return undefined;
  return new URLSearchParams(await ctx.request.clone().text());
}

// Every place Better Auth may read a client identity from: query, parsed body, raw form, and the
// iss and sub of a private_key_jwt assertion.
export async function requestSources(ctx: HookContext) {
  const query = (ctx.query ?? {}) as Values;
  const body = (ctx.body ?? {}) as Values;
  const form = await rawForm(ctx);
  return {
    clientIds: [
      ...asList(query.client_id),
      ...asList(body.client_id),
      ...(form?.getAll("client_id") ?? []),
      ...assertionIdentities(body.client_assertion),
    ],
    redirects: [
      ...asList(query.redirect_uri),
      ...asList(body.redirect_uri),
      ...(form?.getAll("redirect_uri") ?? []),
    ],
    resources: [...asList(query.resource), ...asList(body.resource), ...(form?.getAll("resource") ?? [])],
  };
}

// Redirects allowed per client, whatever its metadata document says at any moment. Claude Code:
// http loopback on any port. Every other client: https on its client_id's own origin.
export function redirectAllowed(clientId: string, redirectUri: string): boolean {
  if (!URL.canParse(redirectUri) || !URL.canParse(clientId)) return false;
  const redirect = new URL(redirectUri);
  if (redirect.username || redirect.password || redirect.hash) return false;
  if (clientId === CLAUDE_CODE_CLIENT_ID)
    return redirect.protocol === "http:" && LOOPBACK_HOSTS.has(redirect.hostname);
  return redirect.protocol === "https:" && redirect.origin === new URL(clientId).origin;
}

// The CIMD predicate runs only when the plugin fetches; a cached or persisted client skips it. This
// check runs on every authorize, token, and revoke request against the exact allowlist.
// Better Auth reads an initial POST /oauth2/authorize from the body only, and a GET or an internal
// continuation (after sign-in or consent, re-entering authorize with the signed query) from the
// query only (authorize-B1Bc3IL6.mjs getAuthorizationRequestParameters).
function effectiveAuthorizeSource(ctx: HookContext): Values {
  const request = ctx.request;
  const initialPost =
    request?.method === "POST" &&
    URL.canParse(request.url) &&
    new URL(request.url).pathname.replace(/\/+$/, "") === "/oauth2/authorize";
  return (initialPost ? ctx.body : ctx.query) as Values;
}

const normalizedUrl = (value: unknown) =>
  typeof value === "string" && URL.canParse(value.trim()) ? new URL(value.trim()).href : value;

export async function checkOAuthClient(ctx: HookContext, allowed: ReadonlySet<string>, resource: string) {
  const path = ctx.path;
  if (!GUARDED_PATHS.has(path)) return;
  // CIMD clients authenticate with "none" or private_key_jwt. Basic would let Better Auth pick a
  // different client than the one named in the body.
  if (path !== "/oauth2/authorize" && ctx.request?.headers.get("authorization")) {
    refuse(path, "HTTP authorization headers are not accepted at this endpoint");
  }
  // Across every source: one client id, one redirect, and only the MCP resource. Conflicts are refused.
  const { clientIds, redirects, resources } = await requestSources(ctx);
  const ids = new Set(clientIds);
  if (ids.size > 1 || [...ids].some((id) => typeof id !== "string" || id === "")) {
    refuse(path, "conflicting client identifiers");
  }
  const clientId = [...ids][0];
  if (typeof clientId !== "string" || !allowed.has(clientId)) {
    refuse(path, "client_id is not allowed on this server", { client: String(clientId ?? "").slice(0, 256) });
  }
  if (path !== "/oauth2/authorize") return;
  if (new Set(redirects.map(normalizedUrl)).size > 1) refuse(path, "exactly one redirect_uri is required");
  if (resources.some((value) => value !== resource)) {
    refuse(path, `resource must be ${resource}`, { client: clientId }, "invalid_target");
  }

  // And in the source Better Auth will actually read: each value present, as a single string.
  const effective = effectiveAuthorizeSource(ctx) ?? {};
  if (effective.client_id !== clientId) refuse(path, "client_id must be in the authorization request");
  if (typeof effective.redirect_uri !== "string" || !redirectAllowed(clientId, effective.redirect_uri)) {
    refuse(path, "redirect_uri is not allowed for this client", { client: clientId });
  }
  // Without a resource Better Auth issues an opaque token that carries no grant id.
  if (effective.resource !== resource) {
    refuse(path, `resource must be ${resource}`, { client: clientId }, "invalid_target");
  }
}
