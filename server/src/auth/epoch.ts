import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { passkey, session as sessionTable, userProfiles } from "../db/schema.ts";
import { log } from "../log.ts";
import type { HookContext } from "./oauth-guard.ts";
import { currentAuthRequest } from "./request-context.ts";

// The auth epoch closes races between work that started before a recovery or a suspension and
// finishes after it. Both increment user_profiles.auth_epoch in their own transaction. Anything
// authenticated earlier carries the old value and is refused from then on: sessions, grants,
// device links, and step-up challenges.

type Executor = Pick<Db, "select" | "update">;
type Profile = typeof userProfiles.$inferSelect;

// Account mutations lock the profile row first, before touching passkeys or links, so concurrent
// changes to one account always take their locks in the same order.
export async function lockProfile(tx: Pick<Db, "select">, userId: string): Promise<Profile | undefined> {
  const [profile] = await tx.select().from(userProfiles).where(eq(userProfiles.userId, userId)).for("update");
  return profile;
}

export async function bumpEpoch(tx: Executor, userId: string): Promise<number> {
  const [profile] = await tx
    .update(userProfiles)
    .set({ authEpoch: sql`${userProfiles.authEpoch} + 1` })
    .where(eq(userProfiles.userId, userId))
    .returning({ authEpoch: userProfiles.authEpoch });
  return profile?.authEpoch ?? -1;
}

// Before hook on /passkey/verify-authentication: read the user's epoch before the assertion is
// verified, so a session finished after a recovery or a suspension is born stale.
export async function captureSignInEpoch(ctx: HookContext, db: Db) {
  if (ctx.path !== "/passkey/verify-authentication") return;
  const store = currentAuthRequest();
  const credentialId = (ctx.body as { response?: { id?: unknown } } | undefined)?.response?.id;
  if (!store || typeof credentialId !== "string") return;
  const [row] = await db
    .select({ userId: userProfiles.userId, epoch: userProfiles.authEpoch })
    .from(passkey)
    .innerJoin(userProfiles, eq(userProfiles.userId, passkey.userId))
    .where(eq(passkey.credentialID, credentialId));
  if (row) Object.assign(store, { signInUserId: row.userId, signInEpoch: row.epoch });
}

// databaseHooks.session.create.before: the session takes the epoch captured at the start of the
// request. Without one, or when it has already moved, no session is created.
export async function stampSession(db: Db, userId: string): Promise<{ authEpoch: number } | false> {
  const request = currentAuthRequest();
  const captured = { userId: request?.signInUserId, epoch: request?.signInEpoch };
  const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, userId));
  const reason = !profile
    ? "no_profile"
    : profile.disabledAt
      ? "suspended"
      : captured.userId !== userId || captured.epoch === undefined
        ? "no_captured_epoch"
        : captured.epoch !== profile.authEpoch
          ? "epoch_changed"
          : undefined;
  if (reason || captured.epoch === undefined) {
    log.warn("[Auth] Session refused", { user_id: userId, reason });
    return false;
  }
  return { authEpoch: captured.epoch };
}

interface SessionLike {
  session: { id: string; token: string; userId: string; authEpoch?: number | null };
}

export async function sessionIsCurrent(
  db: Pick<Db, "select">,
  current: SessionLike,
): Promise<Profile | undefined> {
  const [profile] = await db
    .select()
    .from(userProfiles)
    .where(eq(userProfiles.userId, current.session.userId));
  if (!profile || profile.disabledAt || current.session.authEpoch !== profile.authEpoch) return undefined;
  return profile;
}

const SESSIONLESS = new Set(["/oauth2/token", "/oauth2/revoke", "/jwks"]);

// Before hook on every other Better Auth path: a stale session is deleted before the endpoint
// reads it, so authorize, consent, and get-session all see a signed-out browser.
export async function dropStaleSession(
  ctx: HookContext,
  db: Db,
  getSession: (ctx: HookContext) => Promise<unknown>,
) {
  if (SESSIONLESS.has(ctx.path) || ctx.path.startsWith("/.well-known/")) return;
  if (!ctx.request?.headers.get("cookie")?.includes("session_token")) return;
  const current = (await getSession(ctx).catch(() => null)) as SessionLike | null;
  if (!current?.session || (await sessionIsCurrent(db, current))) return;
  await db.delete(sessionTable).where(eq(sessionTable.id, current.session.id));
  ctx.context.session = null;
  log.warn("[Auth] Stale session dropped", { user_id: current.session.userId });
}
