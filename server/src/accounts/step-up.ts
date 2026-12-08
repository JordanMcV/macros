import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { and, count, eq, gt, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { audit } from "../audit.ts";
import type { Auth } from "../auth/auth.ts";
import { lockProfile } from "../auth/epoch.ts";
import { revokeGrantInTx } from "../auth/grants.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { retryOnConflict } from "../db/retry.ts";
import { passkey, stepUpChallenges, type userProfiles } from "../db/schema.ts";
import { requireJson } from "../http/edge.ts";
import { requireUser, type SessionEnv, type SessionUser } from "../http/session.ts";
import { describeError, log } from "../log.ts";
import { issueDeviceLink } from "./account.ts";
import { collectExport, EXPORT_TRANSACTION, renderExport } from "./export.ts";

const CHALLENGE_LIFETIME_MS = 2 * 60 * 1000;

// SDD 9.1 and 12.3: actions that need a fresh passkey assertion.
export const STEP_UP_ACTIONS = [
  "device_link.create",
  "passkey.remove",
  "grant.revoke",
  "export",
  "health_token.create",
  "app_link.create",
  "app_token.revoke",
] as const;
export type StepUpAction = (typeof STEP_UP_ACTIONS)[number];

export const stepUpScope = (action: StepUpAction, target?: string) => `${action}:${target ?? ""}`;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type TransactionConfig = Parameters<Db["transaction"]>[1];
type Profile = typeof userProfiles.$inferSelect;

export class StepUpError extends Error {
  readonly status: 403 | 404 | 409;
  readonly code: string;
  constructor(status: 403 | 404 | 409, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

interface Deps {
  config: Config;
  db: Db;
  auth: Auth;
}

const challengeOf = (response: AuthenticationResponseJSON) => {
  try {
    const clientData = JSON.parse(Buffer.from(response.response.clientDataJSON, "base64url").toString());
    return typeof clientData.challenge === "string" ? clientData.challenge : undefined;
  } catch {
    return undefined;
  }
};

// Verifies the assertion against an open challenge for this session and scope, then runs the
// action. Consuming the challenge and the action share one transaction, so a step-up is used once.
export async function withStepUp<T>(
  deps: Deps,
  user: SessionUser,
  scope: string,
  response: unknown,
  action: (tx: Tx, profile: Profile) => Promise<T>,
  config?: TransactionConfig,
): Promise<T> {
  const parsed = response as AuthenticationResponseJSON | undefined;
  const challenge = parsed?.response?.clientDataJSON ? challengeOf(parsed) : undefined;
  if (!parsed || !challenge) throw new StepUpError(403, "step_up_required");

  const [credential] = await deps.db
    .select()
    .from(passkey)
    .where(and(eq(passkey.userId, user.id), eq(passkey.credentialID, parsed.id)));
  if (!credential) throw new StepUpError(403, "step_up_failed");

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response: parsed,
      expectedChallenge: challenge,
      expectedOrigin: deps.config.PUBLIC_ORIGIN,
      expectedRPID: deps.config.RP_ID,
      requireUserVerification: true,
      credential: {
        id: credential.credentialID,
        publicKey: Buffer.from(credential.publicKey, "base64"),
        counter: credential.counter,
      },
    });
  } catch (error) {
    log.warn("[StepUp] Assertion rejected", describeError(error));
    throw new StepUpError(403, "step_up_failed");
  }
  if (!verification.verified) throw new StepUpError(403, "step_up_failed");

  // The retry reruns the whole transaction. The action must keep every side effect inside it.
  return retryOnConflict(() =>
    deps.db.transaction(async (tx) => {
      // Profile first, then challenge and credential: one lock order for every account change.
      const profile = await lockProfile(tx, user.id);
      if (!profile || profile.disabledAt || profile.authEpoch !== user.authEpoch) {
        throw new StepUpError(403, "step_up_failed");
      }
      const [consumed] = await tx
        .update(stepUpChallenges)
        .set({ consumedAt: sql`now()` })
        .where(
          and(
            eq(stepUpChallenges.challenge, challenge),
            eq(stepUpChallenges.userId, user.id),
            eq(stepUpChallenges.sessionId, user.sessionId),
            eq(stepUpChallenges.scope, scope),
            eq(stepUpChallenges.authEpoch, profile.authEpoch),
            isNull(stepUpChallenges.consumedAt),
            gt(stepUpChallenges.expiresAt, sql`now()`),
          ),
        )
        .returning();
      if (!consumed) throw new StepUpError(403, "step_up_failed");
      // Zero rows means the credential was removed after the assertion was read: fail closed.
      const counted = await tx
        .update(passkey)
        .set({ counter: verification.authenticationInfo.newCounter })
        .where(and(eq(passkey.id, credential.id), eq(passkey.userId, user.id)))
        .returning({ id: passkey.id });
      if (counted.length !== 1) throw new StepUpError(403, "step_up_failed");
      await audit(tx, { kind: "account.step_up", userId: user.id, actorId: user.id, meta: { scope } });
      return action(tx, profile);
    }, config),
  );
}

export function stepUpRoutes(deps: Deps) {
  const { config, db } = deps;
  const app = new Hono<SessionEnv>();
  app.use("/api/account/*", requireUser(deps));
  const body = async (c: { req: { json: () => Promise<unknown> } }) =>
    ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const fail = (error: unknown) => {
    if (error instanceof StepUpError) return { error: error.code, status: error.status } as const;
    throw error;
  };

  app.post("/api/account/step-up", requireJson, async (c) => {
    const request = z
      .object({ action: z.enum(STEP_UP_ACTIONS), target: z.string().max(200).optional() })
      .safeParse(await body(c));
    if (!request.success) return c.json({ error: "invalid_request" }, 400);
    const user = c.get("user");
    const credentials = await db.select().from(passkey).where(eq(passkey.userId, user.id));
    const options = await generateAuthenticationOptions({
      rpID: config.RP_ID,
      userVerification: "required",
      allowCredentials: credentials.map((credential) => ({ id: credential.credentialID })),
    });
    await db.insert(stepUpChallenges).values({
      challenge: options.challenge,
      userId: user.id,
      sessionId: user.sessionId,
      authEpoch: user.authEpoch,
      scope: stepUpScope(request.data.action, request.data.target),
      expiresAt: new Date(Date.now() + CHALLENGE_LIFETIME_MS),
    });
    return c.json({ options });
  });

  app.post("/api/account/device-links", requireJson, async (c) => {
    const user = c.get("user");
    try {
      const link = await withStepUp(
        deps,
        user,
        stepUpScope("device_link.create"),
        (await body(c)).step_up,
        (tx, profile) => issueDeviceLink(tx, config, user.id, profile.authEpoch),
      );
      // After the commit: withStepUp may run its transaction more than once.
      log.info("[Accounts] Device link issued", { link_id: link.id });
      return c.json({ url: link.url, expires_at: link.expiresAt }, 201);
    } catch (error) {
      const { error: code, status } = fail(error);
      return c.json({ error: code }, status);
    }
  });

  app.post("/api/account/passkeys/:id/remove", requireJson, async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    try {
      await withStepUp(deps, user, stepUpScope("passkey.remove", id), (await body(c)).step_up, async (tx) => {
        // withStepUp holds the profile row lock, so two removals cannot both pass the count.
        const [{ total } = { total: 0 }] = await tx
          .select({ total: count() })
          .from(passkey)
          .where(eq(passkey.userId, user.id));
        const [target] = await tx
          .select()
          .from(passkey)
          .where(and(eq(passkey.id, id), eq(passkey.userId, user.id)));
        if (!target) throw new StepUpError(404, "not_found");
        if (total <= 1) throw new StepUpError(409, "last_passkey");
        await tx.delete(passkey).where(eq(passkey.id, id));
        await audit(tx, {
          kind: "account.passkey_removed",
          userId: user.id,
          actorId: user.id,
          meta: { passkey_id: id },
        });
      });
    } catch (error) {
      const { error: code, status } = fail(error);
      return c.json({ error: code }, status);
    }
    return c.json({ removed: true });
  });

  app.post("/api/account/grants/:id/revoke", requireJson, async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    try {
      await withStepUp(deps, user, stepUpScope("grant.revoke", id), (await body(c)).step_up, async (tx) => {
        if (!(await revokeGrantInTx(tx, id, { reason: "user", actorId: user.id, userId: user.id }))) {
          throw new StepUpError(404, "not_found");
        }
      });
    } catch (error) {
      const { error: code, status } = fail(error);
      return c.json({ error: code }, status);
    }
    return c.json({ revoked: true });
  });

  // POST /api/account/export { format, step_up } -> the file, Content-Disposition: attachment.
  app.post("/api/account/export", async (c) => {
    const user = c.get("user");
    const request = await body(c);
    const format = request.format === "csv" ? "csv" : request.format === "json" ? "json" : undefined;
    if (!format) return c.json({ error: "invalid_request" }, 400);
    try {
      const data = await withStepUp(
        deps,
        user,
        stepUpScope("export"),
        request.step_up,
        (tx) => collectExport(tx, user.id),
        EXPORT_TRANSACTION,
      );
      const date = new Date().toISOString().slice(0, 10);
      return new Response(renderExport(data, format), {
        headers: {
          "content-type": format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="macros-export-${date}.${format}"`,
          "cache-control": "no-store",
        },
      });
    } catch (error) {
      const { error: code, status } = fail(error);
      return c.json({ error: code }, status);
    }
  });

  return app;
}
