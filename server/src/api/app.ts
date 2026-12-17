import { mcpSchemas } from "@macros/shared";
import { Hono } from "hono";
import { z } from "zod";
import { StepUpError, stepUpScope, withStepUp } from "../accounts/step-up.ts";
import {
  APP_REDIRECT,
  APP_SECRET_FORMAT,
  createLinkCode,
  deviceName,
  exchangeLinkCode,
  linkState,
  listAppTokens,
  pkceChallenge,
  pkceVerifier,
  revokeAppTokenInTx,
} from "../app-tokens/tokens.ts";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { log } from "../log.ts";
import { invalidRequest } from "./responses.ts";

interface Deps {
  config: Config;
  db: Db;
  auth: Auth;
}

const NO_STORE = { "cache-control": "no-store" };

const linkRequest = z.object({ challenge: pkceChallenge, state: linkState });
const tokenRequest = z.object({ code: z.string(), verifier: z.string(), device_name: deviceName });

const readBody = async (c: { req: { json: () => Promise<unknown> } }) =>
  ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;

// The iPhone app's sign-in (plan "Sign-in"): the /app/link page issues a one-time code after
// step-up, the app exchanges it with its PKCE verifier for an app token, and the Account page lists
// and revokes the tokens.
export function appRoutes(deps: Deps) {
  const { db } = deps;
  const app = new Hono<SessionEnv>();
  const signedIn = requireUser(deps);

  // POST /api/app/link-codes { challenge, state, step_up } -> { redirect } to the app's URL scheme.
  app.post("/api/app/link-codes", signedIn, async (c) => {
    const user = c.get("user");
    const body = await readBody(c);
    const parsed = linkRequest.safeParse(body);
    if (!parsed.success) return invalidRequest(c, parsed.error);
    try {
      const issued = await withStepUp(
        deps,
        user,
        stepUpScope("app_link.create"),
        body.step_up,
        async (tx, profile) => {
          const result = await createLinkCode(tx, profile, parsed.data.challenge);
          if (result === "limit") throw new StepUpError(409, "app_token_limit");
          return result;
        },
      );
      log.info("[App] Link code issued", { app_link_id: issued.id });
      const redirect = new URL(APP_REDIRECT);
      redirect.searchParams.set("code", issued.code);
      redirect.searchParams.set("state", parsed.data.state);
      return c.json({ redirect: redirect.toString() }, 201, NO_STORE);
    } catch (error) {
      if (error instanceof StepUpError) return c.json({ error: error.code }, error.status);
      throw error;
    }
  });

  // POST /api/app/token { code, verifier, device_name } -> { token, token_id, user }. No cookie: the
  // code and the verifier are the authority. One error for every bad code, so none can be told apart.
  app.post("/api/app/token", async (c) => {
    const parsed = tokenRequest.safeParse(await readBody(c));
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const { code, verifier, device_name } = parsed.data;
    const invalid = () => c.json({ error: "invalid_code" }, 400, NO_STORE);
    if (!APP_SECRET_FORMAT.test(code) || !pkceVerifier.safeParse(verifier).success) return invalid();
    const outcome = await exchangeLinkCode(db, { code, verifier, deviceName: device_name });
    if (outcome.status === "invalid_code") {
      log.warn("[App] Code exchange refused");
      return invalid();
    }
    if (outcome.status === "limit") return c.json({ error: "app_token_limit" }, 409, NO_STORE);
    log.info("[App] Token issued", { user_id: outcome.profile.userId, app_id: outcome.row.id });
    return c.json(
      {
        token: outcome.token,
        token_id: outcome.row.id,
        user: { id: outcome.profile.userId, name: outcome.profile.displayName },
      },
      200,
      NO_STORE,
    );
  });

  app.get("/api/app/me", signedIn, (c) => {
    const user = c.get("user");
    if (!user.appTokenId) return c.json({ error: "app_token_required" }, 400);
    return c.json({
      user: { id: user.id, name: user.displayName },
      token_id: user.appTokenId,
      time_zone: user.timeZone,
      // Chat and label photos need the OpenRouter key; the app says so before a first message.
      assistant_enabled: Boolean(deps.config.OPENROUTER_API_KEY),
    });
  });

  // Sign out in the app: the calling token ends.
  app.post("/api/app/token/revoke", signedIn, async (c) => {
    const user = c.get("user");
    const id = user.appTokenId;
    if (!id) return c.json({ error: "app_token_required" }, 400);
    await db.transaction((tx) => revokeAppTokenInTx(tx, user.id, id, "app"));
    log.info("[App] Token revoked by the app", { app_id: id });
    return c.body(null, 204);
  });

  app.get("/api/account/app-tokens", signedIn, async (c) => {
    return c.json({ app_tokens: await listAppTokens(db, c.get("user").id) });
  });

  // POST /api/account/app-tokens/:id/revoke { step_up }, the same as Disconnect for an OAuth grant.
  app.post("/api/account/app-tokens/:id/revoke", signedIn, async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!mcpSchemas.id.safeParse(id).success) return c.json({ error: "not_found" }, 404);
    try {
      await withStepUp(
        deps,
        user,
        stepUpScope("app_token.revoke", id),
        (await readBody(c)).step_up,
        async (tx) => {
          if (!(await revokeAppTokenInTx(tx, user.id, id, "account")))
            throw new StepUpError(404, "not_found");
        },
      );
    } catch (error) {
      if (error instanceof StepUpError) return c.json({ error: error.code }, error.status);
      throw error;
    }
    log.info("[App] Token revoked from the Account page", { app_id: id });
    return c.json({ revoked: true });
  });

  return app;
}
