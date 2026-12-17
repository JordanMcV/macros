import { eq, or, sql } from "drizzle-orm";
import { audit } from "../audit.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { userProfiles } from "../db/schema.ts";
import { issueLink } from "./links.ts";

export interface UserMatch {
  userId: string;
  displayName: string;
}

// A host command names its user by id, or by display name in any case. The caller acts only on
// exactly one match.
export async function findUsers(db: Db, query: string): Promise<UserMatch[]> {
  return db
    .select({ userId: userProfiles.userId, displayName: userProfiles.displayName })
    .from(userProfiles)
    .where(or(eq(userProfiles.userId, query), sql`lower(${userProfiles.displayName}) = lower(${query})`))
    .orderBy(userProfiles.createdAt);
}

export function describeMatches(query: string, matches: readonly UserMatch[]): string[] {
  return [
    matches.length === 0
      ? `No user matches "${query}".`
      : `"${query}" matches several users; use the user id.`,
    ...matches.map((match) => `  ${match.userId}  ${match.displayName}`),
  ];
}

export type HostRecoveryResult =
  | { ok: true; displayName: string; url: string; expiresAt: Date }
  | { ok: false; matches: UserMatch[] };

// SDD 9.1 host recovery: shell access on the host is the authority, so the link has no issuer.
export async function hostRecoveryLink(db: Db, config: Config, query: string): Promise<HostRecoveryResult> {
  const matches = await findUsers(db, query);
  const [target] = matches;
  if (matches.length !== 1 || !target) return { ok: false, matches };
  const link = await db.transaction(async (tx) => {
    const issued = await issueLink(tx, config.PUBLIC_ORIGIN, {
      kind: "recovery",
      targetUserId: target.userId,
      reason: "host recovery",
    });
    await audit(tx, {
      kind: "account.recovery_issued",
      userId: target.userId,
      meta: { link_id: issued.id, via: "host" },
    });
    return issued;
  });
  return { ok: true, displayName: target.displayName, url: link.url, expiresAt: link.expiresAt };
}
