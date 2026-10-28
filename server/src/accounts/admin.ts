import { and, count, desc, eq, isNull, ne } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../audit.ts";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { auditEvents, passkey, session, userProfiles } from "../db/schema.ts";
import { requireJson } from "../http/edge.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { log } from "../log.ts";
import { issueLink } from "./links.ts";

interface Deps {
  config: Config;
  db: Db;
  auth: Auth;
}

const json = async (body: Promise<unknown>) => body.catch(() => null);

// Tailnet listener only, admin role only (SDD 8.3, 9.1).
export function adminRoutes(deps: Deps) {
  const { config, db } = deps;
  const app = new Hono<SessionEnv>();
  app.use("/api/admin/*", requireUser(deps, "admin"));

  app.get("/api/admin/users", async (c) => {
    const users = await db
      .select({
        user_id: userProfiles.userId,
        display_name: userProfiles.displayName,
        role: userProfiles.role,
        disabled_at: userProfiles.disabledAt,
        created_at: userProfiles.createdAt,
        passkeys: count(passkey.id),
      })
      .from(userProfiles)
      .leftJoin(passkey, eq(passkey.userId, userProfiles.userId))
      .groupBy(userProfiles.userId)
      .orderBy(userProfiles.createdAt);
    return c.json({ users });
  });

  app.post("/api/admin/invites", requireJson, async (c) => {
    const body = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(await json(c.req.json()));
    if (!body.success) return c.json({ error: "invalid_request" }, 400);
    const actor = c.get("user").id;
    const link = await db.transaction(async (tx) => {
      const issued = await issueLink(tx, config.PUBLIC_ORIGIN, {
        kind: "invite",
        issuedBy: actor,
        inviteeName: body.data.name,
      });
      await audit(tx, { kind: "account.invite_issued", actorId: actor, meta: { link_id: issued.id } });
      return issued;
    });
    log.info("[Accounts] Invite issued", { link_id: link.id });
    return c.json({ url: link.url, expires_at: link.expiresAt }, 201);
  });

  app.post("/api/admin/users/:id/recovery-links", requireJson, async (c) => {
    const body = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(await json(c.req.json()));
    if (!body.success) return c.json({ error: "invalid_request", detail: "a reason is required" }, 400);
    const target = c.req.param("id");
    const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, target));
    if (!profile) return c.json({ error: "not_found" }, 404);
    const actor = c.get("user").id;
    const link = await db.transaction(async (tx) => {
      const issued = await issueLink(tx, config.PUBLIC_ORIGIN, {
        kind: "recovery",
        targetUserId: target,
        issuedBy: actor,
        reason: body.data.reason,
      });
      await audit(tx, {
        kind: "account.recovery_issued",
        userId: target,
        actorId: actor,
        meta: { link_id: issued.id, reason: body.data.reason },
      });
      return issued;
    });
    log.info("[Accounts] Recovery link issued", { link_id: link.id, target_user_id: target });
    return c.json({ url: link.url, expires_at: link.expiresAt }, 201);
  });

  // Suspension: sessions end now; grants are refused while it lasts and work again on re-enable.
  app.post("/api/admin/users/:id/disable", async (c) => {
    const target = c.req.param("id");
    const actor = c.get("user").id;
    if (target === actor) return c.json({ error: "cannot_disable_self" }, 409);
    const done = await db.transaction(async (tx) => {
      const [profile] = await tx
        .update(userProfiles)
        .set({ disabledAt: new Date() })
        .where(and(eq(userProfiles.userId, target), isNull(userProfiles.disabledAt)))
        .returning();
      if (!profile) return false;
      await tx.delete(session).where(eq(session.userId, target));
      await audit(tx, { kind: "account.disabled", userId: target, actorId: actor });
      return true;
    });
    return done ? c.json({ disabled: true }) : c.json({ error: "not_found" }, 404);
  });

  app.post("/api/admin/users/:id/enable", async (c) => {
    const target = c.req.param("id");
    const actor = c.get("user").id;
    const done = await db.transaction(async (tx) => {
      const [profile] = await tx
        .update(userProfiles)
        .set({ disabledAt: null })
        .where(and(eq(userProfiles.userId, target), ne(userProfiles.userId, actor)))
        .returning();
      if (!profile) return false;
      await audit(tx, { kind: "account.enabled", userId: target, actorId: actor });
      return true;
    });
    return done ? c.json({ enabled: true }) : c.json({ error: "not_found" }, 404);
  });

  app.get("/api/admin/audit", async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit")) || 100, 1), 500);
    const events = await db.select().from(auditEvents).orderBy(desc(auditEvents.at)).limit(limit);
    return c.json({ events });
  });

  return app;
}
