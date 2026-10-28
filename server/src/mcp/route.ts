import { type AuthInfo, createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeError, log } from "../log.ts";
import { type GateDeps, mcpGate, resourceMetadataUrl } from "./gate.ts";

// Placeholder until M2 adds the diary tools (SDD 13.2). It proves the gate and the transport.
function buildServer(authInfo: AuthInfo | undefined) {
  const userId = authInfo?.extra?.userId;
  if (typeof userId !== "string") throw new Error("MCP request without a verified user");
  const server = new McpServer({ name: "macros", version: "0.1.0" });
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description: "Return the macros user and connection this token belongs to.",
      inputSchema: z.object({}),
      outputSchema: z.object({ user_id: z.string(), grant_id: z.string(), scopes: z.array(z.string()) }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const result = {
        user_id: userId,
        grant_id: String(authInfo?.extra?.grantId),
        scopes: authInfo?.scopes ?? [],
      };
      return { content: [{ type: "text", text: "Connected." }], structuredContent: result };
    },
  );
  return server;
}

// Stateless Streamable HTTP, POST only. One server instance per request, scoped to the token's user.
export function mcpRoute(deps: GateDeps) {
  const handler = createMcpHandler((ctx) => buildServer(ctx.authInfo), {
    legacy: deps.config.MCP_LEGACY,
    onerror: (error) => log.warn("[MCP] Request rejected or failed", describeError(error)),
  });
  const gate = mcpGate(deps, (request, claims) =>
    handler.fetch(request, {
      authInfo: {
        token: request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
        clientId: String(claims.azp),
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resourceMetadataUrl: resourceMetadataUrl(deps.config),
        extra: { userId: claims.sub, grantId: claims.gid },
      },
    }),
  );
  return (request: Request) =>
    request.method === "POST"
      ? gate(request)
      : new Response(null, { status: 405, headers: { allow: "POST" } });
}
