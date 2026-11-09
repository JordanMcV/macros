import { getOAuthProviderApi, type OAuthProviderExtension } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { stripAccessTokenAuthorizationScheme } from "better-auth/oauth2";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { audit } from "../audit.ts";
import type { Db } from "../db/client.ts";
import { retryOnConflict } from "../db/retry.ts";
import {
  oauthAccessToken,
  oauthCodeReplays,
  oauthConsent,
  oauthGrants,
  oauthRefreshToken,
  session,
  userProfiles,
} from "../db/schema.ts";
import { describeError, log } from "../log.ts";
import { exchangeTooSlow, refuseIfExchangeTooSlow } from "./exchange-clock.ts";
import { type HookContext, rawForm, requestSources } from "./oauth-guard.ts";
import { currentAuthRequest } from "./request-context.ts";

const TOMBSTONE_RETENTION = "1 hour";

const invalidGrant = (description: string) =>
  new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: description });

// Test seam for the code-replay race. Production passes nothing.
export type GrantPause = (point: "before-insert" | "after-check" | "after-claims") => Promise<void>;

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

// Lock order for every revocation, ours and the library's: refresh-token rows first, then grants,
// each by id. Better Auth locks a refresh row and its trigger then updates the grant; doing the same
// here means the two can never wait on each other in a cycle.
//
// Accepted: one library path is unordered. Refresh reuse deletes the whole token family in one
// statement, in no particular row order, so it can deadlock with one of our revocations. When ours
// is the victim, retryOnConflict reruns it. When Better Auth's is the victim, that refresh request
// answers 500; its transaction rolled back, so the token was not rotated, and the client's retry
// gets a normal answer (a new token, or invalid_grant once the revocation has committed).
async function lockRows(tx: Tx, codeIds: { authorizationCodeId?: string; userId?: string }) {
  const refreshWhere = codeIds.authorizationCodeId
    ? eq(oauthRefreshToken.authorizationCodeId, codeIds.authorizationCodeId)
    : eq(oauthRefreshToken.userId, codeIds.userId ?? "");
  await tx
    .select({ id: oauthRefreshToken.id })
    .from(oauthRefreshToken)
    .where(refreshWhere)
    .orderBy(oauthRefreshToken.id)
    .for("update");
  const grantWhere = codeIds.authorizationCodeId
    ? eq(oauthGrants.authorizationCodeId, codeIds.authorizationCodeId)
    : eq(oauthGrants.userId, codeIds.userId ?? "");
  await tx
    .select({ id: oauthGrants.id })
    .from(oauthGrants)
    .where(and(grantWhere, isNull(oauthGrants.revokedAt)))
    .orderBy(oauthGrants.id)
    .for("update");
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Recovery and suspension delete sessions, and ON DELETE SET NULL then updates the user's refresh
// rows. Call this first, so those rows are locked in the order above before anything touches them.
export const lockUserTokenRows = (tx: Tx, userId: string) => lockRows(tx, { userId });

// Revokes the grant made from one code, and audits each grant it actually transitions.
function revokeByCode(db: Db, authorizationCodeId: string, reason: string) {
  return retryOnConflict(() =>
    db.transaction(async (tx) => {
      await lockRows(tx, { authorizationCodeId });
      const revoked = await tx
        .update(oauthGrants)
        .set({ revokedAt: sql`now()`, revokedReason: reason })
        .where(and(eq(oauthGrants.authorizationCodeId, authorizationCodeId), isNull(oauthGrants.revokedAt)))
        .returning({ id: oauthGrants.id, userId: oauthGrants.userId, clientId: oauthGrants.clientId });
      for (const grant of revoked) {
        await audit(tx, {
          kind: "oauth.grant_revoked",
          userId: grant.userId,
          meta: { grant_id: grant.id, client: grant.clientId, reason },
        });
      }
      return revoked;
    }),
  );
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
          const request = currentAuthRequest();
          if (request) request.grantCodeId = authorizationCodeId;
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
          // Again at the end: the work above is async, and the limit is what the tombstone
          // retention rests on.
          if (exchangeTooSlow()) {
            await revokeByCode(db, authorizationCodeId, "exchange_timeout");
            throw invalidGrant("The exchange took too long.");
          }
          await pause?.("after-claims");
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

// Before hook on revoke. Better Auth checks the token's client only for a live refresh token. For a
// revoked one it invalidates every refresh token of the requesting client for the token's user, so
// any old token of one app could disconnect another app. Refuse a token that another client owns.
export async function checkRevokeOwner(ctx: HookContext, db: Db) {
  if (ctx.path !== "/oauth2/revoke") return;
  const token = (ctx.body as Record<string, unknown> | undefined)?.token;
  if (typeof token !== "string") return;
  // The same steps as the endpoint: strip a Bearer or DPoP scheme, then hash. No refresh-token
  // prefix is configured, so decodeRefreshToken leaves the value as it is.
  const tokenHash = await hashFromHook(ctx, stripAccessTokenAuthorizationScheme(token), "refresh_token");
  const [row] = await db
    .select({ clientId: oauthRefreshToken.clientId })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, tokenHash));
  if (!row) return;
  const [clientId] = (await requestSources(ctx)).clientIds;
  if (row.clientId !== clientId) {
    log.warn("[OAuth] Refused a revoke for another client's token", {
      client: String(clientId).slice(0, 256),
    });
    throw new APIError("BAD_REQUEST", { error: "invalid_request", error_description: "token not found" });
  }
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
  await revokeByCode(db, authorizationCodeId, "code_replay");
}

// Request boundary around Better Auth. An error that is not an APIError (a signing failure, say)
// skips the after hooks, so the grant a code exchange made is settled here: it stays active only if
// the token response succeeded within the exchange limit and reached the client. A client that goes
// away first aborts the request signal (the node server aborts it when the connection closes before
// the response finished), or cancels the body; either revokes the grant.
export async function settleExchange(
  db: Db,
  signal: AbortSignal,
  run: () => Promise<Response>,
): Promise<Response> {
  let response: Response;
  try {
    response = await run();
  } catch (error) {
    await revokeUnsettledGrant(db, currentAuthRequest()?.grantCodeId, "exchange_failed");
    throw error;
  }
  const codeId = currentAuthRequest()?.grantCodeId;
  if (!codeId) return response;
  if (!response.ok) await revokeUnsettledGrant(db, codeId, "exchange_failed");
  else if (exchangeTooSlow()) await revokeUnsettledGrant(db, codeId, "exchange_timeout");
  else if (signal.aborted) await revokeUnsettledGrant(db, codeId, "exchange_aborted");
  else return untilDelivered(response, signal, () => revokeUnsettledGrant(db, codeId, "exchange_aborted"));
  return response;
}

// Settles once: delivered when the transport has read the body to its end (the node server gives no
// later signal this layer can reach), or abandoned on the first abort, cancel, or read error. Either
// way the abort listener goes, and abandon runs at most once.
export function untilDelivered(
  response: Response,
  signal: AbortSignal,
  abandon: () => Promise<void>,
): Response {
  if (!response.body) return response;
  let settled: "delivered" | Promise<void> | undefined;
  const settle = (outcome: "delivered" | "abandoned") => {
    if (settled === undefined) {
      signal.removeEventListener("abort", onAbort);
      settled =
        outcome === "delivered"
          ? "delivered"
          : abandon().catch((error) =>
              log.error("[Grants] Revoking an undelivered grant failed", describeError(error)),
            );
    }
    return settled === "delivered" ? Promise.resolve() : settled;
  };
  const onAbort = () => void settle("abandoned");
  signal.addEventListener("abort", onAbort, { once: true });

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await settle("delivered");
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        await settle("abandoned");
        controller.error(error);
      }
    },
    async cancel(reason) {
      await settle("abandoned");
      await reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function revokeUnsettledGrant(db: Db, authorizationCodeId: string | undefined, reason: string) {
  if (!authorizationCodeId) return;
  const revoked = await revokeByCode(db, authorizationCodeId, reason);
  if (revoked.length) {
    log.warn("[Grants] Grant revoked: its exchange did not complete", { grant_id: revoked[0]?.id, reason });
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

// The grant row is the source of truth; deleting Better Auth's rows is cleanup. Deleting the consent
// makes a reconnect show the consent page again.
export function revokeGrant(
  db: Db,
  grantId: string,
  options: { reason: string; actorId?: string | null; userId?: string },
): Promise<boolean> {
  return retryOnConflict(() => db.transaction((tx) => revokeGrantInTx(tx, grantId, options)));
}

// For a caller that runs its own transaction and wraps all of it in retryOnConflict.
export async function revokeGrantInTx(
  tx: Tx,
  grantId: string,
  options: { reason: string; actorId?: string | null; userId?: string },
): Promise<boolean> {
  if (!UUID.test(grantId)) return false;
  const [target] = await tx
    .select({ authorizationCodeId: oauthGrants.authorizationCodeId })
    .from(oauthGrants)
    .where(
      and(eq(oauthGrants.id, grantId), options.userId ? eq(oauthGrants.userId, options.userId) : undefined),
    );
  if (!target) return false;
  await lockRows(tx, { authorizationCodeId: target.authorizationCodeId });
  const [grant] = await tx
    .update(oauthGrants)
    .set({ revokedAt: sql`now()`, revokedReason: options.reason })
    .where(and(eq(oauthGrants.id, grantId), isNull(oauthGrants.revokedAt)))
    .returning();
  if (!grant) return false;
  // The grant is already revoked, so the trigger on these deletes finds nothing to do.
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
}

// Recovery and suspension revoke every grant of a user (SDD 9.1), inside their own transaction, which
// the caller wraps in retryOnConflict.
export async function revokeAllGrants(tx: Tx, userId: string, reason: string, actorId: string | null = null) {
  await lockRows(tx, { userId });
  const grants = await tx
    .update(oauthGrants)
    .set({ revokedAt: sql`now()`, revokedReason: reason })
    .where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)))
    .returning({ id: oauthGrants.id, clientId: oauthGrants.clientId });
  await tx.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId));
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  await tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId));
  for (const grant of grants) {
    await audit(tx, {
      kind: "oauth.grant_revoked",
      userId,
      actorId,
      meta: { grant_id: grant.id, client: grant.clientId, reason },
    });
  }
  return grants.length;
}
