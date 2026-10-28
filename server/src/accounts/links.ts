import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { accountLinks } from "../db/schema.ts";

export type AccountLinkKind = "bootstrap" | "invite" | "device" | "recovery";

// SDD 9.1: at least 60 bits, single use, 10 minutes for device and recovery links, 7 days for invites.
export const LINK_LIFETIME_MS: Record<AccountLinkKind, number> = {
  bootstrap: 24 * 60 * 60 * 1000,
  invite: 7 * 24 * 60 * 60 * 1000,
  device: 10 * 60 * 1000,
  recovery: 10 * 60 * 1000,
};

export const hashCode = (code: string) => createHash("sha256").update(code).digest("hex");

type Executor = Pick<Db, "insert">;

// `origin` is the listener the link is redeemed on: ADMIN_ORIGIN for bootstrap (tailnet only),
// PUBLIC_ORIGIN for every other kind.
export async function issueLink(
  executor: Executor,
  origin: string,
  link: {
    kind: AccountLinkKind;
    targetUserId?: string | null;
    issuedBy?: string | null;
    reason?: string | null;
    inviteeName?: string | null;
    authEpoch?: number | null;
  },
) {
  // 128 bits. The code travels in the URL fragment, so it stays out of logs and Referer headers.
  const code = randomBytes(16).toString("base64url");
  const expiresAt = new Date(Date.now() + LINK_LIFETIME_MS[link.kind]);
  const [row] = await executor
    .insert(accountLinks)
    .values({
      kind: link.kind,
      codeHash: hashCode(code),
      targetUserId: link.targetUserId ?? null,
      issuedBy: link.issuedBy ?? null,
      reason: link.reason ?? null,
      inviteeName: link.inviteeName ?? null,
      authEpoch: link.authEpoch ?? null,
      expiresAt,
    })
    .returning({ id: accountLinks.id });
  if (!row) throw new Error("account link insert returned no row");
  return { id: row.id, url: `${origin}/link#code=${code}`, expiresAt };
}

const openCondition = and(isNull(accountLinks.consumedAt), gt(accountLinks.expiresAt, sql`now()`));

export async function findOpenLink(db: Db, by: { codeHash: string } | { id: string }) {
  const where = "codeHash" in by ? eq(accountLinks.codeHash, by.codeHash) : eq(accountLinks.id, by.id);
  const [link] = await db.select().from(accountLinks).where(and(where, openCondition));
  return link;
}

// The row lock serializes concurrent redemptions; the loser sees consumed_at already set.
export async function consumeLink(tx: Pick<Db, "update">, id: string, kind: AccountLinkKind, userId: string) {
  const [link] = await tx
    .update(accountLinks)
    .set({ consumedAt: sql`now()`, consumedUserId: userId })
    .where(and(eq(accountLinks.id, id), eq(accountLinks.kind, kind), openCondition))
    .returning();
  return link;
}
