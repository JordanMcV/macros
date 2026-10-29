import { mcpSchemas } from "@macros/shared";
import { type AuthInfo, createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { oauthClient, userProfiles } from "../db/schema.ts";
import { describeError, log } from "../log.ts";
import { mcpScope } from "../repository/index.ts";
import { type GateDeps, mcpGate, resourceMetadataUrl } from "./gate.ts";
import { type McpCaller, registerDiaryTools } from "./tools.ts";

interface CallerExtra {
  caller: McpCaller;
}

// One server instance per request, for the token's user (SDD 13).
function buildServer(deps: GateDeps, authInfo: AuthInfo | undefined) {
  const caller = (authInfo?.extra as CallerExtra | undefined)?.caller;
  if (!caller) throw new Error("MCP request without a verified caller");
  const server = new McpServer({ name: "macros", version: "0.2.0" });
  registerDiaryTools(server, deps.db, caller, { barcodeLookup: deps.barcodeLookup });
  return server;
}

// The diary keys each write by the verified client_id and labels it with the connected app's name,
// for example "Claude".
async function callerOf(deps: GateDeps, userId: string, grantId: string, clientId: string, scopes: string[]) {
  const [[profile], [client]] = await Promise.all([
    deps.db
      .select({ timeZone: userProfiles.timeZone })
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId)),
    deps.db.select({ name: oauthClient.name }).from(oauthClient).where(eq(oauthClient.clientId, clientId)),
  ]);
  if (!profile) throw new Error("MCP caller without a profile");
  const clientName = (client?.name || clientId).slice(0, mcpSchemas.LABEL_MAX);
  // The token's azp keys idempotency and operations; the name is what entries show.
  return { scope: mcpScope({ userId, grantId }, clientId, clientName), timeZone: profile.timeZone, scopes };
}

// Stateless Streamable HTTP, POST only.
export function mcpRoute(deps: GateDeps) {
  const handler = createMcpHandler((ctx) => buildServer(deps, ctx.authInfo), {
    legacy: deps.config.MCP_LEGACY,
    onerror: (error) => log.warn("[MCP] Request rejected or failed", describeError(error)),
  });
  const gate = mcpGate(deps, async (request, claims) => {
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    const caller = await callerOf(deps, String(claims.sub), String(claims.gid), String(claims.azp), scopes);
    return handler.fetch(request, {
      authInfo: {
        token: request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
        clientId: String(claims.azp),
        scopes,
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resourceMetadataUrl: resourceMetadataUrl(deps.config),
        extra: { caller } satisfies CallerExtra,
      },
    });
  });
  return (request: Request) =>
    request.method === "POST"
      ? gate(request)
      : new Response(null, { status: 405, headers: { allow: "POST" } });
}
