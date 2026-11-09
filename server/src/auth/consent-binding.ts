import { createHash } from "node:crypto";
import { APIError, getSessionFromCtx, isAPIError } from "better-auth/api";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { oauthConsent, oauthConsentRequests } from "../db/schema.ts";
import { log } from "../log.ts";
import type { HookContext } from "./oauth-guard.ts";

const RETENTION = "1 hour";
const hashSig = (sig: string) => createHash("sha256").update(sig).digest("hex");

export const signatureOf = (oauthQuery: string | null | undefined) =>
  oauthQuery ? new URLSearchParams(oauthQuery).get("sig") : null;

// Where an authorize call sends the browser: a thrown redirect, or { url } for a fetch request.
function redirectTarget(returned: unknown): string | undefined {
  if (isAPIError(returned)) return (returned.headers as Headers | undefined)?.get?.("location") ?? undefined;
  if (returned && typeof returned === "object" && "url" in returned && typeof returned.url === "string")
    return returned.url;
  return undefined;
}

// After hook on /oauth2/authorize, including the continuation after sign-in: when Better Auth sends
// the browser to the consent page, record which session the signed query belongs to.
export async function recordConsentRequest(ctx: HookContext, db: Db) {
  if (ctx.path !== "/oauth2/authorize") return;
  const target = redirectTarget(ctx.context.returned);
  if (!target || !URL.canParse(target, "https://placeholder.invalid")) return;
  const url = new URL(target, "https://placeholder.invalid");
  const sig = url.searchParams.get("sig");
  const sessionId = (ctx.context.session as { session?: { id?: string } } | null)?.session?.id;
  if (url.pathname !== "/consent" || !sig) return;
  if (!sessionId) {
    log.warn("[Consent] Consent redirect without a session");
    return;
  }
  await db
    .delete(oauthConsentRequests)
    .where(lt(oauthConsentRequests.createdAt, sql`now() - ${RETENTION}::interval`));
  await db
    .insert(oauthConsentRequests)
    .values({ sigHash: hashSig(sig), sessionId })
    .onConflictDoNothing();
}

const openFor = (sig: string, sessionId: string) =>
  and(
    eq(oauthConsentRequests.sigHash, hashSig(sig)),
    eq(oauthConsentRequests.sessionId, sessionId),
    isNull(oauthConsentRequests.consumedAt),
    gt(oauthConsentRequests.createdAt, sql`now() - ${RETENTION}::interval`),
  );

export async function consentRequestOpen(db: Db, sig: string, sessionId: string): Promise<boolean> {
  return (await db.select().from(oauthConsentRequests).where(openFor(sig, sessionId))).length === 1;
}

// Before hook on /oauth2/consent: the decision must come from the session that started the
// authorization, and each consent request takes one decision, approve or deny.
export async function consumeConsentRequest(ctx: HookContext, db: Db) {
  if (ctx.path !== "/oauth2/consent") return;
  const sig = signatureOf((ctx.body as { oauth_query?: string } | undefined)?.oauth_query);
  const session = await getSessionFromCtx(ctx).catch(() => null);
  const consumed =
    sig && session
      ? await db
          .update(oauthConsentRequests)
          .set({ consumedAt: sql`now()` })
          .where(openFor(sig, session.session.id))
          .returning()
      : [];
  if (consumed.length !== 1) {
    log.warn("[Consent] Decision refused: not this session's open consent request");
    throw new APIError("BAD_REQUEST", {
      error: "invalid_request",
      error_description: "This consent request is not valid.",
    });
  }
}

// After hook on /oauth2/consent. Better Auth stores the approval and skips the consent page on the
// next authorize for the same client and scopes. That authorize is a plain cross-site GET, so a page
// the user visits could start it and receive a code at any redirect the client allows, which for
// Claude Code is any loopback port. The endpoint has already issued its code from the row, so delete
// it: every authorization then shows the consent page.
export async function forgetConsent(ctx: HookContext, db: Db) {
  if (ctx.path !== "/oauth2/consent") return;
  const session = await getSessionFromCtx(ctx).catch(() => null);
  if (session) await db.delete(oauthConsent).where(eq(oauthConsent.userId, session.user.id));
}
