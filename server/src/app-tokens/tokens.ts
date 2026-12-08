import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, count, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { audit } from "../audit.ts";
import { lockProfile } from "../auth/epoch.ts";
import type { Db } from "../db/client.ts";
import { appLinkCodes, appTokens, userProfiles } from "../db/schema.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Profile = typeof userProfiles.$inferSelect;
export type AppToken = typeof appTokens.$inferSelect;

// The same rules as Health export tokens (SDD 12.3): at most 3 live tokens per user, counted under
// the profile lock.
export const MAX_LIVE_APP_TOKENS = 3;
export const LINK_CODE_LIFETIME_MS = 60_000;

// 256 random bits as base64url without padding: link codes and tokens.
const newSecret = () => randomBytes(32).toString("base64url");
export const APP_SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;
export const appSecretDigest = (secret: string) => createHash("sha256").update(secret).digest("hex");

// RFC 7636: the challenge is base64url(SHA-256(verifier)), and a verifier has 43 to 128 characters.
export const pkceChallenge = z.string().regex(APP_SECRET_FORMAT);
export const pkceVerifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);
// Opaque to the server: the app checks it on return. Kept to URL-safe characters.
export const linkState = z.string().regex(/^[A-Za-z0-9._~-]{1,128}$/);
export const deviceName = z.string().trim().min(1).max(100);

export const APP_REDIRECT = "macros-app://link";

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

const sameText = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

// Live: not revoked, issued under the user's current auth epoch, and the user is not suspended.
const live = and(
  isNull(appTokens.revokedAt),
  eq(appTokens.authEpoch, userProfiles.authEpoch),
  isNull(userProfiles.disabledAt),
);

async function liveTokenCount(tx: Pick<Db, "select">, userId: string) {
  const [{ total } = { total: 0 }] = await tx
    .select({ total: count() })
    .from(appTokens)
    .innerJoin(userProfiles, eq(userProfiles.userId, appTokens.userId))
    .where(and(eq(appTokens.userId, userId), live));
  return total;
}

// Inside the step-up transaction, which holds the profile lock. Returns the code once.
export async function createLinkCode(
  tx: Tx,
  profile: Profile,
  challenge: string,
): Promise<{ code: string; id: string } | "limit"> {
  if ((await liveTokenCount(tx, profile.userId)) >= MAX_LIVE_APP_TOKENS) return "limit";
  const code = newSecret();
  const [row] = await tx
    .insert(appLinkCodes)
    .values({
      userId: profile.userId,
      codeDigest: appSecretDigest(code),
      challenge,
      authEpoch: profile.authEpoch,
      expiresAt: sql`now() + make_interval(secs => ${LINK_CODE_LIFETIME_MS / 1000})`,
    })
    .returning({ id: appLinkCodes.id });
  if (!row) throw new Error("App link code insert returned no row");
  await audit(tx, {
    kind: "account.app_link_code_issued",
    userId: profile.userId,
    actorId: profile.userId,
    meta: { app_link_code_id: row.id },
  });
  return { code, id: row.id };
}

export type ExchangeOutcome =
  | { status: "ok"; token: string; row: AppToken; profile: Profile }
  | { status: "invalid_code" }
  | { status: "limit" };

// The code is spent by the first attempt, right or wrong, so an intercepted code gives one guess at
// the verifier. One transaction: the code, the profile lock, the epoch check, and the token insert.
export function exchangeLinkCode(
  db: Pick<Db, "transaction">,
  input: { code: string; verifier: string; deviceName: string },
): Promise<ExchangeOutcome> {
  return db.transaction(async (tx) => {
    const [spent] = await tx
      .update(appLinkCodes)
      .set({ consumedAt: sql`now()` })
      .where(and(eq(appLinkCodes.codeDigest, appSecretDigest(input.code)), isNull(appLinkCodes.consumedAt)))
      .returning({
        id: appLinkCodes.id,
        userId: appLinkCodes.userId,
        challenge: appLinkCodes.challenge,
        authEpoch: appLinkCodes.authEpoch,
        live: sql<boolean>`${appLinkCodes.expiresAt} > now()`,
      });
    if (!spent?.live || !sameText(spent.challenge, s256(input.verifier))) return { status: "invalid_code" };
    const profile = await lockProfile(tx, spent.userId);
    if (!profile || profile.disabledAt || profile.authEpoch !== spent.authEpoch) {
      return { status: "invalid_code" };
    }
    if ((await liveTokenCount(tx, profile.userId)) >= MAX_LIVE_APP_TOKENS) return { status: "limit" };
    const token = newSecret();
    const [row] = await tx
      .insert(appTokens)
      .values({
        userId: profile.userId,
        tokenDigest: appSecretDigest(token),
        deviceName: input.deviceName,
        authEpoch: profile.authEpoch,
      })
      .returning();
    if (!row) throw new Error("App token insert returned no row");
    await audit(tx, {
      kind: "account.app_token_created",
      userId: profile.userId,
      actorId: profile.userId,
      meta: { app_token_id: row.id, app_link_code_id: spent.id, device_name: row.deviceName },
    });
    return { status: "ok", token, row, profile };
  });
}

// The token's row and its owner's profile, when the token is live. A malformed token costs no read.
export async function findLiveAppToken(db: Pick<Db, "select">, token: string) {
  if (!APP_SECRET_FORMAT.test(token)) return undefined;
  const [found] = await db
    .select({ token: appTokens, profile: userProfiles })
    .from(appTokens)
    .innerJoin(userProfiles, eq(userProfiles.userId, appTokens.userId))
    .where(and(eq(appTokens.tokenDigest, appSecretDigest(token)), live));
  return found;
}

// At most one write a minute per token.
export async function touchAppToken(db: Pick<Db, "update">, id: string) {
  await db
    .update(appTokens)
    .set({ lastUsedAt: sql`now()` })
    .where(
      and(
        eq(appTokens.id, id),
        or(isNull(appTokens.lastUsedAt), lt(appTokens.lastUsedAt, sql`now() - interval '1 minute'`)),
      ),
    );
}

// The live tokens, oldest first. Never the token or its digest.
export function listAppTokens(db: Pick<Db, "select">, userId: string) {
  return db
    .select({
      id: appTokens.id,
      device_name: appTokens.deviceName,
      created_at: appTokens.createdAt,
      last_used_at: appTokens.lastUsedAt,
    })
    .from(appTokens)
    .innerJoin(userProfiles, eq(userProfiles.userId, appTokens.userId))
    .where(and(eq(appTokens.userId, userId), live))
    .orderBy(asc(appTokens.createdAt), asc(appTokens.id));
}

// Under the profile lock, the same order as every other account change. The caller may already
// hold it (step-up).
export async function revokeAppTokenInTx(
  tx: Tx,
  userId: string,
  id: string,
  via: "account" | "app",
): Promise<boolean> {
  await lockProfile(tx, userId);
  const [row] = await tx
    .update(appTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(appTokens.id, id), eq(appTokens.userId, userId), isNull(appTokens.revokedAt)))
    .returning({ id: appTokens.id });
  if (!row) return false;
  await audit(tx, {
    kind: "account.app_token_revoked",
    userId,
    actorId: userId,
    meta: { app_token_id: id, via },
  });
  return true;
}

// Recovery and suspension: the epoch change already ends every token and code; this also marks the
// tokens revoked, so the list and the export say so.
export async function revokeAllAppTokens(tx: Pick<Db, "update">, userId: string) {
  await tx
    .update(appTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(appTokens.userId, userId), isNull(appTokens.revokedAt)));
}
