import { and, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { audit } from "../audit.ts";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { oauthClient, oauthGrants, passkey } from "../db/schema.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { log } from "../log.ts";
import { issueLink } from "./links.ts";

interface Deps {
  config: Config;
  db: Db;
  auth: Auth;
}

// The signed-in user's own account. Changes that SDD 9.1 guards with step-up are in step-up.ts.
export function accountRoutes(deps: Deps) {
  const { config, db } = deps;
  const app = new Hono<SessionEnv>();
  app.use("/api/account/*", requireUser(deps));
  app.use("/api/account", requireUser(deps));

  app.get("/api/account", (c) => {
    const user = c.get("user");
    return c.json({ user_id: user.id, display_name: user.displayName, role: user.role });
  });

  app.get("/api/account/passkeys", async (c) => {
    const passkeys = await db
      .select({
        id: passkey.id,
        name: passkey.name,
        created_at: passkey.createdAt,
        device_type: passkey.deviceType,
        aaguid: passkey.aaguid,
      })
      .from(passkey)
      .where(eq(passkey.userId, c.get("user").id))
      .orderBy(passkey.createdAt);
    return c.json({ passkeys });
  });

  app.get("/api/account/grants", async (c) => {
    const grants = await db
      .select({
        id: oauthGrants.id,
        client_id: oauthGrants.clientId,
        client_name: oauthClient.name,
        scopes: oauthGrants.scopes,
        created_at: oauthGrants.createdAt,
      })
      .from(oauthGrants)
      .leftJoin(oauthClient, eq(oauthClient.clientId, oauthGrants.clientId))
      .where(and(eq(oauthGrants.userId, c.get("user").id), isNull(oauthGrants.revokedAt)))
      .orderBy(desc(oauthGrants.createdAt));
    return c.json({ grants });
  });

  app.post("/api/account/device-links", async (c) => {
    const link = await issueDeviceLink(db, config, c.get("user").id);
    return c.json({ url: link.url, expires_at: link.expiresAt }, 201);
  });

  return app;
}

export async function issueDeviceLink(db: Db, config: Config, userId: string) {
  const link = await db.transaction(async (tx) => {
    const issued = await issueLink(tx, config.PUBLIC_ORIGIN, {
      kind: "device",
      targetUserId: userId,
      issuedBy: userId,
    });
    await audit(tx, {
      kind: "account.device_link_issued",
      userId,
      actorId: userId,
      meta: { link_id: issued.id },
    });
    return issued;
  });
  log.info("[Accounts] Device link issued", { link_id: link.id });
  return link;
}
