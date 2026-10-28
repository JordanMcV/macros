import { APIError, type createAuthMiddleware } from "better-auth/api";
import { log } from "../log.ts";

export type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];
type Values = Record<string, unknown>;

export const CLAUDE_CODE_CLIENT_ID = "https://claude.ai/oauth/claude-code-client-metadata";
const GUARDED_PATHS = new Set(["/oauth2/authorize", "/oauth2/token"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

function refuse(path: string, description: string, fields: Values = {}, error = "invalid_client"): never {
  log.warn("[OAuth] Refused request", { path, reason: description, ...fields });
  const status = path === "/oauth2/token" && error === "invalid_client" ? "UNAUTHORIZED" : "BAD_REQUEST";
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
async function requestSources(ctx: HookContext) {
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
// check runs on every authorize and token request against the exact allowlist.
export async function checkOAuthClient(ctx: HookContext, allowed: ReadonlySet<string>, resource: string) {
  const path = ctx.path;
  if (!GUARDED_PATHS.has(path)) return;
  // CIMD clients authenticate with "none" or private_key_jwt. Basic would let Better Auth pick a
  // different client than the one named in the body.
  if (path === "/oauth2/token" && ctx.request?.headers.get("authorization")) {
    refuse(path, "HTTP authorization headers are not accepted at the token endpoint");
  }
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
  if (new Set(redirects).size !== 1) refuse(path, "exactly one redirect_uri is required");
  if (!redirectAllowed(clientId, String(redirects[0]))) {
    refuse(path, "redirect_uri is not allowed for this client", { client: clientId });
  }
  // Without a resource Better Auth issues an opaque token that carries no grant id.
  if (resources.length === 0 || resources.some((value) => value !== resource)) {
    refuse(path, `resource must be ${resource}`, { client: clientId }, "invalid_target");
  }
}
