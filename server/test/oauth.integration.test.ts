import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MCP_SCOPES } from "../src/auth/auth.ts";
import { oauthClient, oauthConsent } from "../src/db/schema.ts";
import type { SoftAuthenticator } from "./authenticator.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { testEnv } from "./env.ts";
import {
  authorize,
  authorizeQuery,
  CLAUDE,
  CLAUDE_CODE,
  exchangeCode,
  fixtureMetadataFetch,
  jwtClaims,
  MCP_RESOURCE,
  seedUser,
  tokenRequest,
} from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

describe.skipIf(!testDatabaseKind)(`OAuth, CIMD allowlist, and consent (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let browser: TestBrowser;
  let authenticator: SoftAuthenticator;
  const metadata = fixtureMetadataFetch();

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, {}, { fetchClientMetadataResource: metadata.fetch });
    browser = stack.browser();
    ({ authenticator } = await seedUser(database.db));
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  const expectRefused = async (res: Response, status: number, description: string) => {
    expect(res.status).toBe(status);
    expect((await res.json()).error_description).toBe(description);
  };

  describe("discovery", () => {
    it("advertises CIMD for public clients, S256, iss, offline_access, and no DCR", async () => {
      const metadataDoc = await (await browser.fetch("/.well-known/oauth-authorization-server")).json();
      expect(metadataDoc).toMatchObject({
        issuer: testEnv.PUBLIC_ORIGIN,
        client_id_metadata_document_supported: true,
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
      expect(metadataDoc.token_endpoint_auth_methods_supported).toContain("none");
      expect(metadataDoc.registration_endpoint).toBeUndefined();
      expect(metadataDoc.scopes_supported).toEqual(expect.arrayContaining([...MCP_SCOPES, "offline_access"]));
    });

    it.each(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"])(
      "serves protected resource metadata at %s",
      async (path) => {
        const doc = await (await browser.fetch(path)).json();
        expect(doc).toMatchObject({ resource: MCP_RESOURCE, authorization_servers: [testEnv.PUBLIC_ORIGIN] });
        expect(doc.scopes_supported).toEqual([...MCP_SCOPES]);
      },
    );

    it("serves a JWKS", async () => {
      expect((await (await browser.fetch("/jwks")).json()).keys.length).toBeGreaterThan(0);
    });
  });

  describe("connect", () => {
    it("connects Claude: sign-in, the consent page and its data, code with iss, tokens with a refresh token", async () => {
      const grant = await authorize(browser, authenticator);
      expect(grant.consentPage?.status).toBe(200);
      expect(grant.consentPage?.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(grant.consent).toMatchObject({
        status: 200,
        body: {
          client: { id: CLAUDE.clientId, name: "Claude" },
          provider: "Anthropic",
          redirect_uri: CLAUDE.redirectUri,
        },
      });
      expect(grant.callback.searchParams.get("iss")).toBe(testEnv.PUBLIC_ORIGIN);

      const tokens = await exchangeCode(browser, grant);
      expect(tokens.status, JSON.stringify(tokens.body)).toBe(200);
      expect(tokens.body.expires_in).toBe(900);
      expect(tokens.body.refresh_token).toBeTruthy();
      expect(jwtClaims(tokens.body.access_token)).toMatchObject({ aud: MCP_RESOURCE, azp: CLAUDE.clientId });
      expect(jwtClaims(tokens.body.access_token).gid).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("asks for consent again on the next authorization, so a cross-site GET cannot get a code silently", async () => {
      const signedIn = stack.browser();
      const { userId, authenticator: own } = await seedUser(database.db);
      const options = { clientId: CLAUDE_CODE, redirectUri: "http://127.0.0.1:41000/callback" };
      expect((await authorize(signedIn, own, options)).consent?.status).toBe(200);
      expect(await database.db.select().from(oauthConsent).where(eq(oauthConsent.userId, userId))).toEqual(
        [],
      );
      // The same session, another loopback port: the consent page, never a redirect with a code.
      const query = authorizeQuery({
        client_id: CLAUDE_CODE,
        redirect_uri: "http://127.0.0.1:41999/callback",
      });
      const again = await signedIn.fetch(`/oauth2/authorize?${query}`);
      expect(again.status).toBe(302);
      expect(new URL(again.headers.get("location") ?? "", testEnv.PUBLIC_ORIGIN).pathname).toBe("/consent");
    });

    it("gives the consent page Claude Code's loopback redirect, for the page's warning", async () => {
      const grant = await authorize(browser, authenticator, {
        clientId: CLAUDE_CODE,
        redirectUri: "http://localhost:53682/callback",
      });
      expect(grant.consent?.body).toMatchObject({
        redirect_uri: "http://localhost:53682/callback",
        provider: "Anthropic",
      });
    });
  });

  describe("client allowlist", () => {
    const revoke = (body: Record<string, string>, headers: Record<string, string> = {}) =>
      browser.fetch("/oauth2/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(body).toString(),
      });

    it("refuses an unlisted client_id at revoke without fetching it", async () => {
      const client = "https://evil.example/revoke-client.json";
      await expectRefused(
        await revoke({ token: "x", client_id: client }),
        401,
        "client_id is not allowed on this server",
      );
      expect(metadata.requested).not.toContain(client);
    });

    it("refuses Basic credentials at revoke", async () => {
      const basic = `Basic ${Buffer.from("legacy-client:secret").toString("base64")}`;
      await expectRefused(
        await revoke({ token: "x", client_id: CLAUDE.clientId }, { authorization: basic }),
        401,
        "HTTP authorization headers are not accepted at this endpoint",
      );
    });

    it("refuses an unlisted client_id at authorize without fetching it", async () => {
      const query = authorizeQuery({
        client_id: "https://evil.example/client.json",
        redirect_uri: "https://evil.example/cb",
      });
      await expectRefused(
        await browser.fetch(`/oauth2/authorize?${query}`),
        400,
        "client_id is not allowed on this server",
      );
      expect(metadata.requested).not.toContain("https://evil.example/client.json");
    });

    it("refuses an unlisted client_id at the token endpoint", async () => {
      const res = await tokenRequest(browser, {
        grant_type: "authorization_code",
        code: "x",
        code_verifier: "y",
        client_id: "https://evil.example/client.json",
      });
      expect(res.status).toBe(401);
      expect(res.body.error_description).toBe("client_id is not allowed on this server");
    });

    it("refuses a persisted client after it leaves the allowlist", async () => {
      const narrowed = await startStack(
        database.db,
        { CIMD_CLIENT_IDS: "https://chatgpt.com/oauth/client.json" },
        { fetchClientMetadataResource: metadata.fetch },
      );
      try {
        const res = await narrowed.browser().fetch(`/oauth2/authorize?${authorizeQuery()}`);
        await expectRefused(res, 400, "client_id is not allowed on this server");
      } finally {
        await narrowed.close();
      }
    });

    it("refuses a client persisted outside CIMD, so discovery never runs", async () => {
      await database.db.insert(oauthClient).values({
        id: "legacy",
        clientId: "legacy-client",
        redirectUris: [CLAUDE.redirectUri],
        tokenEndpointAuthMethod: "none",
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const res = await browser.fetch(`/oauth2/authorize?${authorizeQuery({ client_id: "legacy-client" })}`);
      await expectRefused(res, 400, "client_id is not allowed on this server");
    });

    it.each([undefined, "https://other.example/mcp"])(
      "refuses authorize with resource %s (invalid_target)",
      async (resource) => {
        const query = authorizeQuery();
        if (resource) query.set("resource", resource);
        else query.delete("resource");
        const res = await browser.fetch(`/oauth2/authorize?${query}`);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("invalid_target");
      },
    );
  });

  describe("authorize reads the source Better Auth reads", () => {
    const post = (query: string, params: URLSearchParams) =>
      browser.fetch(`/oauth2/authorize${query}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });

    it("control: a complete POST authorize is accepted", async () => {
      expect((await post("", authorizeQuery())).status).toBe(302);
    });

    it("refuses a POST whose resource is only in the query", async () => {
      const params = authorizeQuery();
      params.delete("resource");
      const res = await post(`?resource=${encodeURIComponent(MCP_RESOURCE)}`, params);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid_target");
    });

    it("refuses a POST whose client_id or redirect_uri is only in the query", async () => {
      for (const field of ["client_id", "redirect_uri"]) {
        const params = authorizeQuery();
        const value = params.get(field) ?? "";
        params.delete(field);
        const res = await post(`?${field}=${encodeURIComponent(value)}`, params);
        expect(res.status, field).toBe(400);
      }
    });
  });

  describe("conflicting client identity sources", () => {
    const form = (params: URLSearchParams, headers: Record<string, string> = {}) => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: params.toString(),
    });
    const assertionFor = (iss: string) =>
      `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ iss, sub: iss })).toString("base64url")}.`;

    it("authorize GET: two query client_ids", async () => {
      const query = authorizeQuery();
      query.append("client_id", "legacy-client");
      await expectRefused(
        await browser.fetch(`/oauth2/authorize?${query}`),
        400,
        "conflicting client identifiers",
      );
    });

    it("authorize POST: body and query disagree", async () => {
      const res = await browser.fetch("/oauth2/authorize?client_id=legacy-client", form(authorizeQuery()));
      await expectRefused(res, 400, "conflicting client identifiers");
    });

    for (const grantType of ["authorization_code", "refresh_token"]) {
      const params = () =>
        new URLSearchParams({
          grant_type: grantType,
          client_id: CLAUDE.clientId,
          code: "x",
          refresh_token: "x",
          code_verifier: "x",
          redirect_uri: CLAUDE.redirectUri,
        });

      it(`token ${grantType}: Basic credentials beside an allowlisted body client_id`, async () => {
        const basic = `Basic ${Buffer.from("legacy-client:secret").toString("base64")}`;
        const res = await browser.fetch("/oauth2/token", form(params(), { authorization: basic }));
        await expectRefused(res, 401, "HTTP authorization headers are not accepted at this endpoint");
      });

      it(`token ${grantType}: assertion identity differs from the body client_id`, async () => {
        const body = params();
        body.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
        body.set("client_assertion", assertionFor("legacy-client"));
        await expectRefused(
          await browser.fetch("/oauth2/token", form(body)),
          401,
          "conflicting client identifiers",
        );
      });

      it(`token ${grantType}: query client_id differs from the body`, async () => {
        const res = await browser.fetch("/oauth2/token?client_id=legacy-client", form(params()));
        await expectRefused(res, 401, "conflicting client identifiers");
      });
    }
  });

  describe("redirect policy by client", () => {
    let edited: Stack;
    const editedMetadata = fixtureMetadataFetch({
      [CLAUDE.clientId]: (doc) => ({
        ...doc,
        redirect_uris: [...(doc.redirect_uris as string[]), "http://localhost/callback"],
      }),
      [CLAUDE_CODE]: (doc) => ({
        ...doc,
        redirect_uris: [...(doc.redirect_uris as string[]), "https://claude.ai/code-callback"],
      }),
    });

    beforeAll(async () => {
      // Drop the persisted rows so the plugin fetches the edited documents.
      await database.db
        .delete(oauthClient)
        .where(inArray(oauthClient.clientId, [CLAUDE.clientId, CLAUDE_CODE]));
      edited = await startStack(database.db, {}, { fetchClientMetadataResource: editedMetadata.fetch });
    });
    afterAll(() => edited?.close());

    it("control: edited documents are served, and in-policy redirects still pass", async () => {
      const code = authorizeQuery({ client_id: CLAUDE_CODE, redirect_uri: "http://127.0.0.1:4000/callback" });
      expect((await edited.browser().fetch(`/oauth2/authorize?${code}`)).status).toBe(302);
      expect((await edited.browser().fetch(`/oauth2/authorize?${authorizeQuery()}`)).status).toBe(302);
      expect(editedMetadata.requested).toEqual(expect.arrayContaining([CLAUDE.clientId, CLAUDE_CODE]));
      const [row] = await database.db
        .select()
        .from(oauthClient)
        .where(eq(oauthClient.clientId, CLAUDE.clientId));
      expect(row?.redirectUris).toContain("http://localhost/callback");
    });

    it("refuses a loopback redirect for a hosted client even when its metadata lists one", async () => {
      const query = authorizeQuery({ redirect_uri: "http://localhost:5555/callback" });
      await expectRefused(
        await edited.browser().fetch(`/oauth2/authorize?${query}`),
        400,
        "redirect_uri is not allowed for this client",
      );
    });

    it("refuses an https redirect for Claude Code even when its metadata lists one", async () => {
      const query = authorizeQuery({
        client_id: CLAUDE_CODE,
        redirect_uri: "https://claude.ai/code-callback",
      });
      await expectRefused(
        await edited.browser().fetch(`/oauth2/authorize?${query}`),
        400,
        "redirect_uri is not allowed for this client",
      );
    });
  });
});
