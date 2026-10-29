import { and, desc, eq, gt, lt, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../audit.ts";
import type { Auth } from "../auth/auth.ts";
import { bumpEpoch, lockProfile } from "../auth/epoch.ts";
import { lockUserTokenRows, revokeAllGrants } from "../auth/grants.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { retryOnConflict } from "../db/retry.ts";
import { accountLinks, auditEvents, session, userProfiles } from "../db/schema.ts";
import { requireJson } from "../http/edge.ts";
import { requireUser, type SessionEnv, type SessionUser } from "../http/session.ts";
import { log } from "../log.ts";
import { issueLink } from "./links.ts";

interface Deps {
  config: Config;
  db: Db;
  auth: Auth;
}

const OUTER_USER = sql.raw('"user_profiles"."user_id"');
const toIso = (value: string | Date | null) => (value ? new Date(value).toISOString() : null);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(value: string | undefined): { at: Date; id: string } | null {
  if (!value) return null;
  const [at, id] = Buffer.from(value, "base64url").toString().split("|");
  const date = new Date(at ?? "");
  return Number.isNaN(date.getTime()) || !id || !UUID.test(id) ? null : { at: date, id };
}

export class StaleAdminError extends Error {}

// Inside an admin transaction: lock the actor's and the target's profiles in user_id order, then
// check the actor is still an admin, active, and under the auth epoch of the request's session. An
// admin suspended or recovered after requireUser cannot finish the action.
export async function lockAdminAndTarget(tx: Tx, actor: SessionUser, targetId?: string) {
  const ids = [...new Set([actor.id, ...(targetId ? [targetId] : [])])].sort();
  const locked = new Map<string, Profile | undefined>();
  for (const id of ids) locked.set(id, await lockProfile(tx, id));
  const current = locked.get(actor.id);
  if (current?.role !== "admin" || current.disabledAt || current.authEpoch !== actor.authEpoch) {
    throw new StaleAdminError();
  }
  return targetId ? locked.get(targetId) : undefined;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Profile = typeof userProfiles.$inferSelect;

const json = async (body: Promise<unknown>) => body.catch(() => null);

// Tailnet listener only, admin role only (SDD 8.3, 9.1).
export function adminRoutes(deps: Deps) {
  const { config, db } = deps;
  const app = new Hono<SessionEnv>();
  app.use("/api/admin/*", requireUser(deps, "admin"));
  app.onError((error, c) => {
    if (error instanceof StaleAdminError) return c.json({ error: "unauthenticated" }, 401);
    throw error;
  });

  // AdminUserList (web/src/api/contract.ts). Correlated counts keep one row per user.
  app.get("/api/admin/users", async (c) => {
    const users = await db
      .select({
        user_id: userProfiles.userId,
        display_name: userProfiles.displayName,
        role: userProfiles.role,
        disabled_at: userProfiles.disabledAt,
        created_at: userProfiles.createdAt,
        // Explicit aliases: Drizzle renders bare column names inside sql``, which would bind to the
        // subquery's own table.
        passkeys: sql<number>`(select count(*) from passkey p where p.user_id = ${OUTER_USER})::int`,
        connected_apps: sql<number>`(select count(*) from oauth_grants g where g.user_id = ${OUTER_USER} and g.revoked_at is null)::int`,
        last_sign_in_at: sql<
          string | null
        >`(select max(a.at) from audit_events a where a.user_id = ${OUTER_USER} and a.kind = 'auth.sign_in')`,
        recovery_pending: sql<boolean>`exists (select 1 from account_links l where l.target_user_id = ${OUTER_USER} and l.kind = 'recovery' and l.consumed_at is null and l.expires_at > now())`,
      })
      .from(userProfiles)
      .orderBy(userProfiles.createdAt);
    return c.json({
      users: users.map((user) => ({ ...user, last_sign_in_at: toIso(user.last_sign_in_at) })),
    });
  });

  // AdminInviteList: invites from the last 30 days, newest first.
  app.get("/api/admin/invites", async (c) => {
    const rows = await db
      .select({
        id: accountLinks.id,
        name: accountLinks.inviteeName,
        issuer_name: userProfiles.displayName,
        created_at: accountLinks.createdAt,
        expires_at: accountLinks.expiresAt,
        consumed_at: accountLinks.consumedAt,
      })
      .from(accountLinks)
      .leftJoin(userProfiles, eq(userProfiles.userId, accountLinks.issuedBy))
      .where(
        and(eq(accountLinks.kind, "invite"), gt(accountLinks.createdAt, sql`now() - interval '30 days'`)),
      )
      .orderBy(desc(accountLinks.createdAt), desc(accountLinks.id));
    const now = Date.now();
    return c.json({
      invites: rows.map(({ consumed_at, ...invite }) => ({
        ...invite,
        name: invite.name ?? "",
        status: consumed_at ? "used" : invite.expires_at.getTime() <= now ? "expired" : "open",
      })),
    });
  });

  app.post("/api/admin/invites", requireJson, async (c) => {
    const body = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(await json(c.req.json()));
    if (!body.success) return c.json({ error: "invalid_request" }, 400);
    const actor = c.get("user").id;
    const link = await db.transaction(async (tx) => {
      await lockAdminAndTarget(tx, c.get("user"));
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
    const actor = c.get("user").id;
    const link = await db.transaction(async (tx) => {
      if (!(await lockAdminAndTarget(tx, c.get("user"), target))) return undefined;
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
    if (!link) return c.json({ error: "not_found" }, 404);
    log.info("[Accounts] Recovery link issued", { link_id: link.id, target_user_id: target });
    return c.json({ url: link.url, expires_at: link.expiresAt }, 201);
  });

  // Suspension: sessions end, grants are revoked, and the epoch moves, so nothing authenticated
  // before it (a sign-in or a code exchange in flight) survives. Re-enabling does not bring them
  // back; the user signs in and reconnects apps again.
  app.post("/api/admin/users/:id/disable", async (c) => {
    const target = c.req.param("id");
    const actor = c.get("user").id;
    if (target === actor) return c.json({ error: "cannot_disable_self" }, 409);
    const done = await retryOnConflict(() =>
      db.transaction(async (tx) => {
        const profile = await lockAdminAndTarget(tx, c.get("user"), target);
        if (!profile || profile.disabledAt) return false;
        await tx.update(userProfiles).set({ disabledAt: new Date() }).where(eq(userProfiles.userId, target));
        await bumpEpoch(tx, target);
        await lockUserTokenRows(tx, target);
        await tx.delete(session).where(eq(session.userId, target));
        await revokeAllGrants(tx, target, "suspended", actor);
        await audit(tx, { kind: "account.disabled", userId: target, actorId: actor });
        return true;
      }),
    );
    return done ? c.json({ disabled: true }) : c.json({ error: "not_found" }, 404);
  });

  app.post("/api/admin/users/:id/enable", async (c) => {
    const target = c.req.param("id");
    const actor = c.get("user").id;
    if (target === actor) return c.json({ error: "not_found" }, 404);
    const done = await db.transaction(async (tx) => {
      const profile = await lockAdminAndTarget(tx, c.get("user"), target);
      if (!profile?.disabledAt) return false;
      await tx.update(userProfiles).set({ disabledAt: null }).where(eq(userProfiles.userId, target));
      await audit(tx, { kind: "account.enabled", userId: target, actorId: actor });
      return true;
    });
    return done ? c.json({ enabled: true }) : c.json({ error: "not_found" }, 404);
  });

  app.get("/api/admin/audit", async (c) => {
    const limit = Math.min(Math.max(Math.trunc(Number(c.req.query("limit"))) || 100, 1), 200);
    const cursor = decodeCursor(c.req.query("before"));
    if (c.req.query("before") && !cursor) return c.json({ error: "invalid_request" }, 400);
    // Postgres keeps microseconds and the cursor milliseconds, so page on the truncated time.
    const at = sql`date_trunc('milliseconds', ${auditEvents.at})`;
    const events = await db
      .select({
        id: auditEvents.id,
        user_id: auditEvents.userId,
        actor_id: auditEvents.actorId,
        kind: auditEvents.kind,
        meta: auditEvents.meta,
        at: auditEvents.at,
      })
      .from(auditEvents)
      .where(
        cursor
          ? or(sql`${at} < ${cursor.at}`, and(sql`${at} = ${cursor.at}`, lt(auditEvents.id, cursor.id)))
          : undefined,
      )
      .orderBy(desc(at), desc(auditEvents.id))
      .limit(limit);
    const last = events.at(-1);
    return c.json({
      events,
      next_before: events.length === limit && last ? encodeCursor(last.at, last.id) : null,
    });
  });

  return app;
}
