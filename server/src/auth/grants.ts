import { getOAuthProviderApi, type OAuthProviderExtension } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { audit } from "../audit.ts";
import type { Db } from "../db/client.ts";
import {
  oauthAccessToken,
  oauthCodeReplays,
  oauthConsent,
  oauthGrants,
  oauthRefreshToken,
  session,
  userProfiles,
} from "../db/schema.ts";
import { log } from "../log.ts";
import { refuseIfExchangeTooSlow } from "./exchange-clock.ts";
import { type HookContext, rawForm } from "./oauth-guard.ts";

const TOMBSTONE_RETENTION = "1 hour";

const invalidGrant = (description: string) =>
  new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: description });

// Test seam for the code-replay race. Production passes nothing.
export type GrantPause = (point: "before-insert" | "after-check") => Promise<void>;

type ProviderContext = Parameters<typeof getOAuthProviderApi>[0];
type ProviderOptions = Parameters<typeof getOAuthProviderApi>[1];

function hashFromHook(ctx: HookContext, token: string, type: "authorization_code" | "refresh_token") {
  const plugin = ctx.context.getPlugin("oauth-provider") as { options: ProviderOptions } | null;
  if (!plugin) throw new Error("oauth-provider plugin is not registered");
  return getOAuthProviderApi(ctx as unknown as ProviderContext, plugin.options).hashToken(token, type);
}

// Active: not revoked, user not suspended, and made under the user's current auth epoch.
const activeUser = and(
  isNull(oauthGrants.revokedAt),
  isNull(userProfiles.disabledAt),
  eq(oauthGrants.authEpoch, userProfiles.authEpoch),
);

async function authorizingEpoch(
  db: Db,
  userId: string,
  sessionId: string | undefined,
): Promise<number | undefined> {
  if (!sessionId) return undefined;
  const [row] = await db
    .select({
      sessionEpoch: session.authEpoch,
      profileEpoch: userProfiles.authEpoch,
      disabledAt: userProfiles.disabledAt,
    })
    .from(session)
    .innerJoin(userProfiles, eq(userProfiles.userId, session.userId))
    .where(and(eq(session.id, sessionId), eq(session.userId, userId)));
  if (!row || row.disabledAt || row.sessionEpoch !== row.profileEpoch) return undefined;
  return row.profileEpoch;
}

// Rotated rows stay in oauth_refresh_token, so this also resolves a token inside the reuse window.
async function activeGrantForRefreshToken(db: Db, tokenHash: string) {
  const [grant] = await db
    .select({ id: oauthGrants.id })
    .from(oauthRefreshToken)
    .innerJoin(oauthGrants, eq(oauthGrants.authorizationCodeId, oauthRefreshToken.authorizationCodeId))
    .innerJoin(userProfiles, eq(userProfiles.userId, oauthGrants.userId))
    .where(and(eq(oauthRefreshToken.token, tokenHash), activeUser));
  return grant;
}

function revokeByCode(db: Pick<Db, "update">, authorizationCodeId: string, reason: string) {
  return db
    .update(oauthGrants)
    .set({ revokedAt: sql`now()`, revokedReason: reason })
    .where(and(eq(oauthGrants.authorizationCodeId, authorizationCodeId), isNull(oauthGrants.revokedAt)))
    .returning({ id: oauthGrants.id, userId: oauthGrants.userId });
}

// Puts the per-connection grant id ("gid") in every access token (SDD 9.3, M0 grant-binding.md).
export function grantBinding(db: Db, pause?: GrantPause): OAuthProviderExtension {
  return {
    claims: {
      async accessToken({ ctx, opts, user, client, scopes, grantType, sessionId }) {
        const body = ctx.body as Record<string, unknown>;
        const { hashToken } = getOAuthProviderApi(ctx, opts);

        if (grantType === "authorization_code" && user && typeof body.code === "string") {
          const authorizationCodeId = await hashToken(body.code, "authorization_code");
          refuseIfExchangeTooSlow();
          // The grant inherits the auth epoch of the session that approved the code. A recovery or
          // suspension since then deletes that session or moves the epoch, and the grant is born dead.
          const authEpoch = await authorizingEpoch(db, user.id, sessionId);
          if (authEpoch === undefined) throw invalidGrant("The authorizing session is no longer valid.");
          await pause?.("before-insert");
          // Insert first, then look for a tombstone. recordCodeReplay writes the tombstone first,
          // then revokes. Under READ COMMITTED with autocommit statements, either its UPDATE sees
          // this grant or this SELECT sees its tombstone; no interleaving escapes both.
          const [grant] = await db
            .insert(oauthGrants)
            .values({ authorizationCodeId, userId: user.id, clientId: client.clientId, scopes, authEpoch })
            .returning({ id: oauthGrants.id });
          if (!grant) throw new Error("grant insert returned no row");
          const [replayed] = await db
            .select()
            .from(oauthCodeReplays)
            .where(eq(oauthCodeReplays.authorizationCodeId, authorizationCodeId));
          if (replayed) {
            await revokeByCode(db, authorizationCodeId, "code_replay");
            log.warn("[Grants] Grant revoked at creation because its code was replayed", {
              grant_id: grant.id,
            });
            throw invalidGrant("The authorization code was replayed.");
          }
          await pause?.("after-check");
          await audit(db, {
            kind: "oauth.grant_created",
            userId: user.id,
            actorId: user.id,
            meta: { grant_id: grant.id, client: client.clientId, scopes },
          });
          return { gid: grant.id };
        }

        if (grantType === "refresh_token" && typeof body.refresh_token === "string") {
          const grant = await activeGrantForRefreshToken(
            db,
            await hashToken(body.refresh_token, "refresh_token"),
          );
          if (!grant) throw invalidGrant("The connection was revoked.");
          return { gid: grant.id };
        }

        return {};
      },
    },
  };
}

const TOKEN_FIELDS = ["grant_type", "code", "refresh_token"] as const;

// Hooks run before the endpoint applies its schema, which trims grant_type. Read the fields as the
// schema will, and flag anything it cannot read as a single string.
async function tokenRequest(ctx: HookContext) {
  if (ctx.path !== "/oauth2/token") return undefined;
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  const form = await rawForm(ctx);
  const repeated = TOKEN_FIELDS.some(
    (field) => Array.isArray(body[field]) || (form?.getAll(field).length ?? 0) > 1,
  );
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return {
    repeated,
    grantType: text(body.grant_type)?.trim(),
    code: text(body.code),
    refreshToken: text(body.refresh_token),
  };
}

// Before hook. Better Auth answers a refresh inside the reuse window from its replay cache, before
// the claims extension runs, so the grant and the user are checked here too.
export async function checkRefreshGrant(ctx: HookContext, db: Db) {
  const request = await tokenRequest(ctx);
  if (!request) return;
  if (request.repeated) {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_request",
      error_description: "Token parameters must not repeat.",
    });
  }
  if (request.grantType !== "refresh_token" || !request.refreshToken) return;
  const grant = await activeGrantForRefreshToken(
    db,
    await hashFromHook(ctx, request.refreshToken, "refresh_token"),
  );
  if (!grant) throw invalidGrant("The connection was revoked.");
}

// After hook. Better Auth answers a reused code with invalid_grant and deletes the rows issued from
// it. A JWT-only grant, or a first exchange still running, has no row to delete, so record a
// tombstone and revoke by code id as well.
export async function recordCodeReplay(ctx: HookContext, db: Db) {
  const request = await tokenRequest(ctx);
  if (!request || request.repeated || request.grantType !== "authorization_code" || !request.code) return;
  const returned = ctx.context.returned;
  if (
    !(returned instanceof APIError) ||
    (returned.body as { error?: unknown } | undefined)?.error !== "invalid_grant"
  ) {
    return;
  }
  const authorizationCodeId = await hashFromHook(ctx, request.code, "authorization_code");
  // Any invented code earns a tombstone, so prune as we go. One hour outlives the code lifetime and
  // the request deadline set on both listeners in main.ts.
  await db
    .delete(oauthCodeReplays)
    .where(lt(oauthCodeReplays.createdAt, sql`now() - ${TOMBSTONE_RETENTION}::interval`));
  await db.insert(oauthCodeReplays).values({ authorizationCodeId }).onConflictDoNothing();
  const revoked = await revokeByCode(db, authorizationCodeId, "code_replay");
  for (const grant of revoked) {
    await audit(db, {
      kind: "oauth.grant_revoked",
      userId: grant.userId,
      meta: { grant_id: grant.id, reason: "code_replay" },
    });
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One indexed lookup per MCP call: the grant is active, belongs to this user and this client, and
// the user is not suspended.
export async function isGrantActive(
  db: Db,
  grantId: unknown,
  userId: unknown,
  clientId: unknown,
): Promise<boolean> {
  if (typeof grantId !== "string" || typeof userId !== "string" || typeof clientId !== "string") return false;
  if (!UUID.test(grantId)) return false;
  const rows = await db
    .select({ id: oauthGrants.id })
    .from(oauthGrants)
    .innerJoin(userProfiles, eq(userProfiles.userId, oauthGrants.userId))
    .where(
      and(
        eq(oauthGrants.id, grantId),
        eq(oauthGrants.userId, userId),
        eq(oauthGrants.clientId, clientId),
        activeUser,
      ),
    );
  return rows.length === 1;
}

// One transaction. The grant row is the source of truth; deleting Better Auth's rows is cleanup.
// Deleting the consent makes a reconnect show the consent page again.
export async function revokeGrant(
  db: Pick<Db, "transaction">,
  grantId: string,
  options: { reason: string; actorId?: string | null; userId?: string },
): Promise<boolean> {
  if (!UUID.test(grantId)) return false;
  return db.transaction(async (tx) => {
    const [grant] = await tx
      .update(oauthGrants)
      .set({ revokedAt: sql`now()`, revokedReason: options.reason })
      .where(
        and(
          eq(oauthGrants.id, grantId),
          isNull(oauthGrants.revokedAt),
          options.userId ? eq(oauthGrants.userId, options.userId) : undefined,
        ),
      )
      .returning();
    if (!grant) return false;
    await tx
      .delete(oauthRefreshToken)
      .where(eq(oauthRefreshToken.authorizationCodeId, grant.authorizationCodeId));
    await tx
      .delete(oauthAccessToken)
      .where(eq(oauthAccessToken.authorizationCodeId, grant.authorizationCodeId));
    await tx
      .delete(oauthConsent)
      .where(and(eq(oauthConsent.clientId, grant.clientId), eq(oauthConsent.userId, grant.userId)));
    await audit(tx, {
      kind: "oauth.grant_revoked",
      userId: grant.userId,
      actorId: options.actorId ?? null,
      meta: { grant_id: grant.id, client: grant.clientId, reason: options.reason },
    });
    return true;
  });
}

// Recovery and suspension revoke every grant of a user (SDD 9.1).
export async function revokeAllGrants(
  tx: Pick<Db, "select" | "update" | "delete" | "insert">,
  userId: string,
  reason: string,
) {
  const grants = await tx
    .update(oauthGrants)
    .set({ revokedAt: sql`now()`, revokedReason: reason })
    .where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)))
    .returning({ id: oauthGrants.id });
  await tx.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId));
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  await tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId));
  return grants.length;
}
