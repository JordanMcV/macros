import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import { consentRequestOpen, signatureOf } from "../auth/consent-binding.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { oauthClient } from "../db/schema.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";

interface Deps {
  config: Config;
  db: Db;
  auth: Auth;
}

// The company behind each allowlisted client, by client_id host. ChatGPT's per-connector ids share
// the chatgpt.com host.
const PROVIDERS: Record<string, string> = { "claude.ai": "Anthropic", "chatgpt.com": "OpenAI" };

// GET /api/consent?<signed oauth query> -> ConsentRequest (web/src/api/contract.ts).
// The query must be signed by Better Auth, unexpired, recorded for this session when authorize sent
// the browser here, and not yet decided. 400 invalid_request otherwise.
export function consentRoutes(deps: Deps) {
  const { config, db } = deps;
  const app = new Hono<SessionEnv>();
  app.get("/api/consent", requireUser(deps), async (c) => {
    const query = new URL(c.req.url).search.slice(1);
    const sig = signatureOf(query);
    const valid =
      sig &&
      (await verifyOAuthQueryParams(query, config.BETTER_AUTH_SECRET)) &&
      (await consentRequestOpen(db, sig, c.get("user").sessionId));
    const params = new URLSearchParams(query);
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!valid || !URL.canParse(clientId) || !URL.canParse(redirectUri))
      return c.json({ error: "invalid_request" }, 400);

    const [client] = await db
      .select({ name: oauthClient.name })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, clientId));
    return c.json({
      user: { name: c.get("user").displayName },
      client: { id: clientId, name: client?.name ?? null },
      redirect_uri: redirectUri,
      scopes: (params.get("scope") ?? "").split(" ").filter(Boolean),
      provider: PROVIDERS[new URL(clientId).hostname] ?? null,
    });
  });
  return app;
}
