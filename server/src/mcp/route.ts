import { mcpSchemas } from "@macros/shared";
import { type AuthInfo, createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { oauthClient, userProfiles } from "../db/schema.ts";
import { describeError, log } from "../log.ts";
import { mcpScope } from "../repository/index.ts";
import { type GateDeps, mcpGate, resourceMetadataUrl } from "./gate.ts";
import { DIARY_TOOLS, type McpCaller, registerDiaryTools } from "./tools.ts";

interface CallerExtra {
  caller: McpCaller;
}

// One server instance per request, for the token's user (SDD 13).
function buildServer(deps: GateDeps, authInfo: AuthInfo | undefined) {
  const caller = (authInfo?.extra as CallerExtra | undefined)?.caller;
  if (!caller) throw new Error("MCP request without a verified caller");
  // The tool list never changes, and without listChanged false the SDK keeps a subscriptions/listen
  // stream open, holding a shared subscription slot, after its grant is revoked.
  const server = new McpServer(
    { name: "macros", version: "0.2.0" },
    { capabilities: { tools: { listChanged: false } } },
  );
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

const TOOL_NAMES = new Set(DIARY_TOOLS.map(({ tool }) => tool.name));

// The SDK answers an unknown tool with "Tool <name> not found" before any handler runs, on both
// protocol versions, so a caller's text would reach the model. Calls to a name we do not register
// are refused here with fixed text. Every other message passes through untouched.
async function unknownToolCall(request: Request): Promise<Response | undefined> {
  let body: unknown;
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return undefined;
  }
  const messages = Array.isArray(body) ? body : [body];
  const unknown = messages.filter(
    (message): message is { id?: unknown; params?: { name?: unknown } } =>
      !!message &&
      typeof message === "object" &&
      (message as { method?: unknown }).method === "tools/call" &&
      !TOOL_NAMES.has(String((message as { params?: { name?: unknown } }).params?.name)),
  );
  if (unknown.length === 0) return undefined;
  log.info("[MCP] Unknown tool refused", { tools: unknown.length });
  const refusal = (id: unknown) => ({
    jsonrpc: "2.0",
    id: typeof id === "string" || typeof id === "number" ? id : null,
    error: { code: -32602, message: "Unknown tool. Call tools/list to see the tools this server has." },
  });
  const payload = Array.isArray(body)
    ? unknown.map((message) => refusal(message.id))
    : refusal(unknown[0]?.id);
  return Response.json(payload);
}

// Stateless Streamable HTTP, POST only.
export function mcpRoute(deps: GateDeps) {
  const handler = createMcpHandler((ctx) => buildServer(deps, ctx.authInfo), {
    legacy: deps.config.MCP_LEGACY,
    onerror: (error) => log.warn("[MCP] Request rejected or failed", describeError(error)),
  });
  const gate = mcpGate(deps, async (request, claims) => {
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    const refused = await unknownToolCall(request);
    if (refused) return refused;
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
