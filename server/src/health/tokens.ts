import { createHash, randomBytes } from "node:crypto";
import { mcpSchemas } from "@macros/shared";
import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { audit } from "../audit.ts";
import { lockProfile } from "../auth/epoch.ts";
import type { Db } from "../db/client.ts";
import { healthTokens, userProfiles } from "../db/schema.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Profile = typeof userProfiles.$inferSelect;
export type HealthToken = typeof healthTokens.$inferSelect;

// SDD 12.3: at most 3 live tokens per user, counted under the profile lock.
export const MAX_LIVE_HEALTH_TOKENS = 3;

export const healthTokenLabel = z.string().trim().min(1).max(100);
// Postgres has no year 0, which the ISO date check accepts.
export const healthTokenStart = mcpSchemas.isoDate.refine(
  (date) => date >= "0001-01-01",
  "Use a date after year 0.",
);

// 256 random bits, as base64url without padding.
export const newHealthToken = () => randomBytes(32).toString("base64url");
export const HEALTH_TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
export const healthTokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");

// Live: not revoked, and issued under the user's current auth epoch.
const live = and(isNull(healthTokens.revokedAt), eq(healthTokens.authEpoch, userProfiles.authEpoch));

// Inside the step-up transaction, which holds the profile lock. Returns the token once; only its
// digest is stored.
export async function createHealthToken(
  tx: Tx,
  profile: Profile,
  input: { label: string; startDate: string; via?: "host" },
): Promise<{ token: string; row: HealthToken } | "limit"> {
  const [{ total } = { total: 0 }] = await tx
    .select({ total: count() })
    .from(healthTokens)
    .innerJoin(userProfiles, eq(userProfiles.userId, healthTokens.userId))
    .where(and(eq(healthTokens.userId, profile.userId), live));
  if (total >= MAX_LIVE_HEALTH_TOKENS) return "limit";
  const token = newHealthToken();
  const [row] = await tx
    .insert(healthTokens)
    .values({
      userId: profile.userId,
      tokenDigest: healthTokenDigest(token),
      label: input.label,
      startDate: input.startDate,
      authEpoch: profile.authEpoch,
    })
    .returning();
  if (!row) throw new Error("Health token insert returned no row");
  await audit(tx, {
    kind: "account.health_token_created",
    userId: profile.userId,
    actorId: input.via ? null : profile.userId,
    meta: {
      health_export_id: row.id,
      label: row.label,
      start_date: row.startDate,
      ...(input.via ? { via: input.via } : {}),
    },
  });
  return { token, row };
}

// The live tokens, oldest first. Never the token or its digest.
export function listHealthTokens(db: Pick<Db, "select">, userId: string) {
  return db
    .select({
      id: healthTokens.id,
      label: healthTokens.label,
      start_date: healthTokens.startDate,
      created_at: healthTokens.createdAt,
      last_used_at: healthTokens.lastUsedAt,
    })
    .from(healthTokens)
    .innerJoin(userProfiles, eq(userProfiles.userId, healthTokens.userId))
    .where(and(eq(healthTokens.userId, userId), live))
    .orderBy(asc(healthTokens.createdAt), asc(healthTokens.id));
}

// The earliest start date of the user's live tokens, or null without one. A claimed day on or after
// it can be handed out again.
export async function earliestLiveStart(db: Pick<Db, "select">, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ start: sql<string | null>`min(${healthTokens.startDate})::text` })
    .from(healthTokens)
    .innerJoin(userProfiles, eq(userProfiles.userId, healthTokens.userId))
    .where(and(eq(healthTokens.userId, userId), live));
  return row?.start ?? null;
}

// Under the profile lock, which a claim also takes: a claim in progress finishes first, and a claim
// that has not passed its token check when this commits sees the revocation.
export function revokeHealthToken(
  db: Pick<Db, "transaction">,
  userId: string,
  id: string,
  via?: "host",
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockProfile(tx, userId);
    const [row] = await tx
      .update(healthTokens)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(healthTokens.id, id), eq(healthTokens.userId, userId), isNull(healthTokens.revokedAt)))
      .returning({ id: healthTokens.id });
    if (!row) return false;
    await audit(tx, {
      kind: "account.health_token_revoked",
      userId,
      actorId: via ? null : userId,
      meta: { health_export_id: id, ...(via ? { via } : {}) },
    });
    return true;
  });
}

// Recovery and suspension: the epoch change already ends every token; this also marks them revoked,
// so the list and the export say so.
export async function revokeAllHealthTokens(tx: Tx, userId: string) {
  await tx
    .update(healthTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(healthTokens.userId, userId), isNull(healthTokens.revokedAt)));
}
