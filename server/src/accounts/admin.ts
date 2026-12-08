import { eq } from "drizzle-orm";
import { z } from "zod";
import { revokeAllAppTokens } from "../app-tokens/tokens.ts";
import { audit } from "../audit.ts";
import { bumpEpoch, lockProfile } from "../auth/epoch.ts";
import { lockUserTokenRows, revokeAllGrants } from "../auth/grants.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { retryOnConflict } from "../db/retry.ts";
import { session, userProfiles } from "../db/schema.ts";
import { revokeAllHealthTokens } from "../health/tokens.ts";
import { issueLink } from "./links.ts";

// The admin actions behind the macros CLI. Shell access on the host is the authority (SDD 9.1), so
// the audit events have no actor and record via "host" in their meta.
const HOST = { via: "host" };

export const inviteeName = z.string().trim().min(1).max(100);

export async function createInvite(db: Db, config: Config, name: string) {
  return db.transaction(async (tx) => {
    const issued = await issueLink(tx, config.PUBLIC_ORIGIN, { kind: "invite", inviteeName: name });
    await audit(tx, { kind: "account.invite_issued", actorId: null, meta: { link_id: issued.id, ...HOST } });
    return issued;
  });
}

// Suspension: sessions end, grants and Health export tokens are revoked, and the epoch moves, so nothing authenticated
// before it (a sign-in or a code exchange in flight) survives. Re-enabling does not bring them
// back; the user signs in and reconnects apps again.
export async function disableUser(
  db: Db,
  targetId: string,
): Promise<"disabled" | "not_found" | "already_disabled"> {
  return retryOnConflict(() =>
    db.transaction(async (tx) => {
      const profile = await lockProfile(tx, targetId);
      if (!profile) return "not_found";
      if (profile.disabledAt) return "already_disabled";
      await tx.update(userProfiles).set({ disabledAt: new Date() }).where(eq(userProfiles.userId, targetId));
      await bumpEpoch(tx, targetId);
      await lockUserTokenRows(tx, targetId);
      await tx.delete(session).where(eq(session.userId, targetId));
      await revokeAllGrants(tx, targetId, "suspended", null);
      await revokeAllHealthTokens(tx, targetId);
      await revokeAllAppTokens(tx, targetId);
      await audit(tx, { kind: "account.disabled", userId: targetId, actorId: null, meta: HOST });
      return "disabled";
    }),
  );
}

export async function enableUser(
  db: Db,
  targetId: string,
): Promise<"enabled" | "not_found" | "already_enabled"> {
  return db.transaction(async (tx) => {
    const profile = await lockProfile(tx, targetId);
    if (!profile) return "not_found";
    if (!profile.disabledAt) return "already_enabled";
    await tx.update(userProfiles).set({ disabledAt: null }).where(eq(userProfiles.userId, targetId));
    await audit(tx, { kind: "account.enabled", userId: targetId, actorId: null, meta: HOST });
    return "enabled";
  });
}
