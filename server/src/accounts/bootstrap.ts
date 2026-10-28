import { and, eq, isNull, sql } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { accountLinks, userProfiles } from "../db/schema.ts";
import { issueLink } from "./links.ts";
import { BOOTSTRAP_LOCK } from "./registration.ts";

// SDD 9.1: on a start with no admin, issue a bootstrap link and return it for the log. Shell access
// to the log is the authority. Earlier bootstrap links expire, and once an admin exists the flow is
// closed for good. The advisory lock serializes this with a concurrent redemption.
export async function ensureBootstrap(db: Db, config: Config): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${BOOTSTRAP_LOCK})`);
    await tx
      .update(accountLinks)
      .set({ expiresAt: sql`now()` })
      .where(and(eq(accountLinks.kind, "bootstrap"), isNull(accountLinks.consumedAt)));
    const [admin] = await tx.select().from(userProfiles).where(eq(userProfiles.role, "admin")).limit(1);
    if (admin) return null;
    const link = await issueLink(tx, config.ADMIN_ORIGIN, { kind: "bootstrap", reason: "first start" });
    return link.url;
  });
}
