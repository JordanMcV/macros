import { randomUUID } from "node:crypto";
import {
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../audit.ts";
import { bumpEpoch, lockProfile } from "../auth/epoch.ts";
import { lockUserTokenRows, revokeAllGrants } from "../auth/grants.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { UNIQUE_VIOLATION } from "../db/errors.ts";
import { retryOnConflict } from "../db/retry.ts";
import { accountLinks, passkey, session, user, userProfiles } from "../db/schema.ts";
import { revokeAllHealthTokens } from "../health/tokens.ts";
import { type Listener, requireJson } from "../http/edge.ts";
import { describeError, errorCodeOf, log } from "../log.ts";
import { type ContextToken, signContextToken, verifyContextToken } from "./context-token.ts";
import { type AccountLinkKind, consumeLink, findOpenLink, hashCode } from "./links.ts";

const CEREMONY_LIFETIME_MS = 10 * 60 * 1000;
export const BOOTSTRAP_LOCK = 0x6d616372;

class RedemptionError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  constructor(status: 400 | 404 | 409, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const isLinkKind = (act: string): act is AccountLinkKind =>
  ["bootstrap", "invite", "device", "recovery"].includes(act);

interface Deps {
  config: Config;
  db: Db;
}

// SDD 9.1: one ceremony for every link kind. start mints a signed context token, options checks it
// without consuming anything, and verify consumes the link and writes the credential in one
// transaction. Bootstrap links work only on the tailnet listener.
export function registrationRoutes(deps: Deps, listener: Listener) {
  const { config, db } = deps;
  const app = new Hono();
  const allowedKind = (kind: string) => kind !== "bootstrap" || listener === "admin";
  const readToken = (value: unknown) => {
    const token = verifyContextToken(config.BETTER_AUTH_SECRET, value);
    return token && isLinkKind(token.act) && allowedKind(token.act) ? token : null;
  };

  app.post("/api/links/start", requireJson, async (c) => {
    const body = z
      .object({ code: z.string().min(1).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    const link = body.success ? await findOpenLink(db, { codeHash: hashCode(body.data.code) }) : undefined;
    if (!link || !allowedKind(link.kind)) return c.json({ error: "invalid_link" }, 404);
    const subject = link.targetUserId ?? randomUUID();
    const token = signContextToken(config.BETTER_AUTH_SECRET, {
      act: link.kind,
      sub: subject,
      lnk: link.id,
      exp: Math.min(Date.now() + CEREMONY_LIFETIME_MS, link.expiresAt.getTime()),
    });
    return c.json({
      token,
      kind: link.kind,
      name: await subjectName(db, link),
      issuer_name: await issuerName(db, link),
      expires_at: link.expiresAt,
    });
  });

  app.post("/api/links/options", requireJson, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { token?: unknown };
    const token = readToken(body.token);
    const link = token ? await findOpenLink(db, { id: token.lnk }) : undefined;
    if (!token || !link || link.kind !== token.act) return c.json({ error: "invalid_token" }, 400);
    const existing =
      link.kind === "device"
        ? await db.select({ id: passkey.credentialID }).from(passkey).where(eq(passkey.userId, token.sub))
        : [];
    const options = await generateRegistrationOptions({
      rpName: "macros",
      rpID: config.RP_ID,
      userID: new TextEncoder().encode(token.sub),
      userName: await subjectName(db, link),
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: existing.map((credential) => ({ id: credential.id })),
    });
    return c.json({
      options,
      token: signContextToken(config.BETTER_AUTH_SECRET, { ...token, chl: options.challenge }),
    });
  });

  app.post("/api/links/verify", requireJson, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      token?: unknown;
      response?: RegistrationResponseJSON;
    };
    const token = readToken(body.token);
    if (!token?.chl || !body.response) return c.json({ error: "invalid_token" }, 400);

    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verification = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: token.chl,
        expectedOrigin: [config.PUBLIC_ORIGIN, config.ADMIN_ORIGIN],
        expectedRPID: config.RP_ID,
        requireUserVerification: true,
      });
    } catch (error) {
      log.warn("[Accounts] Registration verification failed", {
        link_id: token.lnk,
        ...describeError(error),
      });
      return c.json({ error: "verification_failed" }, 400);
    }
    if (!verification.verified) return c.json({ error: "verification_failed" }, 400);
    const { credential, credentialDeviceType, credentialBackedUp, aaguid } = verification.registrationInfo;

    try {
      await retryOnConflict(() =>
        db.transaction(async (tx) => {
          const kind = token.act as AccountLinkKind;
          if (kind === "bootstrap") {
            await tx.execute(sql`select pg_advisory_xact_lock(${BOOTSTRAP_LOCK})`);
            const [admin] = await tx
              .select()
              .from(userProfiles)
              .where(eq(userProfiles.role, "admin"))
              .limit(1);
            if (admin) throw new RedemptionError(409, "bootstrap_closed");
          }
          // An existing account's profile row is locked before its link or passkeys are touched.
          const profile =
            kind === "device" || kind === "recovery" ? await lockProfile(tx, token.sub) : undefined;
          if ((kind === "device" || kind === "recovery") && !profile)
            throw new RedemptionError(409, "invalid_link");
          const link = await consumeLink(tx, token.lnk, kind, token.sub);
          if (!link || (link.targetUserId && link.targetUserId !== token.sub))
            throw new RedemptionError(409, "invalid_link");
          await applyLink(tx, config, token, link, profile);
          // Same encoding as @better-auth/passkey verify-registration, so its sign-in reads this row.
          await tx
            .insert(passkey)
            .values({
              id: randomUUID(),
              userId: token.sub,
              credentialID: credential.id,
              publicKey: Buffer.from(credential.publicKey).toString("base64"),
              counter: credential.counter,
              deviceType: credentialDeviceType,
              backedUp: credentialBackedUp,
              transports: body.response?.response.transports?.join(",") ?? "",
              createdAt: new Date(),
              aaguid,
            })
            .catch((error: unknown) => {
              throw errorCodeOf(error) === UNIQUE_VIOLATION
                ? new RedemptionError(409, "credential_exists")
                : error;
            });
          await audit(tx, {
            kind: AUDIT_KIND[kind],
            userId: token.sub,
            actorId: token.sub,
            meta: { link_id: link.id, issued_by: link.issuedBy },
          });
        }),
      );
    } catch (error) {
      if (error instanceof RedemptionError) return c.json({ error: error.code }, error.status);
      throw error;
    }
    log.info("[Accounts] Link redeemed", { link_id: token.lnk, kind: token.act, user_id: token.sub });
    return c.json({ ok: true, kind: token.act });
  });

  return app;
}

const AUDIT_KIND = {
  bootstrap: "account.bootstrapped",
  invite: "account.invite_redeemed",
  device: "account.device_link_redeemed",
  recovery: "account.recovered",
} as const;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Link = typeof accountLinks.$inferSelect;
type Profile = typeof userProfiles.$inferSelect;

async function subjectName(db: Db, link: Link): Promise<string> {
  if (link.kind === "bootstrap") return "Administrator";
  if (link.inviteeName) return link.inviteeName;
  if (!link.targetUserId) return "New user";
  const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, link.targetUserId));
  return profile?.displayName ?? "User";
}

// The admin who issued the link. Null for a device link (the user issued it) and for host recovery.
async function issuerName(db: Db, link: Link): Promise<string | null> {
  if (!link.issuedBy || link.kind === "device") return null;
  const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, link.issuedBy));
  return profile?.displayName ?? null;
}

async function applyLink(tx: Tx, config: Config, token: ContextToken, link: Link, profile?: Profile) {
  if (link.kind === "bootstrap" || link.kind === "invite") {
    const name = link.kind === "bootstrap" ? "Administrator" : (link.inviteeName ?? "New user");
    await tx.insert(user).values({ id: token.sub, name, email: `${token.sub}@users.macros.invalid` });
    await tx.insert(userProfiles).values({
      userId: token.sub,
      displayName: name,
      timeZone: config.TZ,
      role: link.kind === "bootstrap" ? "admin" : "member",
    });
    return;
  }
  if (!profile) throw new RedemptionError(409, "invalid_link");
  // A device link is good only under the auth epoch it was issued in: a recovery or suspension since
  // then makes it useless, even if it was issued while the recovery ran.
  if (link.kind === "device" && (profile.disabledAt || link.authEpoch !== profile.authEpoch)) {
    throw new RedemptionError(409, "invalid_link");
  }
  if (link.kind === "recovery") {
    // Account reset (SDD 9.1): old passkeys, sessions, OAuth grants, Health export tokens, and open
    // device links all go,
    // and the new epoch makes anything already in flight for this account useless.
    await bumpEpoch(tx, token.sub);
    await tx.delete(passkey).where(eq(passkey.userId, token.sub));
    await lockUserTokenRows(tx, token.sub);
    await tx.delete(session).where(eq(session.userId, token.sub));
    await revokeAllGrants(tx, token.sub, "recovery");
    await revokeAllHealthTokens(tx, token.sub);
    await tx
      .update(accountLinks)
      .set({ consumedAt: sql`now()` })
      .where(
        and(
          eq(accountLinks.kind, "device"),
          eq(accountLinks.targetUserId, token.sub),
          isNull(accountLinks.consumedAt),
        ),
      );
  }
}
