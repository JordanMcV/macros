import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { lt } from "drizzle-orm";
import { audit } from "../audit.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { CLIENT_IP_HEADER } from "../http/edge.ts";
import { describeError, log } from "../log.ts";
import { withDeadline, withSharedFetches } from "./cimd-transport.ts";
import { consumeConsentRequest, forgetConsent, recordConsentRequest } from "./consent-binding.ts";
import { captureSignInEpoch, dropStaleSession, stampSession } from "./epoch.ts";
import {
  checkRefreshGrant,
  checkRevokeOwner,
  type GrantPause,
  grantBinding,
  recordCodeReplay,
} from "./grants.ts";
import { checkOAuthClient } from "./oauth-guard.ts";

export const MCP_SCOPES = ["macros:read", "macros:write"] as const;
const CIMD_FETCH_DEADLINE_MS = 5_000;
const SHARED_FETCH_MS = 30_000;

// SDD 9.1: the app owns every registration ceremony and every OAuth client.
export const DISABLED_PATHS = [
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
  "/oauth2/register",
  "/oauth2/create-client",
  "/oauth2/update-client",
  "/oauth2/delete-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/client/rotate-secret",
  "/oauth2/client/rotate-keys",
  "/oauth2/get-consent",
  "/oauth2/get-consents",
  "/oauth2/update-consent",
  "/oauth2/delete-consent",
  // The jwt plugin's session-to-JWT endpoint. Access tokens come only from /oauth2/token.
  "/token",
];

export interface AuthOverrides {
  fetchClientMetadataResource?: typeof fetchClientMetadataResource;
  refreshTokenReuseInterval?: number;
  // Tests only: the disabled-path controls build an instance without the list.
  disabledPaths?: string[];
  grantPause?: GrantPause;
  // Test seam: runs as a session is about to be created, after the sign-in captured its epoch.
  sessionPause?: () => Promise<void>;
}

export const mcpResource = (config: Config) => `${config.PUBLIC_ORIGIN}/mcp`;

// Library messages can embed URLs with codes or tokens in their query, and extra arguments can be
// errors carrying SQL. Keep the message with URLs removed, and only the class and code of errors.
export function betterAuthLog(level: string, message: unknown, ...args: unknown[]) {
  // Some endpoints pass an Error as the message itself; its text can hold SQL.
  if (message instanceof Error) args.unshift(message);
  const scrubbed = (message instanceof Error ? "error" : String(message))
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, "[url]")
    .replace(/[?&][^\s=&]+=[^\s&]*/g, "")
    .slice(0, 200);
  log[level === "error" ? "error" : level === "warn" ? "warn" : "info"]("[BetterAuth] Log", {
    ba_level: level,
    ba_message: scrubbed,
    errors: args.filter((arg) => arg instanceof Error).map(describeError),
  });
}

// After hook. Each sign-in options request stores a challenge row in verification, and nothing in
// Better Auth deletes the ones that expire unused. Delete them here.
async function pruneVerifications(ctx: { path: string }, db: Db) {
  if (ctx.path !== "/passkey/generate-authenticate-options") return;
  await db.delete(schema.verification).where(lt(schema.verification.expiresAt, new Date()));
}

export function authOptions(config: Config, db: Db, overrides: AuthOverrides = {}) {
  const allowedClientIds = new Set(config.CIMD_CLIENT_IDS);
  return {
    baseURL: config.PUBLIC_ORIGIN,
    // The issuer, /jwks, and /.well-known/* sit at the origin root (SDD 8.3).
    basePath: "/",
    secret: config.BETTER_AUTH_SECRET,
    trustedOrigins: [config.PUBLIC_ORIGIN],
    database: drizzleAdapter(db, { provider: "pg", schema }),
    disabledPaths: overrides.disabledPaths ?? DISABLED_PATHS,
    // Only users with a profile that is not suspended get a session. Recovery and suspension delete
    // existing sessions in their own transactions.
    // The auth epoch the session was created under (epoch.ts). Never set by a client.
    session: {
      additionalFields: { authEpoch: { type: "number", required: false, input: false } },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            await overrides.sessionPause?.();
            const stamp = await stampSession(db, session.userId);
            return stamp ? { data: { ...session, ...stamp } } : false;
          },
          after: async (session) => {
            await audit(db, { kind: "auth.sign_in", userId: session.userId, actorId: session.userId });
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        await dropStaleSession(ctx, db, getSessionFromCtx);
        await captureSignInEpoch(ctx, db);
        await checkOAuthClient(ctx, allowedClientIds, mcpResource(config));
        await checkRefreshGrant(ctx, db);
        await checkRevokeOwner(ctx, db);
        await consumeConsentRequest(ctx, db);
      }),
      after: createAuthMiddleware(async (ctx) => {
        await recordCodeReplay(ctx, db);
        await recordConsentRequest(ctx, db);
        await forgetConsent(ctx, db);
        await pruneVerifications(ctx, db);
      }),
    },
    advanced: {
      // The edge derives the client IP (SDD 8.4) and overwrites this header before Better Auth runs.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      // __Host- cookie names cannot be set with a Domain attribute, so a sibling host under the same
      // parent domain cannot plant a session or challenge cookie. Browsers accept them over https only.
      ...(config.PUBLIC_ORIGIN.startsWith("https://")
        ? {
            useSecureCookies: false,
            cookiePrefix: "__Host-macros",
            defaultCookieAttributes: { secure: true },
          }
        : {}),
    },
    logger: { log: betterAuthLog },
    // Errors that are not API errors go to our onError, which logs class and code only. Otherwise
    // better-call prints them raw, SQL parameters included, and answers an empty 500.
    onAPIError: { throw: true },
    plugins: [
      jwt({ jwt: { issuer: config.PUBLIC_ORIGIN }, disableSettingJwtHeader: true }),
      passkey({
        rpID: config.RP_ID,
        rpName: "macros",
        origin: config.PUBLIC_ORIGIN,
        // The plugin verifies sign-in with requireUserVerification: false. Registration and step-up
        // require it, so sign-in must too: a passkey alone, without its PIN or biometric, is not enough.
        authentication: {
          afterVerification: async ({ verification }) => {
            if (!verification.authenticationInfo.userVerified) {
              throw new APIError("UNAUTHORIZED", { message: "User verification is required." });
            }
          },
        },
      }),
      mcp({
        resource: mcpResource(config),
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: [...MCP_SCOPES, "offline_access"],
        grantTypes: ["authorization_code", "refresh_token"],
        accessTokenExpiresIn: 900,
        // A code approved before the user revokes the connection can still make a grant until it
        // expires. Clients exchange at once, so keep that window short.
        codeExpiresIn: 60,
        allowDynamicClientRegistration: false,
        extensions: [grantBinding(db, overrides.grantPause)],
        ...(overrides.refreshTokenReuseInterval !== undefined
          ? { refreshTokenReuseInterval: overrides.refreshTokenReuseInterval }
          : {}),
      }),
      cimd({
        fetchClientMetadataResource: withSharedFetches(
          withDeadline(
            overrides.fetchClientMetadataResource ?? fetchClientMetadataResource,
            CIMD_FETCH_DEADLINE_MS,
          ),
          SHARED_FETCH_MS,
        ),
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: (url) => allowedClientIds.has(url),
      }),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(config: Config, db: Db, overrides: AuthOverrides = {}) {
  return betterAuth(authOptions(config, db, overrides));
}

export type Auth = ReturnType<typeof createAuth>;
