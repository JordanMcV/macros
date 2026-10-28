import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { userProfiles } from "../db/schema.ts";
import { addLogContext } from "../log.ts";

export interface SessionUser {
  id: string;
  sessionId: string;
  displayName: string;
  timeZone: string;
  role: "admin" | "member";
}

export type SessionEnv = { Variables: { clientIp: string | undefined; user: SessionUser } };

// A Better Auth session whose user has a profile and is not suspended. Admin routes also need the
// admin role (SDD 8.3: the port split is a second layer, not the only control).
export function requireUser(deps: { auth: Auth; db: Db }, role?: "admin"): MiddlewareHandler<SessionEnv> {
  return async (c, next) => {
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "unauthenticated" }, 401);
    const [profile] = await deps.db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, session.user.id));
    if (!profile || profile.disabledAt) return c.json({ error: "unauthenticated" }, 401);
    if (role && profile.role !== role) return c.json({ error: "forbidden" }, 403);
    c.set("user", {
      id: profile.userId,
      sessionId: session.session.id,
      displayName: profile.displayName,
      timeZone: profile.timeZone,
      role: profile.role,
    });
    addLogContext({ user_id: profile.userId });
    await next();
  };
}
