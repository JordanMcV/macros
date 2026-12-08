import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import type { Db } from "../src/db/client.ts";
import { passkey, user, userProfiles } from "../src/db/schema.ts";
import { SoftAuthenticator } from "./authenticator.ts";
import type { TestBrowser } from "./browser.ts";
import { testEnv } from "./env.ts";

export const CLAUDE = {
  clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
};
export const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";
export const MCP_RESOURCE = `${testEnv.PUBLIC_ORIGIN}/mcp`;

const fixtures: Record<string, string> = {
  [CLAUDE.clientId]: "claude",
  [CLAUDE_CODE]: "claude-code",
  "https://chatgpt.com/oauth/client.json": "chatgpt",
};

// Serves the vendor documents saved in test/fixtures/cimd and records every URL requested.
// `edit` changes a document before it is served, to simulate a vendor changing its metadata.
export function fixtureMetadataFetch(
  edit: Record<string, (document: Record<string, unknown>) => unknown> = {},
) {
  const requested: string[] = [];
  const fetch = async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    requested.push(url);
    const name = fixtures[url];
    if (!name) return new Response("not found", { status: 404 });
    const document = JSON.parse(
      readFileSync(new URL(`./fixtures/cimd/${name}.json`, import.meta.url), "utf8"),
    );
    const body = JSON.stringify(edit[url] ? edit[url](document) : document);
    return new Response(body, { headers: { "content-type": "application/json" } });
  };
  return { fetch, requested };
}

export const newAuthenticator = () =>
  new SoftAuthenticator(new URL(testEnv.PUBLIC_ORIGIN).hostname, testEnv.PUBLIC_ORIGIN);

// A member with one passkey, written the way the registration ceremony writes it.
export async function seedUser(db: Db, options: { name?: string; role?: "admin" | "member" } = {}) {
  const authenticator = newAuthenticator();
  const userId = randomUUID();
  await db
    .insert(user)
    .values({ id: userId, name: options.name ?? "Sam", email: `${userId}@users.macros.invalid` });
  await db.insert(userProfiles).values({
    userId,
    displayName: options.name ?? "Sam",
    timeZone: "Europe/London",
    role: options.role ?? "member",
  });
  await db.insert(passkey).values({
    id: randomUUID(),
    userId,
    credentialID: authenticator.credentialId.toString("base64url"),
    publicKey: authenticator.cosePublicKey().toString("base64"),
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
    transports: "internal",
    createdAt: new Date(),
  });
  return { userId, authenticator };
}

export async function signIn(browser: TestBrowser, authenticator: SoftAuthenticator, oauthQuery?: string) {
  const options = await browser.json("/passkey/generate-authenticate-options");
  return browser.json("/passkey/verify-authentication", {
    response: authenticator.get(options.body),
    oauth_query: oauthQuery,
  });
}

const relative = (location: string) => {
  const url = new URL(location, testEnv.PUBLIC_ORIGIN);
  return `${url.pathname}${url.search}`;
};

export function authorizeQuery(overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE.clientId,
    redirect_uri: CLAUDE.redirectUri,
    scope: "macros:read macros:write offline_access",
    state: randomBytes(8).toString("hex"),
    code_challenge: "x".repeat(43),
    code_challenge_method: "S256",
    resource: MCP_RESOURCE,
    ...overrides,
  });
}

export interface AuthorizeOptions {
  clientId?: string;
  redirectUri?: string;
  scope?: string;
}

// Authorization code flow with PKCE, as a hosted MCP client and the user's browser drive it.
export async function authorize(
  browser: TestBrowser,
  authenticator: SoftAuthenticator,
  options: AuthorizeOptions = {},
) {
  const { clientId = CLAUDE.clientId, redirectUri = CLAUDE.redirectUri } = options;
  const verifier = randomBytes(32).toString("base64url");
  const query = authorizeQuery({
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    ...(options.scope ? { scope: options.scope } : {}),
  });
  const start = await browser.fetch(`/oauth2/authorize?${query}`);
  expect(start.status, await start.clone().text()).toBe(302);
  let next = start.headers.get("location") ?? "";
  if (relative(next).startsWith("/sign-in")) {
    const signedIn = await signIn(browser, authenticator, relative(next).split("?")[1]);
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    next = signedIn.body.url;
  }
  let consentPage: Response | undefined;
  let consent: { status: number; body: any } | undefined;
  if (relative(next).startsWith("/consent?")) {
    consentPage = await browser.fetch(relative(next));
    consent = await browser.json(`/api/consent?${relative(next).split("?")[1]}`);
    const decision = await browser.json("/oauth2/consent", {
      accept: true,
      oauth_query: relative(next).split("?")[1],
    });
    expect(decision.status, JSON.stringify(decision.body)).toBe(200);
    next = decision.body.url;
  }
  const callback = new URL(next);
  expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
  return {
    code: callback.searchParams.get("code") ?? "",
    callback,
    verifier,
    consentPage,
    consent,
    clientId,
    redirectUri,
  };
}
export type Authorization = Awaited<ReturnType<typeof authorize>>;

export async function tokenRequest(browser: TestBrowser, body: string | Record<string, string>) {
  const res = await browser.fetch("/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: typeof body === "string" ? body : new URLSearchParams(body).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

export const exchangeCode = (
  browser: TestBrowser,
  grant: Authorization,
  resource: string | null = MCP_RESOURCE,
) =>
  tokenRequest(browser, {
    grant_type: "authorization_code",
    code: grant.code,
    code_verifier: grant.verifier,
    client_id: grant.clientId,
    redirect_uri: grant.redirectUri,
    ...(resource ? { resource } : {}),
  });

export const refresh = (browser: TestBrowser, refreshToken: string, clientId = CLAUDE.clientId) =>
  tokenRequest(browser, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    resource: MCP_RESOURCE,
  });

export function jwtClaims(token: string): Record<string, any> {
  return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
}

// Redeems any account link (invite, device, recovery) with a new software authenticator.
export async function redeemLink(browser: TestBrowser, url: string, authenticator = newAuthenticator()) {
  const code = new URL(url).hash.replace("#code=", "");
  const started = await browser.json("/api/links/start", { code });
  if (started.status !== 200) return { status: started.status, body: started.body, authenticator };
  const options = await browser.json("/api/links/options", { token: started.body.token });
  const verified = await browser.json("/api/links/verify", {
    token: options.body.token,
    response: authenticator.create(options.body.options),
  });
  return { status: verified.status, body: verified.body, authenticator, started: started.body };
}

// A fresh assertion for one step-up scope (SDD 9.1), ready to send as `step_up`.
export async function stepUp(
  browser: TestBrowser,
  authenticator: SoftAuthenticator,
  action: string,
  target?: string,
) {
  const res = await browser.json("/api/account/step-up", { action, target });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return authenticator.get(res.body.options);
}

// The iPhone app's PKCE pair (RFC 7636, S256).
export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

type AppRequestable = {
  request: (path: string, init?: RequestInit, env?: object) => Response | Promise<Response>;
};

// Each call gets its own address unless the test names one, so per-IP limits stay out of the way.
const randomAppIp = () => `198.20.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;

// A request the way the iPhone app sends it: the token, JSON, and no cookies or browser headers.
export async function appRequest(
  app: AppRequestable,
  token: string | undefined,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; ip?: string } = {},
) {
  const res = await app.request(
    path,
    {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    },
    { incoming: { socket: { remoteAddress: init.ip ?? randomAppIp() } } },
  );
  return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as any };
}

// The /app/link page's request for a code, after step-up, from a signed-in browser.
export async function issueAppLinkCode(
  browser: TestBrowser,
  authenticator: SoftAuthenticator,
  challenge: string,
  state = "state-1",
) {
  return browser.json("/api/app/link-codes", {
    challenge,
    state,
    step_up: await stepUp(browser, authenticator, "app_link.create"),
  });
}

// The whole link flow: a code from the signed-in browser, exchanged by the app for a token.
export async function linkApp(
  app: AppRequestable,
  browser: TestBrowser,
  authenticator: SoftAuthenticator,
  deviceName = "Sam's iPhone",
) {
  const pkce = pkcePair();
  const issued = await issueAppLinkCode(browser, authenticator, pkce.challenge);
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  const code = new URL(issued.body.redirect).searchParams.get("code") ?? "";
  const exchanged = await appRequest(app, undefined, "/api/app/token", {
    body: { code, verifier: pkce.verifier, device_name: deviceName },
  });
  expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
  return exchanged.body as { token: string; token_id: string; user: { id: string; name: string } };
}
