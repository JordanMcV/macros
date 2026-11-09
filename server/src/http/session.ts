import type { MiddlewareHandler } from "hono";
import type { Auth } from "../auth/auth.ts";
import { sessionIsCurrent } from "../auth/epoch.ts";
import type { Db } from "../db/client.ts";
import { addLogContext } from "../log.ts";

export interface SessionUser {
  id: string;
  sessionId: string;
  displayName: string;
  timeZone: string;
  role: "admin" | "member";
  authEpoch: number;
}

export type SessionEnv = { Variables: { clientIp: string | undefined; user: SessionUser } };

// A Better Auth session whose user has a profile and is not suspended.
export function requireUser(deps: { auth: Auth; db: Db }): MiddlewareHandler<SessionEnv> {
  return async (c, next) => {
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "unauthenticated" }, 401);
    // Suspended, missing, or created under an older auth epoch (epoch.ts): treat as signed out.
    const profile = await sessionIsCurrent(deps.db, session as Parameters<typeof sessionIsCurrent>[1]);
    if (!profile) return c.json({ error: "unauthenticated" }, 401);
    c.set("user", {
      id: profile.userId,
      sessionId: session.session.id,
      displayName: profile.displayName,
      timeZone: profile.timeZone,
      role: profile.role,
      authEpoch: profile.authEpoch,
    });
    addLogContext({ user_id: profile.userId });
    await next();
  };
}
